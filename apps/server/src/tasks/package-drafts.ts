import { releaseFile } from '../applications/dynamic-releases.ts';
import { checkedImport } from './releases.ts';
import { randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { TaskService } from './service.ts';

// A private, short-lived handoff from the authenticated import form. No
// directory, filename, public listing, cross-instance lookup or durable copy.
type Draft = {
  release?: z.infer<typeof releaseFile>;
  json: string;
  expires: number;
  timer: NodeJS.Timeout;
};
const pending = new WeakMap<TaskService, Map<string, Draft>>();
export const packageReference = z
  .uuid()
  .describe(
    'Temporary package ID from a confirmed application import. Use the same ID for review and installation. Expires after 30 minutes or restart.',
  );
export async function stagePackage(tasks: TaskService, raw: unknown) {
  const release =
    raw && typeof raw === 'object' && 'releaseFile' in raw
      ? releaseFile.parse(raw.releaseFile)
      : undefined;
  const { package: payload, review } = z
    .strictObject({
      package: z.record(z.string(), z.unknown()),
      review: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .parse(await checkedImport(tasks, raw));
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > 512 * 1024)
    throw new CollectionError('TASK_DATA_LIMIT');
  const result =
    payload.format === 'omniweaver.bundle/1'
      ? await tasks.reviewBundle({ package: payload })
      : await tasks.reviewPackage({ package: payload });
  if (result.review !== review)
    throw new CollectionError('TASK_REVISION_CONFLICT');
  const files = pending.get(tasks) ?? new Map<string, Draft>();
  pending.set(tasks, files);
  if (files.size >= 4)
    throw new CollectionError(
      'TASK_DATA_LIMIT',
      '暂存的应用包已满，请稍后重试。',
    );
  const id = randomUUID();
  const ttl = 30 * 60_000;
  const timer = setTimeout(() => files.delete(id), ttl).unref();
  files.set(id, { release, json, expires: Date.now() + ttl, timer });
  return { id };
}
export function resolvePackage(
  tasks: TaskService,
  input: { package: unknown },
) {
  if (typeof input.package !== 'string') return input;
  const draft = pending.get(tasks)?.get(packageReference.parse(input.package));
  if (!draft || Date.now() >= draft.expires)
    throw new CollectionError(
      'INVALID_ARGUMENT',
      '临时应用包已失效，请重新选择文件并核对版本。',
    );
  const resolved = { ...input, package: JSON.parse(draft.json) };
  return draft.release
    ? tasks.readRelease(draft.release).then(() => resolved)
    : resolved;
}

export function discardPackage(tasks: TaskService, id: unknown) {
  if (typeof id !== 'string') return;
  const files = pending.get(tasks);
  const draft = files?.get(id);
  if (draft) clearTimeout(draft.timer);
  files?.delete(id);
}
