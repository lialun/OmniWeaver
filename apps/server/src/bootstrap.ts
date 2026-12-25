import { connectPostgres } from './persistence/postgres.ts';
import { createSecretBox } from './persistence/secrets.ts';
import { createSettingsStore } from './persistence/settings.ts';
import { createMcpStore } from './persistence/mcp-store.ts';
import { createVault } from './persistence/vault.ts';
import { createEventBus } from './events/bus.ts';
import { createDbService } from './db/service.ts';
import { createAuditService } from './kernel/audit.ts';
import { createFileService } from './kernel/files.ts';
import { createGraphService } from './kernel/graph.ts';
import { ConfirmationTokenStore } from './kernel/ids.ts';
import { createRecordService } from './kernel/records.ts';
import { createTelemetryService } from './kernel/telemetry.ts';
import { createAppService, parseManifest } from './apps/service.ts';
import { createApiServer } from './http/server.ts';

export type BootstrapConfig = {
  databaseUrl: string;
  apiToken: string;
  secretsKey?: string;
  proxyUrl?: string;
  localEmbeddingUrl?: string;
  filesRoot?: string;
  host: string;
  port: number;
};

export async function bootstrap(
  config: BootstrapConfig,
  openDatabase: typeof connectPostgres = connectPostgres,
) {
  const db = openDatabase(config.databaseUrl, 8);
  try {
    const schemaCheck = await db.query(
      `SELECT to_regclass('public.app_settings') AS settings,
              to_regclass('public.platform_apps') AS apps,
              to_regclass('public.platform_records') AS records,
              to_regclass('public.platform_edges') AS edges,
              to_regclass('public.platform_secrets') AS secrets`,
    );
    const missing = Object.entries(schemaCheck.rows[0] ?? {})
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length) {
      throw new Error(
        `DATABASE_SCHEMA_MISSING (${missing.join(', ')}); run npm run db:schema`,
      );
    }

    const secretOpts = {
      apiToken: config.apiToken,
      secretKey: config.secretsKey,
    };
    const box = createSecretBox(secretOpts);
    const settings = createSettingsStore(db, secretOpts);
    const vault = createVault(db, box);
    const mcpStore = createMcpStore(db);
    const eventBus = createEventBus();
    const dbService = createDbService(db);

    const confirmTokens = new ConfirmationTokenStore();
    const audit = createAuditService(db);
    const graph = createGraphService(db);
    const telemetry = createTelemetryService({
      secretValues: [
        config.apiToken,
        ...(config.secretsKey ? [config.secretsKey] : []),
      ],
    });
    const files = createFileService({
      rootDir: config.filesRoot,
      signingSecret: config.secretsKey ?? config.apiToken,
    });

    const records = createRecordService({
      db,
      graph,
      audit,
      eventBus,
      confirmTokens,
      getAppManifest: async (appId) => {
        const res = await db.query(`SELECT files FROM public.platform_apps WHERE id = $1`, [appId]);
        if (!res.rows[0]) return undefined;
        try {
          return parseManifest((res.rows[0].files ?? {}) as Record<string, string>);
        } catch {
          return undefined;
        }
      },
      appExists: async (appId) => {
        const res = await db.query(`SELECT 1 FROM public.platform_apps WHERE id = $1`, [appId]);
        return Boolean(res.rows[0]);
      },
    });

    const apps = createAppService({
      db,
      dbService,
      eventBus,
      graph,
      files,
      records,
      audit,
      confirmTokens,
      vault,
      settings,
      telemetry,
      defaultProxyUrl: config.proxyUrl,
      localEmbeddingUrl: config.localEmbeddingUrl,
    });

    await apps.syncTriggers();

    const server = createApiServer({
      apiToken: config.apiToken,
      apps,
      records,
      graph,
      files,
      audit,
      dbService,
      eventBus,
      vault,
      settings,
      mcpStore,
      telemetry,
      onError: (err) => console.error('[server]', err),
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    return {
      server,
      db,
      eventBus,
      dbService,
      graph,
      files,
      records,
      apps,
      audit,
      vault,
      settings,
      telemetry,
      async close() {
        apps.close();
        await eventBus.drain(3000);
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await db.close();
      },
    };
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }
}
