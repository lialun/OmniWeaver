import { CollectionError } from '@omniweaver/collector-engine';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
import type { Decision } from '../../../src/policies/contracts/collection-catalog.ts';
import { catalogIndex, catalogInput } from '../../../src/policies/bindings.ts';

type Source = Awaited<
  ReturnType<PlatformServices['sources']['catalog']>
>[number];

// Pre-1.7 installations predate the decision slot and keep their exact semantics.
const legacy: Decision = {
  failing: catalogInput.states.map(
    (s) => s.status === 'failed' || s.status === 'interrupted',
  ),
  searchFields: ['name', 'url'],
  order: 'stored',
};

// Only the finite decision table is retained. No queries, names, addresses,
// credentials or actual source objects enter the guest or this cache.
const plans = new WeakMap<
  NonNullable<PlatformServices['policies']>,
  {
    version: string | null;
    revision: string | null;
    plan: Decision;
  }
>();
async function decision(
  { applications, policies }: PlatformServices,
  signal?: AbortSignal,
) {
  const key = 'collection-catalog';
  const app = applications
    ?.list()
    .items.find((item) => item.id === 'collection');
  if (!app?.policies.includes(key)) return legacy;
  if (!policies) throw new CollectionError('POLICY_UNAVAILABLE');
  const rule = await policies.snapshot(key);
  const previous = plans.get(policies);
  if (
    previous &&
    previous.version === app.installedVersion &&
    previous.revision === rule.revision
  )
    return previous.plan;
  const plan = await rule(catalogInput, signal);
  plans.set(policies, {
    version: app.installedVersion,
    revision: rule.revision,
    plan,
  });
  return plan;
}

export async function querySources(
  options: PlatformServices,
  rows: Source[],
  input: { query?: string; enabled?: boolean },
  signal?: AbortSignal,
) {
  const rule = await decision(options, signal);
  const query = input.query?.toLowerCase();
  const items = rows.filter((row) => {
    if (input.enabled !== undefined && row.enabled !== input.enabled)
      return false;
    return (
      !query ||
      rule.searchFields
        .map((key) => row[key] ?? '')
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  });
  if (rule.order === 'name') items.sort((a, b) => a.name.localeCompare(b.name));
  if (rule.order === 'failures')
    items.sort((a, b) => b.consecutiveFailures - a.consecutiveFailures);
  const typeCounts: Record<string, number> = {};
  let failing = 0,
    enabled = 0,
    running = 0,
    repairing = 0;
  for (const row of items) {
    typeCounts[row.type] = (typeCounts[row.type] ?? 0) + 1;
    if (row.enabled) enabled++;
    if (row.running) running++;
    if (row.repairing) repairing++;
    const index = catalogIndex({
      status: row.lastRun?.status ?? 'never',
      enabled: !!row.enabled,
      persistentFailure: !!row.persistentFailure,
      repairing: !!row.repairing,
      running: !!row.running,
    });
    if (rule.failing[index]) failing++;
  }
  return {
    items,
    counts: { total: items.length, typeCounts, failing, enabled },
    running,
    repairing,
  };
}
