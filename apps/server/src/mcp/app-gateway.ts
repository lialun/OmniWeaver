import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { JsonValue } from '../apps/contracts.ts';
import type { AppService } from '../apps/service.ts';
import { mcpSessionStore, SkillGate } from './dev-server.ts';

export type AppMcpDeps = {
  apps: AppService;
  skillGate: SkillGate;
};

const APP_MCP_INSTRUCTIONS =
  'OmniWeaver 业务能力 MCP 网关：请先调用 discover 查看平台上已安装的业务应用与公开方法（public: true），执行带有 requiresSkills 的写操作前必须先调用 read_skill 阅读对应规范，再调用 invoke 执行方法。';

function formatError(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  return { code, message };
}

/**
 * Platform-level Business MCP Gateway (`/api/mcp`).
 */
export function createAppMcpGateway(deps: AppMcpDeps) {
  const server = new McpServer(
    { name: 'omniweaver-app-gateway', version: '1.0.0' },
    { instructions: APP_MCP_INSTRUCTIONS },
  );
  const sessionKey = () => `app:${mcpSessionStore.getStore() ?? 'default'}`;

  function addTool<T extends z.ZodType>(
    name: string,
    title: string,
    description: string,
    inputSchema: T,
    handler: (input: z.output<T>) => Promise<unknown>,
  ) {
    (
      server.registerTool as (
        name: string,
        config: Record<string, unknown>,
        cb: (input: unknown) => Promise<unknown>,
      ) => unknown
    )(
      name,
      {
        title,
        description,
        inputSchema,
        outputSchema: z.looseObject({}),
      },
      async (input) => {
        try {
          const parsed = inputSchema.parse(input);
          const value = await handler(parsed);
          const obj =
            value && typeof value === 'object' && !Array.isArray(value)
              ? (value as Record<string, unknown>)
              : { result: value };
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(obj) }],
            structuredContent: obj,
          };
        } catch (error) {
          const err = formatError(error);
          return {
            isError: true,
            content: [{ type: 'text' as const, text: JSON.stringify(err) }],
            structuredContent: err,
          };
        }
      },
    );
  }

  addTool(
    'discover',
    'Discover installed business apps and public actions',
    '分层发现 OmniWeaver 平台上已安装的业务应用与公开方法（public: true）。不传参数返回应用概览与相关 Skills；传入 appId 或 query 返回具体方法清单与参数 Schema。',
    z
      .object({
        appId: z.string().max(64).optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    async ({ appId, query }) => {
      const actions = await deps.apps.listActions({
        appId,
        query,
        publicOnly: true,
      });
      const skills = await deps.apps.listSkills({ appId, query });
      if (!appId && !query) {
        const byApp = new Map<string, { appId: string; appName: string; publicActionsCount: number }>();
        for (const act of actions) {
          const cur = byApp.get(act.appId) ?? {
            appId: act.appId,
            appName: act.appName,
            publicActionsCount: 0,
          };
          cur.publicActionsCount += 1;
          byApp.set(act.appId, cur);
        }
        return {
          apps: [...byApp.values()],
          skills,
        };
      }
      return { actions, skills };
    },
  );

  addTool(
    'read_skill',
    'Read one platform or application skill specification',
    '按需读取平台底座（platform）或已安装应用的某份 Skill 完整规范文档。',
    z
      .object({
        appId: z.string().min(1).max(64),
        skillId: z.string().min(1).max(64),
      })
      .strict(),
    async ({ appId, skillId }) => {
      const res = await deps.apps.readSkill(appId, skillId);
      deps.skillGate.markRead(sessionKey(), `${appId}/${skillId}`);
      return res;
    },
  );

  addTool(
    'invoke',
    'Invoke a public business action',
    '调用平台上已对外开放（public: true）的业务方法。若目标方法声明了 requiresSkills，必须先调用 read_skill。',
    z
      .object({
        actionId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/),
        input: z.json().default({}),
      })
      .strict(),
    async ({ actionId, input }) => {
      const appId = actionId.slice(0, actionId.indexOf('.'));
      const actions = await deps.apps.listActions({ appId, publicOnly: true });
      const act = actions.find((a) => a.actionId === actionId);
      if (!act) {
        throw Object.assign(
          new Error(`公开方法不存在或未对外暴露: ${actionId}`),
          { code: 'ACTION_NOT_PUBLIC' },
        );
      }
      if (act.requiresSkills?.length) {
        deps.skillGate.assertRead(sessionKey(), act.requiresSkills, actionId);
      }
      const res = await deps.apps.callAction(actionId, input as JsonValue, { requirePublic: true });
      return res.output;
    },
  );

  return server;
}
