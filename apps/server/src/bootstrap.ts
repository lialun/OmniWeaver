import {
  createDohResolver,
  createHttpBroker,
  parseProxyUrl,
} from '@omniweaver/collector-sdk/host';
import { connectPostgres } from './persistence/postgres.ts';
import { createSecretBox } from './persistence/secrets.ts';
import { createSettingsStore } from './persistence/settings.ts';
import { createMcpStore } from './persistence/mcp-store.ts';
import { createVault } from './persistence/vault.ts';
import { createEventBus } from './events/bus.ts';
import { createDbService } from './db/service.ts';
import { createModuleService } from './modules/service.ts';
import { createApiServer } from './http/server.ts';

export type BootstrapConfig = {
  databaseUrl: string;
  apiToken: string;
  secretsKey?: string;
  proxyUrl?: string;
  host: string;
  port: number;
};

export async function bootstrap(
  config: BootstrapConfig,
  openDatabase: typeof connectPostgres = connectPostgres,
) {
  const db = openDatabase(config.databaseUrl, 5);
  try {
    const schemaCheck = await db.query(
      `SELECT to_regclass('public.app_settings') AS settings,
              to_regclass('public.platform_modules') AS modules,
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
    const dbService = createDbService(db, eventBus);

    const resolve =
      process.env.NETWORK_DNS === 'doh' && process.env.NETWORK_DOH_URL && process.env.NETWORK_DOH_BOOTSTRAP
        ? createDohResolver({
            url: process.env.NETWORK_DOH_URL,
            bootstrapAddress: process.env.NETWORK_DOH_BOOTSTRAP.trim(),
          })
        : undefined;
    const http = createHttpBroker(
      {},
      {
        ...(resolve ? { resolve } : {}),
        ...(config.proxyUrl ? { proxy: parseProxyUrl(config.proxyUrl).toString() } : {}),
      },
    );

    const modules = createModuleService({
      db,
      dbService,
      eventBus,
      http,
      getSecret: (key) => vault.getPlaintext(key),
    });

    await modules.syncTriggers();

    const server = createApiServer({
      apiToken: config.apiToken,
      modules,
      dbService,
      eventBus,
      vault,
      settings,
      mcpStore,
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
      modules,
      vault,
      settings,
      async close() {
        modules.close();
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
