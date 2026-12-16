import type { OmniToolRegistry } from '../../../src/ai/tools/index.ts';
/** Research tools an automatic or manual repair may call while diagnosing. */
export const REPAIR_RESEARCH_TOOLS = [
  'platform_contract',
  'network_diagnose',
  'research_open_page',
  'sources_preview',
  'sources_get',
  'runs_list',
  'items_list',
  'skills_read',
  'browser_session_open',
  'browser_session_close',
  'browser_navigate',
  'browser_snapshot',
  'browser_find',
  'browser_network_requests',
  'browser_network_request',
  'browser_evaluate',
] as const;

export function repairAccess(tools: OmniToolRegistry | undefined) {
  const live = new Set(
    tools?.definitions(REPAIR_RESEARCH_TOOLS).map((t) => t.name),
  );
  return REPAIR_RESEARCH_TOOLS.filter(
    (name) => name !== 'sources_get' && live.has(name),
  );
}

export const repairExampleTools = [
  'platform_contract',
  'skills_read',
  'sources_preview',
];
