import { createHash, randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import type {
  AuthConnectionRecord,
  CredentialTarget,
  LoginDriverRecord,
} from '@omniweaver/collector-sdk/auth';
import type { Database } from './database.ts';
import { createSecretBox } from './secrets.ts';

const iso = (value: unknown) => new Date(value as string | Date).toISOString();
async function checkDriverRevision(tx: import('./database.ts').SqlSession,key:string,expected?:string|null){
  // One key can be created concurrently even when no row exists to lock.
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('auth-driver'),hashtext($1))",[key]);
  const [row]=(await tx.query('SELECT updated_at FROM auth_drivers WHERE key=$1 FOR UPDATE',[key])).rows;
  if(expected!==undefined && expected!==(row?iso(row.updated_at):null))
    throw new CollectionError('AUTH_DRIVER_CHANGED','登录驱动已变更，请读取当前定义再操作。');
}
const optionalIso = (value: unknown) => (value == null ? null : iso(value));
const columns =
  'id,driver_key,label,config,account_key,account_name,auth_context_key,last_completed_method,verified_at,last_checked_at,last_error,created_at,updated_at';

export type ConnectionConfig = Pick<
  AuthConnectionRecord,
  | 'params'
  | 'policy'
  | 'credentialTargets'
  | 'oauthProfiles'
  | 'defaultMethod'
  | 'useProxy'
