import { validatePageActions } from './service-page.ts';
import { restoreResourceIds } from './resource-bindings.ts';
import { canPublish } from '../tables/publications.ts';
import {
  portableDefinition,
  portableTable,
  reviewTables,
  type TablePlan,
} from './bundle-tables.ts';
import { tableId } from '../tables/service.ts';
import {packageDigest} from '../applications/digest.ts';
export {packageDigest} from '../applications/digest.ts';
import { randomUUID } from 'node:crypto';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import { newer } from '../applications/packages.ts';
import type { TaskStore } from '../persistence/task-store.ts';
import type { LockManager } from '../persistence/locks.ts';
import type { ProcessingTask, TaskDefinition } from './contracts.ts';
import { businessName, type PublishedService } from './services.ts';

const key = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const version = z
  .string()
  .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const definition = z.record(z.string(), z.unknown());
export const bundlePackage = z.strictObject({
  format: z.literal('omniweaver.bundle/1'),
  key,
  title: z.string().trim().min(1).max(100),
  version,
  tables: z
    .array(portableTable)
    .max(16)
    .optional()
    .describe(
      'New application-owned logical tables. Include definitions only. Existing unrelated tables cannot be adopted.',
    ),
  workflows: z
    .array(definition)
    .min(1)
    .max(16)
    .describe(
      'Complete workflow definitions. Each service.name is unique and service.version must equal the package version.',
    ),
});
export const bundlePreview = z.strictObject({
  package: bundlePackage,
  mergedTables: z
    .record(tableId, portableTable)
    .optional()
    .describe(
      'Complete merged table definitions by id, only for locally customized tables.',
    ),
  merged: z
    .record(businessName, definition)
    .optional()
    .describe(
      'Reviewed replacement definitions for customized members only. Omit instance setting values.',
    ),
});
export const bundleInstall = bundlePreview.extend({
  review: digest,
  expectedRelease: digest.optional(),
});
export const bundleList = z.strictObject({
  key: key.optional(),
  names: z.array(businessName).max(50).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
export const exportRequest = z.strictObject({
  kind: z.enum(['workflow', 'bundle']),
  id: z
    .string()
    .min(1)
    .max(64)
    .describe('Workflow service name or bundle key.'),
  release: z
    .string()
    .min(1)
    .max(80)
    .describe('Current release from services_list or services_bundles_list.'),
});
export const bundleChange = z.strictObject({
  key,
  release: digest,
  action: z.enum(['pause', 'resume', 'withdraw']),
});
export type BundleRecord = {
  id: string;
  key: string;
  title: string;
  version: string;
  members: Record<string, string>;
  tableIds?: string[];
  tableRevisions?: Record<string, number>;
  // Only the removed publication metadata and guards survive withdrawal.
  // Workflow code and settings remain on their original independent tasks.
  withdrawn?: {
    revisions: Record<string, number>;
    services: Record<string, NonNullable<TaskDefinition['service']>>;
    tables: Record<string, number>;
  };
};
export type BundleWrite = {
  id: string;
  definition: TaskDefinition;
  revision?: number;
  packageBase?: TaskDefinition;
  removedService?: TaskDefinition['service'];
  resumeFromRunId?: string;
};
type Review = {
  name: string;
  title: string;
  version: string;
  review: string;
  definition: TaskDefinition;
  incoming: TaskDefinition;
  grants: unknown[];
  retainedCustomization?: boolean;
  update: {
    taskId: string;
    revision: number;
    current: TaskDefinition;
    original: TaskDefinition;
    customized: boolean;
    scopeChanged: boolean;
  } | null;
};
function conflict(): never {
  throw new CollectionError(
    'TASK_REVISION_CONFLICT',
    '应用成员或内容已变化，请重新核对整个应用。',
  );
}

export function bundleOperations(options: {
  store: TaskStore;
  locks: LockManager;
  publications: () => readonly PublishedService[];
  inspect: (input: unknown) => Promise<Review>;
  validate: (input: unknown) => Promise<unknown>;
  available?: (task: ProcessingTask) => boolean;
  bounded: (definition: TaskDefinition) => unknown;
  reflect: (id: string, task: ProcessingTask) => void;
}) {
  const { store } = options;
  function summary(record: BundleRecord) {
    const catalog = options.publications();
    const members = Object.keys(record.members)
      .sort()
      .map((name) => {
        const task = catalog.find(
          (item) => item.name === name && item.taskId === record.members[name],
        );
        if (!task || task.version !== record.version) conflict();
        return {
          name,
          taskId: task.taskId,
          release: task.release,
          title: task.title,
          paused: !!task.paused,
          automatic: task.automatic,
        };
      });
    if (
      !members.length ||
      members.some((item) => item.paused !== members[0].paused)
    )
      conflict();
    const { key, title, version } = record;
    return {
      key,
      title,
      version,
      members,
      paused: members[0].paused,
      tables: (record.tableIds ?? []).map((id) => ({
        id,
        revision: record.tableRevisions?.[id],
      })),
      release: packageDigest([
        key,
        version,
        members.map((item) => item.release),
        ...(record.tableIds ?? []).map((id) => [
          id,
          record.tableRevisions?.[id],
        ]),
      ]),
    };
  }
  async function inspect(input: z.output<typeof bundlePreview>) {
    const { package: payload, merged = {} } = input;
    if (
      Buffer.byteLength(JSON.stringify(payload)) > 512 * 1024 ||
      Buffer.byteLength(JSON.stringify([merged, input.mergedTables])) >
        512 * 1024
    )
      throw new CollectionError('TASK_DATA_LIMIT');
    const { key, title, version } = payload;
    if (payload.workflows.length === 1 && !payload.tables?.length)
      throw new CollectionError(
        'INVALID_ARGUMENT',
        '一个工作流且不带表时请使用单工作流包。',
      );
    const [active] = await store.bundles(key);
    const previous = active ?? (await store.withdrawnBundle(key));
    const restoring = previous?.withdrawn;
    if (
      restoring &&
      (version !== previous.version ||
        title !== previous.title ||
        input.merged ||
        input.mergedTables)
    )
      conflict();
    const existing = active && summary(active);
    if (active && !newer(version, active.version))
      throw new CollectionError('TASK_SERVICE_CONFLICT');
    const parts: Review[] = [];
    const names = new Set<string>();
    for (const workflow of payload.workflows) {
      const name = businessName.parse(
        (workflow.service as { name?: unknown })?.name,
      );
      if (names.has(name)) throw new CollectionError('TASK_SERVICE_CONFLICT');
      names.add(name);
      const part = await options.inspect({
        package: { format: 'omniweaver.workflow/1', definition: workflow },
        merged: merged[name],
      });
      if (part.version !== version || part.name !== name)
        throw new CollectionError(
          'TASK_SERVICE_INVALID',
          '请核对应用与服务的名称和版本号。',
        );
      if (restoring) {
        const id = previous.members[name];
        const service = restoring.services[name];
        if (!id || !service || service.name !== name || part.update) conflict();
        const task = await store.get(id);
        const base = await store.packageBase(id);
        if (
          !task ||
          task.revision !== restoring.revisions[id] ||
          task.definition.service ||
          !base ||
          packageDigest(base) !== packageDigest(part.incoming)
        )
          conflict();
        // Restore the local implementation, never replace it with the file.
        // Review its real grants without treating instance settings as imports.
        const definition = structuredClone(task.definition);
        definition.service = { ...service, paused: true };
        definition.enabled = false;
        const portable = structuredClone(definition);
        for (const field of portable.appSettings ?? []) delete field.value;
        const local = await options.inspect({
          package: { format: 'omniweaver.workflow/1', definition: portable },
        });
        if (local.update || local.version !== version) conflict();
        // Bind approval to both versions. Ignore only the deliberate pause
        // and schedule reset when disclosing retained local customizations.
        const original = structuredClone(base);
        original.enabled = false;
        original.service!.paused = true;
        part.retainedCustomization =
          packageDigest(original) !== packageDigest(portable);
        part.review = packageDigest([part.review, local.review]);
        part.grants = local.grants;
        part.title = local.title;
        part.definition = definition;
      } else if (part.update?.taskId !== previous?.members[name])
        throw new CollectionError(
          'TASK_SERVICE_CONFLICT',
          '同名服务属于其他应用。',
        );
      parts.push(part);
    }
    // The incoming package becomes the new baseline. Local merges or
    // retained definitions become active. Both must stand on their own.
    validatePageActions(parts.map((part) => part.incoming));
    validatePageActions(parts.map((part) => part.definition));
    if (
      previous &&
      Object.keys(previous.members).some((name) => !names.has(name))
    )
      throw new CollectionError(
        'APPLICATION_INCOMPATIBLE',
        '请先处理新版中移除的工作流和相应绑定。',
      );
    if (Object.keys(merged).some((name) => !names.has(name)))
      throw new CollectionError('INVALID_ARGUMENT');
    const tables = await reviewTables(
      store,
      previous,
      payload.tables ?? [],
      input.mergedTables ?? {},
    );
    for (const {
      definition: { id, publisher },
    } of tables) {
      if (!publisher) continue;
      const producer = parts.find((part) => part.name === publisher);
      if (!producer || !canPublish(producer.definition.nodes, id))
        throw new CollectionError(
          'TABLE_UPSTREAM_UNAVAILABLE',
          '发布方必须属于本包，并具备对应的写入工具和表授权。',
        );
    }
    const scopeChanged =
      !!existing &&
      (tables.some((t) => t.changed) ||
        parts.some((part) => !part.update || part.update.scopeChanged));
    const customized =
      tables.some((t) => t.customized) ||
      parts.some((part) => part.update?.customized);
    const review = packageDigest([
      key,
      title,
      version,
      restoring ?? existing?.release,
      parts.map((part) => part.review),
      tables.map((t) => [t.incoming, t.definition, t.revision]),
    ]);
    const preview = {
      tables,
      name: key,
      title,
      version,
      review,
      ...(restoring
        ? { restoring: true, restoredWorkflows: parts.map((p) => p.definition) }
        : {}),
      grants: parts.flatMap((part) => part.grants),
      members: parts.map((part) => ({
        name: part.name,
        title: part.title,
        customized: part.retainedCustomization ?? !!part.update?.customized,
        scopeChanged: !!part.update?.scopeChanged,
      })),
      update: existing
        ? {
            expectedRelease: existing.release,
            scopeChanged,
            customized,
            original: parts.map((part) => part.update?.original ?? null),
            current: {
              service: { paused: existing.paused },
              workflows: parts.map((part) => part.update?.current ?? null),
            },
          }
        : null,
    };
    return { preview, parts, previous };
  }
  async function commit(
    previous: BundleRecord | undefined,
    next: BundleRecord | undefined,
    writes: BundleWrite[],
    tables?: TablePlan[],
  ) {
    const locks = [];
    try {
      for (const entry of writes) {
        options.bounded(entry.definition);
        locks.push(options.locks.acquire('task:' + entry.id, 'save'));
      }
      const saved = await store.saveBundle(previous, next, writes, tables);
      // No awaits during publication. Every caller sees the old or new group.
      for (const task of saved.tasks) options.reflect(task.id, task);
      return saved;
    } finally {
      for (const lock of locks) lock.release();
    }
  }
  async function portableWorkflow(member: {
    name: string;
    release: string;
    taskId: string;
  }) {
    const task = await store.get(member.taskId);
    if (
      !task ||
      task.id + ':' + task.revision !== member.release ||
      task.definition.service?.name !== member.name
    )
      conflict();
    const definition = structuredClone(task.definition);
    restoreResourceIds(definition);
    for (const field of definition.appSettings ?? []) delete field.value;
    // A receiving instance chooses its own endpoint. Keep only the call IDs
    // referenced by the code, including for a second export after rebinding.
    for (const node of definition.nodes) {
      for (const grant of node.mcp ?? []) {
        grant.connectionId = grant.bindingId ?? grant.connectionId;
        delete grant.bindingId;
      }
    }
    definition.service!.version ??= '1.0.0';
    return definition;
  }

  async function prepareBundle(raw: unknown) {
    const input = bundleInstall.parse(raw);
    const { preview, parts, previous } = await inspect(input);
    const { name: key, title, version, review, update } = preview;
    if (
      review !== input.review ||
      update?.expectedRelease !== input.expectedRelease
    )
      conflict();
    if (
      !previous?.withdrawn &&
      (preview.tables.some(
        (t) =>
          t.customized &&
          !Object.hasOwn(input.mergedTables ?? {}, t.incoming.id),
      ) ||
        parts.some((p) => p.update?.customized && !input.merged?.[p.name]))
    )
      throw new CollectionError('APPLICATION_MERGE_REQUIRED');
    if (update?.scopeChanged && !update.current.service.paused)
      throw new CollectionError('APPLICATION_SCOPE_CHANGED');
    const members: Record<string, string> = {};
    const writes = parts.map((part) => {
      const id = previous?.members[part.name] ?? randomUUID();
      members[part.name] = id;
      part.definition.enabled = part.update?.current.enabled ?? false;
      part.definition.service!.paused = update?.current.service.paused ?? true;
      return {
        id,
        definition: part.definition,
        revision: previous?.withdrawn?.revisions[id] ?? part.update?.revision,
        packageBase: part.incoming,
      };
    });
    const record = {
      id: 'bundle:' + key,
      key,
      title,
      version,
      members,
      ...(preview.tables.length
        ? { tableIds: preview.tables.map((t) => t.incoming.id).sort() }
        : {}),
    };
    return { previous, record, writes, preview };
  }
  return {
    async exportPackage(raw: unknown) {
      const input = exportRequest.parse(raw);
      if (input.kind === 'workflow') {
        const name = businessName.parse(input.id);
        const member = options
          .publications()
          .find((entry) => entry.name === name);
        if (!member || member.release !== input.release) conflict();
        if ((await store.bundles(undefined, [name])).length)
          throw new CollectionError('APPLICATION_MEMBER_BOUND');
        const definition = await portableWorkflow(member);
        const result = { format: 'omniweaver.workflow/1' as const, definition };
        if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024)
          throw new CollectionError('TASK_DATA_LIMIT');
        return result;
      }
      const [record] = await store.bundles(key.parse(input.id));
      if (!record) conflict();
      const group = summary(record);
      if (group.release !== input.release) conflict();
      const workflows = [];
      for (const member of group.members)
        workflows.push(await portableWorkflow(member));
      const tables = [];
      if (record.tableIds?.length) {
        const { live } = await store.bundleTableDefinitions(
          record.id,
          record.tableIds,
        );
        for (const id of record.tableIds) {
          const row = live.get(id);
          if (!row || row.revision !== record.tableRevisions?.[id]) conflict();
          tables.push(portableDefinition(row.definition, record.members));
        }
      }
      const result = {
        format: 'omniweaver.bundle/1' as const,
        key: record.key,
        title: record.title,
        version: record.version,
        workflows,
        ...(tables.length ? { tables } : {}),
      };
      if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024)
        throw new CollectionError('TASK_DATA_LIMIT');
      return result;
    },
    async listBundles(raw: unknown) {
      const { key, names, offset, limit } = bundleList.parse(raw);
      const records = await store.bundles(key, names, offset, limit + 1);
      return {
        items: records.slice(0, limit).map(summary),
        nextOffset: records.length > limit ? offset + limit : null,
      };
    },
    async reviewBundle(raw: unknown) {
      return (await inspect(bundlePreview.parse(raw))).preview;
    },
    prepareBundle,
    async installBundle(raw: unknown) {
      const { previous, record, writes, preview } = await prepareBundle(raw);
      const saved = await commit(previous, record, writes, preview.tables);
      return summary({ ...record, tableRevisions: saved.tableRevisions });
    },
    async changeBundle(raw: unknown) {
      const { key, release, action } = bundleChange.parse(raw);
      const [record] = await store.bundles(key);
      if (!record) conflict();
      const current = summary(record);
      if (current.release !== release) conflict();
      if (action !== 'withdraw' && current.paused === (action === 'pause'))
        throw new CollectionError('INVALID_ARGUMENT');
      const writes: BundleWrite[] = [];
      for (const member of current.members) {
        const task = await store.get(member.taskId);
        if (
          !task ||
          task.id + ':' + task.revision !== member.release ||
          task.definition.service?.name !== member.name
        )
          conflict();
        const definition = structuredClone(task.definition);
        if (action === 'withdraw') {
          delete definition.service;
          definition.enabled = false;
        } else definition.service!.paused = action === 'pause';
        if (action === 'resume') {
          if (options.available?.(task) === false)
            throw new CollectionError('APPLICATION_DISABLED');
          await options.validate(definition);
        }
        writes.push({
          id: task.id,
          definition,
          revision: task.revision,
          removedService:
            action === 'withdraw' ? task.definition.service : undefined,
        });
      }
      if (action === 'resume')
        validatePageActions(writes.map((write) => write.definition));
      await commit(record, action === 'withdraw' ? undefined : record, writes);
      return action === 'withdraw' ? { key, withdrawn: true } : summary(record);
    },
  };
}
