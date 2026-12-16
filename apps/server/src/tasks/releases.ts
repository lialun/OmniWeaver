import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  listDynamicReleases,
  readDynamicRelease,
  releaseFile,
} from '../applications/dynamic-releases.ts';
import { newer } from '../applications/packages.ts';
import { bundlePackage } from './bundles.ts';
import { taskDefinitionSchema } from './contracts.ts';
import {
  restoreResourceIds,
  validateResourceBindings,
} from './resource-bindings.ts';
import type { TaskStore } from '../persistence/task-store.ts';
import type { PublishedService } from './services.ts';

const page = z.strictObject({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

export function releaseOperations(
  store: TaskStore,
  publications: () => readonly PublishedService[],
  directory?: string,
) {
  return {
    async listReleases(input: unknown) {
      const result = await listDynamicReleases(page.parse(input), directory);
      const names = new Set(
        result.items
          .filter((file) => file.kind === 'workflow')
          .map((file) => file.id),
      );
      const workflows = new Map<string, string>();
      if (names.size)
        for (const entry of publications()) {
          if (names.has(entry.name))
            workflows.set(entry.name, 'workflow:' + entry.taskId);
        }
      const keys = result.items.map((file) =>
        file.kind === 'bundle' ? 'bundle:' + file.id : workflows.get(file.id),
      );
      const bases = await store.packageVersions(
        keys.filter((key): key is string => !!key),
      );
      const withdrawn = await store.withdrawnKeys(
        result.items
          .filter((_, index) => !keys[index] || !bases.has(keys[index]!))
          .map((file) => file.kind + ':' + file.id),
      );
      const items = result.items.map((file, index) => {
        const key = keys[index];
        const base = key ? bases.get(key) : undefined;
        const conflict =
          file.kind === 'workflow'
            ? !!key && (!base?.version || base.member || base.name !== file.id)
            : !!base && !base.version;
        const installedVersion = conflict ? null : (base?.version ?? null);
        const status = withdrawn.has(file.kind + ':' + file.id)
          ? 'withdrawn'
          : conflict
            ? 'conflict'
            : !installedVersion
              ? 'new'
              : file.version === installedVersion
                ? 'current'
                : newer(file.version, installedVersion)
                  ? 'update'
                  : 'older';
        return { ...file, installedVersion, status };
      });
      return { items, nextOffset: result.nextOffset };
    },
    readRelease(input: unknown) {
      return readDynamicRelease(releaseFile.parse(input), directory);
    },
  };
}

// Compare the reviewed file after undoing only explicit local bindings.
// The caller still validates the actual local grants and the installation hash.
function portable(raw: unknown) {
  const definition = taskDefinitionSchema.parse(raw);
  validateResourceBindings(definition);
  restoreResourceIds(definition);
  for (const node of definition.nodes)
    for (const grant of node.mcp ?? []) {
      grant.connectionId = grant.bindingId ?? grant.connectionId;
      delete grant.bindingId;
    }
  return definition;
}
function canonical(raw: unknown) {
  const payload = z.record(z.string(), z.unknown()).parse(raw);
  if (payload.format === 'omniweaver.bundle/1') {
    // Both HTTP and MCP compare the same schema defaults and normalized IDs.
    const bundle = bundlePackage.parse(payload);
    return { ...bundle, workflows: bundle.workflows.map(portable) };
  }
  return { ...payload, definition: portable(payload.definition) };
}

export async function checkedImport(
  tasks: { readRelease: (input: unknown) => Promise<unknown> },
  input: unknown,
) {
  if (!input || typeof input !== 'object' || !('package' in input))
    throw new CollectionError('INVALID_ARGUMENT');
  if (!('releaseFile' in input)) return input;
  const { releaseFile: ref, ...body } = input;
  const file = await tasks.readRelease(ref);
  if (!isDeepStrictEqual(canonical(file), canonical(body.package)))
    throw new CollectionError('APPLICATION_CONFLICT');
  return body;
}
