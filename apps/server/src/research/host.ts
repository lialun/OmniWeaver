import { CollectionError } from '@omniweaver/collector-engine';
import {
  createHttpBroker,
  type HttpDependencies,
} from '@omniweaver/collector-sdk/host';
import type { Applications } from '../applications/catalog.ts';
import { createResearchSearch } from '../../applications/research/host/search.ts';
import { createResearchService } from '../../applications/research/host/lifecycle.ts';

type ResearchHost = Pick<
  Parameters<typeof createResearchService>[0],
  | 'policies'
  | 'locks'
  | 'store'
  | 'sources'
  | 'tables'
  | 'llm'
  | 'settings'
  | 'tools'
  | 'cleanup'
  | 'skillsRoot'
  | 'promptsRoot'
> &
  Pick<HttpDependencies, 'privateNetworkAllowlist' | 'resolve'> & {
    applications: Pick<
      Applications,
      'enabled' | 'automationFor' | 'methodBodies'
    >;
    settingsStore: NonNullable<
      Parameters<typeof createResearchService>[0]['settingsStore']
    >;
    taskMcp: Parameters<typeof createResearchSearch>[0]['mcp'];
    proxyProvider: () => Promise<string | undefined>;
  };

export function createResearchHost({
  applications,
  settingsStore,
  taskMcp,
  proxyProvider,
  privateNetworkAllowlist,
  resolve,
  ...service
}: ResearchHost) {
  return createResearchService({
    ...service,
    settingsStore,
    enabled: () => applications.enabled('research'),
    scheduleEnabled: () => !!applications.automationFor('research'),
    methodBodies: applications.methodBodies,
    search: createResearchSearch({ settings: settingsStore, mcp: taskMcp }),
    publicRequest: async (url, options, signal, useProxy = false) => {
      const proxy = useProxy ? await proxyProvider() : undefined;
      if (useProxy && !proxy) throw new CollectionError('PROXY_NOT_CONFIGURED');
      return createHttpBroker(
        { maxRedirects: 3, maxTextBytes: 2 * 1024 * 1024, timeoutMs: 30_000 },
        { privateNetworkAllowlist, resolve, ...(proxy ? { proxy } : {}) },
      )(url, options, signal);
    },
  });
}

import type { ResearchService } from '../../applications/research/host/lifecycle.ts';
import type { Exploration } from '../../applications/research/host/exploration.ts';
export type { ResearchService, Exploration };
