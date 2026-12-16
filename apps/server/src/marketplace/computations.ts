import { CollectionError } from '@omniweaver/collector-engine';
import {
  operationSchema,
  validOperations,
  type Operation,
} from '../applications/operations.ts';
import { computationPrefix } from '../applications/operation-names.ts';
import { packageDigest } from '../applications/digest.ts';
import type { SqlSession } from '../persistence/database.ts';
import { applicationId } from '../applications/native.ts';
import { marketName } from '../applications/operation-names.ts';
import { compatible, parsePackage, type Package } from './contracts.ts';

export function packageComputations(pack: Package) {
  const definitions = pack.resources.filter((r) => r.kind === 'compute');
  if (!definitions.length) return [];
  const operations = definitions.map(({ id, definition }) => {
    if (
      Object.hasOwn(definition, 'name') ||
      Object.hasOwn(Object.prototype, pack.name)
    )
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
    const op = operationSchema.parse({
      ...definition,
      name: computationPrefix(pack.name) + id,
    });
    if (op.handler.kind !== 'compute' || op.handler.workflow)
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
    return op;
  });
  if (!validOperations(pack.name, operations))
    throw new CollectionError('APPLICATION_INCOMPATIBLE');
  return operations;
}

// Check names and the shape accepted by the old release. Business meaning
// and returned JSON still need application-specific examples in review.
export function computationChanges(
  previous: Operation[],
  incoming: Operation[],
) {
  const removedTools: string[] = [],
    changedInputs: string[] = [];
  for (const { name, handler: before } of previous) {
    const after = incoming.find((op) => op.name === name)?.handler;
    if (!after) {
      removedTools.push(name);
      continue;
    }
    if (before.kind !== 'compute' || after.kind !== 'compute')
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
    const rejectsValue = Object.entries(before.input).some(
      ([key, type]) =>
        type !== after.input[key] &&
        !(type === 'integer' && after.input[key] === 'number'),
    );
    const newRequirement = Object.keys(after.input).some(
      (key) =>
        !after.optional?.includes(key) &&
        (!Object.hasOwn(before.input, key) || before.optional?.includes(key)),
    );
    if (rejectsValue || newRequirement) changedInputs.push(name);
  }
  return { removedTools, changedInputs };
}

export type ComputationPackage = {
  id: string;
  title: string;
  version: string;
  description: string;
  operations: Operation[];
  requires: Record<string, string>;
  broken?: boolean;
};

// Only retain the compute definitions. All other resources remain in their
// existing stores. No package code is compiled or run while holding this lock.
export async function installedComputations(
  tx: SqlSession,
  overrides: Record<string, unknown>,
  opening = false,
) {
  const { rows } = await tx.query(
    `SELECT id,manifest,modules FROM application_packages
      WHERE id LIKE 'market:%' ORDER BY id`,
  );
  const packages = new Map<string, ComputationPackage>();
  const dependencies = new Map<string, Pick<Package, 'version' | 'requires'>>();
  for (const row of rows) {
    const id = String(row.id).slice('market:'.length);
    try {
      const pack = parsePackage(row.modules);
      const meta = row.manifest as { digest: string };
      if (id !== pack.name || meta.digest !== packageDigest(pack))
        throw new CollectionError('APPLICATION_CONFLICT');
      const { title, version, description, requires } = pack;
      const operations = packageComputations(pack);
      dependencies.set(id, { version, requires });
      if (operations.length || Object.hasOwn(overrides, id))
        packages.set(id, {
          id,
          title,
          version,
          description,
          requires,
          operations,
        });
    } catch (error) {
      // Never repair damaged content from an unrelated release or accept
      // corruption during a write. Boot can still expose the other apps.
      if (!opening) throw error;
      if (
        marketName.safeParse(id).success &&
        !applicationId.safeParse(id).success
      )
        packages.set(id, {
          id,
          title: id,
          description: 'APPLICATION_CONFLICT',
          version: '',
          requires: {},
          operations: [],
          broken: true,
        });
    }
  }
  // Retain only the native requirements after checking the installed graph.
  for (const pack of packages.values()) {
    const required: Record<string, string> = {};
    const seen = new Set<string>();
    const pending = [pack.id];
    while (pending.length) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const [name, min] of Object.entries(
        dependencies.get(id)?.requires ?? {},
      )) {
        if (applicationId.safeParse(name).success) {
          const prior = required[name];
          if (prior && prior.split('.')[0] !== min.split('.')[0])
            pack.broken = true;
          if (!prior || compatible(min, prior)) required[name] = min;
        } else {
          const dep = dependencies.get(name);
          if (!dep || !compatible(dep.version, min)) pack.broken = true;
          else pending.push(name);
        }
      }
    }
    pack.requires = required;
  }
  return packages;
}
