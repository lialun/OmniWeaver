import { fixturePolicy } from './helpers.ts';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createPolicies } from '../src/policies/service.ts';
import { createRepairService as create } from '../applications/repair/host/lifecycle.ts';
type Options = Parameters<typeof create>[0];

// Even an isolated repair fixture runs the bundled implementation through
// the guest contract. Tests never import a dynamic module as trusted code.
export function createRepairService(
  options: Omit<Options, 'policies'> & Partial<Pick<Options, 'policies'>>,
) {
  const policies =
    options.policies ??
    createPolicies(
      options.settingsStore ?? {
        get: async () => undefined,
        set: async () => {
          throw Error('Unexpected policy write');
        },
      },
      fixtureExecute,
      fixturePolicy,
    );
  return create({ ...options, policies });
}
