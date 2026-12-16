import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';

const workflowId = /^biz_[a-z][a-z0-9_]{0,58}$/;
const bundleId = /^[a-z][a-z0-9_-]{0,63}$/;
export const releaseFile = z
  .strictObject({
    kind: z.enum(['workflow', 'bundle']),
    id: z.string().regex(bundleId),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine(({ kind, id }) => kind === 'bundle' || workflowId.test(id));

type Ref = z.infer<typeof releaseFile>;
type Info = Ref & { title: string; version: string };
const incompatible = () => new CollectionError('APPLICATION_INCOMPATIBLE');
const conflict = () => new CollectionError('APPLICATION_CONFLICT');

// Load schemas after initialization: package preview may itself reference
// releaseFile. Only inspect data here, never compile or execute the candidate.
async function describe(payload: unknown): Promise<Omit<Info, 'digest'>> {
  const { taskDefinitionSchema } = await import('../tasks/contracts.ts');
  const { servicePackage, validateService } =
    await import('../tasks/services.ts');
  function member(raw: unknown) {
    const task = taskDefinitionSchema.parse(raw);
    validateService(task);
    if (!task.service?.version) throw incompatible();
    return {
      id: task.service.name,
      title: task.name,
      version: task.service.version,
    };
  }
  const single = servicePackage.safeParse(payload);
  if (single.success)
    return { kind: 'workflow', ...member(single.data.definition) };
  const { bundlePackage } = await import('../tasks/bundles.ts');
  const {
    key,
    title,
    version,
    workflows,
    tables = [],
  } = bundlePackage.parse(payload);
  if (workflows.length === 1 && !tables.length) throw incompatible();
  const names = new Set<string>();
  for (const raw of workflows) {
    const service = member(raw);
    if (service.version !== version || names.has(service.id))
      throw incompatible();
    names.add(service.id);
  }
  if (
    new Set(tables.map((t) => t.id)).size !== tables.length ||
    tables.some((t) => t.publisher && !names.has(t.publisher))
  )
    throw incompatible();
  return { kind: 'bundle', id: key, title, version };
}

// The administrator's publisher and the runtime pin the exact same bytes
// across atomic replacements. Never resolve a symlink or wait on a FIFO.
export async function inspectDynamicFile(
  path: string,
  expectedDigest?: string,
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw incompatible();
  });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > 512 * 1024)
      throw incompatible();
    const bytes = Buffer.alloc(stat.size);
    if (
      (await file.read(bytes)).bytesRead !== stat.size ||
      (await file.stat()).size !== stat.size
    )
      throw incompatible();
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (expectedDigest && expectedDigest !== digest) throw conflict();
    const payload = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    ) as Record<string, unknown>;
    const info: Info = { ...(await describe(payload)), digest };
    return { info, payload, bytes };
  } catch (error) {
    if (
      error instanceof CollectionError &&
      error.code === 'APPLICATION_CONFLICT'
    )
      throw error;
    throw incompatible();
  } finally {
    await file.close();
  }
}

export function dynamicName({ kind, id }: Pick<Ref, 'kind' | 'id'>) {
  if (!(kind === 'workflow' ? workflowId : bundleId).test(id))
    throw incompatible();
  return kind + '.' + id + '.json';
}

async function root(directory: string | undefined) {
  if (!directory) return null;
  const path = resolve(directory);
  const entry = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw incompatible();
  });
  if (entry && !entry.isDirectory()) throw incompatible();
  return entry ? path : null;
}

export async function readDynamicRelease(
  ref: Ref,
  directory = process.env.OMNI_RELEASE_DIRECTORY,
) {
  const checked = releaseFile.parse(ref);
  const dir = await root(directory);
  if (!dir) throw conflict();
  const name = dynamicName(checked);
  const result = await inspectDynamicFile(join(dir, name), checked.digest);
  if (!result) throw conflict();
  if (dynamicName(result.info) !== name) throw incompatible();
  return result.payload;
}

export async function listDynamicReleases(
  { offset, limit }: { offset: number; limit: number },
  directory = process.env.OMNI_RELEASE_DIRECTORY,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new CollectionError('INVALID_ARGUMENT');
  const items: Info[] = [];
  const dir = await root(directory);
  if (dir) {
    const files = await readdir(dir, { withFileTypes: true }).catch(() => {
      throw incompatible();
    });
    const names = files
      .filter(
        (file) =>
          file.isFile() &&
          /^(workflow|bundle)\.[a-z][a-z0-9_-]{0,63}\.json$/.test(file.name),
      )
      .map((file) => file.name)
      .sort();
    let skipped = 0;
    for (const name of names) {
      const result = await inspectDynamicFile(join(dir, name)).catch(
        () => null,
      );
      if (!result || dynamicName(result.info) !== name) continue;
      if (skipped++ < offset) continue;
      if (items.length === limit)
        return { items, nextOffset: offset + items.length };
      items.push(result.info);
    }
  }
  return { items, nextOffset: null };
}
