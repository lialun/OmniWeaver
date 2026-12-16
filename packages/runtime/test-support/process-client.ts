// Synthetic fixtures, only executed by scripts/test-runtime-standard.ts in
// disposable containers with a new IPC volume and no network or host mounts.
import assert from 'node:assert/strict';
import { createNodeRuntime } from '../src/sandbox.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import type { ExecuteOptions } from '../src/contracts.ts';
const root = '/tmp/fixture';
const upstream = createServer((req, res) => {
  if (req.url === '/package.tgz') res.end(archive);
  else res.end('fixture-ok');
});
await mkdir('/tmp/package');
await writeFile(
  '/tmp/package/package.json',
  JSON.stringify({
    name: 'fixture-module',
    version: '1.0.0',
    main: 'index.js',
  }),
);
await writeFile('/tmp/package/index.js', 'module.exports=42;');
const archive = execFileSync('tar', ['czf', '-', '-C', '/tmp', 'package']);
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const connector: ExecuteOptions['connect'] = async (host) => {
  assert.equal(host, 'fixture.example');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw Error();
  const socket = connect(address.port, '127.0.0.1');
  await once(socket, 'connect');
  return socket;
};
const runtime = createNodeRuntime({
  root,
  installConnect: connector,
  maxConcurrent: 1,
});
for (let i = 0; i < 100 && !(await runtime.status()).available; i++)
  await sleep(100);
assert.equal((await runtime.status()).available, true);
const run = (code: string, opts: Partial<ExecuteOptions> = {}) =>
  runtime.execute({
    input: { x: 41 },
    capabilities: { add: async (args) => Number(args[0]) + 1 },
    contextFactory: '(input,call)=>({input,add:x=>call("add",[x])})',
    prepared: { hash: 'test', code },
    ...opts,
  });
try {
  console.log('Checking isolation and capabilities');
  const result = await run(`import fs from 'node:fs';
    export default async ctx=>({answer:await ctx.add(ctx.input.x),uid:process.getuid(),credential:!!process.env.ONLY_IN_HOST,
      ipc:fs.existsSync('/run/omniweaver/collection.sock'),store:fs.existsSync('/store/fixture'),
      docker:fs.existsSync('/var/run/docker.sock'),
      caps:fs.readFileSync('/proc/self/status','utf8').match(/^CapEff:\\s+([a-f0-9]+)/m)[1]})`);
  assert.deepEqual(result, {
    answer: 42,
    uid: 10001,
    credential: false,
    ipc: false,
    store: false,
    docker: false,
    caps: '0000000000000000',
  });
  console.log('Checking partial workspace commits and separation');
  const write = `import fs from 'node:fs';export default()=>{fs.writeFileSync('state','kept');return process.cwd()}`;
  const read = `import fs from 'node:fs';export default()=>fs.existsSync('state')?fs.readFileSync('state','utf8'):null`;
  assert.equal(await run(write, { workspaceId: 'a' }), '/work/a');
  assert.equal(await run(read, { workspaceId: 'b' }), null);
  assert.equal(await run(read, { workspaceId: 'a' }), 'kept');
  assert.equal(await run(read), null);
  await assert.rejects(
    run(
      write.replace('return process.cwd()', "throw Error('FIXTURE_FAILURE')"),
      { workspaceId: 'b' },
    ),
    /FIXTURE_FAILURE/,
  );
  assert.equal(await run(read, { workspaceId: 'b' }), 'kept');
  console.log('Checking workspace clear');
  await runtime.clearWorkspace('a');
  assert.equal(await run(read, { workspaceId: 'a' }), null);
  console.log('Checking workspace link rejection');
  await assert.rejects(
    run(
      "import fs from 'node:fs';export default()=>{fs.symlinkSync('/store','link');return true}",
      { workspaceId: 'b' },
    ),
    /SANDBOX_STORAGE_INVALID/,
  );
  assert.equal(await run(read, { workspaceId: 'b' }), 'kept');
  console.log('Checking deadline, cancellation and recovery');
  await assert.rejects(
    run('export default()=>{while(true){}}', { limits: { timeoutMs: 350 } }),
    /SANDBOX_TIMEOUT/,
  );
  const abort = new AbortController();
  const pending = run(
    'export default async ctx=>{await ctx.add(1);await new Promise(()=>{})}',
    {
      signal: abort.signal,
      capabilities: {
        add: async () => {
          abort.abort();
          return null;
        },
      },
    },
  );
  await assert.rejects(pending, /EXECUTION_CANCELLED/);
  await run(
    `import {spawn} from 'node:child_process';export default()=>{spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}).unref();return true}`,
  );
  assert.equal(
    await run(
      "import fs from 'node:fs';export default()=>fs.readdirSync('/proc').filter(n=>/^\\d+$/.test(n)&&fs.statSync('/proc/'+n).uid===process.getuid()).length",
    ),
    1,
  );
  console.log('Checking managed egress and isolated npm installation');
  const fetchCode =
    "export default async()=>await (await fetch('http://fixture.example/check')).text()";
  assert.equal(await run(fetchCode, { connect: connector }), 'fixture-ok');
  await assert.rejects(
    run(
      fetchCode
        .replace(').text()', ').text()')
        .replace('async()=>await', 'async()=>{const r=await')
        .replace(
          '.text()',
          ".text();if(r!=='fixture-ok')throw Error('NETWORK_DENIED');return r}",
        ),
    ),
  );
  const deps = {
    prepared: {
      hash: 'module',
      code: "import value from 'fixture-module';export default()=>value",
      dependencies: { 'fixture-module': 'http://fixture.example/package.tgz' },
    },
  };
  assert.equal(await run('', deps), 42);
  assert.equal(await run('', deps), 42);
  console.log('Standard executor checks passed');
} finally {
  upstream.close();
  upstream.closeAllConnections();
}
