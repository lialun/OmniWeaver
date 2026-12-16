import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bootstrap } from '../src/bootstrap.ts';
import { embeddedDatabase } from './helpers.ts';

test('the real host starts empty, activates applications over HTTP and restarts with the saved choices', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ow-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'pg');
  const db = embeddedDatabase(directory);
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  await db.close();
  const apiToken = randomUUID();
  for (const preset of ['empty', 'default']) {
    const app = await bootstrap(
      {
        host: '127.0.0.1',
        port: 0,
        assetsDir: join(root, 'assets'),
        apiToken,
        applicationPreset: preset,
        databaseUrl: directory,
      },
      embeddedDatabase,
    );
    try {
      assert.ok(app.address && typeof app.address !== 'string');
      const origin = 'http://127.0.0.1:' + app.address.port;
      const call = async (path: string, data?: unknown, expected = 200) => {
        const response = await fetch(origin + '/api/' + path, {
          headers: {
            authorization: 'Bearer ' + apiToken,
            'content-type': 'application/json',
          },
          method: data ? 'POST' : 'GET',
          body: data ? JSON.stringify(data) : undefined,
          signal: AbortSignal.timeout(10000),
        });
        assert.equal(response.status, expected, path);
        return response.json();
      };
      let catalog = await call('applications');
      const change = async (id: string, action: string) => {
        catalog = await call('applications', {
          id,
          action,
          revision: catalog.revision,
        });
      };
      if (preset === 'empty') {
        assert.ok(
          catalog.items.every(
            (app: { state: string }) => app.state === 'absent',
          ),
        );
        await call('sources', undefined, 404);
        for (const id of [
          'collection',
          'repair',
          'report',
          'research',
          'accounts',
        ])
          await change(id, 'install');
      }
      for (const path of [
        'sources',
        'report-endpoints',
        'research/tasks',
        'auth/sites',
      ])
        await call(path);
      for (const id of ['research', 'report', 'repair', 'accounts'])
        await change(id, 'disable');
      for (const path of ['report-endpoints', 'research/tasks', 'auth/sites'])
        await call(path, undefined, 404);
      await call('tables');
      await call('sources');
      for (const id of ['accounts', 'repair', 'report', 'research'])
        await change(id, 'enable');
      for (const path of ['report-endpoints', 'research/tasks', 'auth/sites'])
        await call(path);
      assert.equal(
        catalog.items.find((a: { id: string }) => a.id === 'topics').state,
        'absent',
      );
    } finally {
      await app.close();
    }
  }
});
