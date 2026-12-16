import { toolAvailable } from '../../applications/catalog.ts';
import {
  discoveryTools,
  dispatchName,
  dispatchDescription,
  dispatchSchema,
  dispatchTarget,
} from '../tools/dispatch.ts';
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
} from '@modelcontextprotocol/server';
import { CollectionError } from '@omniweaver/collector-engine';
import { readdirSync } from 'node:fs';
import { z } from 'zod';
import { operatorSkills, readOperatorSkill } from '../context.ts';
import { loadGuidance } from '../guidance.ts';
import {
  itemBodyResource,adapterPackageResource,codeResources,
  applicationReviewSummary,
  readTextResource,
  ownerResources,
  operatorDocs,
  toolResourceUris,
} from '../resources.ts';
import { textPrefix } from '@omniweaver/runtime';
import { readBinaryAsset } from '../assets.ts';
import { publicToolError } from '../tools/common.ts';
import { createPlatformTools, type PlatformServices } from '../tools/index.ts';
export type { OmniToolRegistry } from '../tools/index.ts';
export type McpServices = PlatformServices;

// Only shorten reads with a complete, independently retrievable resource.
// In particular, a body alone cannot replace item metadata, and writes must
// retain the exact committed identifiers, versions and operation receipts.
function compactRead(name: string, input: unknown, value: unknown) {
  if (name === itemBodyResource.name || name === 'task_mcp_tools') return value;
  const resources = toolResourceUris(name, input, value);
  if (!resources.length || !value || typeof value !== 'object') return value;
  const json = JSON.stringify(value);
  if (json.length <= 4096) return value;
  if (name === 'platform_applications_review') return applicationReviewSummary(value);
  const hint =
    'Preview only. Start at offset 0 with platform_resources_read. Follow nextOffset with the first version until null.';
  const meta = { truncated: true, resources, hint };
  if (
    name === 'skills_read' &&
    'content' in value &&
    typeof value.content === 'string'
  )
    return {
      ...value,
      ...meta,
      content:
        textPrefix(value.content, 2048) + '\n\n' + hint + ' ' + resources[0],
    };
  if (name === 'platform_tool_describe') {
    const {
      inputSchema: _input,
      outputSchema: _output,
      ...header
    } = value as Record<string, unknown>;
    return { ...header, ...meta };
  }
  return { ...meta, preview: textPrefix(json, 2048) };
}
export function createOmniMcpServer(
  options: PlatformServices,
  tools = createPlatformTools(options),
  trackResource: <T>(operation: () => Promise<T>) => Promise<T> = (operation) =>
    operation(),
  requestSignal?: AbortSignal,
  compact = false,
) {
  const server = new McpServer({ name: 'omniweaver', version: '0.1.0' });
  const operationSignal = (signal: AbortSignal) =>
    requestSignal ? AbortSignal.any([requestSignal, signal]) : signal;
  // Native resource callbacks bypass the tool registry. They need the same
  // completion ownership and safe errors before the SDK serializes them.
  async function readResource<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await trackResource(operation);
    } catch (error) {
      const value = publicToolError(error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, value.message, {
        code: value.code,
      });
    }
  }
  // Resources and task prompts mirror the operator Skills served by this MCP
  // endpoint. Roles are not a permission or context layer.
  const safeList = (root: string) => {
    try {
      return readdirSync(root);
    } catch {
      return [] as string[];
    }
  };
  const present = new Set(safeList(options.docsRoot));
  for (const id of operatorDocs) {
    if (!present.has(id + '.md')) continue;
    server.registerResource(
      `doc:${id}`,
      `omniweaver://docs/${id}`,
      { title: id, mimeType: 'text/markdown' },
      async (uri) =>
        readResource(async () => {
          const doc = (await tools.invoke('platform_docs_read', { id })) as {
            content: string;
          };
          return {
            contents: [
              { uri: uri.href, text: doc.content, mimeType: 'text/markdown' },
            ],
          };
        }),
    );
  }
  // Registration may outlive an application. Revalidate at read time too.
  const currentSkill = async (id: string) =>
    (
      await readTextResource(
        options,
        'omniweaver://skills/' + id + '/SKILL.md',
        tools,
      )
    ).content;
  server.registerResource(
    'asset',
    new ResourceTemplate('omniweaver://assets/{scope}/{id}', {
      list: undefined,
    }),
    {
      title: 'Platform asset',
      mimeType: 'application/octet-stream',
    },
    async (uri, variables) =>
      readResource(async () => {
        const scope = String(variables.scope ?? '');
        const id = String(variables.id ?? '');
        const found =
          scope === 'temporary'
            ? ((await readBinaryAsset(options.temporaryAssets, id)) ??
              (options.previewAssets
                ? await readBinaryAsset(options.previewAssets, id)
                : undefined))
            : scope === 'permanent'
              ? await readBinaryAsset(options.assets, id)
              : undefined;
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
      }),
  );
  server.registerResource(
    'external-mcp-tool',
    new ResourceTemplate('omniweaver://mcp-tools/{connectionId}/{name}', {
      list: undefined,
    }),
    {
      title: 'Configured external MCP tool schema',
      mimeType: 'application/json',
    },
    async (uri, _variables, ctx) =>
      readResource(async () => {
        const resource = await readTextResource(
          options,
          uri.href,
          undefined,
          operationSignal(ctx.mcpReq.signal),
        );
        return {
          contents: [
            {
              uri: uri.href,
              text: resource.content,
              mimeType: resource.mimeType,
            },
          ],
        };
      }),
  );

  server.registerResource(
    'instance-skill',
    new ResourceTemplate('omniweaver://skills/{id}/SKILL.md', {
      list: undefined,
    }),
    { title: 'Operator or instance skill', mimeType: 'text/markdown' },
    async (uri) =>
      readResource(async () => {
        const result = await readTextResource(options, uri.href, tools);
        return {
          contents: [
            { uri: uri.href, text: result.content, mimeType: result.mimeType },
          ],
        };
      }),
  );
  server.registerPrompt(
    'omniweaver:start',
    {
      title: 'Turn a request into a verified result',
      description:
        'Describe what you want in your own words. The agent checks available capabilities, performs the work and verifies the result.',
      argsSchema: z.object({ task: z.string().trim().min(1).max(8000) }),
    },
    async ({ task }) => {
      const context = (await tools.invoke('context_bootstrap', {})) as {
        base: string;
        language: { guidance: string };
        skills: { id: string; description: string }[];
      };
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                context.base,
                context.language.guidance,
                'Start with the desired outcome. Inspect current state with read tools. Use platform_tools_find for specific operations and platform_tool_describe for exact arguments. Read the relevant Skill before authoring. Avoid asking the owner to choose implementation details. Respect existing bindings and pending drafts. Report what was actually observed and any remaining verification. Keep credentials in protected forms.',
                ...context.skills.map(
                  (skill) => skill.id + ' — ' + skill.description,
                ),
                'When a result says truncated, use platform_resources_read from offset 0 with its resource URI, then follow nextOffset with the first version. Read all required instructions and parameter schemas before applying them.',
                'Owner request',
                task,
              ].join('\n\n'),
            },
          },
        ],
      };
    },
  );
  server.registerPrompt(
    'omniweaver:instance',
    {
      title: 'Apply an instance skill',
      description:
        'Read skills_list for instance-* skills. Load the current owner-defined method for a specific task.',
      argsSchema: z.object({
        id: z.string().regex(/^instance-[a-z0-9][a-z0-9-]{0,53}$/),
        task: z.string().min(1).max(4000),
      }),
    },
    async ({ id, task }) => {
      const file = (await tools.invoke('skills_read', { id })) as {
        content: string;
      };
      return {
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: file.content + '\n\n' + task },
          },
        ],
      };
    },
  );

  for (const [id, title, description, reference] of [
    [
      'connect-model',
      'Connect or repair a model',
      'Use an API document to connect a model, check its actual capabilities and preserve a recovery path. Enter secrets only in Settings.',
      'model-adapters',
    ],
    [
      'publish-service',
      'Build a reusable business action',
      'Turn an everyday request into a tested, editable workflow with a named Chat and MCP tool, authenticated HTTP operation and optional workbench form.',
      'business-services',
    ],
  ] as const)
    server.registerPrompt(
      'omniweaver:' + id,
      {
        title,
        description,
        argsSchema: z.object({ task: z.string().max(4000) }),
      },
      async ({ task }) => ({
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                readOperatorSkill(
                  options.skillsRoot,
                  'omniweaver-overview',
                  'references/' + reference + '.md',
                  await loadGuidance(
                    options.settings,
                    options.applications?.methodBodies,
                  ),
                ).content +
                '\n\n' +
                task,
            },
          },
        ],
      }),
    );

  // The SDK includes disabled URI templates in discovery. Remove withdrawn
  // entries and retain unchanged handles to avoid spurious list notifications.
  type Handle = { remove(): void };
  const mounted = new Map<string, { handle: Handle; release?: string }>();
  function syncCatalog() {
    const keep = new Set<string>();
    const mount = (key: string, attach: () => Handle, release?: string) => {
      keep.add(key);
      const prior = mounted.get(key);
      if (prior && prior.release === release) return;
      prior?.handle.remove();
      mounted.delete(key);
      mounted.set(key, { handle: attach(), release });
    };
    for (const entry of [
      ...[...ownerResources,...codeResources].map((item) => ({
        ...item,
        template: 'omniweaver://' + item.host + '/{id}/full',
      })),
      {
        host: 'application-operation',
        name: 'platform_operations_get',
        template: 'omniweaver://application-operations/{id}/{name}/full',
      },
      {
        host: 'application-update-module',
        name: 'platform_applications_review',
        template: 'omniweaver://application-updates/{id}/{review}/{key}',
      },
      adapterPackageResource,
      {
        host: 'application-workflows',
        name: 'services_package_preview',
        template: 'omniweaver://application-workflows/{id}/full',
      },
      {
        host:'withdrawn',
        name:'services_restore_preview',
        template:'omniweaver://withdrawn/{kind}/{id}',
      },
      {
        host: 'releases',
        name: 'services_releases_list',
        template: 'omniweaver://releases/{kind}/{id}/{digest}',
      },
      {
        host: 'service-packages',
        name: 'services_export',
        template: 'omniweaver://service-packages/{kind}/{id}/{release}',
      },
      {
        host: 'service-results',
        name: 'services_result',
        template: 'omniweaver://service-results/{name}/{taskId}/{requestId}',
      },
    ]) {
      if (!toolAvailable(options.applications, entry.name)) continue;
      mount('resource:' + entry.host, () =>
        server.registerResource(
          entry.host + '-full',
          new ResourceTemplate(entry.template, {
            list: undefined,
          }),
          { title: entry.name, mimeType: 'application/json' },
          async (uri, _variables, ctx) =>
            readResource(async () => {
              const resource = await readTextResource(
                options,
                uri.href,
                tools,
                operationSignal(ctx.mcpReq.signal),
              );
              return {
                contents: [
                  {
                    uri: uri.href,
                    mimeType: resource.mimeType,
                    text: resource.content,
                  },
                ],
              };
            }),
        ),
      );
    }
    if (toolAvailable(options.applications,itemBodyResource.name))
      mount('resource:item-body', () =>
        server.registerResource(
          'item-body',
          new ResourceTemplate(itemBodyResource.template, {
            list: undefined,
          }),
          {
            title: 'Collected item body',
            mimeType: 'text/plain; charset=utf-8',
          },
          async (uri) =>
            readResource(async () => {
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
            }),
        ),
      );

    for (const {host:kind} of codeResources.filter(resource=>toolAvailable(options.applications,resource.name)))
      mount('code:' + kind, () =>
        server.registerResource(
          `${kind}-code`,
          new ResourceTemplate(`omniweaver://${kind}/{id}/code`, {
            list: undefined,
          }),
          { title: `${kind} code`, mimeType: 'text/plain; charset=utf-8' },
          async (uri) =>
            readResource(async () => {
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
            }),
        ),
      );

    for (const skill of operatorSkills(
      options.skillsRoot,
      [],
      options.applications,
    )) {
      const id = skill.id;
      mount('skill:' + id, () =>
        server.registerResource(
          `skill:${id}`,
          `omniweaver://skills/${id}`,
          { title: id, mimeType: 'text/markdown' },
          async (uri) =>
            readResource(async () => {
              const content = await currentSkill(id);
              return {
                contents: [
                  { uri: uri.href, text: content, mimeType: 'text/markdown' },
                ],
              };
            }),
        ),
      );
      // Derived from the Skill catalog so a new operator Skill gets a prompt
      // automatically and a renamed one cannot leave a stale alias behind.
      const name = `omniweaver:${skill.id.replace(/^omniweaver-/, '')}`;
      mount('prompt:' + name, () =>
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
                  text: `${await currentSkill(skill.id)}\n\nTask:\n${task ?? 'Use the guidance and platform tools.'}`,
                },
              },
            ],
          }),
        ),
      );
    }

    const published = options.tasks?.publications?.() ?? [];
    const releases = new Map(
      published.map((service) => [service.name, service.release]),
    );

    for (const service of published) {
      if (!service.starter) continue;
      mount(
        'starter:' + service.name,
        () =>
          server.registerPrompt(
            'omniweaver:' + service.name,
            {
              title: service.title,
              description: service.description,
              argsSchema: z.object({
                task: z.string().trim().min(1).max(8000),
              }),
            },
            async ({ task }) => {
              if (
                !options.tasks
                  ?.publications()
                  .some(
                    (item) =>
                      item.name === service.name &&
                      item.release === service.release,
                  )
              )
                throw new ProtocolError(
                  ProtocolErrorCode.InvalidParams,
                  'Service changed. Refresh the service list.',
                );
              return {
                messages: [
                  {
                    role: 'user' as const,
                    content: {
                      type: 'text' as const,
                      text: [
                        'Use the named business service only within the requested scope. Verify its current release with services_list and inspect the input schema before invoking. Stop if the release changed. Reuse the same requestId for uncertain delivery and read services_result.',
                        'Service ' +
                          service.name +
                          ' at release ' +
                          service.release,
                        service.starter!,
                        'Owner request',
                        task,
                      ].join('\n\n'),
                    },
                  },
                ],
              };
            },
          ),
        service.release,
      );
    }
    const exposed = tools.entries();
    for (const entry of exposed) if(entry.release) releases.set(entry.name,entry.release);
    const discovery = new Set<string>(discoveryTools);
    const entries: typeof exposed = compact
      ? [
          ...exposed.filter((entry) => discovery.has(entry.name)),
          {
            effect: 'write',
            guidance: {
              reason:
                'Compact dispatcher preserving each selected operation and scope.',
            },
            name: dispatchName,
            title: 'Call a platform operation',
            description: dispatchDescription,
            inputSchema: dispatchSchema,
            outputSchema: z.object({}).passthrough(),
            annotations: {
              readOnlyHint: false,
              destructiveHint: true,
              openWorldHint: true,
              idempotentHint: false,
            },
          },
        ]
      : exposed;
    for (const {
      name,
      title,
      description,
      inputSchema,
      outputSchema,
      annotations,
    } of entries) {
      const definition = {
        title,
        description:
          compact &&
          [dispatchName, 'skills_read', 'platform_tool_describe'].includes(name)
            ? description +
              ' Large reads may return a preview and resources to page with platform_resources_read.'
            : description,
        inputSchema,
        outputSchema,
        annotations,
      };
      mount(
        'tool:' + name,
        () =>
          server.registerTool(name, definition, async (input, ctx) => {
            try {
              const target =
                name === dispatchName ? dispatchTarget(input) : { name, input };
              const result = await tools.call(target.name, target.input, {
                ...(ctx.http?.authInfo && {
                  authInfo: { clientId: ctx.http.authInfo.clientId },
                }),
                signal: operationSignal(ctx.mcpReq.signal),
              });
              const value =
                compact &&
                tools.entries().find((tool) => tool.name === target.name)
                  ?.effect === 'read'
                  ? compactRead(target.name, target.input, result.value)
                  : result.value;
              return {
                content: [
                  { type: 'text' as const, text: JSON.stringify(value) },
                  ...result.content.map(({ type, data, mimeType }) => ({
                    type,
                    data,
                    mimeType,
                  })),
                ],
                structuredContent: value as Record<string, unknown>,
              };
            } catch (error) {
              const value = publicToolError(error);
              return {
                isError: true,
                content: [
                  { type: 'text' as const, text: JSON.stringify(value) },
                ],
                structuredContent: value,
              };
            }
          }),
        releases.get(name),
      );
    }
    for (const [name, { handle }] of mounted) {
      if (keep.has(name)) continue;
      handle.remove();
      mounted.delete(name);
    }
  }
  syncCatalog();
  // HTTP builds one catalog per exchange. Only persistent transports need
  // subscriptions, and the same cleanup handles a peer disconnect and close().
  if (!requestSignal) {
    const offApps = options.applications?.onChange(syncCatalog);
    const offTasks = options.tasks?.onPublicationsChange?.(syncCatalog);
    const previous = server.server.onclose;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      offApps?.();
      offTasks?.();
    };
    server.server.onclose = () => {
      release();
      previous?.();
    };
    const close = server.close.bind(server);
    server.close = () => {
      release();
      return close();
    };
  }
  return Object.assign(server, { omniTools: tools });
}
