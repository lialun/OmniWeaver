import { fixtureExecute } from '@omniweaver/runtime/testing';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { createCollectorEngine, type EngineOptions } from '@omniweaver/collector-engine';
import { createCollectorCapabilities } from '@omniweaver/collector-sdk/host';
import type {
  BrowserRuntime,
  HttpRequester,
} from '@omniweaver/collector-sdk/host';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import { createSecretStore } from '../src/persistence/secrets.ts';
import { createSettingsStore } from '../src/persistence/settings.ts';
import type { Database, SqlSession } from '../src/persistence/database.ts';

/** Fixtures use the same encrypted store and compiled driver hash as production. */
export async function seedDriver(
  db: Database,
  input: {
    key: string;
    name?: string;
    description?: string;
    definition: unknown;
    code: string;
    computations?: Record<string, string>;
  },
) {
  const { createAuthStore } = await import('../src/persistence/auth-store.ts');
  const { compileDriver } = await import('../src/auth/validation.ts');
  const driver = {
    key: input.key,
    name: input.name ?? input.key,
    description: input.description ?? '',
    definition:
      input.definition as import('@omniweaver/collector-sdk/auth').LoginDriverDefinition,
    code: input.code,
    computations: input.computations ?? {},
  };
  const compiled = await compileDriver(driver);
  return createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  }).saveDriver({ ...driver, codeHash: compiled.codeHash });
}
export async function seedConnection(
  db: Database,
  input: Record<string, unknown> & { key: string; driverKey: string },
) {
  const { createAuthStore } = await import('../src/persistence/auth-store.ts');
  return createAuthStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  }).saveConnection({
    id: input.key,
    driverKey: input.driverKey,
    label: String(input.label ?? input.key),
    params: input.params ?? {},
    policy: input.policy ?? {},
    credentialTargets: input.credentialTargets ?? [],
    oauthProfiles: input.oauthProfiles ?? [],
    defaultMethod: input.defaultMethod ?? null,
    useProxy: input.useProxy ?? false,
  } as Parameters<ReturnType<typeof createAuthStore>['saveConnection']>[0]);
}

export function embeddedDatabase(directory?: string): Database {
  const pg = new PGlite(directory);
  return {
    query: (sql, params) => pg.query<Record<string, unknown>>(sql, params),
    exec: async (sql) => {
      await pg.exec(sql);
    },
    transaction: (fn) =>
      pg.transaction(async (tx) => {
        const session: SqlSession = {
          query: (sql, params) =>
            tx.query<Record<string, unknown>>(sql, params),
          exec: async (sql) => {
            await tx.exec(sql);
          },
        };
        return fn(session);
      }),
    close: () => pg.close(),
  };
}

export const feed = (
  title = 'First entry',
) => `<?xml version="1.0"?><rss version="2.0"><channel>
  <title>Test feed</title><link>https://example.com</link><description>Local fixture</description>
  <item><guid>entry-1</guid><title>${title}</title><link>https://example.com/1</link><description>Content</description></item>
  <item><guid>entry-2</guid><title>Second entry</title><link>https://example.com/2</link></item>
</channel></rss>`;

export async function testDatabase(directory?: string): Promise<Database> {
  const adminUrl = process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN;
  if (adminUrl && !directory) {
    const { connectPostgres } = await import('../src/persistence/postgres.ts');
    const { randomUUID } = await import('node:crypto');
    const admin = connectPostgres(adminUrl);
    const name = 'lifecycle_' + randomUUID().replaceAll('-', '');
    try { await admin.exec(`CREATE DATABASE ${name}`); } finally { await admin.close(); }
    const url = new URL(adminUrl);
    url.pathname = '/' + name;
    const database = connectPostgres(url.href);
    let closing: Promise<void> | undefined;
    return {
      ...database,
      close() {
        return (closing ??= (async () => {
          await database.close();
          const cleanup = connectPostgres(adminUrl);
          try {
            await cleanup.exec(`DROP DATABASE IF EXISTS ${name}`);
          } finally {
            await cleanup.close();
          }
        })());
      },
    };
  }
  return embeddedDatabase(directory);
}

export async function setup(
  options: {
    database?: Database;
    directory?: string;
    requestText?: (url: string) => Promise<string>;
    request?: HttpRequester;
    browserRuntime?: BrowserRuntime;
    removeUnusedItemAssets?: EngineOptions['removeUnusedItemAssets'];
    validateItem?: EngineOptions['validateItem'];
  } = {},
) {
  const db = options.database ?? (await testDatabase(options.directory));
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createCollectionStore(db);
  const secretStore = createSecretStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const settingsStore = createSettingsStore(db, {
    apiToken: 'test-only-token-not-for-real-deployment',
  });
  const engine = createCollectorEngine({ execute: fixtureExecute,
    store,
    removeUnusedItemAssets: options.removeUnusedItemAssets,
    validateItem: options.validateItem,
    capabilities: (source, helpers) =>
      createCollectorCapabilities({
        sourceId: source.id,
        sourceUrl: source.url,
        request: options.request,
        requestText: options.requestText ?? (async () => feed()),
        log: helpers.log,
        browserRuntime: options.browserRuntime,
        browserProvider: source.browserProvider ?? undefined,
        onCleanup: helpers.onCleanup,
        secrets: source.id
          ? (name, destination) => secretStore.get(source.id!, name, destination)
          : undefined,
      }),
  });
  await engine.initialize();
  return { db, store, engine, secretStore, settingsStore };
}

/** Standalone service tests have no installed catalog. Load the release as
 * source text for the fixture executor. Production reads only installed PG rows. */
export async function fixturePolicy(id:'topics-page'|'collection-catalog'|'collection-retry'|'accounts-exchange'|'accounts-renewal'|'report-retry'|'repair'|'repair-flow'|'research'|'research-flow'){
  const {readBundled}=await import('../src/applications/packages.ts');
  return (await readBundled(id==='topics-page'?'topics':id.startsWith('collection-')?'collection':id.startsWith('accounts-')?'accounts':id==='report-retry'?'report':id.startsWith('repair')?'repair':'research')).modules[id];
}
