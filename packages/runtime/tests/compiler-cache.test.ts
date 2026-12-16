import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdtemp,
  readdir,
  rm,
  writeFile,
  symlink,
  stat,
  readFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { diskCompilation } from '../src/compiler-cache.ts';

test('cold hosts reuse validated programs and imports without loading TypeScript or spawning a compiler, invalidating on input changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ow-compiled-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function run(value: number, waitForExit = false) {
    const code = `
      import { ChildProcess } from 'node:child_process';
      import {createRequire} from 'node:module';
      import {compile,moduleImports} from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
      const children=new Set();
      let count=0;
      const spawn=ChildProcess.prototype.spawn;
      ChildProcess.prototype.spawn=function(...args){
        children.add(this);count++;
        this.once('close',()=>children.delete(this));
        return spawn.apply(this,args)
      };
      const source="import {answer} from 'fixture';export default async()=>[answer]";
      const imports=await moduleImports(source,{includeTypes:true});
      const result=await compile(source,{moduleName:'@fixture/compiler',declarations:'export {};',entryCheck:"import entry from './entry.js'; const check:()=>Promise<number[]>=entry;"},{modules:{fixture:'export const answer=${value}'}});
      if(${waitForExit}) await new Promise(resolve=>setTimeout(resolve,1600));
      const require=createRequire(import.meta.url);
      console.log(JSON.stringify({imports,hash:result.hash,count,alive:children.size,tsLoaded:!!require.cache[require.resolve('typescript')]}));
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '--eval', code],
      {
        timeout: 15000,
        env: { ...process.env, RUNTIME_DATA_DIR: root },
      },
    );
    return JSON.parse(stdout);
  }
  const first = await run(1, true);
  assert.deepEqual(first.imports, ['fixture']);
  assert.equal(first.count, 1);
  assert.equal(first.alive, 0);
  assert.equal(first.tsLoaded, false);
  assert.deepEqual(await run(1), { ...first, count: 0 });
  const changed = await run(2);
  assert.notEqual(changed.hash, first.hash);
  assert.equal(changed.count, 1);
  const files = await readdir(join(root, 'compiled'), { recursive: true });
  for (const name of files.filter((x) => /[a-f0-9]{64}$/.test(x)))
    await writeFile(join(root, 'compiled', name), 'truncated');
  const rebuilt = await run(1);
  assert.equal(rebuilt.hash, first.hash);
  assert.equal(rebuilt.count, 1);
});

test('a cache bucket evicts by bytes, cleans abandoned staging files and refuses symlinked output', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ow-compiled-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'compiled', 'ff');
  const signal = new AbortController().signal;
  const build = async () => ['x'.repeat(150000)];
  const store = (key: string) => diskCompilation(root, key, build, signal);
  const first = 'f'.repeat(64),
    second = 'ff' + '0'.repeat(62);
  await store(first);
  await writeFile(
    join(dir, '00000000-0000-0000-0000-000000000000.incoming'),
    'partial',
  );
  await store(second);
  assert.deepEqual(await readdir(dir), [second]);
  assert.ok((await stat(join(dir, second))).size <= 256 * 1024);
  const target = join(root, 'target');
  await writeFile(target, 'untouched');
  await symlink(target, join(dir, first));
  await assert.rejects(store(first));
  assert.equal(await readFile(target, 'utf8'), 'untouched');
});
