import {tempPostgres} from './temp-postgres.ts';
import pg from 'pg';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { bootstrap } from '../apps/server/src/bootstrap.ts';
const root = resolve(import.meta.dirname, '..');
const command = promisify(execFile);
const abort = new AbortController();
const cancel = () => abort.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
const run = (program: string, args: string[]) =>
  command(program, args, { signal: abort.signal });
const name = 'ow-bootstrap-' + randomUUID();
const temporary = await mkdtemp(join(tmpdir(), 'ow-bootstrap-'));
let pool: pg.Pool | undefined;
let app: Awaited<ReturnType<typeof bootstrap>> | undefined;
const originalInterval = globalThis.setInterval;
const originalClear = globalThis.clearInterval;
const intervals = new Set<ReturnType<typeof setInterval>>();
let cancelStartup: (() => void) | undefined;
const bin=process.env.OMNIWEAVER_POSTGRES_TEST_BIN;
let local: Awaited<ReturnType<typeof tempPostgres>>|undefined;
try {
  let url:string;
  if(bin){
    local=await tempPostgres(bin);
    url=local.url;
    abort.signal.throwIfAborted();
  }else{
    await run('docker', [
      'run',
      '--rm',
      '-d',
      '--name',
      name,
      '-p',
      '127.0.0.1::5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_PASSWORD=fixture-only',
      '-e',
      'POSTGRES_DB=fixture',
      process.env.OMNIWEAVER_POSTGRES_SMOKE_IMAGE ?? 'postgres:17-bookworm',
    ]);
    const port = Number(
      (await run('docker', ['port', name, '5432/tcp'])).stdout
        .trim()
        .split(':')
        .at(-1),
    );
    url = `postgresql://postgres:fixture-only@127.0.0.1:${port}/fixture`;
  }
  pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 500 });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    abort.signal.throwIfAborted();
    try {
      const r = await pool.query(
        "SELECT true AS ready",
      );
      if (r.rows[0].ready) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) throw Error('FIXTURE_DB_NOT_READY');
  await pool.query(await readFile(join(root, 'apps/server/schema.sql'), 'utf8'));
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = originalInterval(...args);
    intervals.add(timer);
    if (args[1] === 60_000 && cancelStartup) {
      const cancel = cancelStartup;
      cancelStartup = undefined;
      queueMicrotask(cancel);
    }
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer: ReturnType<typeof setInterval>) => {
    intervals.delete(timer);
    originalClear(timer);
  }) as typeof clearInterval;
  const config = {
    databaseUrl: url + (bin?'&':'?')+'application_name=ow-bootstrap-fixture',
    apiToken: 'fixture-only-bootstrap-token-32-characters',
    host: '127.0.0.1',
    port: 0,
    assetsDir: join(temporary, 'assets'),
    proxyUrl: 'http://127.0.0.1:1',
  };
  await pool.query('ALTER TABLE application_installation RENAME COLUMN view_titles TO fixture_previous_titles');
  await assert.rejects(bootstrap(config),/DATABASE_SCHEMA_MISSING: missing application_view_titles/);
  await pool.query(await readFile(join(root,'apps/server/schema.sql'),'utf8'));
  assert.deepEqual((await pool.query('SELECT view_titles FROM application_installation')).rows[0].view_titles,{});
  await pool.query('ALTER TABLE application_installation RENAME COLUMN operation_overrides TO fixture_previous_operations');
  await assert.rejects(bootstrap(config),/DATABASE_SCHEMA_MISSING: missing application_operations/);
  await pool.query('ALTER TABLE application_installation RENAME COLUMN fixture_previous_operations TO operation_overrides');
  await pool.query('ALTER TABLE application_installation RENAME COLUMN view_sections TO fixture_previous_sections');
  await assert.rejects(bootstrap(config),/DATABASE_SCHEMA_MISSING: missing application_view_sections/);
  await pool.query(await readFile(join(root,'apps/server/schema.sql'),'utf8'));
  assert.deepEqual((await pool.query('SELECT view_sections FROM application_installation')).rows[0].view_sections,{});
  for (const feature of ['report_owner', 'owner_key'] as const) {
    await pool.query(feature === 'report_owner'
      ? 'ALTER TABLE media_cleanup ALTER COLUMN source_id SET NOT NULL'
      : 'DROP INDEX media_cleanup_owner_asset');
    await assert.rejects(bootstrap(config), new RegExp(`DATABASE_SCHEMA_MISSING: missing media_cleanup_${feature}`));
    assert.equal(intervals.size, 0);
    await pool.query(await readFile(join(root, 'apps/server/schema.sql'), 'utf8'));
    console.log(JSON.stringify({ case: `outdated-media-${feature}`, timers: intervals.size }));
  }
  await assert.rejects(
    bootstrap({ ...config, browserEgressUrl: 'invalid-fixture' }),
    /BROWSER_EGRESS_CONFIG_INVALID/,
  );
  assert.equal(intervals.size, 0);
  console.log(
    JSON.stringify({ case: 'early-failure', timers: intervals.size }),
  );
  const occupied = createServer();
  await new Promise<void>((r) => occupied.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      bootstrap({
        ...config,
        port: (occupied.address() as { port: number }).port,
      }),
      { code: 'EADDRINUSE' },
    );
  } finally {
    await new Promise<void>((r) => occupied.close(() => r()));
  }
  assert.equal(intervals.size, 0);
  console.log(
    JSON.stringify({ case: 'late-listen-failure', timers: intervals.size }),
  );
  const startup = new AbortController();
  const cancelled = new Error('FIXTURE_STARTUP_CANCELLED');
  cancelStartup = () => startup.abort(cancelled);
  await assert.rejects(
    bootstrap({ ...config, signal: startup.signal }).then((value) => {
      app = value;
      return value;
    }),
    (error) => error === cancelled,
  );
  assert.equal(intervals.size, 0);
  console.log(
    JSON.stringify({ case: 'cancel-during-startup', timers: intervals.size }),
  );
  cancelStartup = undefined;
  // Hold a startup query, then deliver the real process signal before the
  // HTTP listener exists. The entry point must already own SIGTERM here.
  const blocker = await pool.connect();
  const processPort = createServer();
  await new Promise<void>((resolve) =>
    processPort.listen(0, '127.0.0.1', resolve),
  );
  let child: ReturnType<typeof spawn> | undefined;
  let exited:
    Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      'LOCK TABLE agent_conversations IN ACCESS EXCLUSIVE MODE',
    );
    child = spawn(process.execPath, [join(root, 'apps/server/src/main.ts')], {
      cwd: root,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH ?? '',
        DATABASE_URL: url + (bin?'&':'?')+'application_name=ow-main-signal-fixture',
        API_TOKEN: config.apiToken,
        HOST: '127.0.0.1',
        PORT: String((processPort.address() as { port: number }).port),
        ASSETS_DIR: join(temporary, 'process-assets'),
      },
    });
    const current = child;
    exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      current.once('error', reject);
      current.once('exit', (code, signal) => resolve({ code, signal }));
    });
    void exited.catch(() => {});
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      abort.signal.throwIfAborted();
      const result = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name='ow-main-signal-fixture' AND wait_event_type='Lock'",
      );
      if (result.rows.length) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(waiting, true, 'the process must reach asynchronous startup');
    child.kill('SIGTERM');
    await blocker.query('ROLLBACK');
    const result = await Promise.race([
      exited,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(Error('STARTUP_SIGNAL_DRAIN_TIMEOUT')),
          5000,
        ).unref(),
      ),
    ]);
    assert.deepEqual(result, { code: 0, signal: null });
    console.log(
      JSON.stringify({ case: 'sigterm-during-startup', exitCode: result.code }),
    );
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    blocker.release();
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await exited?.catch(() => {});
    await new Promise<void>((resolve) => processPort.close(() => resolve()));
  }
  abort.signal.throwIfAborted();
  app = await bootstrap(config);
  abort.signal.throwIfAborted();
  assert.ok(intervals.size > 0);
  const first = app.close();
  assert.equal(first, app.close());
  await first;
  app = undefined;
  assert.equal(intervals.size, 0);
  // pool.end() finishes the local sockets before PostgreSQL necessarily
  // consumes their termination messages. Observe server-side convergence,
  // while a genuinely retained pool must still fail the bounded check.
  let connections = -1;
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name='ow-bootstrap-fixture'",
    );
    connections = result.rows[0].n;
    if (connections === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(connections, 0);
  console.log(
    JSON.stringify({
      case: 'normal-close',
      timers: intervals.size,
      connections,
    }),
  );
  // Removing one optional table must not take unrelated apps or the owner's
  // management entry down. Repairing the schema restores the saved choices.
  const original = (await pool.query('SELECT * FROM application_installation')).rows;
  for (const missing of ['source_repairs','collection_runs','auth_connections',null]) {
    if (missing) await pool.query('ALTER TABLE '+missing+' RENAME TO isolated_'+missing);
    app = await bootstrap(config);
    const address = app.address;
    assert.ok(address && typeof address !== 'string');
    const get = async (path:string) => fetch('http://127.0.0.1:'+address.port+'/api/'+path,{
      headers:{authorization:'Bearer '+config.apiToken},signal:AbortSignal.timeout(10000),
    });
    const {items}=await (await get('applications')).json();
    const state=(id:string)=>items.find((a:{id:string})=>a.id===id).state;
    assert.equal(state('repair'),missing && missing!=='auth_connections'?'unavailable':'enabled');
    assert.equal(state('accounts'),missing==='auth_connections'?'unavailable':'enabled');
    if (missing==='auth_connections') {
      assert.equal((await get('auth/sites')).status,404);
      assert.equal((await get('sources')).status,200);
    }
    assert.equal(state('collection'),missing==='collection_runs'?'unavailable':'enabled');
    assert.equal(state('topics'),'enabled');
    assert.equal((await get('tables')).status,200);
    if (missing==='collection_runs') assert.equal((await get('sources')).status,404);
    await app.close();
    app=undefined;
    assert.equal(intervals.size,0);
    if (missing) await pool.query('ALTER TABLE isolated_'+missing+' RENAME TO '+missing);
    assert.deepEqual((await pool.query('SELECT * FROM application_installation')).rows,original);
    console.log(JSON.stringify({case:'application-storage-isolation',missing}));
  }
  // Prove a bare instance starts without executing or querying any application tables.
  await pool.query('CREATE DATABASE core_only');
  const bareUrl = new URL(config.databaseUrl);
  bareUrl.pathname='/core_only';
  const bare = new pg.Client({connectionString:bareUrl.href});
  await bare.connect();
  try{
    await bare.query(await readFile(join(root,'apps/server/schema.sql'),'utf8'));
    for(const table of ['auth_sites','auth_drivers','auth_connections','sources','source_repairs','research_tasks','research_runs','research_candidates',
      'item_translations','collected_items','collected_item_exclusions','collection_runs','collection_changes',
      'collection_change_clock','collection_priority_receipts','platform_adapters','topics','topic_tasks','topic_research_tasks',
      'report_endpoints','report_receipts','report_deliveries','storage_retention','source_secrets']){
      await bare.query('ALTER TABLE '+table+' RENAME TO detached_'+table);
    }
    for(const applicationPreset of ['empty','default']){
      app=await bootstrap({...config,applicationPreset,databaseUrl:bareUrl.href});
      const installed=await bare.query('SELECT id FROM application_packages');
      assert.deepEqual(installed.rows.map(r=>r.id),applicationPreset==='empty'?[]:['workflows']);
      const address=app.address;
      assert.ok(address && typeof address !== 'string');
      const call=async (path:string,method:string,body:unknown)=>{
        const res=await fetch('http://127.0.0.1:'+address.port+'/api/'+path,{
          method, headers:{authorization:'Bearer '+config.apiToken,'content-type':'application/json'},
          body:JSON.stringify(body),signal:AbortSignal.timeout(15000),
        });
        if(!res.ok)throw Error('BARE_'+method+'_'+path.split('/')[0]+'_'+res.status);
        return res.json();
      };
      const {table}=await call('tables','POST',{definition:{id:'sales',title:'Sales',schema:{type:'object'}}});
      await assert.rejects(call('tasks','POST',{}),/BARE_POST_tasks_404/);
      const catalog=await call('applications','GET',undefined);
      const opened=await call('applications','POST',{id:'workflows',revision:catalog.revision,action:'install'});
      const task=await call('tasks','POST',{definition:{name:'Summary',nodes:[{id:'total',name:'Total',code:'export default ()=>22'}]}});
      await call('tasks/'+task.taskId,'DELETE',{revision:task.revision});
      await call('applications','POST',{id:'workflows',revision:opened.revision,action:'uninstall'});
      await call('tables/sales','DELETE',{revision:table.revision});
      await app.close();
      app=undefined;
      assert.equal(intervals.size,0);
    }
    console.log(JSON.stringify({case:'bare-platform-restart',timers:intervals.size}));
  }finally{await bare.end();}
} finally {
  await Promise.allSettled([app?.close(), pool?.end()]);
  for (const timer of intervals) originalClear(timer);
  globalThis.setInterval = originalInterval;
  globalThis.clearInterval = originalClear;
  if(local)await local.close();
  else if(!bin) await command('docker', ['rm', '-f', name]).catch(() => {});
  await rm(temporary, { recursive: true, force: true });
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
  if (abort.signal.aborted) process.exitCode = 1;
}
