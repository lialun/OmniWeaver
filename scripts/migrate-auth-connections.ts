/** One-time development data conversion. schema.sql remains the only schema definition. */
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from '../apps/server/src/persistence/database.ts';
import {
  authContextKey,
  createAuthStore,
  type CredentialBundle,
} from '../apps/server/src/persistence/auth-store.ts';
import { createSecretBox } from '../apps/server/src/persistence/secrets.ts';
import {
  compileDriver,
  validateBinding,
  validateDriverInput,
} from '../apps/server/src/auth/validation.ts';

export async function migrateAuthConnections(
  db: Database,
  secrets: { apiToken: string; secretKey?: string },
) {
  const schema = await readFile(
    new URL('../apps/server/schema.sql', import.meta.url),
    'utf8',
  );
  const box = createSecretBox(secrets);
  return db.transaction(async (tx) => {
    const old =
      (
        await tx.query(
          `SELECT 1 FROM information_schema.columns WHERE table_name='sources' AND column_name='auth' AND table_schema='public'`,
        )
      ).rows.length > 0;
    if (!old) {
      await tx.exec(schema);
      return { drivers: 0, connections: 0, sources: 0, alreadyCurrent: true };
    }
    await tx.exec(
      'LOCK TABLE sources,platform_adapters,source_secrets,app_settings IN ACCESS EXCLUSIVE MODE',
    );
    await tx.exec(
      schema.slice(0, schema.indexOf('CREATE TABLE IF NOT EXISTS sources')),
    );
    await tx.exec(
      'ALTER TABLE sources ADD COLUMN IF NOT EXISTS auth_driver_key text; ALTER TABLE sources ADD COLUMN IF NOT EXISTS auth_connection_id text REFERENCES auth_connections(id)',
    );
    await tx.exec(schema);
    const transactional: Database = {
      query: tx.query,
      exec: tx.exec,
      transaction: (fn) => fn(tx),
      close: async () => {},
    };
    const store = createAuthStore(transactional, secrets);
    const rows = (
      await tx.query(`SELECT id::text AS owner,auth,updated_at,'source' AS origin FROM sources WHERE auth->>'name' IS NOT NULL
      UNION ALL SELECT key AS owner,auth,updated_at,'adapter' AS origin FROM platform_adapters WHERE auth->>'name' IS NOT NULL ORDER BY updated_at DESC`)
    ).rows;
    const names = [
      ...new Set(
        rows.map((row) => String((row.auth as Record<string, unknown>).name)),
      ),
    ];
    for (const row of rows.filter((row) => row.origin === 'adapter')) {
      const auth = row.auth as Record<string, unknown>;
      await tx.query(
        'UPDATE platform_adapters SET auth_requirement=$2::jsonb WHERE key=$1',
        [
          row.owner,
          JSON.stringify({ driverKey: auth.driverName ?? auth.name }),
        ],
      );
    }
    const drivers = new Map<
      string,
      Awaited<ReturnType<typeof store.saveDriver>>
    >();
    for (const name of names) {
      const implementations = rows.filter(
        (row) =>
          (row.auth as Record<string, unknown>).name === name &&
          (row.auth as Record<string, unknown>).code,
      );
      let hash: string | undefined;
      for (const row of implementations) {
        const auth = row.auth as Record<string, unknown>;
        const input = validateDriverInput({
          key: name,
          name: auth.label ?? name,
          description: auth.description ?? '',
          definition: auth.definition ?? {
            apiVersion: 1,
            methods: auth.methods,
            outputs: auth.outputs,
            defaultMethod: auth.defaultMethod,
            requiredCapabilities: auth.requiredCapabilities ?? [],
          },
          code: auth.code,
          computations: auth.computations ?? {},
        });
        const compiled = await compileDriver(input);
        if (hash && hash !== compiled.codeHash)
          throw new CollectionError('AUTH_MIGRATION_CONFLICT');
        hash = compiled.codeHash;
        if (!drivers.has(name))
          drivers.set(
            name,
            await store.saveDriver({ ...input, codeHash: compiled.codeHash }),
          );
      }
    }
    let connectionCount = 0,
      sourceCount = 0;
    for (const name of names) {
      const group = rows.filter(
        (row) => (row.auth as Record<string, unknown>).name === name,
      );
      const owner =
        group.find(
          (row) =>
            row.origin === 'adapter' &&
            (row.auth as Record<string, unknown>).credentialTargets,
        ) ??
        group.find(
          (row) => (row.auth as Record<string, unknown>).credentialTargets,
        ) ??
        group[0];
      const auth = owner.auth as Record<string, unknown>;
      const driverKey = String(auth.driverName ?? name);
      const driver = drivers.get(driverKey);
      const members = group.filter((row) => row.origin === 'source');
      if (!driver) {
        for (const member of members)
          await tx.query(
            'UPDATE sources SET auth_driver_key=$2,enabled=false WHERE id=$1',
            [member.owner, driverKey],
          );
        continue;
      }
      if (!members.length && !Array.isArray(auth.credentialTargets)) continue;
      const id = randomUUID();
      const validated = validateBinding(
        {
          key: id,
          label: auth.label ?? name,
          driverKey,
          params: auth.params ?? {},
          policy: auth.policy ?? {
            network: [],
            browserOrigins: [],
            cookieDomains: [],
            externalOrigins: [],
            callbackIssuers: [],
          },
          credentialTargets: auth.credentialTargets ?? [],
          oauthProfiles: auth.oauthProfiles ?? [],
          defaultMethod: auth.defaultMethod ?? driver.definition.defaultMethod,
          useProxy: auth.useProxy ?? false,
        },
        driver.definition,
      );
      const { key: _key, ...config } = validated;
      for (const row of group) {
        const candidate = row.auth as Record<string, unknown>;
        if (!Array.isArray(candidate.credentialTargets)) continue;
        const other = validateBinding(
          {
            ...candidate,
            key: id,
            driverKey: String(candidate.driverName ?? name),
            label: candidate.label ?? name,
            params: candidate.params ?? {},
            oauthProfiles: candidate.oauthProfiles ?? [],
            defaultMethod:
              candidate.defaultMethod ?? driver.definition.defaultMethod,
            useProxy: candidate.useProxy ?? false,
            policy: candidate.policy ?? {
              network: [],
              browserOrigins: [],
              cookieDomains: [],
              externalOrigins: [],
              callbackIssuers: [],
            },
          },
          driver.definition,
        );
        if (
          other.driverKey !== driverKey ||
          authContextKey(other) !== authContextKey(config)
        )
          throw new CollectionError('AUTH_MIGRATION_CONFLICT');
      }
      const connection = await store.saveConnection({ ...config, id });
      const bundles: CredentialBundle[] = [];
      let verifiedAt: string | null = null;
      for (const member of members) {
        const bundle: CredentialBundle = {};
        const credentials = (
          await tx.query('SELECT * FROM source_secrets WHERE source_id=$1', [
            member.owner,
          ])
        ).rows;
        for (const target of connection.credentialTargets) {
          const row = credentials.find((row) => row.name === target.secretName);
          if (!row) continue;
          const value = box.decrypt(String(row.value));
          const metadata = row.encrypted_metadata
            ? box.decrypt(String(row.encrypted_metadata))
            : undefined;
          if (
            value === undefined ||
            (row.encrypted_metadata && metadata === undefined)
          )
            throw new CollectionError('AUTH_MIGRATION_CREDENTIAL_INVALID');
          const oldHash = row.driver_hash ? String(row.driver_hash) : null;
          const rawHash = createHash('sha256')
            .update(driver.code)
            .digest('hex');
          bundle[target.secretName] = {
            value,
            kind:
              target.format === 'oauth2'
                ? 'oauth2'
                : target.format === 'browser_cookies_json'
                  ? 'cookies'
                  : 'secret',
            expiresAt: row.expires_at
              ? new Date(row.expires_at as string).toISOString()
              : null,
            driverHash:
              !oldHash || oldHash === rawHash ? driver.codeHash : oldHash,
            ...(metadata ? { metadata } : {}),
          };
          if (row.verified_at)
            verifiedAt = new Date(row.verified_at as string).toISOString();
        }
        bundles.push(bundle);
      }
      // Compare actual values in the host. Randomized ciphertext cannot establish equality.
      if (
        bundles.some(
          (bundle) => JSON.stringify(bundle) !== JSON.stringify(bundles[0]),
        )
      )
        throw new CollectionError('AUTH_MIGRATION_CONFLICT');
      const bundle = bundles[0] ?? {};
      const method = (
        await tx.query('SELECT value FROM app_settings WHERE key=$1', [
          `auth:last:${name}`,
        ])
      ).rows[0]?.value;
      await tx.query(
        'UPDATE auth_connections SET credentials_encrypted=$2,verified_at=$3,last_completed_method=$4,credential_set_id=$5 WHERE id=$1',
        [
          id,
          Object.keys(bundle).length
            ? box.encrypt(JSON.stringify(bundle))
            : null,
          verifiedAt,
          method ?? null,
          randomUUID(),
        ],
      );
      for (const member of members) {
        await tx.query(
          'UPDATE sources SET auth_driver_key=$2,auth_connection_id=$3 WHERE id=$1',
          [member.owner, driverKey, id],
        );
        await tx.query(
          'DELETE FROM source_secrets WHERE source_id=$1 AND name=ANY($2::text[])',
          [
            member.owner,
            connection.credentialTargets.map((target) => target.secretName),
          ],
        );
        sourceCount++;
      }
      const applicationSecrets = (
        await tx.query(
          'SELECT key,value FROM app_settings WHERE starts_with(key,$1)',
          [`auth:${name}:app:`],
        )
      ).rows;
      for (const secret of applicationSecrets) {
        const target = `auth:${driverKey}:app:${String(secret.key).slice(`auth:${name}:app:`.length)}`;
        const existing = (
          await tx.query('SELECT value FROM app_settings WHERE key=$1', [
            target,
          ])
        ).rows[0];
        if (
          existing &&
          box.decrypt(String(existing.value)) !==
            box.decrypt(String(secret.value))
        )
          throw new CollectionError('AUTH_MIGRATION_CONFLICT');
        await tx.query(
          'INSERT INTO app_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING',
          [target, secret.value],
        );
        if (target !== secret.key)
          await tx.query('DELETE FROM app_settings WHERE key=$1', [secret.key]);
      }
      await tx.query('DELETE FROM app_settings WHERE key=$1', [
        `auth:last:${name}`,
      ]);
      connectionCount++;
    }
    await tx.exec(`ALTER TABLE sources DROP COLUMN auth, DROP COLUMN IF EXISTS login_status, DROP COLUMN IF EXISTS login_checked_at, DROP COLUMN IF EXISTS login_error;
      ALTER TABLE platform_adapters DROP COLUMN auth;
      ALTER TABLE source_secrets DROP COLUMN IF EXISTS kind,DROP COLUMN IF EXISTS encrypted_metadata,DROP COLUMN IF EXISTS expires_at,DROP COLUMN IF EXISTS verified_at,DROP COLUMN IF EXISTS driver_key,DROP COLUMN IF EXISTS driver_hash,DROP COLUMN IF EXISTS credential_set_id;`);
    return {
      drivers: drivers.size,
      connections: connectionCount,
      sources: sourceCount,
      alreadyCurrent: false,
    };
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { connectPostgres } =
    await import('../apps/server/src/persistence/postgres.ts');
  if (!process.env.DATABASE_URL || !process.env.API_TOKEN) {
    console.error('DATABASE_URL and API_TOKEN are required');
    process.exitCode = 1;
  } else {
    const db = connectPostgres(process.env.DATABASE_URL);
    try {
      console.log(
        JSON.stringify(
          await migrateAuthConnections(db, {
            apiToken: process.env.API_TOKEN,
            secretKey: process.env.SECRETS_KEY,
          }),
        ),
      );
    } catch (error) {
      console.error(
        error instanceof CollectionError ? error.code : 'AUTH_MIGRATION_FAILED',
      );
      process.exitCode = 1;
    } finally {
      await db.close();
    }
  }
}