>;
export interface CredentialValue {
  value: string;
  kind: 'secret' | 'cookies' | 'oauth2';
  metadata?: string;
  expiresAt: string | null;
  driverHash: string | null;
}
export type CredentialBundle = Record<string, CredentialValue>;
export interface CredentialCommitValue {
  output: string;
  secretName: string;
  format: CredentialTarget['format'];
  value: string;
  useAt: string[];
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
/** Authorization-relevant configuration only; labels, proxy and method choice do not change identity. */
export function authContextKey(config: ConnectionConfig): string {
  const {
    useProxy: _proxy,
    defaultMethod: _method,
    ...authorization
  } = connectionConfig(config);
  return createHash('sha256').update(canonical(authorization)).digest('hex');
}
/** Display links and read-only checks at authorized credential origins do not replace an account. */
export function retainsCredentials(
  previous: ConnectionConfig,
  next: ConnectionConfig,
): boolean {
  const strip = (config: ConnectionConfig) => ({
    ...connectionConfig(config),
    credentialTargets: [],
    defaultMethod: null,
    useProxy: false,
    policy: { ...config.policy, network: [], externalOrigins: [] },
  });
  if (
    canonical(strip(previous)) !== canonical(strip(next)) ||
    previous.credentialTargets.length !== next.credentialTargets.length
  )
    return false;
  for (const old of previous.credentialTargets) {
    const target = next.credentialTargets.find(
      (item) =>
        item.output === old.output && item.secretName === old.secretName,
    );
    if (
      !target ||
      canonical({ ...old, useAt: [] }) !==
        canonical({ ...target, useAt: [] }) ||
      old.useAt.some((origin) => !target.useAt.includes(origin))
    )
      return false;
    for (const origin of target.useAt.filter(
      (origin) => !old.useAt.includes(origin),
    )) {
      if (
        !['cookie_header', 'browser_cookies_json'].includes(old.format) ||
        !previous.policy.browserOrigins.includes(origin)
      )
        return false;
      const host = new URL(origin).hostname;
      if (
        !previous.policy.cookieDomains.some(
          (domain) =>
            host === domain.replace(/^\./, '') ||
            host.endsWith('.' + domain.replace(/^\./, '')),
        )
      )
        return false;
    }
  }
  const origins = new Set(
    next.credentialTargets.flatMap((target) => target.useAt),
  );
  const readOnly = (grant: ConnectionConfig['policy']['network'][number]) =>
    grant.methods.every((method) => method === 'GET' || method === 'HEAD');
  const sameRequest = (
    a: ConnectionConfig['policy']['network'][number],
    b: ConnectionConfig['policy']['network'][number],
  ) =>
    canonical({ ...a, publicResponsePaths: [] }) ===
    canonical({ ...b, publicResponsePaths: [] });
  // Read-only profile/check grants may change at retained credential origins. Existing write grants must stay unchanged.
  if (
    previous.policy.network.some(
      (grant) =>
        !readOnly(grant) &&
        !next.policy.network.some((item) => sameRequest(grant, item)),
    )
  )
    return false;
  return next.policy.network.every(
    (grant) =>
      previous.policy.network.some((old) => sameRequest(old, grant)) ||
      (origins.has(grant.origin) && readOnly(grant)),
  );
}

export function connectionRecord(
  row: Record<string, unknown>,
): AuthConnectionRecord {
  return {
    ...(row.config as ConnectionConfig),
    id: String(row.id),
    driverKey: String(row.driver_key),
    label: String(row.label),
    accountKey: row.account_key == null ? null : String(row.account_key),
    accountName: row.account_name == null ? null : String(row.account_name),
    authContextKey: String(row.auth_context_key),
    lastCompletedMethod:
      row.last_completed_method == null
        ? null
        : String(row.last_completed_method),
    verifiedAt: optionalIso(row.verified_at),
    lastCheckedAt: optionalIso(row.last_checked_at),
    lastError: row.last_error == null ? null : String(row.last_error),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}
export function connectionConfig(
  connection: ConnectionConfig,
): ConnectionConfig {
  const {
    params,
    policy,
    credentialTargets,
    oauthProfiles,
    defaultMethod,
    useProxy,
  } = connection;
  return {
    params,
    policy,
    credentialTargets,
    oauthProfiles,
    defaultMethod,
    useProxy,
  };
}
export function createAuthStore(
  db: Database,
  options: { apiToken: string; secretKey?: string; hasSources?: boolean },
) {
  const box = createSecretBox(options);
  function encode(bundle: CredentialBundle) {
    const entries = Object.entries(bundle);
    if (
      entries.length > 20 ||
      entries.some(
        ([name, item]) =>
          !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(name) ||
          typeof item.value !== 'string' ||
          !item.value ||
          Buffer.byteLength(item.value) > 64 * 1024,
      )
    )
      throw new CollectionError('AUTH_CREDENTIAL_INVALID');
    const text = JSON.stringify(bundle);
    if (Buffer.byteLength(text) > 2 * 1024 * 1024)
      throw new CollectionError('AUTH_RESOURCE_LIMIT');
    return box.encrypt(text);
  }
  const store = {
    async unboundSourceCount(driverKey: string) {
      if (options.hasSources === false) return 0;
      return Number(
        (
          await db.query(
            'SELECT count(*) AS count FROM sources WHERE auth_driver_key=$1 AND auth_connection_id IS NULL',
            [driverKey],
          )
        ).rows[0].count,
      );
    },
    async listDrivers(): Promise<LoginDriverRecord[]> {
      return (
        await db.query('SELECT * FROM auth_drivers ORDER BY key')
      ).rows.map((row) => ({
        key: String(row.key),
        name: String(row.name),
        description: String(row.description),
        definition: row.definition as LoginDriverRecord['definition'],
        code: String(row.code),
        computations: row.computations as Record<string, string>,
        codeHash: String(row.code_hash),
        updatedAt: iso(row.updated_at),
      }));
    },
    async getDriver(key: string): Promise<LoginDriverRecord | undefined> {
      const row = (
        await db.query('SELECT * FROM auth_drivers WHERE key=$1', [key])
      ).rows[0];
      return row
        ? {
            key: String(row.key),
            name: String(row.name),
            description: String(row.description),
            definition: row.definition as LoginDriverRecord['definition'],
            code: String(row.code),
            computations: row.computations as Record<string, string>,
            codeHash: String(row.code_hash),
            updatedAt: iso(row.updated_at),
          }
        : undefined;
    },
    async saveDriver(input: Omit<LoginDriverRecord, 'updatedAt'>, expectedUpdatedAt?: string | null) {
      return db.transaction(async tx => {
        await checkDriverRevision(tx,input.key,expectedUpdatedAt);
        const [row]=(await tx.query(
          `INSERT INTO auth_drivers(key,name,description,definition,code,computations,code_hash)
          VALUES($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7) ON CONFLICT(key) DO UPDATE SET
          name=EXCLUDED.name,description=EXCLUDED.description,definition=EXCLUDED.definition,code=EXCLUDED.code,
          computations=EXCLUDED.computations,code_hash=EXCLUDED.code_hash,
          updated_at=GREATEST(clock_timestamp(),auth_drivers.updated_at+interval '1 millisecond') RETURNING updated_at`,
          [input.key,input.name,input.description,JSON.stringify(input.definition),input.code,JSON.stringify(input.computations),input.codeHash],
        )).rows;
        return {...input, updatedAt:iso(row.updated_at)};
      });
    },
    async deleteDriver(key: string, expectedUpdatedAt?: string) {
      return db.transaction(async (tx) => {
        await checkDriverRevision(tx,key,expectedUpdatedAt);
        if ((await tx.query('SELECT id FROM auth_connections WHERE driver_key=$1 LIMIT 1',[key])).rows.length)
          throw new CollectionError('AUTH_DRIVER_IN_USE');
        const removed=(await tx.query('DELETE FROM auth_drivers WHERE key=$1 RETURNING key',[key])).rows.length>0;
        if (removed) await tx.query('DELETE FROM app_settings WHERE starts_with(key,$1)', [
          `auth:${key}:app:`,
        ]);
        return removed;
      });
    },
    async siteTemplate(
      driverKey: string,
    ): Promise<ConnectionConfig | undefined> {
      const row = (
        await db.query('SELECT config FROM auth_sites WHERE driver_key=$1', [
          driverKey,
        ])
      ).rows[0];
      return row?.config as ConnectionConfig | undefined;
    },
    async initializeSiteTemplate(
      driver: Pick<LoginDriverRecord, 'key' | 'codeHash'>,
      config: ConnectionConfig,
    ) {
      await db.query(
        `INSERT INTO auth_sites(driver_key,config)
         SELECT key,$2::jsonb FROM auth_drivers
         WHERE key=$1 AND code_hash=$3
           AND NOT EXISTS (SELECT 1 FROM auth_sites WHERE driver_key=$1)
         ON CONFLICT(driver_key) DO NOTHING`,
        [driver.key, JSON.stringify(connectionConfig(config)), driver.codeHash],
      );
    },
    async saveSiteSetup(
      driverKey: string,
      driverHash: string,
      config: ConnectionConfig,
      secrets: Record<string, string>,
    ) {
      await db.transaction(async (tx) => {
        const current = (
          await tx.query(
            'SELECT code_hash FROM auth_drivers WHERE key=$1 FOR SHARE',
            [driverKey],
          )
        ).rows[0];
        if (current?.code_hash !== driverHash)
          throw new CollectionError('AUTH_CONFIGURATION_CHANGED');
        for (const [name, value] of Object.entries(secrets))
          await tx.query(
            'INSERT INTO app_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=clock_timestamp()',
            [`auth:${driverKey}:app:${name}`, box.encrypt(value)],
          );
        await tx.query(
          'INSERT INTO auth_sites(driver_key,config) VALUES($1,$2::jsonb) ON CONFLICT(driver_key) DO UPDATE SET config=EXCLUDED.config',
          [driverKey, JSON.stringify(connectionConfig(config))],
        );
      });
    },
    async renameConnection(id: string, label: string) {
      await db.query(
        'UPDATE auth_connections SET label=$2,updated_at=clock_timestamp() WHERE id=$1',
        [id, label],
      );
      return store.getConnection(id);
    },
    async listConnections() {
      return (
        await db.query(
          `SELECT ${columns} FROM auth_connections ORDER BY created_at,id`,
        )
      ).rows.map(connectionRecord);
    },
    async getConnection(id: string) {
      const row = (
        await db.query(`SELECT ${columns} FROM auth_connections WHERE id=$1`, [
          id,
        ])
      ).rows[0];
      return row ? connectionRecord(row) : undefined;
    },
    async saveConnection(
      input: Pick<AuthConnectionRecord, 'id' | 'driverKey' | 'label'> &
        ConnectionConfig,
    ) {
      const config = connectionConfig(input);
      const previous = await store.getConnection(input.id);
      if (previous && previous.driverKey !== input.driverKey)
        throw new CollectionError('AUTH_DRIVER_MISMATCH');
      const hash = authContextKey(config);
      const preserve = !!previous && retainsCredentials(previous, config);
      await db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO auth_connections(id,driver_key,label,config,auth_context_key) VALUES($1,$2,$3,$4::jsonb,$5)
        ON CONFLICT(id) DO UPDATE SET label=EXCLUDED.label,config=EXCLUDED.config,auth_context_key=EXCLUDED.auth_context_key,
        credentials_encrypted=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.credentials_encrypted END,
        account_key=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.account_key END,
        account_name=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.account_name END,
        verified_at=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.verified_at END,
        last_checked_at=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.last_checked_at END,
        credential_set_id=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.credential_set_id END,
        last_error=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.last_error END,
        last_completed_method=CASE WHEN (auth_connections.auth_context_key=$5 OR $6) THEN auth_connections.last_completed_method END,
        updated_at=clock_timestamp()`,
          [
            input.id,
            input.driverKey,
            input.label,
            JSON.stringify(config),
            hash,
            preserve,
          ],
        );
        await tx.query(
          'INSERT INTO auth_sites(driver_key,config) VALUES($1,$2::jsonb) ON CONFLICT(driver_key) DO UPDATE SET config=EXCLUDED.config',
          [input.driverKey, JSON.stringify(config)],
        );
      });
      return (await store.getConnection(input.id))!;
    },
    async deleteConnection(id: string) {
      if ((await store.members(id)).length)
        throw new CollectionError('AUTH_CONNECTION_IN_USE');
      const connection = await store.getConnection(id);
      await db.transaction(async (tx) => {
        if (connection)
          await tx.query(
            'INSERT INTO auth_sites(driver_key,config) VALUES($1,$2::jsonb) ON CONFLICT(driver_key) DO NOTHING',
            [
              connection.driverKey,
              JSON.stringify(connectionConfig(connection)),
            ],
          );
        await tx.query('DELETE FROM auth_connections WHERE id=$1', [id]);
      });
    },
    async members(id: string) {
      if (options.hasSources === false) return [];
      return (
        await db.query(
          'SELECT id,name,url,use_proxy FROM sources WHERE auth_connection_id=$1 ORDER BY created_at,id',
          [id],
        )
      ).rows.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        url: String(row.url),
        useProxy: Boolean(row.use_proxy),
      }));
    },
    async applicationSecrets(id: string) {
      return (
        await db.query(
          'SELECT key FROM app_settings WHERE starts_with(key,$1) ORDER BY key',
          [`auth:${id}:app:`],
        )
      ).rows.map((row) => String(row.key).slice(`auth:${id}:app:`.length));
    },
    async getApplicationSecret(id: string, name: string) {
      const row = (
        await db.query('SELECT value FROM app_settings WHERE key=$1', [
          `auth:${id}:app:${name}`,
        ])
      ).rows[0];
      return row ? box.decrypt(String(row.value)) : undefined;
    },
    async setApplicationSecret(id: string, name: string, value: string) {
      await db.query(
        'INSERT INTO app_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=clock_timestamp()',
        [`auth:${id}:app:${name}`, box.encrypt(value)],
      );
    },
    async deleteApplicationSecret(id: string, name: string) {
      await db.query('DELETE FROM app_settings WHERE key=$1', [
        `auth:${id}:app:${name}`,
      ]);
    },
    async getCredentials(id: string): Promise<CredentialBundle> {
      const row = (
        await db.query(
          'SELECT credentials_encrypted FROM auth_connections WHERE id=$1',
          [id],
        )
      ).rows[0];
      if (!row?.credentials_encrypted) return {};
      const decrypted = box.decrypt(String(row.credentials_encrypted));
      if (decrypted === undefined)
        throw new CollectionError('AUTH_CREDENTIAL_INVALID');
      try {
        return JSON.parse(decrypted) as CredentialBundle;
      } catch {
        throw new CollectionError('AUTH_CREDENTIAL_INVALID');
      }
    },
    async getCredentialBundle(id: string, name: string) {
      return (await store.getCredentials(id))[name];
    },
    async updateOAuthBundle(input: {
      connectionId: string;
      secretName: string;
      bundle: Record<string, unknown>;
      profileId: string;
      expiresAt: string | null;
      metadata: string;
      credentialSetId: string;
    }) {
      const bundle = await store.getCredentials(input.connectionId);
      if (!bundle[input.secretName])
        throw new CollectionError('SECRET_NOT_FOUND');
      const connection = await store.getConnection(input.connectionId);
      const target = connection?.credentialTargets.find(
        (target) => target.secretName === input.secretName,
      );
      if (!target) throw new CollectionError('AUTH_NOT_FOUND');
      for (const alias of connection!.credentialTargets.filter(
        (item) => item.output === target.output && item.format === 'oauth2',
      )) {
        if (!bundle[alias.secretName]) continue;
        bundle[alias.secretName] = {
          ...bundle[alias.secretName],
          value: JSON.stringify(input.bundle),
          kind: 'oauth2',
          expiresAt: input.expiresAt,
          metadata: input.metadata,
        };
      }
      await db.query(
        `UPDATE auth_connections SET credentials_encrypted=$2,credential_set_id=$3,
        verified_at=clock_timestamp(),last_checked_at=clock_timestamp(),last_error=NULL WHERE id=$1`,
        [input.connectionId, encode(bundle), input.credentialSetId],
      );
    },
    async commitCredentials(input: {
      connection: AuthConnectionRecord;
      driver: LoginDriverRecord;
      method: string;
      values: CredentialCommitValue[];
      verification: 'verified' | 'unverified';
      metadata?: Record<string, unknown>;
      expiresAt?: string | null;
      accountKey?: string;
      accountName?: string;
      allowIdentityReset?: boolean;
      partial?: boolean;
      draft?: boolean;
    }) {
      const { connection } = input;
      const current = await store.getConnection(connection.id);
      if (!input.draft && !current) throw new CollectionError('AUTH_NOT_FOUND');
      if (current && current.authContextKey !== connection.authContextKey)
        throw new CollectionError('AUTH_CONFIGURATION_CHANGED');
      if (
        input.accountKey &&
        current?.accountKey &&
        current.accountKey !== input.accountKey
      )
        throw new CollectionError('AUTH_ACCOUNT_MISMATCH');
      if (
        current?.accountKey &&
        !input.accountKey &&
        !input.partial &&
        !input.allowIdentityReset
      )
        throw new CollectionError('AUTH_IDENTITY_CONFIRMATION_REQUIRED');
      const bundle: CredentialBundle = input.partial
        ? await store.getCredentials(connection.id)
        : {};
      for (const value of input.values)
        bundle[value.secretName] = {
          value: value.value,
          kind:
            value.format === 'oauth2'
              ? 'oauth2'
              : value.format === 'browser_cookies_json'
                ? 'cookies'
                : 'secret',
          expiresAt: input.expiresAt ?? null,
          driverHash: input.driver.codeHash,
          ...(input.metadata
            ? { metadata: JSON.stringify(input.metadata) }
            : {}),
        };
      const verifiedAt =
        input.verification === 'verified' ? new Date().toISOString() : null;
      const accountKey = input.partial
        ? (input.accountKey ?? current?.accountKey ?? null)
        : (input.accountKey ?? null);
      const accountName =
        input.accountName ??
        (input.partial ? current?.accountName : null) ??
        null;
      return db.transaction(async (tx) => {
        await tx.query(
          'INSERT INTO auth_sites(driver_key,config) VALUES($1,$2::jsonb) ON CONFLICT(driver_key) DO NOTHING',
          [connection.driverKey, JSON.stringify(connectionConfig(connection))],
        );
        // A draft may converge on an existing identity; its ID and installation policy remain stable.
        if (input.draft) {
          const result = await tx.query(
            `INSERT INTO auth_connections(id,driver_key,label,config,auth_context_key,account_key,credentials_encrypted,last_completed_method,verified_at,last_checked_at,credential_set_id,account_name)
            VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,clock_timestamp(),$10,$11)
            ON CONFLICT(driver_key,auth_context_key,account_key) DO UPDATE SET
            credentials_encrypted=EXCLUDED.credentials_encrypted,last_completed_method=EXCLUDED.last_completed_method,
            verified_at=EXCLUDED.verified_at,last_checked_at=clock_timestamp(),last_error=NULL,credential_set_id=EXCLUDED.credential_set_id,account_name=EXCLUDED.account_name
            RETURNING id`,
            [
              connection.id,
              connection.driverKey,
              connection.label,
              JSON.stringify(connectionConfig(connection)),
              connection.authContextKey,
              accountKey,
              encode(bundle),
              input.method,
              verifiedAt,
              randomUUID(),
              accountName,
            ],
          );
          return String(result.rows[0].id);
        }
        await tx.query(
          `UPDATE auth_connections SET credentials_encrypted=$2,last_completed_method=$3,
          verified_at=$4,last_checked_at=clock_timestamp(),last_error=NULL,account_key=$5,credential_set_id=$6,account_name=$7 WHERE id=$1`,
          [
            connection.id,
            encode(bundle),
            input.method,
            verifiedAt,
            accountKey,
            randomUUID(),
            accountName,
          ],
        );
        return connection.id;
      });
    },
    async markVerified(
      connection: AuthConnectionRecord,
      verified: boolean,
      accountKey?: string,
      accountName?: string,
    ) {
      if (
        accountKey &&
        connection.accountKey &&
        accountKey !== connection.accountKey
      )
        throw new CollectionError('AUTH_ACCOUNT_MISMATCH');
      if (
        accountKey &&
        (await store.listConnections()).some(
          (item) =>
            item.id !== connection.id &&
            item.driverKey === connection.driverKey &&
            item.authContextKey === connection.authContextKey &&
            item.accountKey === accountKey,
        )
      )
        throw new CollectionError('AUTH_ACCOUNT_EXISTS');
      await db.query(
        'UPDATE auth_connections SET verified_at=CASE WHEN $2::boolean THEN clock_timestamp() END,last_checked_at=clock_timestamp(),last_error=NULL,account_key=COALESCE($3,account_key),account_name=COALESCE($4,account_name) WHERE id=$1',
        [connection.id, verified, accountKey ?? null, accountName ?? null],
      );
    },
    async markFailure(id: string, code: string) {
      await db.query(
        'UPDATE auth_connections SET last_error=$2,last_checked_at=clock_timestamp(),verified_at=NULL WHERE id=$1',
        [id, code],
      );
    },
    async clearCredentials(connection: AuthConnectionRecord) {
      await db.query(
        'UPDATE auth_connections SET credentials_encrypted=NULL,verified_at=NULL,last_checked_at=clock_timestamp(),last_error=NULL,last_completed_method=NULL,credential_set_id=NULL WHERE id=$1',
        [connection.id],
      );
    },
    hash(value: string) {
      return createHash('sha256').update(value).digest('hex');
    },
  };
  return store;
}
export type AuthStore = ReturnType<typeof createAuthStore>;
