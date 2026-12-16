import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { TaskDefinition } from './contracts.ts';

const ids = z.record(z.uuid().toLowerCase(), z.uuid().toLowerCase());
export const resourceBindings = z
  .strictObject({
    sources: ids
      .optional()
      .describe(
        'Original source UUID to local UUID in subscription, priority or browserSourceIds. Use local IDs in the actual grants and filters.',
      ),
    http: ids
      .optional()
      .describe(
        'Original HTTP connection UUID to local UUID. The node must still grant the local ID in httpAuthConnectionIds.',
      ),
  })
  .describe(
    'Optional call ID translation for imported applications. No credentials or additional permissions. Use distinct local destinations within each category.',
  );

function references(d: TaskDefinition) {
  return {
    sources: [
      d.onCollection?.sourceIds,
      d.onCollection?.prioritySourceIds,
      d.onSourceFailure?.sourceIds,
      ...d.nodes.map((n) => n.browserSourceIds),
    ],
    http: d.nodes.map((n) => n.httpAuthConnectionIds),
  };
}

// Ambiguous chains can reinterpret local event IDs or make export lossy.
export function validateResourceBindings(d: TaskDefinition) {
  if (!d.resourceBindings) return;
  const groups = references(d);
  for (const kind of ['sources', 'http'] as const) {
    const targets = new Set(groups[kind].flat());
    const used = new Set<string>();
    for (const [from, to] of Object.entries(d.resourceBindings[kind] ?? {})) {
      if (targets.has(from) || !targets.has(to) || used.has(to))
        throw new CollectionError(
          'TASK_RESOURCE_DENIED',
          '请核对资源绑定。目标必须已声明，调用编号与本机编号不能重复或串联。',
        );
      used.add(to);
    }
  }
}

// Only operate on a copy prepared for export. Never search/replace code or user data.
export function restoreResourceIds(d: TaskDefinition) {
  if (!d.resourceBindings) return;
  const groups = references(d);
  for (const kind of ['sources', 'http'] as const) {
    const reverse = new Map(
      Object.entries(d.resourceBindings[kind] ?? {}).map(([from, to]) => [
        to,
        from,
      ]),
    );
    for (const refs of groups[kind]) {
      if (!refs) continue;
      for (let i = 0; i < refs.length; i++)
        refs[i] = reverse.get(refs[i]) ?? refs[i];
    }
  }
  delete d.resourceBindings;
}
