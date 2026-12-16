import {
  permissions as accounts,
  errors as accountsErrors,
} from '../../../applications/accounts/host/permissions.ts';
import {
  permissions as chat,
  errors as chatErrors,
} from '../../../applications/chat/host/permissions.ts';
import {
  permissions as collection,
  errors as collectionErrors,
} from '../../../applications/collection/host/permissions.ts';
import {
  permissions as models,
  errors as modelsErrors,
  embeddingOperations,
} from '../../../applications/models/host/permissions.ts';
import {
  permissions as repair,
  errors as repairErrors,
} from '../../../applications/repair/host/permissions.ts';
import { permissions as report } from '../../../applications/report/host/permissions.ts';
import {
  permissions as research,
  errors as researchErrors,
} from '../../../applications/research/host/permissions.ts';
import {
  permissions as topics,
  errors as topicsErrors,
} from '../../../applications/topics/host/permissions.ts';
import { permissions as translation } from '../../../applications/translation/host/permissions.ts';
import {
  permissions as workflows,
  errors as workflowsErrors,
} from '../../../applications/workflows/host/permissions.ts';
import type { ApplicationId } from '../native.ts';

// Authority for calls into existing trusted services. A release cannot grant
// itself an additional service, promote a read to a write, or impersonate a peer.
// Groups in this snapshot are used only for releases predating operations.
type Rule = { containers: string[]; fields: Record<string, number> };
type Limits = {
  sourceContextQueries?: string[];
  listQueries?: string[];
  projectable?: string[];
  paged?: string[];
  legacyShortcuts?: string[];
  prepare?: Record<string, Rule>;
  chatResults?: Record<string, string>;
};
const grants = {
  accounts,
  chat,
  collection,
  models,
  repair,
  report,
  research,
  topics,
  translation,
  workflows,
} satisfies Record<
  ApplicationId,
  { groups: Record<string, string[]>; limits: Limits }
>;
const capabilities = new Map<string, { id: ApplicationId; group: string }>();
for (const id of Object.keys(grants) as ApplicationId[])
  for (const [group, names] of Object.entries(grants[id].groups))
    for (const name of names) {
      if (capabilities.has(name))
        throw Error('DUPLICATE_APPLICATION_BINDING: ' + name);
      capabilities.set(name, { id, group });
    }
export function binding(name: string) {
  return capabilities.get(name);
}

const limits: Limits[] = Object.entries(grants).map(([owner, grant]) => {
  for (const [key, scope] of Object.entries(grant.limits)) {
    for (const name of key === 'prepare' || key === 'chatResults'
      ? Object.keys(scope)
      : (scope as string[])) {
      if (binding(name)?.id !== owner)
        throw Error('APPLICATION_SCOPE_OWNER_MISMATCH: ' + name);
    }
  }
  return grant.limits;
});
export const sourceContextQueries = new Set(
  limits.flatMap((l) => l.sourceContextQueries ?? []),
);
export const listQueries = new Set([
  ...sourceContextQueries,
  ...limits.flatMap((l) => l.listQueries ?? []),
]);
export const projectable = new Set([
  ...listQueries,
  ...limits.flatMap((l) => l.projectable ?? []),
]);
export const paged = new Set(limits.flatMap((l) => l.paged ?? []));
export const legacyShortcuts = new Set(
  limits.flatMap((l) => l.legacyShortcuts ?? []),
);
// A trusted result type describes the service response. Dynamic computations
// cannot claim the same type by returning lookalike fields.
const views = new Map(
  limits.flatMap((l) => Object.entries(l.chatResults ?? {})),
);
export function resultView(key: string) {
  return views.get(key);
}
const preparation = new Map(
  limits.flatMap((l) => Object.entries(l.prepare ?? {})),
);
export function preparationRule(name: string) {
  return preparation.get(name);
}
export function legacyOperationNames(id: ApplicationId) {
  return Object.values(grants[id].groups).flat();
}
export { embeddingOperations };

const recovery: Partial<
  Record<
    ApplicationId,
    Array<{ code: string; message: string; recoverable: boolean }>
  >
> = {
  research: researchErrors,
  models: modelsErrors,
  accounts: accountsErrors,
  collection: collectionErrors,
  topics: topicsErrors,
  workflows: workflowsErrors,
  repair: repairErrors,
  chat: chatErrors,
};
export function applicationErrors(enabled: (id: ApplicationId) => boolean) {
  return (Object.keys(recovery) as ApplicationId[]).flatMap((id) =>
    enabled(id) ? recovery[id]! : [],
  );
}
