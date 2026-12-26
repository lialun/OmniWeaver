import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectPostgres } from './persistence/postgres.ts';
import { runMigrations } from './persistence/migrations.ts';
import { createSecretBox, resolveOrCreateSecretKey } from './persistence/secrets.ts';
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
  apiToken?: string;
  secretsKey?: string;
  secretKeyFilePath?: string;
  proxyUrl?: string;
  localEmbeddingUrl?: string;
  publicBaseUrl?: string;
  webAllowedHosts?: string;
  webDistDir?: string;
  filesRoot?: string;
  registryDir?: string;
  seedSystemApps?: boolean;
  host: string;
  port: number;
};

const DEFAULT_WEB_DIST_DIR = fileURLToPath(
  new URL('../../web/dist', import.meta.url),
);

export async function bootstrap(
  config: BootstrapConfig,
  openDatabase: typeof connectPostgres = connectPostgres,
) {
  const db = openDatabase(config.databaseUrl, 8);
  try {
    await runMigrations(db);

    const resolvedFilesRoot = resolve(
      config.filesRoot ?? join(process.cwd(), 'data', 'files'),
    );
    const secretKey = await resolveOrCreateSecretKey({
      secretKey: config.secretsKey,
      seedFromToken: config.apiToken,
      keyFilePath:
        config.secretKeyFilePath ?? join(resolvedFilesRoot, '.secret_key'),
    });

    const box = createSecretBox(secretKey);
    const settings = createSettingsStore(db, secretKey);
    const vault = createVault(db, box);
    const mcpStore = createMcpStore(db);
    const eventBus = createEventBus();
    const dbService = createDbService(db);

    const confirmTokens = new ConfirmationTokenStore(secretKey);
    const audit = createAuditService(db);
    const graph = createGraphService(db);
    const telemetry = createTelemetryService({
      secretValues: [
        secretKey,
        ...(config.apiToken ? [config.apiToken] : []),
      ],
    });
    const files = createFileService({
      rootDir: resolvedFilesRoot,
      signingSecret: secretKey,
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
      registryDir: config.registryDir,
    });

    if (config.seedSystemApps !== false) {
      await apps.bootstrapPreinstalledRegistry(config.registryDir);
    }

    await apps.syncTriggers();

    const server = createApiServer({
      signingSecret: secretKey,
      apiToken: config.apiToken,
      publicBaseUrl: config.publicBaseUrl,
      webAllowedHosts: config.webAllowedHosts,
      webDistDir: config.webDistDir ?? DEFAULT_WEB_DIST_DIR,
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
      mcpStore,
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
