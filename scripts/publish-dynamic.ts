import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  dynamicName,
  inspectDynamicFile,
} from '../apps/server/src/applications/dynamic-releases.ts';
import { newer } from '../apps/server/src/applications/packages.ts';

const directory = '.data/releases';
async function publish(source: string) {
  const candidate = await inspectDynamicFile(source);
  if (!candidate) throw Error('RELEASE_SOURCE_MISSING');
  const { info, bytes } = candidate;
  const target = join(directory, dynamicName(info));
  // Stage and lock the same identity before checking the previous version.
  const stage = target + '.tmp';
  const file = await open(stage, 'wx', 0o644);
  let staged = true;
  try {
    const old = await inspectDynamicFile(target);
    if (old) {
      if (old.info.kind !== info.kind || old.info.id !== info.id)
        throw Error('APPLICATION_INCOMPATIBLE');
      if (old.info.digest === info.digest) return;
      if (old.info.version === info.version)
        throw Error('APPLICATION_VERSION_REUSED');
      if (!newer(info.version, old.info.version))
        throw Error('APPLICATION_DOWNGRADE');
    }
    await file.writeFile(bytes);
    await file.sync();
    await rename(stage, target);
    staged = false;
  } finally {
    await file.close();
    if (staged) await unlink(stage);
  }
}

const sources = process.argv.slice(2);
try {
  if (!sources.length)
    throw Error('Usage: node scripts/publish-dynamic.ts <file...>');
  await mkdir('.data', { recursive: true });
  if (!(await lstat('.data')).isDirectory())
    throw Error('APPLICATION_INCOMPATIBLE');
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory())
    throw Error('APPLICATION_INCOMPATIBLE');
  for (const source of sources) await publish(source);
  console.log('Verified dynamic releases:', sources.length);
} catch (error) {
  const name = error instanceof Error ? error.message : '';
  console.error(
    !sources.length ||
      /^(APPLICATION_[A-Z_]+|RELEASE_SOURCE_MISSING)$/.test(name)
      ? name
      : 'RELEASE_PUBLISH_FAILED',
  );
  process.exitCode = 1;
}
