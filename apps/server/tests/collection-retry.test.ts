import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';

async function fixture(t: TestContext) {
  const { db, engine } = await setup();
  t.after(() => db.close());
  const source = await engine.saveSource({
    name: 'Local test',
    type: 'custom',
    url: 'https://fixture.invalid/private',
    enabled: false,
    intervalSeconds: 60,
    code: 'export default async()=>[]',
  });
  const timing = async (runId: string, attempt: number, seconds: number) => {
    const [r] = (
      await db.query(
        `SELECT consecutive_failures, status,
         extract(epoch from next_run_at-finished_at) AS wait_seconds
       FROM sources s JOIN collection_runs r ON s.id=r.source_id WHERE r.id=$1`,
        [runId],
      )
    ).rows;
    assert.equal(r.status, 'failed');
    assert.equal(Number(r.consecutive_failures), attempt);
    const delay = Number(r.wait_seconds);
    assert.ok(
      delay >= seconds && delay < seconds + 3,
      'delay ' + delay + ' should be ' + seconds,
    );
  };
  return { db, source, timing };
}

test('poll backoff passes only classified facts outside transactions and never handles imports, successes or report deliveries', async (t) => {
  const { db, source, timing } = await fixture(t);
  const calls: unknown[] = [];
  const store = createCollectionStore(db, undefined, async (facts) => {
    calls.push(facts);
    // Embedded PG cannot process this query inside a nested transaction.
    await db.query('SELECT 1');
    return 180 + facts.attempt;
  });
  for (const attempt of [1, 2]) {
    const current = await store.startRun(source);
    await store.fail(
      current.id,
      source.id,
      'COLLECTOR_ERROR:SOURCE_EMPTY: private diagnostic',
      ['private log'],
    );
    assert.deepEqual(calls.at(-1), {
      sourceId: source.id,
      sourceType: 'custom',
      attempt,
      intervalSeconds: 60,
      failureCode: 'SOURCE_EMPTY',
    });
    await timing(current.id, attempt, 180 + attempt);
  }
  const imported = await store.startRun(source, 'import');
  await store.fail(imported.id, source.id, 'IMPORT_FAILED', [], true);
  const successful = await store.startRun(source);
  await store.complete(successful.id, source.id, []);
  assert.equal((await store.getSource(source.id))!.consecutiveFailures, 0);
  await assert.rejects(
    store.fail(successful.id, source.id, 'ALREADY_FINISHED'),
    { code: 'RUN_NOT_ACTIVE' },
  );
  const report = await store.startRun(source, 'report');
  await store.fail(report.id, source.id, 'REPORT_FAILED');
  assert.equal(calls.length, 2);
});

test('invalid or unavailable retry logic keeps the original SQL backoff and still finishes the run', async (t) => {
  const { db, source, timing } = await fixture(t);
  let attempt = 0;
  for (const seconds of [
    undefined,
    1,
    NaN,
    60.5,
    86401,
    Infinity,
    'error',
    86400,
  ]) {
    const store = createCollectionStore(db, undefined, async () => {
      if (seconds === 'error') throw Error('private policy failure');
      return seconds as number | undefined;
    });
    const run = await store.startRun(source);
    const saved = await store.fail(run.id, source.id, 'private diagnostic');
    assert.doesNotMatch(JSON.stringify(saved), /private policy failure/);
    await timing(
      run.id,
      ++attempt,
      seconds === 86400 ? seconds : Math.min(60 * 2 ** (attempt - 1), 3600),
    );
  }
});

test('a stale retry decision never wins over a changed source revision or failure count', async (t) => {
  const { db, source, timing } = await fixture(t);
  for (const mode of ['revision', 'streak']) {
    const store = createCollectionStore(db, undefined, async () => {
      await db.query(
        mode === 'revision'
          ? "UPDATE sources SET updated_at=updated_at+interval '1 microsecond' WHERE id=$1"
          : 'UPDATE sources SET consecutive_failures=4 WHERE id=$1',
        [source.id],
      );
      return 900;
    });
    const run = await store.startRun(source);
    await store.fail(run.id, source.id, 'HTTP_STATUS_503');
    await timing(
      run.id,
      mode === 'revision' ? 1 : 5,
      mode === 'revision' ? 60 : 960,
    );
  }
});

test('a reviewed collection policy changes later waits without affecting previous schedules or other applications', async (t) => {
  const { db, settingsStore, engine } = await setup();
  t.after(() => db.close());
  const { fixtureExecute } = await import('@omniweaver/runtime/testing');
  const { openApplications } = await import('../src/applications/catalog.ts');
  const { installedPolicy } = await import('../src/applications/packages.ts');
  const { createPolicies } = await import('../src/policies/service.ts');
  const { collectionRetry } = await import('../src/source/installation.ts');
  const { createPlatformTools } = await import('../src/ai/tools/index.ts');
  const applications = await openApplications(db, 'empty');
  const policies = createPolicies(settingsStore, fixtureExecute, (key) =>
    installedPolicy(db, key),
  );
  const tools = createPlatformTools({
    applications,
    policies,
  } as import('../src/ai/tools/index.ts').PlatformServices);
  const id = 'collection-retry';
  await applications.change({
    id: 'collection',
    action: 'install',
    revision: 1,
  });
  const runPolicy = collectionRetry(applications, () => policies);
  const store = createCollectionStore(db, undefined, runPolicy);
  const source = await engine.saveSource({
    name: 'shop',
    type: 'custom',
    url: 'https://fixture.invalid/',
    enabled: false,
    intervalSeconds: 60,
    code: 'export default async()=>[]',
  });
  const fail = async () => {
    const run = await store.startRun(source);
    await store.fail(run.id, source.id, 'HTTP_TIMEOUT');
    const [record] = (
      await db.query(
        'SELECT extract(epoch FROM next_run_at-finished_at) AS seconds FROM sources JOIN collection_runs r ON sources.id=r.source_id WHERE r.id=$1',
        [run.id],
      )
    ).rows;
    return Number(record.seconds);
  };
  const initial = await fail();
  assert.ok(initial >= 60 && initial < 63);
  const before = (await store.getSource(source.id))!.nextRunAt;
  const { sample, code } = (await tools.invoke('settings_policy_get', {
    id,
  })) as { sample: unknown; code: string };
  const trial = {
    id,
    sample,
    code: code.replace(
      'const factor =',
      'if(input.failureCode === "HTTP_TIMEOUT") return Math.max(7200,input.intervalSeconds); const factor =',
    ),
  };
  const { hash } = (await tools.invoke('settings_policy_preview', {
    trial,
  })) as { hash: string };
  await tools.invoke('settings_policy_change', {
    operation: {
      action: 'save',
      trial,
      expectedHash: hash,
      expectedRevision: null,
    },
  });
  assert.equal((await store.getSource(source.id))!.nextRunAt, before);
  const later = await fail();
  assert.ok(later >= 7200 && later < 7203);
  for (const value of [1, 86401, 1234.5])
    await assert.rejects(
      policies.preview({ ...trial, code: 'export default ()=>' + value }),
      { code: 'POLICY_INVALID' },
    );
  await applications.change({
    id: 'collection',
    action: 'disable',
    revision: 2,
  });
  assert.equal(
    await runPolicy({
      sourceId: source.id,
      sourceType: 'custom',
      failureCode: 'HTTP_TIMEOUT',
      intervalSeconds: 60,
      attempt: 1,
    }),
    undefined,
  );
});
