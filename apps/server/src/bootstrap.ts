import { createAiUsageService } from './ai/usage.ts';
import { createFeedbackService } from './ai/feedback.ts';
import { createTaskStore } from './persistence/task-store.ts';
import { createTableService } from './tables/service.ts';
import { createTopicService } from './topics/service.ts';
import { componentCatalog } from './ai/tools/components.ts';
import { createTaskService } from './tasks/service.ts';
import { createTaskMcpService } from './tasks/mcp.ts';
import { createNodeRuntime } from '@omniweaver/runtime';
import type { BrowserProvider } from '@omniweaver/collector-sdk/contracts';
import { createTcpConnector } from '@omniweaver/collector-sdk/host';
import { getPrivateNetworkAllowlist } from './settings-network.ts';
import { createReportService } from './report/service.ts';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createMediaVolume, probeMediaVolume } from './source/media-volume.ts';
import { createSourceStorage } from './source/storage.ts';
import { createRetention } from './source/retention.ts';
import { fileURLToPath } from 'node:url';
import {
  CollectionError,
  createCollectorEngine,
  startScheduler,
} from '@omniweaver/collector-engine';
import {
  createCollectorCapabilities,
  createCookieJar,
  createFileAssetStore,
  MAX_MEDIA_ASSET_BYTES,
  itemAssetIds,
  createHttpBroker,
  createDohResolver,
  createBrowserRuntime,
  parseProxyUrl,
  SdkError,
} from '@omniweaver/collector-sdk/host';
import { connectPostgres } from './persistence/postgres.ts';
import { createCollectionStore } from './persistence/collection-store.ts';
import { createRepairStore } from './persistence/repair-store.ts';
import { createResearchStore } from './persistence/research-store.ts';
import { createResearchService } from './research/service.ts';
import { createResearchSearch } from './research/search.ts';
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
import { createRepairService } from './repair/service.ts';
import { createNetworkDiagnostics } from './repair/network-diagnostics.ts';
import { createSiteIcons } from './site/icon.ts';
import { createAuthSiteIconResolver } from './auth/site-icon.ts';
import { createSourceService, MAX_SOURCE_RUNS } from './source/service.ts';
import { createArticleTranslations } from './source/translation.ts';
import { createAuthService } from './auth/service.ts';
import { createPlatformTools } from './ai/tools/index.ts';
import { createMcpHttpHandler } from './ai/mcp/http.ts';
import { createPlatformBrowserService } from './browser/service.ts';
import { createUiAgentService } from './ai/agent.ts';
import { createApiServer } from './http/server.ts';

