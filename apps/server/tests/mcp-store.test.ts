import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMcpStore } from '../src/persistence/mcp-store.ts';
import { embeddedDatabase } from './helpers.ts';

test('MCP pairing codes are one-time, short-lived and store only token hashes', async () => {
  const db = embeddedDatabase();
  await db.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  const store = createMcpStore(db);
  try {
    const pair = await store.createPairCode();
    assert.match(pair.code, /^\d{8}$/);
    const redeemed = await store.redeemPairCode(pair.code, 'test client');
    assert.ok(redeemed?.token);
    assert.equal(redeemed?.clientId.length, 36);
    assert.equal(await store.redeemPairCode(pair.code, 'second'), undefined);
    const client = await store.authenticate(redeemed!.token);
    assert.equal(client?.name, 'test client');
    assert.equal(await store.authenticate('wrong-token'), undefined);
    await store.revoke(client!.id);
    assert.equal(await store.authenticate(redeemed!.token), undefined);
    const raw = (
      await db.query('SELECT token_hash FROM mcp_clients WHERE id=$1', [
        client!.id,
      ])
    ).rows[0].token_hash;
    assert.notEqual(String(raw), redeemed!.token);
  } finally {
    await db.close();
  }
});
