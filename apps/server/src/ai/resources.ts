import { researchResource } from '../../applications/research/host/resources.ts';
import { reportResource } from '../../applications/report/host/resources.ts';
import { topicsResource } from '../../applications/topics/host/resources.ts';
import type { ApplicationUpdates } from '../applications/updates.ts';
import { releaseFile } from '../applications/dynamic-releases.ts';
import {
  guidanceAvailable,
  guardCatalogRead,
  skillAvailable,
  toolAvailable,
} from '../applications/catalog.ts';
import {
  loadGuidance,
  instanceFile,
  createGuidanceService,
} from './guidance.ts';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  CollectionError,
  collectorContract,
} from '@omniweaver/collector-engine';
import { authDeclarations } from '@omniweaver/collector-sdk/auth/host';
import { readOperatorSkill } from './context.ts';
import type { OmniToolRegistry, PlatformServices } from './tools/index.ts';
import { mcpToolResourceUri } from '../tasks/mcp.ts';

export const operatorDocs: readonly string[] = [
  'applications',
  'marketplace',
  'business-services',
  'capability-spec',
  'development',
  'dynamic-auth-spec',
  'mcp',
  'research-discovery',
  'tasks',
  'workflow-capabilities',
];

// Read-only owner operations with one exact identity. Never dispatch an
// arbitrary tool name, write operation or credential read from a resource.
import {
  sources,
  adapters,
  itemBodyResource,
  adapterPackageResource,
} from '../../applications/collection/host/resources.ts';
import { drivers } from '../../applications/accounts/host/resources.ts';
import { modelAdapters } from '../../applications/models/host/resources.ts';
export { itemBodyResource, adapterPackageResource };
export const codeResources = [sources, adapters, modelAdapters, drivers];
export const ownerResources = [
  { host: 'marketplace', name: 'marketplace_get', field: 'name' },
  {
    host: 'workflow-drafts',
    name: 'services_package_preview',
    field: 'package',
  },
  { host: 'bundle-drafts', name: 'services_bundle_preview', field: 'package' },
  {
    host: 'application-operations',
    name: 'platform_operations_get',
    field: 'id',
  },
  {
    host: 'application-updates',
    name: 'platform_applications_review',
    field: 'id',
  },
  { host: 'methods', name: 'settings_method_read', field: 'id' },
  { host: 'prompts', name: 'settings_prompt_read', field: 'id' },
  { host: 'services', name: 'services_list', field: 'name' },
  { host: 'policies', name: 'settings_policy_get', field: 'id' },
  { host: 'tasks', name: 'tasks_get', field: 'taskId' },
  { host: 'task-runs', name: 'task_runs_get', field: 'runId' },
  topicsResource,
  reportResource,
  researchResource,
] as const;

type ApplicationReview = Awaited<ReturnType<ApplicationUpdates['inspect']>>;

// Bound the index by the host's finite module slots. Never copy source text,
// owner guidance or candidate-controlled display strings into this summary.
export function applicationReviewSummary(value: unknown) {
  const plan = value as ApplicationReview;
  const base = 'omniweaver://application-updates/' + plan.id;
  const index = (
    entry:
      | ApplicationReview['changes'][number]
      | ApplicationReview['prompts'][number],
  ) => ({
    key: entry.key,
    customized: entry.customized,
    changed: entry.original !== entry.incoming,
    removed: entry.incoming === null,
  });
  const version = ({
    version,
    automation,
    workflow,
  }: ApplicationReview['original']) => ({
    version,
    automation,
    ...(workflow
      ? { workflow: { name: workflow.name, version: workflow.version } }
      : {}),
  });
  return {
    truncated: true,
    id: plan.id,
    available: plan.available,
    revision: plan.revision,
    review: plan.review,
    original: version(plan.original),
    incoming: version(plan.incoming),
    customizedOperations: plan.customizedOperations?.map(
      ({ key, conflict }) => ({ key, conflict }),
    ),
    operationChanges: plan.operationChanges,
    workflowChanges: plan.workflowChanges,
    changes: plan.changes.map(index),
    prompts: plan.prompts.map(index),
    added: plan.added.map(({ key }) => ({ key })),
    addedPolicies: plan.addedPolicies.map(({ key }) => ({ key })),
    moduleUriTemplate: base + '/' + plan.review + '/{key}',
    resources: [base + '/full'],
    hint: 'Replace {key} with the exact module key to read original, current and incoming text. Use platform_resources_read from offset 0 with the first version until nextOffset is null. Review all customized, changed, added and removed entries. Restart review on conflict.',
  };
}

