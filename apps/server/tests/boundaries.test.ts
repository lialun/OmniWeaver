import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
test('boundary check preserves dependency direction and rejects host leakage and provider fallbacks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-boundaries-'));
  const script = join(root, 'scripts/check-boundaries.mjs');
  try {
    for (const owner of ['runtime', 'collector-sdk', 'collector-engine']) {
      await mkdir(join(root, 'packages', owner, 'src'), { recursive: true });
      await writeFile(join(root, 'packages', owner, 'package.json'), '{}');
    }
    for (const path of ['scripts', 'apps/server/src', 'apps/web/src'])
      await mkdir(join(root, path), { recursive: true });
    await symlink(
      new URL('../../../node_modules', import.meta.url).pathname,
      join(root, 'node_modules'),
      'dir',
    );
    await writeFile(
      script,
      await readFile(
        new URL('../../../scripts/check-boundaries.mjs', import.meta.url),
        'utf8',
      ),
    );
    const check = () => run(process.execPath, [script]);
    await check();
    const application=join(root,'apps/server/applications/fixture');
    await mkdir(application,{recursive:true});
    await writeFile(join(application,'manifest.json'),JSON.stringify({operations:[{name:'fixture__compute'}]}));
    const agent=join(root,'apps/server/src/ai/agent.ts');
    await mkdir(join(root,'apps/server/src/ai'),{recursive:true});
    const hardCoded=join(root,'packages/runtime/src/fixture.ts');
    await writeFile(hardCoded,"export const op = 'fixture__compute';");
    await writeFile(agent,"const op = `fixture__compute`;");
    await assert.rejects(check(),(error: Error & {stderr?:string})=>{
      assert.match(error.stderr!,/runtime.*literal application operation/);
      assert.match(error.stderr!,/agent.ts.*literal application operation/);
      return true;
    });
    await writeFile(hardCoded,'export const op = (name:string) => name;');
    const ui=join(root,'apps/web/src/labels.ts');
    await writeFile(ui,"const labels = {fixture__compute:'Label'};");
    await writeFile(agent,"const message = 'Please use fixture__compute here.';");
    await assert.rejects(check(),(error:Error & {stderr?:string})=>{
      assert.match(error.stderr!,/labels.ts.*literal application operation/);
      assert.match(error.stderr!,/agent.ts.*literal application operation/);
      return true;
    });
    await writeFile(ui,"const labels = {};");

    await writeFile(agent,'const lookup = (name:string) => name;');
    await check();
    const host=join(application,'host');
    await mkdir(host);
    const service=join(host,'service.ts');
    await writeFile(service,"import '../guest.ts';");
    await assert.rejects(check(),/application modules must be loaded as data/);
    await writeFile(service,'export const service = 1;');
    await writeFile(agent,"import '../../applications/fixture/host/service.ts';");
    await assert.rejects(check(),/application modules must be loaded as data/);
    await writeFile(agent,'const lookup = (name:string) => name;');
    await check();
    const sdkHost = join(root, 'packages/collector-sdk/src/host');
    const sdkGuest = join(root, 'packages/collector-sdk/src/guest');
    await mkdir(sdkHost);
    await mkdir(sdkGuest);
    await writeFile(
      join(root, 'packages/collector-sdk/package.json'),
      JSON.stringify({
        dependencies: { '@omniweaver/runtime': '0.0.0' },
      }),
    );
    await writeFile(
      join(sdkHost, 'bridge.ts'),
      "import { createEgress } from '@omniweaver/runtime';",
    );
    await check();
    await writeFile(
      join(sdkGuest, 'client.ts'),
      "import { createEgress } from '@omniweaver/runtime';",
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(
        error.stderr!,
        /guest\/contracts import host implementation/,
      );
      return true;
    });
    await writeFile(
      join(sdkGuest, 'client.ts'),
      "import type { ExecuteOptions } from '@omniweaver/runtime/contracts';",
    );
    await check();
    const auth = join(root, 'packages/collector-sdk/src/auth');
    await mkdir(auth);
    await writeFile(join(auth, 'guest.ts'), "import '@omniweaver/runtime';");
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(
        error.stderr!,
        /guest\/contracts import host implementation/,
      );
      return true;
    });
    await rm(join(auth, 'guest.ts'));
    await writeFile(
      join(sdkHost, 'private.ts'),
      "import '@omniweaver/runtime/src/egress.ts';",
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(error.stderr!, /private package import/);
      return true;
    });
    await rm(join(sdkHost, 'private.ts'));
    await writeFile(
      join(sdkHost, 'upstream.ts'),
      "import '@omniweaver/collector-engine';",
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(error.stderr!, /forbidden module dependency/);
      return true;
    });
    await rm(join(sdkHost, 'upstream.ts'));
    const reverse = join(root, 'packages/runtime/src/reverse.ts');
    await writeFile(reverse, "import '@omniweaver/collector-sdk/host';");
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(error.stderr!, /forbidden module dependency/);
      return true;
    });
    await rm(reverse);
    await mkdir(join(root, 'collectors'));
    await writeFile(
      join(root, 'collectors/provider.ts'),
      'export default () => [];',
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(
        error.stderr!,
        /concrete provider artifacts belong in the platform database/,
      );
      return true;
    });
    await rm(join(root, 'collectors'), { recursive: true });
    await writeFile(
      join(root, 'apps/server/src/fallback.ts'),
      "const fallback = new URL('../../../collectors/provider.ts', import.meta.url);",
    );
    await assert.rejects(check(), (error: Error & { stderr?: string }) => {
      assert.match(
        error.stderr!,
        /framework cannot reference repository provider artifacts/,
      );
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
