import type { ToolContext } from '../tools/index.ts';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { CollectionError } from '@omniweaver/collector-engine';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { operatorSkills, readOperatorSkill } from '../context.ts';
import { readTextResource } from '../resources.ts';
import { publicToolError } from '../tools/common.ts';
import { createPlatformTools, type PlatformServices } from '../tools/index.ts';
export type { OmniToolRegistry } from '../tools/index.ts';
export type McpServices = PlatformServices;
export function createOmniMcpServer(
  options: PlatformServices,
  tools = createPlatformTools(options),
) {
  const server = new McpServer({ name: 'omniweaver', version: '0.1.0' });
  // Resources and task prompts mirror the operator Skills served by this MCP
  // endpoint. Roles are not a permission or context layer.
  const safeList = (root: string) => {
    try {
      return readdirSync(root);
    } catch {
      return [] as string[];
    }
  };
  for (const name of [
    'capability-spec.md',
    'development.md',
    'dynamic-auth-spec.md',
    'research-discovery.md',
    'tasks.md',
    'workflow-capabilities.md',
  ].filter((name) => safeList(options.docsRoot).includes(name))) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -3);
    server.registerResource(
      `doc:${id}`,
      `omniweaver://docs/${id}`,
      { title: id, mimeType: 'text/markdown' },
      async (uri) => {
        const doc = (await tools.invoke('platform_docs_read', { id })) as {
          content: string;
        };
        return {
          contents: [
            { uri: uri.href, text: doc.content, mimeType: 'text/markdown' },
          ],
        };
      },
    );
  }
  for (const id of safeList(options.skillsRoot)) {
    if (!existsSync(join(options.skillsRoot, id, 'SKILL.md'))) continue;
    server.registerResource(
      `skill:${id}`,
      `omniweaver://skills/${id}`,
      { title: id, mimeType: 'text/markdown' },
      async (uri) => {
        const content = readOperatorSkill(options.skillsRoot, id).content;
        return {
          contents: [
            { uri: uri.href, text: content, mimeType: 'text/markdown' },
          ],
        };
      },
    );
  }
  server.registerResource(
    'asset',
    new ResourceTemplate('omniweaver://assets/{scope}/{id}', {
      list: undefined,
    }),
    {
      title: 'Platform asset',
      mimeType: 'application/octet-stream',
    },
    async (uri, variables) => {
      const scope = String(variables.scope ?? '');
      const id = String(variables.id ?? '');
      const found =
        scope === 'temporary'
          ? await options.temporaryAssets.get(id) ?? await options.previewAssets?.get(id)
          : await options.assets.get(id);
      if (!found) throw new CollectionError('ASSET_NOT_FOUND');
      return {
        contents: [
          {
            uri: uri.href,
            blob: found.body.toString('base64'),
            mimeType: found.asset.contentType,
          },
        ],
      };
    },
  );
  server.registerResource(
    'item-body',
    new ResourceTemplate('omniweaver://items/{id}/body', { list: undefined }),
    { title: 'Collected item body', mimeType: 'text/plain; charset=utf-8' },
    async (uri, variables) => {
      const resource = await readTextResource(options, uri.href);
      return {
        contents: [
          {
            uri: uri.href,
            text: resource.content,
            mimeType: resource.mimeType,
          },
        ],
      };
    },
  );

  for (const kind of ['sources', 'adapters', 'auth-drivers'])
    server.registerResource(`${kind}-code`, new ResourceTemplate(`omniweaver://${kind}/{id}/code`, { list: undefined }),
      { title: `${kind} code`, mimeType: 'text/plain; charset=utf-8' }, async uri => {
        const resource = await readTextResource(options, uri.href);
        return { contents: [{ uri: uri.href, text: resource.content, mimeType: resource.mimeType }] };
      });

  for (const skill of operatorSkills(options.skillsRoot)) {
    // Derived from the Skill catalog so a new operator Skill gets a prompt
    // automatically and a renamed one cannot leave a stale alias behind.
    const name = `omniweaver:${skill.id.replace(/^omniweaver-/, '')}`;
    server.registerPrompt(
      name,
      {
        title: skill.id,
        description: `Load the ${skill.id} operator guidance`,
        argsSchema: z.object({ task: z.string().max(4000).optional() }),
      },
      async ({ task }) => ({
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${skill.content}\n\nTask:\n${task ?? 'Use the guidance and platform tools.'}`,
            },
          },
        ],
      }),
    );
  }

  for (const {
    name,
    title,
    description,
    inputSchema,
    outputSchema,
    annotations,
  } of tools.entries()) {
    const definition = {
      title,
      description,
      inputSchema,
      outputSchema,
      annotations,
    };
    server.registerTool(
      name,
      definition,
      async (input: unknown, ctx: unknown) => {
        try {
          const result = await tools.call(name, input, ctx as ToolContext);
          return {
            content: [
              { type: 'text' as const, text: JSON.stringify(result.value) },
              ...result.content.map(({ type, data, mimeType }) => ({ type, data, mimeType })),
            ],
            structuredContent: result.value as Record<string, unknown>,
          };
        } catch (error) {
          const value = publicToolError(error);
          return {
            isError: true,
            content: [{ type: 'text' as const, text: JSON.stringify(value) }],
            structuredContent: value,
          };
        }
      },
    );
  }
  return Object.assign(server, { omniTools: tools });
}