export async function readSkill(
  options: PlatformServices,
  id: string,
  path: string,
) {
  if (!skillAvailable(options.applications, id, path))
    throw new CollectionError('SKILL_UNAVAILABLE');
  if (id.startsWith('instance-'))
    return instanceFile(await loadGuidance(options.settings), id, path);
  const verify = guardCatalogRead(options.applications);
  const entries = await loadGuidance(
    options.settings,
    options.applications?.methodBodies,
  );
  verify();
  return readOperatorSkill(options.skillsRoot, id, path, entries);
}

/** Platform-owned resources only: never resolve arbitrary URLs or host paths. */
export async function readTextResource(
  options: PlatformServices,
  uri: string,
  registry?: OmniToolRegistry,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new CollectionError('INVALID_ARGUMENT', '无效的平台资源地址');
  }
  if (
    url.protocol !== 'omniweaver:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new CollectionError('INVALID_ARGUMENT', '只支持平台资源地址');
  let parts: string[];
  try {
    parts = url.pathname
      .slice(1)
      .split('/')
      .map((part) => decodeURIComponent(part));
  } catch {
    throw new CollectionError('INVALID_ARGUMENT');
  }
  if (
    parts.some(
      (part) => !part || part === '..' || part === '.' || /[\\/]/.test(part),
    )
  )
    throw new CollectionError('INVALID_ARGUMENT');
  const owner = ownerResources.find((entry) => entry.host === url.hostname);
  const resource = codeResources.find((r) => r.host === url.hostname);
  if (resource && !toolAvailable(options.applications, resource.name))
    throw new CollectionError('TOOL_NOT_FOUND');
  if (
    url.hostname === 'items' &&
    !toolAvailable(options.applications, itemBodyResource.name)
  )
    throw new CollectionError('TOOL_NOT_FOUND');
  if (owner && !toolAvailable(options.applications, owner.name))
    throw new CollectionError('TOOL_NOT_FOUND');
  if (
    url.hostname === 'contracts' &&
    ((parts[0] === 'auth' &&
      options.applications?.enabled('accounts') === false) ||
      (parts[0] === 'collector' &&
        options.applications?.enabled('collection') === false))
  )
    throw new CollectionError('TOOL_NOT_FOUND');
  const verify =
    resource || url.hostname === 'items'
      ? guardCatalogRead(options.applications)
      : undefined;
  let content: string | undefined;
  let mimeType = 'text/plain; charset=utf-8';
  if (
    registry &&
    url.hostname === 'context' &&
    parts.length === 1 &&
    parts[0] === 'bootstrap'
  ) {
    content = JSON.stringify(
      await registry.invoke('context_bootstrap', {}, { signal }),
    );
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'adapters' &&
    parts.length === 2 &&
    parts[1] === 'package'
  ) {
    content = JSON.stringify(
      await registry.invoke(
        adapters.name,
        { key: parts[0], portable: true },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'application-workflows' &&
    parts.length === 2 &&
    parts[1] === 'full'
  ) {
    content = JSON.stringify(
      await registry.invoke(
        'services_package_preview',
        { package: { application: parts[0] } },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (registry && url.hostname === 'withdrawn' && parts.length === 2) {
    content = JSON.stringify(
      await registry.invoke(
        'services_restore_preview',
        { kind: parts[0], id: parts[1] },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (url.hostname === 'releases' && parts.length === 3) {
    if (!options.tasks) throw new CollectionError('TASK_UNAVAILABLE');
    const [kind, id, digest] = parts;
    const ref = releaseFile.safeParse({ kind, id, digest });
    if (!ref.success) throw new CollectionError('INVALID_ARGUMENT');
    content = JSON.stringify(await options.tasks.readRelease(ref.data));
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'service-packages' &&
    parts.length === 3
  ) {
    const [kind, id, release] = parts;
    content = JSON.stringify(
      await registry.invoke(
        'services_export',
        { kind, id, release },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'service-results' &&
    parts.length === 3
  ) {
    const [name, taskId, requestId] = parts;
    content = JSON.stringify(
      await registry.invoke(
        'services_result',
        { name, taskId, requestId },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'application-operations' &&
    parts.length === 3 &&
    parts[2] === 'full'
  ) {
    content = JSON.stringify(
      await registry.invoke(
        'platform_operations_get',
        { id: parts[0], name: parts[1] },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'application-updates' &&
    parts.length === 3
  ) {
    const [id, review, key] = parts;
    if (!/^[a-f0-9]{64}$/.test(review))
      throw new CollectionError('INVALID_ARGUMENT');
    const plan = (await registry.invoke(
      'platform_applications_review',
      { id },
      { signal },
    )) as ApplicationReview;
    // Bind every range to the whole reviewed package, including other modules.
    if (plan.review !== review)
      throw new CollectionError('APPLICATION_CONFLICT');
    const entry = [
      ...plan.changes,
      ...plan.prompts,
      ...plan.added,
      ...plan.addedPolicies,
      ...(plan.customizedOperations ?? []),
    ].find((item) => item.key === key);
    if (!entry) throw new CollectionError('RESOURCE_NOT_FOUND');
    content = JSON.stringify({ id, review, ...entry });
    mimeType = 'application/json';
  } else if (registry && owner && parts.length === 2 && parts[1] === 'full') {
    content = JSON.stringify(
      await registry.invoke(
        owner.name,
        {
          [owner.field]: [
            'services',
            'application-updates',
            'application-operations',
            'marketplace',
            'policies',
            'prompts',
            'methods',
          ].includes(owner.host)
            ? parts[0]
            : z.uuid().toLowerCase().parse(parts[0]),
        },
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'contracts' &&
    parts.length === 1 &&
    ['tasks', 'tables'].includes(parts[0]!)
  ) {
    content = JSON.stringify(
      await registry.invoke(
        parts[0] === 'tasks' ? 'tasks_contract' : 'tables_contract',
        {},
        { signal },
      ),
    );
    mimeType = 'application/json';
  } else if (url.hostname === 'mcp-tools' && parts.length === 2) {
    const name = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    if (
      !/^[A-Za-z0-9_-]+$/.test(parts[1]!) ||
      Buffer.from(name).toString('base64url') !== parts[1]
    )
      throw new CollectionError('INVALID_ARGUMENT');
    if (!options.taskMcp) throw new CollectionError('TASK_MCP_UNAVAILABLE');
    const result = await options.taskMcp.tools(
      z.uuid().toLowerCase().parse(parts[0]),
      signal,
      name,
    );
    if (!result.items.length)
      throw new CollectionError(
        result.truncated ? 'TASK_MCP_FAILED' : 'RESOURCE_NOT_FOUND',
      );
    content = JSON.stringify(result.items[0]);
    mimeType = 'application/json';
  } else if (
    registry &&
    url.hostname === 'tool-schemas' &&
    parts.length === 1
  ) {
    content = JSON.stringify(
      await registry.invoke('platform_tool_describe', { name: parts[0] }),
      null,
      2,
    );
  } else if (
    registry &&
    url.hostname === 'contracts' &&
    parts[0] === 'full' &&
    parts.length === 1
  ) {
    content = JSON.stringify(
      await registry.invoke('platform_contract', {}),
      null,
      2,
    );
  } else if (
    registry &&
    resource &&
    parts.length === 2 &&
    parts[1] === 'full'
  ) {
    content = JSON.stringify(
      await registry.invoke(resource.name, resource.input(parts[0]), {
        signal,
      }),
      null,
      2,
    );
    mimeType = 'application/json';
  } else if (
    url.hostname === 'contracts' &&
    parts.length === 1 &&
    ['collector', 'auth'].includes(parts[0]!)
  ) {
    content =
      parts[0] === 'collector'
        ? JSON.stringify(collectorContract(), null, 2)
        : authDeclarations;
  } else if (
    url.hostname === 'items' &&
    parts.length === 2 &&
    parts[1] === 'body'
  ) {
    const item = await options.sources.getItem(parts[0]!);
    if (!item) throw new CollectionError('ITEM_NOT_FOUND');
    content = item.contentHtml ?? item.content ?? '';
    if (item.contentHtml) mimeType = 'text/html; charset=utf-8';
  } else if (resource && parts.length === 2 && parts[1] === 'code') {
    content = await resource.code(options, parts[0]);
  } else if (
    url.hostname === 'guidance' &&
    parts.length === 2 &&
    parts[1] === 'full'
  ) {
    content = JSON.stringify(
      await createGuidanceService(options.settings, (id) =>
        guidanceAvailable(options.applications, id),
      ).get(parts[0]),
    );
    mimeType = 'application/json';
  } else if (url.hostname === 'skills' && parts.length >= 2) {
    content = (await readSkill(options, parts[0]!, parts.slice(1).join('/')))
      .content;
    mimeType = 'text/markdown; charset=utf-8';
  } else if (
    url.hostname === 'docs' &&
    parts.length === 1 &&
    /^[a-z0-9-]+$/.test(parts[0]!)
  ) {
    try {
      content = await readFile(
        join(options.docsRoot, parts[0] + '.md'),
        'utf8',
      );
    } catch {
      throw new CollectionError('RESOURCE_NOT_FOUND');
    }
    mimeType = 'text/markdown; charset=utf-8';
  } else
    throw new CollectionError('RESOURCE_NOT_FOUND', '不支持的平台资源地址');
  verify?.();
  if (content === undefined) throw new CollectionError('RESOURCE_NOT_FOUND');
  return {
    uri,
    mimeType,
    content,
    version: createHash('sha256').update(content).digest('hex'),
  };
}

export function toolResourceUris(
  name: string,
  input: unknown,
  output?: unknown,
): string[] {
  const args =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const encode = (key: string) =>
    typeof args[key] === 'string' ? encodeURIComponent(args[key]) : '';
  const owner = ownerResources.find((entry) => entry.name === name);
  if (
    (name.startsWith('biz_') ||
      name === 'services_call' ||
      name === 'services_result') &&
    output &&
    typeof output === 'object'
  ) {
    const row = output as Record<string, unknown>;
    if (
      typeof row.name === 'string' &&
      typeof row.taskId === 'string' &&
      typeof row.requestId === 'string'
    )
      return [
        'omniweaver://service-results/' +
          [row.name, row.taskId, row.requestId]
            .map(encodeURIComponent)
            .join('/'),
      ];
  }
  if (name === 'platform_operations_get' && encode('name'))
    return [
      'omniweaver://application-operations/' +
        encode('id') +
        '/' +
        encode('name') +
        '/full',
    ];
  if (name === 'services_restore_preview')
    return [
      'omniweaver://withdrawn/' + [encode('kind'), encode('id')].join('/'),
    ];
  if (name === 'services_export')
    return [
      'omniweaver://service-packages/' +
        [encode('kind'), encode('id'), encode('release')].join('/'),
    ];
  if (name === 'context_bootstrap') return ['omniweaver://context/bootstrap'];
  if (owner?.field === 'package' && (args.merged || args.mergedTables))
    return [];
  if (
    name === 'services_package_preview' &&
    args.package &&
    typeof args.package === 'object' &&
    'application' in args.package &&
    typeof args.package.application === 'string'
  )
    return [
      'omniweaver://application-workflows/' +
        encodeURIComponent(args.package.application) +
        '/full',
    ];
  if (owner && encode(owner.field))
    return [`omniweaver://${owner.host}/${encode(owner.field)}/full`];
  if (name === 'tasks_contract' || name === 'tables_contract')
    return ['omniweaver://contracts/' + name.split('_')[0]];
  if (
    name === 'task_mcp_tools' &&
    typeof args.connectionId === 'string' &&
    typeof args.toolName === 'string'
  )
    return [mcpToolResourceUri(args.connectionId, args.toolName)];
  if (
    name === sources.create &&
    output &&
    typeof output === 'object' &&
    'id' in output &&
    typeof output.id === 'string'
  )
    return [
      `omniweaver://sources/${encodeURIComponent(output.id)}/full`,
      `omniweaver://sources/${encodeURIComponent(output.id)}/code`,
    ];
  if (name === sources.update && encode('id'))
    return [
      `omniweaver://sources/${encode('id')}/full`,
      `omniweaver://sources/${encode('id')}/code`,
    ];
  if (name === 'settings_guidance_get' && encode('id'))
    return [`omniweaver://guidance/${encode('id')}/full`];
  if (name === 'platform_tool_describe' && encode('name'))
    return [`omniweaver://tool-schemas/${encode('name')}`];
  if (name === 'platform_contract')
    return [
      'omniweaver://contracts/full',
      'omniweaver://contracts/collector',
      'omniweaver://contracts/auth',
    ];
  if (name === adapters.name && args.portable && encode(adapters.field))
    return [`omniweaver://adapters/${encode(adapters.field)}/package`];
  const resource = codeResources.find((r) => r.name === name);
  if (resource && encode(resource.field)) {
    const base = 'omniweaver://' + resource.host + '/' + encode(resource.field);
    return resource === modelAdapters
      ? [base + '/full']
      : [base + '/code', base + '/full'];
  }
  if (name === itemBodyResource.name && encode('id'))
    return [`omniweaver://items/${encode('id')}/body`];
  if (name === 'skills_read' && encode('id'))
    return [
      `omniweaver://skills/${encode('id')}/${String(args.path ?? 'SKILL.md')
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`,
    ];
  if (name === 'platform_docs_read' && encode('id'))
    return [`omniweaver://docs/${encode('id')}`];
  return [];
}
