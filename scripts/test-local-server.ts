import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHmac, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const root = resolve(import.meta.dirname, '..');
const temporary = await mkdtemp(join(tmpdir(), 'ow-local-server-'));
const override = join(temporary, 'compose.yaml');
const watched = join(temporary, 'contracts.ts');
const original = await readFile(
  join(root, 'packages/runtime/src/contracts.ts'),
  'utf8',
);
await writeFile(watched, original);
const token = randomUUID() + randomUUID();
const project = 'ow-local-' + randomUUID().slice(0, 8);
const args = [
  'compose',
  '--env-file',
  '/dev/null',
  '--project-name',
  project,
  '-f',
  join(root, 'compose.yaml'),
  '-f',
  join(root, 'compose.dev.yaml'),
  '-f',
  override,
  '--profile',
  'app',
];
const env = {
  ...process.env,
  API_TOKEN: token,
  POSTGRES_PASSWORD: 'fixture-only-compose-password',
  COMPOSE_PROFILES: '',
  LOCAL_EMBEDDING: 'false',
  SECRETS_KEY: '',
  PROXY_URL: '',
  // Explicit fixture resolver, also reproducible on Fake-IP development networks.
  // Production resolver policy remains configurable and is never relaxed by this test.
  NETWORK_DNS: 'doh',
  NETWORK_DOH_URL: 'https://dns.alidns.com/resolve',
  NETWORK_DOH_BOOTSTRAP: '223.5.5.5',
  DEV_DATABASE_URL: 'postgresql://omniweaver:fixture-only-compose-password@db:5432/omniweaver',
  PORT: '3000',
};
const exec = promisify(execFile);
async function run(command: string, parameters: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, parameters, {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('LOCAL_SMOKE_COMMAND_FAILED')),
    );
  });
}
await writeFile(
  override,
  `services:
  db:
    ports: !reset []
    volumes: !override
      - type: tmpfs
        target: /var/lib/postgresql/data
      - type: bind
        source: ${JSON.stringify(join(root, 'apps/server/schema.sql'))}
        target: /docker-entrypoint-initdb.d/001-schema.sql
        read_only: true
  server:
    build:
      args:
        INSTALL_OBSCURA: "false"
        INSTALL_CHROME: "false"
    environment:
      BROWSER_PROVIDER: chromium
      PORT: "3000"
    ports: !override
      - "127.0.0.1::3000"
    volumes:
      - runtime:/app/data/runtime
      - executor-docker:/var/lib/docker
      - smoke-assets:/app/data/assets
      - smoke-icons:/app/data/icons
      - smoke-browser:/app/data/browser
      - type: bind
        source: ${JSON.stringify(watched)}
        target: /app/packages/runtime/src/contracts.ts
        read_only: true
volumes:
  smoke-assets:
  smoke-icons:
  smoke-browser:
`,
);
try {
  await run('docker', [...args, 'up', '--build', '-d', 'server']);
  const mapping = (
    await exec('docker', [...args, 'port', 'server', '3000'], {
      cwd: root,
      env,
    })
  ).stdout.trim();
  let origin = 'http://' + mapping;
  let ready = false;
  for (let n = 0; n < 240; n++) {
    try {
      if (
        (await fetch(origin + '/health', { signal: AbortSignal.timeout(1000) }))
          .ok
      ) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(ready, 'local backend did not become ready');
  await writeFile(watched, original + '\n');
  let reloaded = false;
  for (let n = 0; n < 30; n++) {
    const logs = (
      await exec('docker', [...args, 'logs', 'server'], { cwd: root, env })
    ).stdout;
    if (logs.split('OmniWeaver collection API listening on port').length >= 3) {
      reloaded = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(reloaded, 'backend source edit did not hot reload');
  // The old process may still answer health briefly after watch logs the reload.
  // Wait for the replacement before making the first non-idempotent request.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  ready = false;
  for (let n = 0; n < 30; n++) {
    try {
      if ((await fetch(origin + '/health', { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(ready, 'reloaded backend did not become ready');
  async function api(path: string, method = 'GET', value?: unknown) {
    const response = await fetch(origin + '/api' + path, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    assert.ok(response.ok, `API ${method} ${path} failed (${response.status})`);
    return response.json();
  }
  const code = `import fs from 'node:fs'; import isNumber from 'is-number';
    import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';
    export default async (ctx: CollectorContext): Promise<CollectedItem[]> => {
      const count=fs.existsSync('count')?Number(fs.readFileSync('count','utf8'))+1:1;
      fs.writeFileSync('count',String(count));await ctx.log('local isolation smoke');
      return [{externalId:'fixture',content:String(count),extra:{npm:isNumber('12'),hostEnv:process.env.API_TOKEN??null}}];
    };`;
  const source = await api('/sources', 'POST', {
    name: 'Local runtime smoke',
    type: 'api',
    url: 'https://fixture.example/',
    code,
    dependencies: { 'is-number': '7.0.0' },
    enabled: false,
  });
  for (let n = 0; n < 2; n++) {
    const run = await api('/sources/' + source.id + '/run', 'POST');
    assert.equal(run.status, 'succeeded', run.error ?? 'collection failed');
  }
  let items = await api('/sources/' + source.id + '/items');
  assert.equal(items[0].content, '2');
  assert.deepEqual(items[0].extra, { npm: true, hostEnv: null });
  const template = `import type { ReportContext } from '@omniweaver/report-sdk';
    export default (ctx: ReportContext) => {
      const body = ctx.body as {id: string; group: string; text: string};
      return [{externalId: body.group + ':' + body.id, content: body.text, extra: {groupId: body.group}}];
    };`;
  const endpoint = await api('/report-endpoints', 'POST', {
    name: 'Local report smoke',
    authMode: 'hmac-sha1',
    code: template,
  });
  const groups = [];
  for (const group of [1, 2])
    groups.push(
      await api('/sources', 'POST', {
        name: 'Group ' + group,
        type: 'report',
        enabled: true,
        report: {
          endpointId: endpoint.endpoint.id,
          filterCode: `export default (item: any) => item.extra.groupId === '${group}';`,
        },
      }),
    );
  for (const group of [1, 2]) {
    const body = JSON.stringify({
      id: String(group),
      group: String(group),
      text: 'local fixture',
    });
    const signature =
      'sha1=' + createHmac('sha1', endpoint.token).update(body).digest('hex');
    assert.equal(
      (
        await fetch(origin + '/report/' + endpoint.endpoint.id, {
          method: 'POST',
          headers: {
            'x-signature': signature,
            'content-type': 'application/json',
          },
          body,
        })
      ).status,
      202,
    );
  }
  let delivered = false;
  for (let n = 0; n < 60; n++) {
    const rows = await Promise.all(
      groups.map((source) => api('/sources/' + source.id + '/items')),
    );
    if (rows.every((items) => items.length === 1)) {
      assert.equal(rows[0][0].extra.groupId, '1');
      assert.equal(rows[1][0].extra.groupId, '2');
      delivered = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(delivered, 'group reports were not delivered');
  async function settleTask(runId: string) {
    for (let n = 0; n < 180; n++) {
      const value = await api('/task-runs/' + runId);
      if (value.run.status !== 'running') return value;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('TASK_SMOKE_TIMEOUT');
  }
  const taskCode = (body: string) =>
    `import type {TaskContext, Json} from '@omniweaver/task'; export default async function(ctx:TaskContext):Promise<Json>{${body}}`;
  async function startTask(taskId: string, revision: number, options: { input?: unknown; retryRunId?: string } = {}) {
    const requestId = randomUUID();
    const value = { revision, requestId, ...options };
    const first = await api('/tasks/' + taskId + '/run', 'POST', value);
    const second = await api('/tasks/' + taskId + '/run', 'POST', value);
    assert.equal(first.runId, second.runId, 'duplicate submission started another run');
    return first;
  }
  const managedBytes = 'native managed media fixture';
  const unusedBytes = 'native unused media fixture';
  const mediaSource = await api('/sources', 'POST', {
    name: 'Native managed media owner', type: 'custom', url: 'https://fixture.example/media', enabled: false,
    code: `import type{CollectorContext}from '@omniweaver/collector-sdk';export default async(ctx:CollectorContext)=>{
      const asset=await ctx.assets.put({base64:'${Buffer.from(managedBytes).toString('base64')}',contentType:'text/plain'});
      await ctx.assets.put({base64:'${Buffer.from(unusedBytes).toString('base64')}',contentType:'text/plain'});
      return [{externalId:'native-media',attachments:[{assetId:asset.assetId}]}];};`,
  });
  assert.equal((await api('/sources/' + mediaSource.id + '/run', 'POST')).status, 'succeeded');
  const managedId = createHash('sha256').update(managedBytes).digest('hex');
  const unusedId = createHash('sha256').update(unusedBytes).digest('hex');
  async function readManagedMedia(assetId: string) {
    return fetch(origin + '/api/assets/' + assetId, { headers: { authorization: 'Bearer ' + token } });
  }
  const managedResponse = await readManagedMedia(managedId);
  assert.equal(managedResponse.status, 200);
  assert.equal(await managedResponse.text(), managedBytes);
  assert.match(mediaSource.id, /^[0-9a-f-]{36}$/);
  const journal = (await exec('docker', [...args, 'exec', '-T', 'db', 'psql', '-U', 'omniweaver', '-d', 'omniweaver', '-Atc',
    `SELECT asset_id FROM media_cleanup WHERE source_id='${mediaSource.id}' ORDER BY asset_id`], { cwd: root, env })).stdout.trim().split('\n').filter(Boolean);
  assert.ok(!journal.includes(managedId), 'The committed item must retire its write journal.');
  if (!journal.includes(unusedId)) {
    const released = await readManagedMedia(unusedId);
    assert.equal(released.status, 404, 'Unused bytes need either a pending owner or completed reclamation.');
    await released.arrayBuffer();
  }
  console.log('Managed media smoke: current-source Node/gVisor writes, binary reads and durable journal handoff passed.');
  const stagingName = '.incoming-' + randomUUID();
  await exec('docker', [...args, 'exec', '-T', 'server', 'node', '-e',
    `require('node:fs').writeFileSync('/app/data/assets/${stagingName}', 'startup staging fixture')`], { cwd: root, env });

  const longContent = 'Original 😀 paragraph.\n'.repeat(10_000) + 'COMPLETE_TAIL';
  const largeSource = await api('/sources', 'POST', {
    name: 'Large original-text fixture', type: 'custom', url: 'https://fixture.example/large', enabled: false,
    code: `export default async()=>[{externalId:'long',title:'Long original',content:'Original 😀 paragraph.\\n'.repeat(10000)+'COMPLETE_TAIL',contentHtml:'<p>Unrelated HTML</p>'.repeat(40000)}];`,
  });
  assert.equal((await api('/sources/' + largeSource.id + '/run', 'POST')).status, 'succeeded');
  const [largeItem] = await api('/sources/' + largeSource.id + '/items');
  const textTask = await api('/tasks', 'POST', { definition: {
    name: 'Read complete large text', input: { id: largeItem.id },
    nodes: [{ id: 'read', name: 'Read original segments', tools: ['items_read_text'], code: taskCode(`
      const id=(ctx.input as {id:string}).id;
      let offset:number|null=0, hash:string|undefined, text='';
      while(offset!==null){
        const part=await ctx.tools.call('items_read_text',{id,offset,limit:32000,...(hash?{contentHash:hash}:{})}) as {text:string;nextOffset:number|null;item:{contentHash:string}};
        hash=part.item.contentHash;text+=part.text;offset=part.nextOffset;
      }
      return ctx.results.save('complete','Complete text',{chars:text.length,tail:text.slice(-13),hostEnv:process.env.API_TOKEN??null});
    `) }],
  } });
  const readDone = await settleTask((await startTask(textTask.taskId, 1)).runId);
  assert.equal(readDone.run.status, 'succeeded');
  assert.equal(readDone.results[0].content.chars, longContent.length);
  assert.equal(readDone.results[0].content.tail, 'COMPLETE_TAIL');
  assert.equal(readDone.results[0].content.hostEnv, null);
  console.log('Task smoke: real sandbox read the complete large body with version-pinned segments.');
  const partial = await api('/tasks', 'POST', { definition: {
    name: 'Bounded partial processing', input: [{ key: 'one', amount: 3 }, { key: 'bad', amount: -1 }, { key: 'two', amount: 5 }],
    nodes: [{ id: 'each', name: 'Validate each row before writing', forEach: { source: { source: 'input' }, onError: 'continue' },
      inputSchema: { type: 'object', properties: { key: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, required: ['key', 'amount'] },
      code: taskCode(`const row=ctx.input as {key:string;amount:number};await ctx.data.put('accepted',row.key,{title:row.key,value:row});return row;`) }],
  } });
  const partialDone = await settleTask((await startTask(partial.taskId, 1)).runId);
  assert.equal(partialDone.run.status, 'succeeded');
  assert.equal(partialDone.run.itemFailures, 1);
  assert.deepEqual(partialDone.run.steps[0].iterations.map((item: { status: string }) => item.status), ['succeeded', 'failed', 'succeeded']);
  assert.equal((await api('/tasks/' + partial.taskId + '/data?dataset=accepted')).items.length, 2);

  for (const id of ['smoke_inputs', 'smoke_outputs'])
    await api('/tables', 'POST', { definition: {
      id, title: id, schema: { type: 'object', properties: { amount: { type: 'integer' } }, required: ['amount'], additionalProperties: false },
    } });
  const writeBody = `const change=ctx.tableEvent!.changes[0];await ctx.tools.call('table_rows_put',{tableId:'smoke_outputs',key:change.key,value:change.value});`;
  const consumer = await api('/tasks', 'POST', { definition: {
    name: 'Recoverable table consumer', enabled: false, onTable: { tableId: 'smoke_inputs', batchSize: 1 },
    nodes: [{ id: 'consume', name: 'Write and wait', tools: ['table_rows_put'], tables: [{ id: 'smoke_outputs', access: 'write' }],
      code: taskCode(writeBody + `await ctx.fail('TASK_FIXTURE_REPAIR','修复后重试此批次。');return null;`) }],
  } });
  const initialCursor = (await api('/tasks/' + consumer.taskId)).task.tableCursor;
  await api('/tables/smoke_inputs/rows', 'PUT', { key: 'first', value: { amount: 3 } });
  const failed = await settleTask((await startTask(consumer.taskId, 1)).runId);
  assert.equal(failed.run.status, 'failed');
  assert.equal(failed.run.steps[0].errorMessage, '修复后重试此批次。');
  const afterFailed = await api('/tasks/' + consumer.taskId);
  assert.notEqual(afterFailed.task.tableCursor, initialCursor, 'Durable admission must acknowledge the claimed input even if execution fails.');
  assert.equal(afterFailed.tableBacklog.count, 0);
  const slowDefinition = structuredClone(afterFailed.task.definition);
  slowDefinition.nodes[0].code = taskCode(writeBody + 'await new Promise(r=>setTimeout(r,60000));return ctx.tableEvent;');
  const updated = await api('/tasks/' + consumer.taskId, 'PUT', { revision: 1, definition: slowDefinition });
  const cancelled = await startTask(consumer.taskId, updated.revision, { retryRunId: failed.run.id });
  await api('/task-runs/' + cancelled.runId + '/cancel', 'POST');
  assert.equal((await settleTask(cancelled.runId)).run.status, 'cancelled');
  assert.equal((await api('/tasks/' + consumer.taskId)).task.tableCursor, afterFailed.task.tableCursor);
  const restarting = await startTask(consumer.taskId, updated.revision, { retryRunId: cancelled.runId });
  let effectCommitted = false;
  for (let n = 0; n < 100; n++) {
    const running = await api('/task-runs/' + restarting.runId);
    if (running.run.steps[0].events.some((event: { name: string; status: string }) => event.name === 'table_rows_put' && event.status === 'succeeded')) {
      effectCommitted = true; break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(effectCommitted, 'restart did not exercise an already committed task effect');
  // A warm restart must not build/pull, even when the registry is unavailable.
  // Intercept only registry-facing commands inside this disposable trusted host.
  await run('docker', [
    ...args,
    'exec',
    '-T',
    'server',
    'sh',
    '-c',
    `mv /usr/local/bin/docker /usr/local/bin/docker.real
cat > /usr/local/bin/docker <<'SH'
#!/bin/sh
case "$1" in build|pull) echo 'UNEXPECTED_REGISTRY_ACCESS' >&2; exit 1;; esac
exec /usr/local/bin/docker.real "$@"
SH
chmod +x /usr/local/bin/docker`,
  ]);
  await run('docker', [...args, 'restart', 'server']);
  // Docker may allocate a new host port when restarting an ephemeral mapping.
  origin =
    'http://' +
    (
      await exec('docker', [...args, 'port', 'server', '3000'], {
        cwd: root,
        env,
      })
    ).stdout.trim();
  ready = false;
  for (let n = 0; n < 120; n++) {
    try {
      if (
        (await fetch(origin + '/health', { signal: AbortSignal.timeout(1000) }))
          .ok
      ) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(ready, 'backend did not restart');
  await exec('docker', [...args, 'exec', '-T', 'server', 'node', '-e',
    `if(require('node:fs').existsSync('/app/data/assets/${stagingName}'))process.exit(1)`], { cwd: root, env });
  const retainedMedia = await readManagedMedia(managedId);
  assert.equal(retainedMedia.status, 200);
  assert.equal(await retainedMedia.text(), managedBytes);
  console.log('Managed media smoke: real Node/gVisor asset writes handed off atomically; restart recovered staging and preserved the committed file.');

  const stopped = await api('/task-runs/' + restarting.runId);
  assert.ok(['cancelled', 'interrupted'].includes(stopped.run.status));
  const afterRestart = await api('/tasks/' + consumer.taskId);
  assert.equal(afterRestart.task.tableCursor, afterFailed.task.tableCursor);
  assert.deepEqual(stopped.run.tableEvent.changes, failed.run.tableEvent.changes);
  afterRestart.task.definition.nodes[0].code = taskCode(writeBody + 'return ctx.tableEvent;');
  afterRestart.task.definition.enabled = false;
  const repaired = await api('/tasks/' + consumer.taskId, 'PUT', { revision: updated.revision, definition: afterRestart.task.definition });
  const retried = await settleTask((await startTask(consumer.taskId, repaired.revision, { retryRunId: stopped.run.id })).runId);
  assert.equal(retried.run.status, 'succeeded');
  assert.equal(retried.run.retryOfRunId, stopped.run.id);
  assert.deepEqual(retried.run.tableEvent.changes, failed.run.tableEvent.changes);
  assert.equal((await api('/tasks/' + consumer.taskId)).task.tableCursor, afterFailed.task.tableCursor);
  afterRestart.task.definition.enabled = true;
  const resumedConsumer = await api('/tasks/' + consumer.taskId, 'PUT', { revision: repaired.revision, definition: afterRestart.task.definition });
  await api('/tables/smoke_inputs/rows', 'PUT', { key: 'second', value: { amount: 5 } });
  let automatic = false;
  for (let n = 0; n < 120; n++) {
    const current = await api('/tasks/' + consumer.taskId);
    for (const run of current.runs) {
      if (run.trigger === 'table' && run.status === 'succeeded') {
        const detail = await api('/task-runs/' + run.id);
        if (detail.run.tableEvent.changes.some((change: { key: string }) => change.key === 'second')) automatic = true;
      }
    }
    if (automatic) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(automatic, 'successful retry did not resume automatic consumption');
  const output = await api('/tables/smoke_outputs/rows');
  assert.deepEqual(output.items.map((row: { key: string }) => row.key).sort(), ['first', 'second']);
  const stale = await fetch(origin + '/api/tasks/' + consumer.taskId, { method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1, definition: afterRestart.task.definition }) });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'TASK_REVISION_CONFLICT');
  await api('/tasks/' + consumer.taskId, 'DELETE', {revision:resumedConsumer.revision});
  assert.equal((await api('/tables/smoke_outputs/rows')).items.length, 2);
  console.log('Task smoke: admitted input retained its durable snapshot; cancelled/interrupted explicit retries preserved the cursor; later automatic input and independent table lifetime remained correct.');
  assert.equal(
    (await api('/sources/' + source.id + '/run', 'POST')).status,
    'succeeded',
  );
  items = await api('/sources/' + source.id + '/items');
  assert.equal(items[0].content, '3');
  console.log(
    'Local backend smoke passed: real API, PostgreSQL, gVisor, npm, signed reports, complete large-text reads, tasks/tables, cancellation, revision conflicts, repair/retry and restart.',
  );
} finally {
  await exec('docker', [...args, 'down', '--volumes', '--remove-orphans'], {
    cwd: root,
    env,
    timeout: 60000,
  }).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
}
