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
  'OmniWeaver Business MCP Gateway. Workflow: (1) Call discover({}) to list installed apps and public actions. (2) Call discover({ appId }) or discover({ query }) to inspect action input schemas and requiresSkills. (3) Before invoking any action that declares requiresSkills, call read_skill({ appId, skillId }) with appId and skillId passed separately (no slash). (4) Call invoke({ actionId, input }) to execute. All MCP schemas and skills are English; user-facing content follows the platform locale.';

const MAX_BINARY_STRING_LEN = 12_000;

function sanitizeLargeBlobs(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string') {
    if (value.length > MAX_BINARY_STRING_LEN && /^(data:image\/|data:application\/octet-stream|iVBORw0KGgo|\/9j\/)/.test(value)) {
      return `[omitted binary/base64 payload: ${value.length} chars]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLargeBlobs(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if ((k === 'screenshot' || k === 'screenshotBase64' || k === 'imageBase64' || k === 'dataUrl') && typeof v === 'string' && v.length > MAX_BINARY_STRING_LEN) {
        out[k] = `[omitted ${k}: ${v.length} chars]`;
      } else {
        out[k] = sanitizeLargeBlobs(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function formatError(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  const nextCall =
    error && typeof error === 'object' && 'nextCall' in error
      ? (error as { nextCall?: unknown }).nextCall
      : undefined;
  return nextCall ? { code, message, nextCall } : { code, message };
}

type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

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
    annotations: ToolAnnotations,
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
        annotations,
        outputSchema: z.looseObject({}),
      },
      async (input) => {
        try {
          const parsed = inputSchema.parse(input);
          const value = sanitizeLargeBlobs(await handler(parsed));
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
    'Discover installed apps and public actions',
    'Progressively discover installed OmniWeaver apps, public business actions (public: true), and relevant Skills. Omit parameters to list the app overview; pass appId or query to inspect action descriptions, requiresSkills, and exact inputSchema definitions. Dev-only platform skills are omitted unless appId is "platform".',
    z
      .object({
        appId: z.string().max(64).optional().describe('Optional app ID to inspect its actions and skills in detail.'),
        query: z.string().max(120).optional().describe('Optional keyword search matching action IDs, names, descriptions, or skills.'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ appId, query }) => {
      const actions = await deps.apps.listActions({
        appId,
        query,
        publicOnly: true,
      });
      const allSkills = await deps.apps.listSkills({ appId, query });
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
        const skills = allSkills.filter((s) => s.appId !== 'platform' && byApp.has(s.appId));
        return {
          apps: [...byApp.values()],
          skills,
        };
      }
      const skills =
        appId === 'platform'
          ? allSkills
          : allSkills.filter((s) => s.appId !== 'platform');
      return { actions, skills };
    },
  );

  addTool(
    'read_skill',
    'Read one application or platform skill document',
    'Load the full Markdown specification for a Skill. Pass appId and skillId separately (e.g. { appId: "ingest", skillId: "source-authoring" }) — never include a slash inside skillId. Call this before invoking actions that declare requiresSkills.',
    z
      .object({
        appId: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,63}$/, 'Pass a valid appId (lowercase letters, digits, _, -).')
          .describe('Owning app ID (e.g. "ingest", "repair", "pipeline", or "platform").'),
        skillId: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,63}$/, 'Do not include appId/ prefix in skillId; pass appId and skillId separately.')
          .describe('Skill ID without any slash prefix (e.g. "source-authoring", "self-healing-guide").'),
      })
      .strict(),
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ appId, skillId }) => {
      const res = await deps.apps.readSkill(appId, skillId);
      deps.skillGate.markRead(sessionKey(), `${appId}/${skillId}`);
      return res;
    },
  );

  addTool(
    'invoke',
    'Invoke a public business action',
    'Execute a public OmniWeaver action formatted as "<appId>.<actionName>". Always confirm the exact actionId and inputSchema via discover first. If the action declares requiresSkills, call read_skill before invoking.',
    z
      .object({
        actionId: z
          .string()
          .regex(/^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/, 'Use "<appId>.<actionName>" format; call discover first to inspect valid actionIds.')
          .describe('Public action ID in "<appId>.<actionName>" format (e.g. "ingest.sources_list").'),
        input: z.json().default({}).describe('JSON input object matching the action inputSchema returned by discover.'),
      })
      .strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async ({ actionId, input }) => {
      const appId = actionId.slice(0, actionId.indexOf('.'));
      const actions = await deps.apps.listActions({ appId, publicOnly: true });
      const act = actions.find((a) => a.actionId === actionId);
      if (!act) {
        throw Object.assign(
          new Error(`Public action not found or not exposed: ${actionId}. Call discover({ appId: "${appId}" }) to list available public actions.`),
          {
            code: 'ACTION_NOT_PUBLIC',
            nextCall: { tool: 'discover', arguments: { appId } },
          },
        );
      }
      if (act.requiresSkills?.length) {
        deps.skillGate.assertRead(sessionKey(), act.requiresSkills, actionId, {
          readSkillToolName: 'read_skill',
          supportsDbGuide: false,
        });
      }
      const res = await deps.apps.callAction(actionId, input as JsonValue, { requirePublic: true });
      return res.output;
    },
  );

  return server;
}
