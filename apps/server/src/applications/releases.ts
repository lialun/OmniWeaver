import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  applicationId,
  newer,
  parseManifest,
  workflowFile,
  readBundled,
  type ApplicationId,
} from './packages.ts';

export const releaseLimit = 2 * 1024 * 1024;
const releaseFile = z.strictObject({
  manifest: z.unknown(),
  modules: z.record(z.string(), z.string().min(1).max(65536)),
});

// Only the administrator supplies the directory. A release is data, never
// imported by Node. Pin one descriptor across concurrent atomic replacements.
export async function readCandidate(
  id: ApplicationId,
  directory = process.env.OMNI_RELEASE_DIRECTORY,
) {
  const bundled = await readBundled(id);
  if (!directory) return bundled;
  const file = await open(
    join(directory, applicationId.parse(id) + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  });
  if (!file) return bundled;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > releaseLimit) throw Error();
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) throw Error();
    const { manifest: raw, modules } = releaseFile.parse(
      JSON.parse(bytes.toString('utf8')),
    );
    const manifest = parseManifest(id, raw);
    if (manifest.workflow) workflowFile(manifest, modules['workflow.json']);
    const keys = [
      ...(manifest.workflow ? ['workflow.json'] : []),
      ...manifest.policies,
      ...manifest.prompts.map((x) => x + '.md'),
      ...manifest.methods.map((x) => x + '.md'),
    ];
    if (
      !isDeepStrictEqual(keys.sort(), Object.keys(modules).sort()) ||
      keys.some((key) => !modules[key].trim())
    )
      throw Error();
    if (newer(bundled.manifest.version, manifest.version)) return bundled;
    if (
      manifest.version === bundled.manifest.version &&
      (!isDeepStrictEqual(manifest, bundled.manifest) ||
        !isDeepStrictEqual(modules, bundled.modules))
    )
      throw new CollectionError('APPLICATION_VERSION_REUSED');
    return { manifest, modules, published: true };
  } catch (error) {
    if (
      error instanceof CollectionError &&
      error.code === 'APPLICATION_VERSION_REUSED'
    )
      throw error;
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  } finally {
    await file.close();
  }
}
