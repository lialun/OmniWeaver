import {
  createCollectorCapabilities,
  createHttpBroker,
  MAX_MEDIA_ASSET_BYTES,
  type AssetStore,
  type createFileAssetStore,
  type HttpDependencies,
} from '@omniweaver/collector-sdk/host';
import type { Applications } from '../applications/catalog.ts';
import type { PolicyService } from '../policies/service.ts';
import { createReportService } from './service.ts';

type ReportHost = Pick<
  Parameters<typeof createReportService>[0],
  'db' | 'engine' | 'locks' | 'tokenBox' | 'execute'
> &
  Pick<HttpDependencies, 'privateNetworkAllowlist' | 'resolve'> & {
    applications: Pick<Applications, 'enabled' | 'automationFor' | 'list'>;
    policies: Pick<PolicyService, 'snapshot'>;
    proxyProvider: () => Promise<string | undefined>;
    reportPreviewAssets: AssetStore;
    assetStore: Pick<
      ReturnType<typeof createFileAssetStore>,
      'get' | 'save' | 'saveStream'
    >;
  };

export function createReportHost({
  applications,
  policies,
  proxyProvider,
  reportPreviewAssets,
  assetStore,
  privateNetworkAllowlist,
  resolve,
  db,
  engine,
  locks,
  tokenBox,
  execute,
}: ReportHost) {
  return createReportService({
    db,
    engine,
    locks,
    tokenBox,
    execute,
    enabled: () => applications.enabled('report'),
    dispatchEnabled: () => !!applications.automationFor('report'),
    retryDelay: async (facts, signal) => {
      if (
        !applications
          .list()
          .items.some((item) => item.policies.includes('report-retry'))
      )
        return undefined;
      const decide = await policies.snapshot('report-retry');
      return decide(facts, signal);
    },
    capabilities: async (preview) => {
      const proxy = await proxyProvider();
      const capabilities = createCollectorCapabilities({
        assets: preview
          ? reportPreviewAssets
          : {
              get: assetStore.get,
              save: (input) => assetStore.save({ ...input, reportOwned: true }),
              saveStream: (input) =>
                assetStore.saveStream({ ...input, reportOwned: true }),
            },
        request: createHttpBroker(
          { maxBinaryBytes: MAX_MEDIA_ASSET_BYTES, timeoutMs: 300_000 },
          { privateNetworkAllowlist, resolve, ...(proxy ? { proxy } : {}) },
        ),
      });
      return {
        'assets.download': capabilities['assets.download'],
        'assets.put': capabilities['assets.put'],
      };
    },
  });
}