export async function bootstrap(config: {
  databaseUrl: string;
  apiToken: string;
  secretsKey?: string;
  proxyUrl?: string;
  host: string;
  port: number;
  publicBaseUrl?: string;
  doh?: { url: string; bootstrapAddress: string };
  assetsDir?: string;
  browserCdpUrl?: string;
  browserCdpToken?: string;
  browserProvider?: BrowserProvider;
  browserExecutable?: string;
  browserStealth?: boolean;
  browserAllowPrivateNetwork?: boolean;
  browserIdleMs?: number;
  browserDebug?: boolean;
  browserHeadless?: boolean;
}) {
  const db = connectPostgres(config.databaseUrl);
  try {
    if (config.proxyUrl) parseProxyUrl(config.proxyUrl);
    const schema = await db.query(
      `SELECT to_regclass('public.sources') AS sources,
       to_regclass('public.collected_items') AS items,
       to_regclass('public.collected_item_exclusions') AS item_exclusions,
       to_regclass('public.storage_retention') AS retention,
       to_regclass('public.media_cleanup') AS media_cleanup,
       to_regclass('public.item_translations') AS item_translations,
       to_regclass('public.source_secrets') AS secrets,
       to_regclass('public.auth_drivers') AS auth_drivers,
       to_regclass('public.auth_connections') AS auth_connections,
       to_regclass('public.app_settings') AS settings,
       to_regclass('public.mcp_clients') AS mcp,
       to_regclass('public.agent_conversations') AS conversations,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='source_repairs' AND column_name='report') AS repair_report,
       to_regclass('public.ai_model_calls') AS ai_usage,
       to_regclass('public.platform_feedback') AS platform_feedback,
       to_regclass('public.research_tasks') AS research_tasks,
       to_regclass('public.research_candidates') AS research_candidates,
       to_regclass('public.research_runs') AS research_runs,
       to_regclass('public.processing_tasks') AS processing_tasks,
       to_regclass('public.processing_runs') AS processing_runs,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_runs' AND column_name='schedule_event') AS schedule_event,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_runs' AND column_name='retry_of_run_id') AS retry_of_run_id,
       EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='processing_runs' AND column_name='retry_at') AS retry_at,
       to_regclass('public.processing_results') AS processing_results,
       to_regclass('public.processing_data') AS processing_data,
       to_regclass('public.collection_changes') AS collection_changes,
       to_regclass('public.task_mcp_connections') AS task_mcp_connections,
       to_regclass('public.data_tables') AS data_tables,
       to_regclass('public.topics') AS topics,
       to_regclass('public.topic_tasks') AS topic_tasks,
       to_regclass('public.topic_research_tasks') AS topic_research_tasks,
       to_regclass('public.data_rows') AS data_rows,
       to_regclass('public.data_changes') AS data_changes,
       to_regclass('public.data_change_clock') AS data_change_clock`,
    );
    for (const [name, value] of Object.entries(schema.rows[0] ?? {}))
      if (!value)
        throw new Error(
          `DATABASE_SCHEMA_MISSING: missing ${name}; apply apps/server/schema.sql with \`npm run db:schema\``,
        );
    const store = createCollectionStore(db);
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
      apiToken: config.apiToken,
      secretKey: config.secretsKey,
    });
    const mcpStore = createMcpStore(db);
    const conversations = createConversationStore(db);
    await conversations.interruptRepairs();
    await conversations.interruptChats();
    const locks = createLockManager();
    const assetsDir = config.assetsDir ?? join(process.cwd(), 'data', 'assets');
    await mkdir(assetsDir, { recursive: true });
    const mediaVolume = createMediaVolume(probeMediaVolume(assetsDir));
    const assetStore = createFileAssetStore(assetsDir, mediaVolume.write);
    const sourceStorage = createSourceStorage(store, assetStore, mediaVolume);
    let reportMediaBusy = () => false;
    const retention = createRetention({
      db,
      store,
      assets: assetStore,
      locks,
      invalidate: sourceStorage.invalidate,
      mediaBusy: () => reportMediaBusy(),
    });
    const temporaryAssets = createTemporaryAssetStore(assetsDir, {
      write: mediaVolume.write,
    });
    const reportPreviewAssets = createTemporaryAssetStore(assetsDir, {
      contentAddressed: true,
      write: mediaVolume.write,
    });
    // Existing flat files remain valid by content ID. Rebuild their per-source
    // memberships from saved references before source deletion is available.
    for (const {
      sourceId,
      assetId,
    } of await store.listSourceAssetReferences()) {
      if (!(await assetStore.hasSourceAsset(sourceId, assetId)))
        await assetStore.claim(sourceId, assetId);
    }
    const temporaryCleanup = setInterval(() => {
      void temporaryAssets.cleanup();
      void reportPreviewAssets.cleanup();
    }, 60_000);
    temporaryCleanup.unref?.();
    const browserRuntime = createBrowserRuntime({
      privateNetworkAllowlist,
      cdpUrl: config.browserCdpUrl,
      cdpHeaders: config.browserCdpToken
        ? { authorization: `Bearer ${config.browserCdpToken}` }
        : undefined,
      provider: config.browserProvider,
      executable: config.browserExecutable,
      storageDir: join(process.cwd(), 'data', 'browser'),
      stealth: config.browserStealth,
      allowPrivateNetwork: config.browserAllowPrivateNetwork,
      idleMs: config.browserIdleMs,
      debug: config.browserDebug,
      headless: config.browserHeadless ?? true,
      resolve: config.doh ? createDohResolver(config.doh) : undefined,
    });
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
      ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
    });
    const collectionRuntime = createNodeRuntime({
      root: process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: MAX_SOURCE_RUNS,
    });
    const workflowRuntime = createNodeRuntime({
      root: join(
        process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
        'processing',
      ),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: 4,
    });
    // Auth events can await computations while collectors/tasks hold their own
    // guests. Independent bounded capacity keeps that dependency from waiting
    // on the same occupied pool; all executions retain the existing sandbox.
    const authEventRuntime = createNodeRuntime({
      root: join(
        process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
        'auth-events',
      ),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: 1,
    });
    const authComputationRuntime = createNodeRuntime({
      root: join(
        process.env.RUNTIME_DATA_DIR ?? join(process.cwd(), 'data/runtime'),
        'auth-computations',
      ),
      image: process.env.RUNTIME_IMAGE,
      installConnect: nativeConnect,
      maxConcurrent: 1,
    });
    const authService = createAuthService({
      execute: authEventRuntime.execute,
      executeComputation: authComputationRuntime.execute,
      privateNetworkAllowlist,
      store: authStore,
      browserRuntime,
      assets: assetStore,
      temporaryAssets,
      locks,
      publicBaseUrl,
      ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
      ...(config.proxyUrl ? { proxy: config.proxyUrl } : {}),
    });
    const engine = createCollectorEngine({
      execute: collectionRuntime.execute,
      clearWorkspace: collectionRuntime.clearWorkspace,
      removeSourceAssets: assetStore.deleteSource,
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
          ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
          proxy: async () =>
            source.useProxy
              ? ((await settingsStore.get('proxy_url')) ?? config.proxyUrl)
              : undefined,
        }),
      store,
      capabilities: async (source, helpers) => {
        if (source.auth) {
          if (!source.auth.connectionId)
            throw new Error('AUTH_CONNECTION_REQUIRED');
          const connection = await authStore.getConnection(
            source.auth.connectionId,
          );
          if (!connection) throw new Error('AUTH_NOT_FOUND');
          if (connection.driverKey !== source.auth.driverKey)
            throw new Error('AUTH_DRIVER_MISMATCH');
        }
        const jarKey = source.id ?? `preview:${source.url}`;
        const globalProxy =
          (await settingsStore.get('proxy_url')) ?? config.proxyUrl;
        if (source.useProxy && !globalProxy)
          throw new Error('PROXY_NOT_CONFIGURED');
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
            ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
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
          browserRuntime,
          browserProvider: source.browserProvider ?? undefined,
          onCleanup: helpers.onCleanup,
          secrets: async (name, destination, lookup) => {
            let managed: string | undefined;
            if (source.auth?.connectionId) {
              try {
                managed = await authService.resolveCredential(
                  source.auth.connectionId,
                  name,
                  destination,
                  lookup?.format,
                );
              } catch (error) {
                if (
                  error instanceof CollectionError &&
                  error.code === 'SECRET_NOT_FOUND'
                ) {
                  if (lookup?.optional) return undefined;
                  throw new SdkError('SOURCE_AUTH_REQUIRED');
                }
                throw error;
              }
            }
            return (
              managed ??
              (source.id ? secretStore.get(source.id, name, destination) : undefined)
            );
          },
        });
      },
    });
    await engine.initialize();
    const aiUsage = createAiUsageService(db);
    await aiUsage.recover();
    const llmClient = createLlmClient();
    const llmSettings = createLlmSettings(
      settingsStore,
      llmClient,
      async () => (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
      aiUsage,
    );
    const taskStore = createTaskStore(db);
    const articleTranslations = createArticleTranslations({
      db,
      settings: settingsStore,
      getTask: taskStore.get,
      modelReady: async () => {
        const model = await llmSettings.get();
        return Boolean(model.enabled && model.endpoint && model.model);
      },
    });
    const modelInfo = createModelInfoService({
      // The catalog host can be unreachable without the global proxy; read the
      // current setting per call so proxy changes take effect immediately.
      proxyProvider: async () =>
        (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
    });
    // Warm the catalog right after startup so input-time matching is a pure
    // in-memory lookup; failures retry lazily on later triggers.
    void modelInfo.refreshIfStale().catch(() => {});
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
          ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
        },
      );
    });
    const repairStore = createRepairStore(db);
    const repairService = createRepairService({
      authReady: async (id) => {
        const connection = await authService.connection(id);
        return connection?.verification === 'verified';
      },
      tools: () => platformTools,
      networkDiagnose,
      engine,
      store: repairStore,
      settings: llmSettings,
      settingsStore,
      proxyProvider: async () =>
        (await settingsStore.get('proxy_url')) ?? config.proxyUrl,
      llm: llmClient,
      locks,
      conversations,
      onError: () => console.error('Automatic source repair failed'),
    });
    const siteIcons = createSiteIcons(async (useProxy) => {
      const proxy = useProxy
        ? ((await settingsStore.get('proxy_url')) ?? config.proxyUrl)
        : undefined;
      if (useProxy && !proxy) throw new Error('PROXY_NOT_CONFIGURED');
      return createHttpBroker(
        { maxTextBytes: 512 * 1024, maxBinaryBytes: 256 * 1024 },
        {
          proxy,
          resolve: config.doh ? createDohResolver(config.doh) : undefined,
        },
      );
    });
    const reports = createReportService({
      db,
      engine,
      locks,
      tokenBox: createSecretBox({
        apiToken: config.apiToken,
        secretKey: config.secretsKey,
      }),
      execute: collectionRuntime.execute,
      capabilities: async (preview) => {
        const proxy = (await settingsStore.get('proxy_url')) ?? config.proxyUrl;
        const capabilities = createCollectorCapabilities({
          assets: preview
            ? reportPreviewAssets
            : {
                get: assetStore.get,
                save: (input) =>
                  assetStore.save({ ...input, reportOwned: true }),
                saveStream: (input) =>
                  assetStore.saveStream({ ...input, reportOwned: true }),
              },
          request: createHttpBroker(
            { maxBinaryBytes: MAX_MEDIA_ASSET_BYTES, timeoutMs: 300_000 },
            {
              privateNetworkAllowlist,
              ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
              ...(proxy ? { proxy } : {}),
            },
          ),
        });
        return {
          'assets.download': capabilities['assets.download'],
          'assets.put': capabilities['assets.put'],
        };
      },
    });
    reportMediaBusy = reports.mediaBusy;
    await reports.recover();
    const reportTimer = setInterval(() => {
      void reports
        .tick()
        .catch(() => console.error('Report processing failed'));
    }, 1000);
    reportTimer.unref();
    const sourceService = createSourceService({
      reportEndpointExists: async (id) => Boolean(await reports.get(id)),
      engine,
      locks,
      repair: repairService,
      authStore,
      collectIcon: siteIcons.collect,
      attachTranslations: articleTranslations.attach,
      assets: assetStore,
      storage: sourceStorage,
      retention,
    });
    const browserService = createPlatformBrowserService({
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
            if (!source.auth.connectionId)
              throw new Error('AUTH_CONNECTION_REQUIRED');
            const connection = await authStore.getConnection(
              source.auth.connectionId,
            );
            if (!connection || connection.driverKey !== source.auth.driverKey)
              throw new Error('AUTH_DRIVER_MISMATCH');
            const value = await authService.resolveCredential(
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
    const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
    const skillsRoot = join(projectRoot, 'skills', 'operator');
    const promptsRoot = join(
      projectRoot,
      'apps',
      'server',
      'src',
      'ai',
      'prompts',
    );
    const docsRoot = join(projectRoot, 'docs');
    const tables = createTableService(db);
    const researchService = createResearchService({
      search: createResearchSearch({
        settings: settingsStore,
        mcp: {
          tools: (id, signal) => taskMcp.tools(id, signal),
          call: (...args) => taskMcp.call(...args),
        },
      }),
      store: createResearchStore(db),
      sources: sourceService,
      tables,
      llm: llmClient,
      settings: llmSettings,
      publicRequest: async (url, options, signal, useProxy = false) => {
        const proxy = useProxy
          ? ((await settingsStore.get('proxy_url')) ?? config.proxyUrl)
          : undefined;
        if (useProxy && !proxy)
          throw new CollectionError('PROXY_NOT_CONFIGURED');
        return createHttpBroker(
          { maxRedirects: 3, maxTextBytes: 2 * 1024 * 1024, timeoutMs: 30_000 },
          {
            privateNetworkAllowlist,
            ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
            ...(proxy ? { proxy } : {}),
          },
        )(url, options, signal);
      },
      tools: () => platformTools,
      cleanup: (clientId) => browserService.closeClient(clientId),
      skillsRoot,
      promptsRoot,
    });
    await researchService.recover();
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
          ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
        },
      ),
    });
    const topics = createTopicService(db);
    const feedback = createFeedbackService(db);
    const tasks = createTaskService({
      store: taskStore,
      canSchedule: articleTranslations.canSchedule,
      collectionGate: articleTranslations.collectionGate,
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
    await tasks.recover();
    const mcpServices = {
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
          ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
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
            ...(config.doh ? { resolve: createDohResolver(config.doh) } : {}),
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
      tasks,
      taskMcp,
      engine,
      sources: sourceService,
      auth: authService,
      authStore,
      conversations,
      mcp: mcpStore,
      secrets: secretStore,
      reports,
      settings: settingsStore,
      llmSettings,
      llm: llmClient,
      aiUsage,
      repair: repairService,
      research: researchService,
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
      settings: llmSettings,
      settingsStore,
      modelInfo,
      conversations,
      tools: toolHost,
      skillsRoot,
      promptsRoot,
    });
    const mcpHttp = createMcpHttpHandler({
      services: mcpServices,
      tools: toolHost,
      mcp: mcpStore,
      apiToken: config.apiToken,
      onError: (error) => console.error('MCP request failed', error),
    });
    const server = createApiServer(
      engine,
      config.apiToken,
      (error) => console.error('API request failed', error),
      assetStore,
      secretStore,
      settingsStore,
      config.proxyUrl,
      browserRuntime,
      llmSettings,
      repairService,
      modelInfo,
      {
        articleTranslations,
        aiUsage,
        components: () => componentCatalog(mcpServices),
        tables,
        topics,
        tasks,
        taskMcp,
        research: researchService,
        sourceIcon: siteIcons.get,
        authSiteIcon: createAuthSiteIconResolver(authStore, siteIcons),
        reports,
        sources: sourceService,
        auth: authService,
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
    );
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, resolve);
    });
    const scheduler = startScheduler(
      { listDue: sourceService.listDue, runSource: sourceService.run },
      {
        concurrency: MAX_SOURCE_RUNS,
        onError: () => console.error('Scheduled collection could not start'),
      },
    );
    const taskTimer = setInterval(() => {
      void tasks
        .tick()
        .catch(() =>
          console.error('Scheduled processing task could not start'),
        );
    }, 5000);
    taskTimer.unref();
    let repairCleanup: Promise<void> | undefined;
    const pruneRepairs = () => {
      repairCleanup ??= llmSettings
        .get()
        .then(async ({ repairRetentionDays }) => {
          await repairStore.pruneAutomatic(repairRetentionDays);
          repairService.pruneExpiredSnapshots(repairRetentionDays);
        })
        .catch(() =>
          console.error('Automatic repair retention could not complete'),
        )
        .finally(() => {
          repairCleanup = undefined;
        });
    };
    pruneRepairs();
    const repairRetentionTimer = setInterval(pruneRepairs, 4 * 60 * 60 * 1000);
    repairRetentionTimer.unref();
    const retentionTimer = setInterval(() => {
      void retention
        .tick()
        .catch(() => console.error('Storage retention could not complete'));
    }, 60_000);
    retentionTimer.unref();
    const researchTimer = setInterval(() => {
      void researchService
        .tick()
        .catch(() => console.error('Scheduled discovery could not start'));
    }, 30_000);
    researchTimer.unref?.();
    return {
      async close() {
        const closed = new Promise<void>((resolve) =>
          server.close(() => resolve()),
        );
        await repairService.close();
        await scheduler.stop();
        clearInterval(retentionTimer);
        clearInterval(repairRetentionTimer);
        await repairCleanup;
        await retention.close();
        clearInterval(taskTimer);
        await tasks.close();
        clearInterval(reportTimer);
        await reports.close();
        clearInterval(researchTimer);
        await researchService.close();
        await authService.close();
        clearInterval(temporaryCleanup);
        await mcpHttp.close();
        await closed;
        await sourceStorage.close();
        await browserRuntime.close();
        await db.close();
      },
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}
