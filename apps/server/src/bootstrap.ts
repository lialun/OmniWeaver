import {storageReadiness} from './applications/native.ts';
import {collectionRetry, installCollection} from './source/installation.ts';
import {installRepair} from './repair/installation.ts';
import {installResearch} from './research/installation.ts';
import {installReport} from './report/installation.ts';
import {createApplicationUpdates} from './applications/updates.ts';
import { installedPolicy, installedPrompt } from './applications/packages.ts';
import { applicationLifecycle } from './applications/lifecycle.ts';
import { openApplications, toolAvailable } from './applications/catalog.ts';
import proxyResolvers from './proxy-resolvers.json' with { type: 'json' };
import {createMarketplace} from './marketplace/service.ts';
import {createPolicies} from './policies/service.ts';
import {hostPlan,scheduledAllowance,collectionAllowance} from './execution-capacity.ts';
import {executionMemory} from '@omniweaver/runtime';
import { createAiUsageService } from './ai/usage.ts';
import { createLocalEmbedding } from './ai/llm/local-embedding.ts';
import { createFeedbackService } from './ai/feedback.ts';
import { createTaskStore } from './persistence/task-store.ts';
import {
  journalAssetWrites,
  preserveAssetReferences,
} from './persistence/asset-references.ts';
import { createTableService } from './tables/service.ts';
import { createTopicService } from './topics/service.ts';
import { componentCatalog } from './ai/tools/components.ts';
import { createTaskService, taskPlatformTools } from './tasks/service.ts';
import { createTaskQuestionService } from './tasks/questions.ts';
import { createTaskMcpService } from './tasks/mcp.ts';
import { createNodeRuntime } from '@omniweaver/runtime';
import type { BrowserProvider } from '@omniweaver/collector-sdk/contracts';
import { createTcpConnector } from '@omniweaver/collector-sdk/host';
import { getPrivateNetworkAllowlist } from './settings-network.ts';
import { createReportHost } from './report/host.ts';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createMediaVolume, probeMediaVolume } from './source/media-volume.ts';
import { createSourceStorage } from './source/storage.ts';
import { createRetention } from './source/retention.ts';
import { createAdapterService } from './source/adapters.ts';
import { fileURLToPath } from 'node:url';
import {
  CollectionError,
  createCollectorEngine,
} from '@omniweaver/collector-engine';
import {
  createCollectorCapabilities,
  createCookieJar,
  createFileAssetStore,
  MAX_MEDIA_ASSET_BYTES,
  itemAssetIds,
  createHttpBroker,
  createDohResolver,
  createProxyResolver,
  type DohOptions,
  createBrowserRuntime,
  parseProxyUrl,
} from '@omniweaver/collector-sdk/host';
import { connectPostgres } from './persistence/postgres.ts';
import { createCollectionStore } from './persistence/collection-store.ts';
import { createRepairStore } from './persistence/repair-store.ts';
import { createResearchStore } from './persistence/research-store.ts';
import { createResearchHost } from './research/host.ts';
import { createSecretBox, createSecretStore } from './persistence/secrets.ts';
import { createSettingsStore } from './persistence/settings.ts';
import { createAuthStore } from './persistence/auth-store.ts';
import { createMcpStore } from './persistence/mcp-store.ts';
import { createConversationStore } from './persistence/conversation-store.ts';
import { createLockManager } from './persistence/locks.ts';
import { createTemporaryAssetStore } from './persistence/temporary-assets.ts';
import { createLlmClient } from './ai/llm/client.ts';
import { createLlmSettings } from './ai/llm/settings.ts';
import { createModelInfoService } from './ai/llm/model-info.ts';
import { createRepairHost } from './repair/host.ts';
import { createNetworkDiagnostics } from './repair/network-diagnostics.ts';
import { createSiteIcons } from './site/icon.ts';
import { createAuthSiteIconResolver } from './auth/site-icon.ts';
import { createSourceService } from './source/service.ts';
import { installTranslation } from './source/translation-installation.ts';
import { sourceCredentials } from './source/credentials.ts';
import { createAuthService } from './auth/service.ts';
import { createPlatformTools } from './ai/tools/index.ts';
import { createMcpHttpHandler } from './ai/mcp/http.ts';
import { createPlatformBrowserService } from './browser/service.ts';
import { createUiAgentService } from './ai/agent.ts';
import { createApiServer } from './http/server.ts';

