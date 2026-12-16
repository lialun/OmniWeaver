import type { Applications } from '../applications/catalog.ts';
import type { AuthService } from '../auth/service.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import {
  createRepairService,
  type RepairService,
} from '../../applications/repair/host/lifecycle.ts';

type Options = Parameters<typeof createRepairService>[0];
type RepairHostInput = Pick<
  Options,
  | 'promptsRoot'
  | 'policies'
  | 'tools'
  | 'networkDiagnose'
  | 'engine'
  | 'locks'
  | 'conversations'
> & {
  applications: Pick<
    Applications,
    'enabled' | 'automationFor' | 'methodBodies'
  >;
  accountsEnabled: () => boolean;
  authService: () => Pick<AuthService, 'connection'>;
  repairStore: Options['store'];
  llmSettings: Options['settings'];
  settingsStore: SettingsStore;
  proxyUrl?: string;
  llmClient: Options['llm'];
};

export function createRepairHost(input: RepairHostInput): RepairService {
  const { applications, settingsStore } = input;
  return createRepairService({
    enabled: () => applications.enabled('repair'),
    automaticEnabled: () => !!applications.automationFor('repair'),
    methodBodies: applications.methodBodies,
    promptsRoot: input.promptsRoot,
    policies: input.policies,
    authReady: async (id) => {
      if (!input.accountsEnabled()) return false;
      const connection = await input.authService().connection(id);
      return connection?.verification === 'verified';
    },
    tools: input.tools,
    networkDiagnose: input.networkDiagnose,
    engine: input.engine,
    store: input.repairStore,
    settings: input.llmSettings,
    settingsStore,
    proxyProvider: async () =>
      (await settingsStore.get('proxy_url')) ?? input.proxyUrl,
    llm: input.llmClient,
    locks: input.locks,
    conversations: input.conversations,
    onError: () => console.error('Automatic source repair failed'),
  });
}

export type { RepairService };
import type { RepairProgress } from '../../applications/repair/host/agent.ts';
export type { RepairProgress };
