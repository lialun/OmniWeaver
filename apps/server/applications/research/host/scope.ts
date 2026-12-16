import type { OmniToolRegistry } from '../../../src/ai/tools/index.ts';
// Upper bounds for evidence requests. Individual data grants and the
// selected source/task are checked separately when the read is dispatched.
export const researchReads = [
  'items_list',
  'table_rows_list',
  'platform_adapters_list',
  'platform_adapters_get',
  'research_channels_search',
] as const;
export function readScope(mode: 'find' | 'collect') {
  return researchReads.filter(
    (name) => mode === 'collect' || !name.startsWith('platform_adapters_'),
  );
}
export function availableReads(
  tools: OmniToolRegistry | undefined,
  mode: 'find' | 'collect',
) {
  const names = readScope(mode);
  const live = new Set(tools?.definitions(names).map((t) => t.name));
  return names.filter((name) => live.has(name));
}
export function permitsEvidence(plan: { readTools?: string[] }, name: string) {
  return (
    !plan.readTools ||
    !researchReads.some((read) => read === name) ||
    plan.readTools.includes(name)
  );
}
