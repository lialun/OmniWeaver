import {serviceExposure} from '../apps/server/src/ai/tools/exposure.ts';
import type { PlatformServices } from '../apps/server/src/ai/tools/index.ts';
import {registerBindings} from '../apps/server/src/applications/bindings/index.ts';
import {bundledToolRegistry} from './ai-contract.ts';
import {binding} from '../apps/server/src/applications/bindings/grants.ts';
import {assertWriteTargets} from '../apps/server/src/applications/operation-edits.ts';
import {checkOperations} from '../apps/server/src/applications/operations.ts';
import { checkWorkflowTemplate, checkStarters } from '../apps/server/src/applications/workflow.ts';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import {
  applicationId,
  applicationContract,
  newer,
  parseManifest,
  readBundled,
  methodBody,
  methodOwners,
} from '../apps/server/src/applications/packages.ts';
import {
  sceneNames,
  methodFiles,
  methodId,
} from '../apps/server/src/ai/guidance.ts';
import { compile } from '@omniweaver/runtime';
import {
  policyId,
  policyContract,
} from '../apps/server/src/policies/service.ts';

// Source checkout only. Never fetch refs or execute code from the comparison tree.
const publish = process.argv[2] === '--publish';
const baseline = process.argv[publish ? 3 : 2];
if (baseline && !/^(HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline))
  throw Error('Use a full release commit or HEAD');
const root = 'apps/server/applications';
const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 });
const previous = baseline
  ? git('rev-parse', '--verify', baseline + '^{commit}').trim()
  : undefined;
const names = await readdir(root, { withFileTypes: true });
assert.deepEqual(
  names
    .filter((item) => item.isDirectory())
    .map((item) => item.name)
    .sort(),
  [...applicationId.options].sort(),
);
const bundles = await Promise.all(applicationId.options.map(readBundled));
const registered=bundledToolRegistry().entries();
const trusted = new Set<string>();
registerBindings({} as PlatformServices,(name)=>{
  assert.ok(!trusted.has(name),'Duplicate application binding '+name);
  trusted.add(name);
});
for (const methods of Object.values(serviceExposure))
  for (const exposure of Object.values(methods))
    if ('tools' in exposure)
      for (const name of exposure.tools)
        assert.ok(registered.some(t=>t.name===name),'CAPABILITY_UNCOVERED: '+name);
