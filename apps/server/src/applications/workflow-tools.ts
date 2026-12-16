import type { ApplicationId } from './packages.ts';
import * as models from '../../applications/models/host/permissions.ts';
import * as collection from '../../applications/collection/host/permissions.ts';
import * as translation from '../../applications/translation/host/permissions.ts';
import { binding } from './bindings/grants.ts';
export const {
  translationInputTool,
  translationSaveTool,
  translationStatusTool,
  translationStatusesTool,
} = translation;

type Contract = { owner: ApplicationId; documentEvent?: boolean };
type Contribution = {
  workflowTools: Record<string, Contract>;
  legacyWorkflowTools: string[];
  validWorkflowSelection?: (names: string[]) => boolean;
};
const providers: Partial<Record<ApplicationId, Contribution>> = {
  models,
  collection,
  translation,
};
const available: Record<string, Contract> = Object.create(null);
for (const [id, provider] of Object.entries(providers)) {
  for (const [name, grant] of Object.entries(provider.workflowTools)) {
    if (grant.owner !== id || binding(name)?.id !== id || available[name])
      throw Error('WORKFLOW_TOOL_OWNER_MISMATCH: ' + name);
    available[name] = grant;
  }
}
export const workflowTools: Readonly<Record<string, Contract>> =
  Object.freeze(available);
export function releaseTools(id: ApplicationId, tools?: string[]) {
  return tools ?? providers[id]?.legacyWorkflowTools ?? [];
}
export function validWorkflowTools(id: ApplicationId, tools: string[]) {
  return (
    tools.every((name) => workflowTools[name]?.owner === id) &&
    new Set(tools).size === tools.length &&
    (providers[id]?.validWorkflowSelection?.(tools) ?? true)
  );
}
