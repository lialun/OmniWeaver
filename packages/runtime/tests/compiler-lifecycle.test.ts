import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compile } from '../src/index.ts';

const contract = {
  moduleName: '@fixture/compiler',
  declarations: 'export {};',
  entryCheck:
    "import entry from './entry.js'; const check:()=>Promise<unknown[]>=entry;",
};
const costly = (size: number) =>
  `type Tuple<T extends unknown[] = []> = T['length'] extends ${size} ? T : Tuple<[...T, 0]>; type Result = Tuple; export default async()=>[];`;

test('expensive type analysis cannot exhaust the host heap or stop its event loop, and later compilation still works', async () => {
  // The old compiler fatally exhausted this entire process on 135 bytes of
  // otherwise legal source. Keep that counterexample in a bounded owned child.
  const code = `
    import {compile} from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
    const contract=${JSON.stringify(contract)};
    await compile('export default async()=>[];',contract);
    let ticked=false;
    const timer=setTimeout(()=>{ticked=true;},100);
    let failure;
    try {await compile(${JSON.stringify(costly(999))},contract);}
    catch(error){failure={name:error.name,message:error.message};}
    clearTimeout(timer);
    const recovered=await compile('export default async()=>[1];',contract);
    console.log(JSON.stringify({failure,ticked,recovered:Boolean(recovered.hash)}));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--max-old-space-size=256', '--input-type=module', '--eval', code],
    { timeout: 10_000, maxBuffer: 64 * 1024 },
  );
  const result = JSON.parse(stdout);
  assert.deepEqual(result.failure, {
    name: 'CompilationError',
    message: 'TYPE_ERROR: Compilation memory budget exceeded.',
  });
  assert.equal(result.ticked, true);
  assert.equal(result.recovered, true);
});

test('one cancelled compiler caller cannot cancel another caller sharing its code', async () => {
  const abort = new AbortController();
  const source = costly(500);
  const first = compile(source, contract, { signal: abort.signal });
  const rejected = assert.rejects(first, { message: 'EXECUTION_CANCELLED' });
  const second = compile(source, contract);
  abort.abort(new Error('PRIVATE_ABORT_SENTINEL'));
  await rejected;
  const prepared = await second;
  assert.match(prepared.code, /export/);
  prepared.dependencies!.changed = 'caller mutation';
  assert.equal(
    (await compile(source, contract)).dependencies?.changed,
    undefined,
  );
});

test('last-owner cancellation drains workers and pending admission without poisoning a replacement job', async () => {
  const aborts = Array.from({ length: 128 }, () => new AbortController());
  const jobs = aborts.map((abort, index) =>
    compile(`/* admission ${index} */ export default async()=>[];`, contract, {
      signal: abort.signal,
    }).catch((error) => error),
  );
  await assert.rejects(
    compile('/* outside admission */ export default async()=>[];', contract),
    { message: 'EXECUTION_LIMIT' },
  );
  for (const abort of aborts) abort.abort();
  const failures = await Promise.all(jobs);
  assert.ok(
    failures.every(
      (error) =>
        error instanceof Error && error.message === 'EXECUTION_CANCELLED',
    ),
  );
  const prepared = await compile(
    '/* replacement */ export default async()=>[];',
    contract,
  );
  assert.ok(prepared.hash);
});

test('a cold burst of 100 different ordinary programs completes within compiler admission', async () => {
  const prepared = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      compile(
        `/* ordinary burst ${i} */ export default async()=>[${i}];`,
        contract,
      ),
    ),
  );
  assert.equal(new Set(prepared.map((value) => value.hash)).size, 100);
});

test('a failed idle compiler is not borrowed while its process is still exiting', async () => {
  const code = `
    import {ChildProcess} from 'node:child_process';

    import {compile} from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
    const contract=${JSON.stringify(contract)};
    let worker;
    const original=ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn=function(...args){worker=this;return original.apply(this,args);};
    await compile('/* warm idle worker */ export default async()=>[];',contract);
    ChildProcess.prototype.spawn=original;
    const ended=new Promise(resolve=>worker.once('close',resolve));
    worker.kill('SIGKILL');
    worker.emit('error',new Error('PRIVATE_IDLE_FAILURE_SENTINEL'));
    const replacement=await compile('/* replace failing idle worker */ export default async()=>[];',contract);
    await ended;
    console.log(JSON.stringify({recovered:Boolean(replacement.hash)}));
  `;
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '--eval', code],
    { timeout: 10000, maxBuffer: 64 * 1024 },
  );
  assert.deepEqual(JSON.parse(stdout), { recovered: true });
  assert.doesNotMatch(stderr, /PRIVATE_IDLE_FAILURE_SENTINEL/);
});