for(const {manifest} of bundles){
  assert.ok(manifest.description,manifest.id+' needs a marketplace description');
  assert.ok(manifest.operations,manifest.id+' needs an explicit operations list');
  const declared=new Map(manifest.operations.map(entry=>[entry.name,entry]));
  for(const name of trusted)
    if(binding(name)?.id===manifest.id)
      assert.ok(declared.get(name)?.handler.kind==='binding','Missing official operation '+name);
  for(const op of manifest.operations)
    if(op.handler.kind==='binding')assert.ok(trusted.has(op.name),'Missing host binding '+op.name);
}
assert.deepEqual(
  bundles.flatMap((b) => b.manifest.prompts).filter(name => !name.startsWith('chat-')).sort(),
  sceneNames.filter((name) => !name.startsWith('chat-')).sort(),
);
assert.deepEqual(
  bundles.flatMap((b) => b.manifest.policies).sort(),
  [...policyId.options].sort(),
);
let compared = 0;
const views = new Set<string>();
const methods = bundles.flatMap((bundle) => bundle.manifest.methods);
assert.deepEqual([...methods].sort(), Object.keys(methodOwners).sort());
assert.equal(
  new Set(methods).size,
  methods.length,
  'A business method has more than one application owner',
);
const manifests = new Map(
  bundles.map(({ manifest }) => [manifest.id, manifest]),
);
for (const { manifest, modules } of bundles) {
  const { id, requires } = manifest;
  await checkOperations(manifest.operations);
  await checkStarters(manifest.starters);
  if (manifest.workflow)
    await checkWorkflowTemplate(JSON.parse(modules['workflow.json']));
  // Guest TypeScript is validated with the actual host SDK and isolated compiler.
  for (const key of manifest.policies) {
    const prepared = await compile(modules[key], await policyContract(key));
    assert.deepEqual(
      Object.keys(prepared.dependencies ?? {}),
      [],
      'Unexpected dependencies: ' + key,
    );
  }
  const path = root + '/' + id;
  assert.equal(
    JSON.parse(await readFile(path + '/manifest.json', 'utf8')).contract,
    applicationContract,
    'Official releases must declare their supported application contract: ' +
      id,
  );
  const contents = await readdir(path, { withFileTypes: true });
  // Static host integration is checked with the server. Only regular release
  // files at the package root are ever eligible for distribution.
  assert.ok(contents.some(f=>f.name==='host'&&f.isDirectory()));
  const hostFiles=await readdir(path+'/host',{withFileTypes:true});
  assert.ok(hostFiles.every(f=>f.isFile()&&f.name.endsWith('.ts')));
  const files = contents.filter(f=>f.name!=='host');
  assert.ok(
    files.every((file) => file.isFile()),
    'Only regular package files are allowed: ' + id,
  );
  const moduleFiles = Object.keys(modules)
    .filter((key) => !key.startsWith('method-'))
    .map((key) =>
      key.endsWith('.md') || key === 'workflow.json' ? key : key + '.ts',
    );
  assert.deepEqual(
    files.map((file) => file.name).sort(),
    ['manifest.json', ...moduleFiles].sort(),
    id,
  );
  for (const key of manifest.views) {
    assert.ok(!views.has(key), 'Duplicate view owner: ' + key);
    views.add(key);
  }
  const pending = [...requires],
    seen = new Set<string>();
  while (pending.length) {
    const dep = pending.pop()!;
    assert.notEqual(dep, id, 'Application dependency cycle: ' + id);
    if (seen.has(dep)) continue;
    seen.add(dep);
    pending.push(...manifests.get(dep)!.requires);
  }
  if (
    !previous ||
    !git('ls-tree', previous, '--', path + '/manifest.json').trim()
  )
    continue;
  compared++;
  const original = parseManifest(
    id,
    JSON.parse(git('show', previous + ':' + path + '/manifest.json')),
  );
  assertWriteTargets(original.operations,manifest.operations);
  if (original.workflow) {
    assert.equal(
      manifest.workflow?.name,
      original.workflow.name,
      'Workflow name changed: ' + id,
    );
    if (!newer(manifest.workflow!.version, original.workflow.version)) {
      assert.equal(
        manifest.workflow!.version,
        original.workflow.version,
        'Workflow version decreased: ' + id,
      );
      assert.deepEqual(
        JSON.parse(modules['workflow.json']),
        JSON.parse(git('show', previous + ':' + path + '/workflow.json')),
        'Changed workflow requires a version bump: ' + id,
      );
    }
  }
  if (newer(manifest.version, original.version)) continue;
  assert.equal(manifest.version, original.version, 'Version decreased: ' + id);
  assert.ok(
    isDeepStrictEqual(original, manifest) &&
      Object.entries(modules).every(([key, text]) => {
        if (key.startsWith('method-')) {
          const [skill, file] = methodFiles[methodId.parse(key.slice(0, -3))];
          return (
            methodBody(
              file,
              git('show', previous + ':skills/operator/' + skill + '/' + file),
            ) === text
          );
        }
        const file =
          key.endsWith('.md') || key === 'workflow.json' ? key : key + '.ts';
        return git('show', previous + ':' + path + '/' + file) === text;
      }),
    'Changed release requires a version bump: ' + id,
  );
}
console.log(
  'Official packages checked:',
  bundles.length,
  previous
    ? compared + ' existing packages compared with ' + previous
    : '(structure only)',
);

if (publish) {
  const { mkdir, rename, writeFile, unlink } = await import('node:fs/promises');
  const { randomUUID } = await import('node:crypto');
  const { releaseLimit } =
    await import('../apps/server/src/applications/releases.ts');
  const directory = '.data/releases';
  await mkdir(directory, { recursive: true });
  for (const bundle of bundles) {
    const json = JSON.stringify(bundle);
    assert.ok(Buffer.byteLength(json) <= releaseLimit);
    const temp = directory + '/' + randomUUID() + '.tmp';
    await writeFile(temp, json, { flag: 'wx', mode: 0o644 });
    try {
      await rename(temp, directory + '/' + bundle.manifest.id + '.json');
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  console.log('Published official candidates to', directory);
}
