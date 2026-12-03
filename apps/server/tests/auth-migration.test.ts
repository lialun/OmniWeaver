import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { embeddedDatabase } from './helpers.ts';
import { createSecretBox } from '../src/persistence/secrets.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { migrateAuthConnections } from '../../../scripts/migrate-auth-connections.ts';

const secretOptions = { apiToken: 'migration-fixture-only' };
const declaration = {
  name: 'demo',
  label: 'Demo',
  definition: {
    apiVersion: 1,
    methods: [
      {
        id: 'token',
        label: 'Token',
        verification: 'optional',
        outputs: ['token'],
        requiredCapabilities: [],
      },
    ],
    outputs: [
      { name: 'token', label: 'Token', kind: 'secret', required: true },
    ],
    defaultMethod: 'token',
    requiredCapabilities: [],
  },
  code: `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth'; export default async function auth(ctx:AuthContext):Promise<AuthOutput>{return {outcome:'fail',code:'FIXTURE',message:'测试'};}`,
  params: {},
  policy: {
    network: [],
    browserOrigins: [],
    cookieDomains: [],
    externalOrigins: [],
    callbackIssuers: [],
  },
  credentialTargets: [
    {
      output: 'token',
      secretName: 'token',
      format: 'secret',
      useAt: ['https://example.com'],
    },
  ],
  oauthProfiles: [],
  defaultMethod: 'token',
  useProxy: false,
};
async function legacy() {
  const db = embeddedDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  // Only legacy columns are added to the canonical schema; no second schema definition.
  await db.exec(`ALTER TABLE sources ADD COLUMN auth jsonb, ADD COLUMN login_status text, ADD COLUMN login_error text;
    ALTER TABLE platform_adapters ADD COLUMN auth jsonb;
    ALTER TABLE source_secrets ADD COLUMN kind text, ADD COLUMN encrypted_metadata text, ADD COLUMN expires_at timestamptz, ADD COLUMN verified_at timestamptz, ADD COLUMN driver_hash text;`);
  const box = createSecretBox(secretOptions);
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids) {
    await db.query(
      `INSERT INTO sources(id,name,url,type,code,code_hash,interval_seconds,auth) VALUES($1,'Fixture','https://example.com','custom','export default async function(){return []}','hash',300,$2::jsonb)`,
      [id, JSON.stringify({ name: 'demo' })],
    );
    await db.query(
      `INSERT INTO source_secrets(source_id,name,value,kind,verified_at) VALUES($1,'token',$2,'secret',now()),($1,'unrelated',$3,'secret',null)`,
      [id, box.encrypt('original-token'), box.encrypt('other-secret')],
    );
  }
  await db.query(
    `INSERT INTO platform_adapters(key,name,description,code,auth) VALUES('demo','Demo','','export const fixture=1',$1::jsonb)`,
    [JSON.stringify(declaration)],
  );
  return { db, box, ids };
}
test('legacy replicas become one encrypted connection, preserve generic secrets and replay safely', async () => {
  const { db, ids } = await legacy();
  try {
    assert.deepEqual(await migrateAuthConnections(db, secretOptions), {
      drivers: 1,
      connections: 1,
      sources: 2,
      alreadyCurrent: false,
    });
    const store = createAuthStore(db, secretOptions);
    const connections = await store.listConnections();
    assert.equal(connections.length, 1);
    assert.equal(
      (await store.getCredentials(connections[0].id)).token.value,
      'original-token',
    );
    const sources = (
      await db.query('SELECT auth_driver_key,auth_connection_id FROM sources')
    ).rows;
    assert.ok(
      sources.every(
        (row) =>
          row.auth_driver_key === 'demo' &&
          row.auth_connection_id === connections[0].id,
      ),
    );
    assert.equal(
      (await db.query("SELECT * FROM source_secrets WHERE name='token'")).rows
        .length,
      0,
    );
    assert.equal(
      (await db.query("SELECT * FROM source_secrets WHERE name='unrelated'"))
        .rows.length,
      ids.length,
    );
    assert.deepEqual(
      (await db.query('SELECT auth_requirement FROM platform_adapters')).rows[0]
        .auth_requirement,
      { driverKey: 'demo' },
    );
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM information_schema.columns WHERE table_name='sources' AND column_name='auth'",
        )
      ).rows.length,
      0,
    );
    assert.equal(
      (await migrateAuthConnections(db, secretOptions)).alreadyCurrent,
      true,
    );
    assert.equal((await store.listConnections()).length, 1);
  } finally {
    await db.close();
  }
});
test('conflicting legacy credentials roll back conversion without deleting old columns or values', async () => {
  const { db, box, ids } = await legacy();
  try {
    await db.query(
      "UPDATE source_secrets SET value=$2 WHERE source_id=$1 AND name='token'",
      [ids[1], box.encrypt('different-token')],
    );
    await assert.rejects(migrateAuthConnections(db, secretOptions), {
      code: 'AUTH_MIGRATION_CONFLICT',
    });
    assert.equal((await db.query('SELECT auth FROM sources')).rows.length, 2);
    assert.equal(
      (await db.query('SELECT * FROM auth_connections')).rows.length,
      0,
    );
    assert.equal(
      (await db.query('SELECT * FROM source_secrets')).rows.length,
      4,
    );
  } finally {
    await db.close();
  }
});
test('divergent authorization policies are not silently selected from same-name declarations', async () => {
  const { db, ids } = await legacy();
  try {
    await db.query('UPDATE sources SET auth=$2::jsonb WHERE id=$1', [
      ids[0],
      JSON.stringify({
        ...declaration,
        credentialTargets: [
          {
            ...declaration.credentialTargets[0],
            useAt: ['https://other.example.com'],
          },
        ],
      }),
    ]);
    await assert.rejects(migrateAuthConnections(db, secretOptions), {
      code: 'AUTH_MIGRATION_CONFLICT',
    });
    assert.equal(
      (await db.query('SELECT * FROM auth_connections')).rows.length,
      0,
    );
  } finally {
    await db.close();
  }
});