export async function bootstrap(config: {
  databaseUrl: string;
  applicationPreset?: string;
  signal?: AbortSignal;
  apiToken: string;
  secretsKey?: string;
  proxyUrl?: string;
  host: string;
  port: number;
  publicBaseUrl?: string;
  doh?: DohOptions;
  assetsDir?: string;
  localEmbedding?: boolean;
  lowMemory?: boolean;
  browserCdpUrl?: string;
  browserEgressUrl?: string;
  browserCdpToken?: string;
  browserProvider?: BrowserProvider;
  browserExecutable?: string;
  browserStealth?: boolean;
  browserIdleMs?: number;
  browserDebug?: boolean;
  browserHeadless?: boolean;
}, openDatabase: typeof connectPostgres = connectPostgres) {
  config.signal?.throwIfAborted();
  const db = openDatabase(config.databaseUrl, config.lowMemory ? 4 : 5);
  // Services stop admission and drain while their dependencies remain alive.
  // The same owners are registered immediately for partial-startup cleanup.
  const services: Array<() => void | Promise<unknown>> = [];
  const resources: Array<() => void | Promise<unknown>> = [() => db.close()];
  let stopping: Promise<void> | undefined;
  const close = () =>
    (stopping ??= (async () => {
      const outcomes = await Promise.allSettled(
        services.map((stop) => Promise.resolve().then(stop)),
      );
      for (const dispose of [...resources].reverse()) {
        try {
          await dispose();
        } catch (reason) {
          outcomes.push({ status: 'rejected', reason });
        }
      }
      config.signal?.removeEventListener('abort', onAbort);
      if (outcomes.some((outcome) => outcome.status === 'rejected'))
        throw new Error('SERVICE_SHUTDOWN_FAILED');
    })());
  const onAbort = () => {
    void close().catch(() => {});
  };
  config.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (config.proxyUrl) parseProxyUrl(config.proxyUrl);
    const schema = await db.query(
      `SELECT to_regclass('public.application_installation') AS installation,
       to_regclass('public.application_packages') AS application_packages,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='application_installation' AND column_name='hidden_views') AS application_views,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='application_installation' AND column_name='paused_automations') AS application_automation,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='application_installation' AND column_name='view_titles') AS application_view_titles,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='application_installation' AND column_name='view_sections') AS application_view_sections,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='application_installation' AND column_name='operation_overrides') AS application_operations,
       to_regclass('public.report_endpoints') AS report_endpoints,
       to_regclass('public.report_receipts') AS report_receipts,
       to_regclass('public.report_deliveries') AS report_deliveries,
       to_regclass('public.sources') AS sources,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='sources' AND column_name='schedule_group') AS source_schedule_group,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='sources' AND column_name='last_poll_started_at') AS source_last_poll_started_at,
       to_regclass('public.collected_items') AS items,
       to_regclass('public.collected_item_exclusions') AS item_exclusions,
       to_regclass('public.storage_retention') AS retention,
       to_regclass('public.media_cleanup') AS media_cleanup,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='media_cleanup' AND column_name='source_id' AND is_nullable='YES') AS media_cleanup_report_owner,
       EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.media_cleanup_owner_asset') AND indisunique AND indisvalid AND indnullsnotdistinct) AS media_cleanup_owner_key,
       to_regclass('public.item_translations') AS item_translations,
       to_regclass('public.source_secrets') AS secrets,
       to_regclass('public.auth_sites') AS auth_sites,
       to_regclass('public.auth_drivers') AS auth_drivers,
       to_regclass('public.auth_connections') AS auth_connections,
       to_regclass('public.app_settings') AS settings,
       to_regclass('public.mcp_clients') AS mcp,
       to_regclass('public.agent_conversations') AS conversations,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='source_repairs' AND column_name='report') AS repair_report,
       to_regclass('public.ai_model_calls') AS ai_usage,
       to_regclass('public.platform_feedback') AS platform_feedback,
       to_regclass('public.research_tasks') AS research_tasks,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='research_tasks' AND column_name='revision') AS research_revision,
       to_regclass('public.research_candidates') AS research_candidates,
       to_regclass('public.research_runs') AS research_runs,
       to_regclass('public.processing_tasks') AS processing_tasks,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_tasks' AND column_name='failure_since') AS failure_subscription,
       to_regclass('public.processing_runs') AS processing_runs,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_runs' AND column_name='schedule_event') AS schedule_event,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_runs' AND column_name='retry_of_run_id') AS retry_of_run_id,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_runs' AND column_name='retry_at') AS retry_at,
       to_regclass('public.processing_results') AS processing_results,
       to_regclass('public.processing_data') AS processing_data,
       to_regclass('public.task_questions') AS task_questions,
       to_regclass('public.collection_changes') AS collection_changes,
       to_regclass('public.collection_runs') AS collection_runs,
       to_regclass('public.collection_change_clock') AS collection_change_clock,
       to_regclass('public.collection_priority_receipts') AS collection_priority_receipts,
       to_regclass('public.platform_adapters') AS platform_adapters,
       to_regclass('public.task_mcp_connections') AS task_mcp_connections,
       to_regclass('public.data_tables') AS data_tables,
       to_regclass('public.data_table_revision_floors') AS data_table_revision_floors,
       to_regclass('public.topics') AS topics,
       to_regclass('public.topic_tasks') AS topic_tasks,
       to_regclass('public.topic_research_tasks') AS topic_research_tasks,
       to_regclass('public.data_rows') AS data_rows,
       to_regclass('public.data_changes') AS data_changes,
       to_regclass('public.data_change_clock') AS data_change_clock`,
    );
    config.signal?.throwIfAborted();
    const lifecycle = applicationLifecycle(storageReadiness(schema.rows[0] ?? {}));
    services.push(() => lifecycle.close());
    const applications = await openApplications(db, config.applicationPreset, lifecycle);
    const accountsEnabled = () => applications.enabled('accounts');
    const store = createCollectionStore(
      db, accountsEnabled, collectionRetry(applications, () => policies, config.signal),
    );
    const secretStore = createSecretStore(db, {
      apiToken: config.apiToken,
      secretKey: config.secretsKey,
    });
    const settingsStore = createSettingsStore(db, {
      apiToken: config.apiToken,
      secretKey: config.secretsKey,
    });
    const privateNetworkAllowlist = () =>
      getPrivateNetworkAllowlist(settingsStore);
    const authStore = createAuthStore(db, {
      hasSources: Boolean(schema.rows[0].sources),
      apiToken: config.apiToken,
      secretKey: config.secretsKey,
    });
    const mcpStore = createMcpStore(db);
    const locks = createLockManager();
    const assetsDir = config.assetsDir ?? join(process.cwd(), 'data', 'assets');
    await mkdir(assetsDir, { recursive: true });
    config.signal?.throwIfAborted();
    const mediaVolume = createMediaVolume(probeMediaVolume(assetsDir));
    const assetStore = journalAssetWrites(
      createFileAssetStore(assetsDir, mediaVolume.write),
      db,
    );
    await assetStore.recover(config.signal);
    config.signal?.throwIfAborted();
    const preserveReferences = preserveAssetReferences(assetStore);
    const conversations = createConversationStore(db, preserveReferences, () => applications.enabled('repair'));
    config.signal?.throwIfAborted();
    await conversations.interruptChats();
    config.signal?.throwIfAborted();
    const sourceStorage = createSourceStorage(store, assetStore, mediaVolume);
    resources.push(() => sourceStorage.close());
    let reportMediaBusy = () => false;
    const retention = createRetention({
      enabled: () => applications.enabled('collection'),
      db,
      store,
      assets: assetStore,
      locks,
      invalidate: sourceStorage.invalidate,
      mediaBusy: () => reportMediaBusy(),
    });
    services.push(() => retention.close());
    const temporaryAssets = createTemporaryAssetStore(assetsDir, {
      write: mediaVolume.write,
    });
    const reportPreviewAssets = createTemporaryAssetStore(assetsDir, {
      contentAddressed: true,
      write: mediaVolume.write,
    });
    await Promise.all([
      temporaryAssets.recover(config.signal),
      reportPreviewAssets.recover(config.signal),
    ]);
    config.signal?.throwIfAborted();
    let temporaryWork: Promise<unknown> | undefined;
    const temporaryCleanup = setInterval(() => {
      temporaryWork ??= Promise.allSettled([
        temporaryAssets.cleanup(),
        reportPreviewAssets.cleanup(),
      ])
        .then((results) => {
          if (results.some((result) => result.status === 'rejected'))
            console.error('Temporary media cleanup failed');
        })
        .finally(() => {
          temporaryWork = undefined;
        });
    }, 60_000);
    temporaryCleanup.unref?.();
    services.push(async () => {
      clearInterval(temporaryCleanup);
      await temporaryWork;
    });
    const resolve = config.doh
      ? createDohResolver(config.doh)
      : createProxyResolver(proxyResolvers);
    const browserRuntime = createBrowserRuntime({
      egressUrl: config.browserEgressUrl,
      privateNetworkAllowlist,
      cdpUrl: config.browserCdpUrl,
      cdpHeaders: config.browserCdpToken
        ? { authorization: `Bearer ${config.browserCdpToken}` }
        : undefined,
      provider: config.browserProvider,
      executable: config.browserExecutable,
      storageDir: join(process.cwd(), 'data', 'browser'),
      stealth: config.browserStealth,
      idleMs: config.browserIdleMs,
      debug: config.browserDebug,
      headless: config.browserHeadless ?? true,
      resolve,
    });
    resources.push(() => browserRuntime.close());
    const jars = new Map<string, ReturnType<typeof createCookieJar>>();
    const jarFor = (id: string) => {
      const existing = jars.get(id);
      if (existing) return existing;
      const jar = createCookieJar();
      jars.set(id, jar);
      return jar;
    };
    const publicBaseUrl =
      config.publicBaseUrl ??
      `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
    const nativeConnect = createTcpConnector({
      privateNetworkAllowlist,
      proxy: async () =>
        (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
      resolve,
    });
    const standard = process.env.OMNI_EXECUTION_MODE === 'standard';
    const plan = hostPlan(standard, !!config.lowMemory);
    const collectionConcurrency = plan.collections;
    const collectionRuntime = createNodeRuntime({
      lane: 'collection',
      root: process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: collectionConcurrency,
      sharedSlots: config.lowMemory || standard ? { active: 0 } : undefined,
    });
    const workflowRuntime = createNodeRuntime({
      lane: 'workflow',
      root: join(
        process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
        'processing',
      ),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: plan.workflows,
      sharedSlots: config.lowMemory || standard ? { active: 0 } : undefined,
    });
    // Auth events can await computations while collectors/tasks hold their own
    // guests. Independent bounded capacity keeps that dependency from waiting
    // on the same occupied pool; all executions retain the existing sandbox.
    const authEventRuntime = createNodeRuntime({
      lane: 'auxiliary',
      root: join(
        process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
        'auth-events',
      ),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: 1,
    });
    const authComputationRuntime = createNodeRuntime({
      lane: 'computation',
      root: join(
        process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
        'auth-computations',
      ),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: 1,
    });
    // A workflow may hold the last processing slot while waiting for inference.
    // Adapter transforms own independent capacity and never inherit connectors.
    const modelRuntime = createNodeRuntime({
      lane: 'auxiliary',
      root: join(process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'), 'model-adapters'),
      image: process.env.RUNTIME_IMAGE,
      maxConcurrent: plan.modelAdapters,
      sharedSlots: { active: 0 },
    });
    const policies = createPolicies(settingsStore,modelRuntime.execute, id=>installedPolicy(db,id));
    const accounts = lifecycle.service('accounts',()=>createAuthService({
      enabled: accountsEnabled,
      exchange: async (input,signal) => {
        if (!accountsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
        // The caller already occupies the auth-event lane.
        const decide = await policies.snapshot('accounts-exchange',authComputationRuntime.execute);
        return decide(input, signal);
      },
      renewal: async (input, signal) => {
        if (!accountsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
        const decide = await policies.snapshot('accounts-renewal');
        return decide(input, signal);
      },
      execute: authEventRuntime.execute,
      executeComputation: authComputationRuntime.execute,
      privateNetworkAllowlist,
      store: authStore,
      browserRuntime,
      assets: assetStore,
      temporaryAssets,
      locks,
      publicBaseUrl,
      resolve,
      ...(config.proxyUrl ? { proxy: config.proxyUrl } : {}),
      proxyProvider: async () =>
        (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
    }), service=>service.suspend());
    const engine = createCollectorEngine({
      execute: collectionRuntime.execute,
      clearWorkspace: collectionRuntime.clearWorkspace,
      listSourceAssetIds: assetStore.listSourceAssetIds,
      claimReportAssets: sourceStorage.claimReportAssets,
      async removeUnusedItemAssets(sourceId, ids) {
        if (!(await retention.clean(sourceId, ids)))
          throw new Error('ITEM_MEDIA_CLEANUP_FAILED');
      },
      async validateItem(item, sourceId, preview) {
        for (const id of itemAssetIds(item)) {
          if (sourceId && (await assetStore.hasSourceAsset(sourceId, id)))
            continue;
          if (preview && (await reportPreviewAssets.metadata?.(id))) continue;
          throw new CollectionError(
            'ASSET_NOT_FOUND',
            '条目引用的附件不属于本次采集或预览',
          );
        }
      },
      network: (source) =>
        createTcpConnector({
          privateNetworkAllowlist,
          resolve,
          proxy: async () =>
            source.useProxy
              ? ((await settingsStore.get('proxy_url')) ?? config.proxyUrl)
              : undefined,
        }),
      store,
      capabilities: async (source, helpers) => {
        const secrets = await sourceCredentials(source, {accountsEnabled,authStore,get authService(){return accounts.get();},secretStore});
        const jarKey = source.id ?? `preview:${source.url}`;
        const globalProxy =
          (await settingsStore.get('proxy_url')) ?? config.proxyUrl;
        if (source.useProxy && !globalProxy)
          throw new CollectionError('PROXY_NOT_CONFIGURED');
        if (source.useProxy && globalProxy) parseProxyUrl(globalProxy);
        const proxyUrl = source.useProxy ? globalProxy : undefined;
        const request = createHttpBroker(
          {
            maxTextBytes: 8 * 1024 * 1024,
            maxBinaryBytes: MAX_MEDIA_ASSET_BYTES,
            timeoutMs: 300_000,
          },
          {
            privateNetworkAllowlist,
            resolve,
            ...(proxyUrl ? { proxy: proxyUrl } : {}),
          },
        );
        return createCollectorCapabilities({
          sourceId: source.id,
          sourceUrl: source.url,
          proxyUrl,
          cookieJar: jarFor(jarKey),
          request,
          assets: helpers.preview ? reportPreviewAssets : assetStore,
          log: helpers.log,
          onSecret: helpers.protectSecret,
          browserRuntime,
          browserProvider: source.browserProvider ?? undefined,
          onCleanup: helpers.onCleanup,
          secrets,
        });
      },
    });
    const aiUsage = createAiUsageService(db, applications);
    await aiUsage.recover();
    config.signal?.throwIfAborted();
    const llmClient = createLlmClient();
    const researchStore = createResearchStore(db);
    const llmSettings = createLlmSettings(
      settingsStore,
      llmClient,
      async () => (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
      aiUsage,
      schema.rows[0].research_tasks ? researchStore.modelProfileInUse : undefined,
      modelRuntime.execute,
      () => applications.enabled('models'),
      applications.modelDefault,
    );
    const taskStore = createTaskStore(db, config.lowMemory ? 500 : undefined, preserveReferences, () => applications.enabled('topics'));
    const { articleTranslations, attachTranslations, canSchedule, collectionGate, guardDeletion } =
      installTranslation({ applications, db, settingsStore, taskStore, llmSettings });
    const modelInfo = createModelInfoService({
      // The catalog host can be unreachable without the global proxy; read the
      // current setting per call so proxy changes take effect immediately.
      proxyProvider: async () =>
        (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
    });
    services.push(() => modelInfo.close());
    // Model settings and Chat refresh the catalog on demand. Starting a
    // deterministic collection instance should not contact a model directory.
    let platformTools: ReturnType<typeof createPlatformTools> | undefined;
    const networkDiagnose = createNetworkDiagnostics(async (useProxy) => {
      const proxy = useProxy
        ? ((await settingsStore.get('proxy_url')) ?? config.proxyUrl)
        : undefined;
      if (useProxy && !proxy) return undefined;
      return createHttpBroker(
        { maxRedirects: 3, maxTextBytes: 128 * 1024, timeoutMs: 8000 },
        {
          privateNetworkAllowlist,
          ...(proxy ? { proxy } : {}),
          resolve,
        },
      );
    });
    const promptsRoot = (name:import('./ai/guidance.ts').Scene) => installedPrompt(db,name);
    const repairStore = createRepairStore(db);
    const repair = lifecycle.service('repair', () => createRepairHost({
      applications, promptsRoot, policies, accountsEnabled, authService:accounts.get,
      tools:()=>platformTools, networkDiagnose, engine, repairStore, llmSettings,
      settingsStore, proxyUrl:config.proxyUrl, llmClient, locks, conversations,
    }));
    const siteIcons = createSiteIcons(async (useProxy) => {
      const proxy = useProxy
        ? ((await settingsStore.get('proxy_url')) ?? config.proxyUrl)
        : undefined;
      if (useProxy && !proxy) throw new CollectionError('PROXY_NOT_CONFIGURED');
      return createHttpBroker(
        { maxTextBytes: 512 * 1024, maxBinaryBytes: 256 * 1024 },
        {
          proxy,
          resolve,
        },
      );
    });
    services.push(() => siteIcons.close());
    const host = {
      applications, policies, locks, privateNetworkAllowlist, resolve,
      proxyProvider: async () => (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
    };
    const report = lifecycle.service('report', () => createReportHost({
      ...host, db, engine,
      tokenBox: createSecretBox({apiToken: config.apiToken, secretKey: config.secretsKey}),
      execute:collectionRuntime.execute, reportPreviewAssets, assetStore,
    }));
    reportMediaBusy = () => report.peek()?.mediaBusy() ?? false;
    const { reportEndpointExists } = installReport({
      lifecycle, applications, reports:report.get, lowMemory: Boolean(config.lowMemory),
    });
    const { onFailure } = installRepair({
      lifecycle, applications, conversations, repairStore, repairService:repair.get, llmSettings,
    });
    config.signal?.throwIfAborted();
    const sourceService = createSourceService({
      maxConcurrentRuns: collectionConcurrency,
      reportEndpointExists,
      engine,
      locks,
      onFailure,
      authStore,
      accountsEnabled,
      collectIcon: siteIcons.schedule,
      attachTranslations,
      assets: assetStore,
      storage: sourceStorage,
      retention,
    });
    const browserService = createPlatformBrowserService({
      applications,
      runtime: browserRuntime,
      proxyProvider: async () =>
        (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
      assets: temporaryAssets,
      engine,
      secrets: {
        ...secretStore,
        async get(sourceId, name) {
          const source = await store.getSource(sourceId);
          if (source?.auth) {
            if (!accountsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
            if (!source.auth.connectionId)
              throw new CollectionError('AUTH_CONNECTION_REQUIRED');
            const connection = await authStore.getConnection(
              source.auth.connectionId,
            );
            if (!connection || connection.driverKey !== source.auth.driverKey)
              throw new CollectionError('AUTH_DRIVER_MISMATCH');
            const value = await accounts.get().resolveCredential(
              connection.id,
              name,
              source.url,
            );
            if (value !== undefined) return value;
          }
          return secretStore.get(sourceId, name, source?.url);
        },
      },
    });
    services.push(() => browserService.shutdown());
    const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
    const skillsRoot = join(projectRoot, 'skills', 'operator');
    const docsRoot = join(projectRoot, 'docs');
    const tables = createTableService(db, preserveReferences);
    const adapters = createAdapterService(engine);
    const research = lifecycle.service('research', () => createResearchHost({
      ...host, taskMcp, store:researchStore, sources:sourceService, tables,
      llm:llmClient, settings:llmSettings, settingsStore, tools:()=>platformTools,
      cleanup:(clientId)=>browserService.closeClient(clientId),skillsRoot,promptsRoot,
    }));
    installResearch({ lifecycle, researchService:research.get });
    config.signal?.throwIfAborted();
    const taskMcp = createTaskMcpService({
      db,
      box: createSecretBox({
        apiToken: config.apiToken,
        secretKey: config.secretsKey,
      }),
      request: createHttpBroker(
        { maxRedirects: 0, maxTextBytes: 512 * 1024, timeoutMs: 60_000 },
        {
          privateNetworkAllowlist,
          resolve,
        },
      ),
    });
    const topics = createTopicService(db, applications);
    const feedback = createFeedbackService(db);
    const taskQuestions = createTaskQuestionService(db, preserveReferences);
    const workflowToolEnabled=(name:string)=>toolAvailable(applications,name)&&applications.workflowToolAvailable(name);
    const tasks = createTaskService({
      settingsStore,
      maxConcurrentRuns: standard?2:plan.workflows,
      pruneIntervalMs: config.lowMemory ? 30_000 : undefined,
      store: taskStore,
      applicationWorkflow:applications.workflow,
      applicationTools:()=>applications.operations().workflow,
      modelsEnabled: () => applications.enabled('models'),
      accountsEnabled,
      collectionEnabled: () => applications.enabled('collection'),
      unavailableTools: () => taskPlatformTools.filter(name=>!workflowToolEnabled(name)),
      canSchedule,
      collectionGate,
      guardDeletion,
      execute: workflowRuntime.execute,
      llm: llmClient,
      settings: llmSettings,
      tools: () => {
        if (!platformTools) throw new Error('TASK_UNAVAILABLE');
        return platformTools;
      },
      mcpCall: taskMcp.call,
      cleanup: (clientId) => browserService.closeClient(clientId),
    });
    services.push(() => tasks.close());
    await tasks.recover();
    config.signal?.throwIfAborted();
    const updates = createApplicationUpdates(db, applications, settingsStore, policies);
    const marketplace=createMarketplace({db,applications,tasks,adapters,topics,tables,auth:accounts.get,sources:sourceService,llmSettings,settingsStore,policies,directory:process.env.OMNI_MARKETPLACE_DIRECTORY || undefined});
    const mcpServices = {
      marketplace,
      promptsRoot,
      updates,
      applications,
      policies,
      executionStatus: async () => {
        const host = await executionMemory();
        const lanes = standard
          ? Object.fromEntries(
              await Promise.all(
                Object.entries({
                  collection: collectionRuntime,
                  workflow: workflowRuntime,
                  auxiliary: modelRuntime,
                  computation: authComputationRuntime,
                }).map(async ([lane, runtime]) => [
                  lane,
                  await runtime.status(),
                ]),
              ),
            )
          : undefined;
        return {
          plan,
          host,
          lanes,
          collectionAllowance: collectionAllowance(plan.collections, host),
          processRssBytes: process.memoryUsage.rss(),
          scope: standard
            ? 'server and individual executor cgroups'
            : 'host namespace, guest inclusion depends on deployment',
          excludes: ['database', 'web', 'external services', 'host OS'],
        };
      },
      operationExecutor: modelRuntime.execute,
      modelCacheSecret: config.secretsKey || config.apiToken,
      localEmbedding: config.localEmbedding
        ? createLocalEmbedding()
        : undefined,
      networkDiagnose,
      articleTranslations,
      taskRequest: createHttpBroker(
        {
          maxRedirects: 3,
          maxTextBytes: 256 * 1024,
          maxRequestBodyBytes: 256 * 1024,
          timeoutMs: 30_000,
        },
        {
          privateNetworkAllowlist,
          resolve,
        },
      ),
      taskRequestForConnection: async (useProxy: boolean) =>
        createHttpBroker(
          {
            maxRedirects: 0,
            maxTextBytes: 256 * 1024,
            maxRequestBodyBytes: 256 * 1024,
            timeoutMs: 30_000,
          },
          {
            privateNetworkAllowlist,
            resolve,
            ...(useProxy
              ? {
                  proxy:
                    (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
                }
              : {}),
          },
        ),
      tables,
      topics,
      feedback,
      taskQuestions,
      tasks,
      taskMcp,
      engine,
      sources: sourceService,
      adapters,
      get auth() {
        if (!accountsEnabled()) throw new CollectionError('APPLICATION_DISABLED');
        return accounts.get();
      },
      authStore,
      conversations,
      mcp: mcpStore,
      secrets: secretStore,
      get reports(){ return applications.enabled('report') ? report.get() : undefined; },
      settings: settingsStore,
      llmSettings,
      llm: llmClient,
      aiUsage,
      get repair(){
        if (!applications.enabled('repair')) throw new CollectionError('APPLICATION_DISABLED');
        return repair.get();
      },
      get research(){ return applications.enabled('research') ? research.get() : undefined; },
      assets: assetStore,
      temporaryAssets,
      previewAssets: reportPreviewAssets,
      browser: browserService,
      docsRoot,
      skillsRoot,
      projectRoot,
      publicBaseUrl,
    };
    // Build once during bootstrap so tool registration and contract errors fail
    // before the HTTP server starts accepting requests.
    const toolHost = createPlatformTools(mcpServices);
    platformTools = toolHost;
    const agentService = createUiAgentService({
      applications,
      settings: llmSettings,
      settingsStore,
      modelInfo,
      conversations,
      taskQuestions,
      tools: toolHost,
      skillsRoot,
      promptsRoot,
    });
    const mcpHttp = createMcpHttpHandler({
      services: mcpServices,
      tools: toolHost,
      mcp: mcpStore,
      apiToken: config.apiToken,
      onError: () => console.error('MCP request failed'),
    });
    services.push(() => mcpHttp.close());
    installCollection({
      lifecycle, applications, store, engine, signal: config.signal,
      collectionConcurrency, scheduledAllowance, sourceService, retention,
      stopping: () => Boolean(stopping),
    });
    await lifecycle.prepareAll(applications, config.signal);
    const server = createApiServer({
      engine,
      apiToken: config.apiToken,
      onError: () => console.error('API request failed'),
      assets: assetStore,
      secretStore,
      settingsStore,
      envProxyUrl: config.proxyUrl,
      llmSettings,
      repairService:repair.get,
      modelInfo,
      dependencies: {
        marketplace,
        updates,
        applications,
        articleTranslations,
        aiUsage,
        operationTools:toolHost,
        components: () => componentCatalog(mcpServices),
        tables,
        topics,
        tasks,
        taskMcp,
        get research(){ return mcpServices.research; },
        sourceIcon: siteIcons.get,
        authSiteIcon: createAuthSiteIconResolver(authStore, siteIcons),
        get reports(){ return mcpServices.reports; },
        sources: sourceService,
        adapters,
        get auth(){ return mcpServices.auth; },
        authStore,
        browser: browserService,
        temporaryAssets,
        previewAssets: reportPreviewAssets,
        agent: agentService,
        mcp: mcpStore,
        conversations,
        llm: llmClient,
        mcpHttp,
        publicBaseUrl,
      },
    });
    services.push(() => server.shutdown());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    config.signal?.throwIfAborted();
    await lifecycle.activateAll(applications, config.signal);
    let nextReconciliation = 0;
    const taskTimer = setInterval(() => {
      const now = Date.now();
      const readyOnly = now < nextReconciliation;
      if (!readyOnly) nextReconciliation = now + 30_000;
      void tasks
        .tick(readyOnly)
        .catch(() =>
          console.error('Scheduled processing task could not start'),
        );
    }, 1000);
    taskTimer.unref();
    services.push(() => clearInterval(taskTimer));
    return { close, address: server.address() };
  } catch (error) {
    let cleanupFailure: unknown;
    await close().catch((failure) => {
      cleanupFailure = failure;
      console.error('Startup cleanup failed');
    });
    if (config.signal?.aborted) {
      if (cleanupFailure) throw cleanupFailure;
      throw config.signal.reason;
    }
    throw error;
  }
}
