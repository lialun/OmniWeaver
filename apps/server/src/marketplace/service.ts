import { computationChanges, packageComputations } from './computations.ts';
import {
  compareOperations,
  effectiveOperations,
  resolveOperations,
  operationResolutions,
  type localOperations,
} from '../applications/operation-edits.ts';
import { checkOperations } from '../applications/operations.ts';
import { createGuidanceService } from '../ai/guidance.ts';
import { guidanceAvailable } from '../applications/catalog.ts';
import { policyId } from '../policies/service.ts';
import { readSnapshot, compare, validateCode } from './distribution.ts';
import { z } from 'zod';

import type { Database, SqlSession } from '../persistence/database.ts';
import { createCollectionStore } from '../persistence/collection-store.ts';

import { packageDigest } from '../tasks/bundles.ts';
import { createTopicService } from '../topics/service.ts';
import { lockWorkflowBindings } from '../tables/publications.ts';
import { prepareTable, writeTable } from '../tables/service.ts';
import { applicationId, type ApplicationId } from '../applications/catalog.ts';
import { readBundled, newer } from '../applications/packages.ts';
import {
  portableOperation,
  asWorkflow,
  checkPackage,
  checkPublic,
  loadShelf,
  sharedAdapter,
  summarize,
} from './library.ts';
import {
  marketName,
  resolvePlan,
  error,
  type Package,
  type Entry,
} from './contracts.ts';
import { buildPackage, type Owners } from './pack.ts';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const query = z.strictObject({
  query: z.string().trim().max(180).default(''),
  installedOnly: z
    .boolean()
    .optional()
    .describe(
      'Only portable packages installed on this instance. For native apps use platform_applications_list.',
    ),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(30),
});
export const identity = z.strictObject({ name: marketName });
const resolutions = z
  .record(
    z.string(),
    z.strictObject({
      merged: z.record(z.string(), z.json()).optional(),
      mergedTables: z.record(z.string(), z.json()).optional(),
    }),
  )
  .optional()
  .describe(
    'For reviewed upgrades only. Key by resource ID. Supply merged workflow definition or bundle member map and mergedTables following services_package_preview or services_bundle_preview.',
  );
export const target = z.union([
  identity.extend({
    resolutions,
    mergedOperations: operationResolutions.optional(),
  }),
  z.strictObject({
    package: z.record(z.string(), z.json()),
    resolutions,
    mergedOperations: operationResolutions.optional(),
  }),
]);
export const install = z.strictObject({ target, review: digest });
export const activate = identity.extend({
  digest,
  resource: z.string().min(1).max(64),
});
export const remove = identity.extend({
  revision: z.number().int().positive(),
  digest,
});
const conflict = () =>
  error('目录或应用已更改，请重新预览。', 'APPLICATION_CONFLICT');
type Native = Entry & {
  native: true;
  title: string;
  description: string;
  keywords: string[];
  digest: string;
  state: string;
  kinds: string[];
};
type Item = Native | Package;
const native = (x: Item): x is Native => 'native' in x;
type Row = {
  pack: Package;
  ids: Record<string, string>;
  digest: string;
  members: Record<string, string[]>;
};
type Write = (tx: SqlSession) => Promise<() => void>;
const sessionDb = (tx: SqlSession): Database => ({
  query: (sql, params) => tx.query(sql, params),
  exec: (sql) => tx.exec(sql),
  transaction: (fn) => fn(tx),
  close: async () => {},
});
export function createMarketplace(
  options: Owners & { db: Database; directory?: string },
) {
  const { db, applications, tasks, adapters, directory } = options;
  async function inventory() {
    const catalog = applications.list();
    const packages = await loadShelf(directory);
    const external = process.env.OMNI_RELEASE_DIRECTORY;
    if (external && !directory) {
      for (const [name, p] of await readSnapshot(external)) {
        const existing = packages.get(name);
        if (existing && newer(existing.version, p.version)) continue;
        if (existing) compare(existing, p);
        packages.set(name, p);
      }
    }
    const available = new Map<string, Item>(),
      installed = new Map<string, Item>(),
      rows = new Map<string, Row>();
    for (const app of catalog.items) {
      const version = app.installedVersion ?? app.availableVersion;
      if (!version) continue;
      const { id: name, title, state } = app;
      const item: Native = {
        native: true,
        name,
        title,
        state,
        version,
        description: app.description,
        keywords: [app.englishTitle, ...app.keywords],
        kinds: ['official'],
        requires: Object.fromEntries(app.requires.map((dep) => [dep, '*'])),
        digest: packageDigest([name, version, state, app.requires]),
      };
      available.set(name, item);
      if (app.installedVersion) installed.set(name, item);
    }
    for (const p of packages.values()) available.set(p.name, p);
    const retained = new Map<string, Row>();
    const saved = await db.query(
      "SELECT id,manifest,modules FROM application_packages WHERE id LIKE 'market:%' OR id LIKE 'retired-market:%'",
    );
    for (const row of saved.rows) {
      const pack = checkPackage(row.modules);
      const m = row.manifest as Omit<Row, 'pack'>;
      const removed = row.id === 'retired-market:' + pack.name;
      if (
        (!removed && row.id !== 'market:' + pack.name) ||
        m.digest !== packageDigest(pack)
      )
        conflict();
      const record = { pack, ids: m.ids, digest: m.digest, members: m.members };
      if (removed) retained.set(pack.name, record);
      else {
        rows.set(pack.name, record);
        installed.set(pack.name, pack);
      }
    }
    if (applications.list().revision !== catalog.revision) conflict();
    return { available, installed, rows, retained, revision: catalog.revision };
  }
  async function list(raw: unknown) {
    const { query: search, offset, limit, installedOnly } = query.parse(raw);
    const { available, installed, rows, retained, revision } =
      await inventory();
    const activeTools = new Map(
      applications.list().computationPackages.map((p) => [p.id, p.state]),
    );
    const all = new Map([...installed, ...available]);
    for (const [name, item] of retained) all.set(name, item.pack);
    const published = new Map(
      tasks.publications(true).map((p) => [p.taskId, p]),
    );
    const items = [...all.values()]
      .filter((item) => !installedOnly || rows.has(item.name))
      .map((p) => {
        const local = rows.get(p.name);
        const requiredBy = [...installed.values()]
          .filter((x) => Object.hasOwn(x.requires, p.name))
          .map((x) => x.name);
        if (native(p))
          return {
            ...p,
            installedVersion: installed.get(p.name)?.version ?? null,
            requiredBy,
          };
        const meta = summarize(p);
        const members = Object.values(local?.members ?? {})
          .flat()
          .map((id) => published.get(id));
        const activation = !members.length
          ? activeTools.has(p.name)
            ? activeTools.get(p.name) === 'enabled'
              ? 'ready'
              : 'unavailable'
            : undefined
          : members.some((m) => !m)
            ? 'withdrawn'
            : members.some((m) => m?.paused)
              ? 'paused'
              : members.some((m) => m?.unavailableDependencies?.length)
                ? 'unavailable'
                : 'ready';
        return {
          ...meta,
          activation,
          requiredBy,
          installedVersion: local?.pack.version ?? null,
          installedDigest: local?.digest ?? null,
          state: !local
            ? retained.has(p.name)
              ? 'retained'
              : 'absent'
            : !available.has(p.name)
              ? 'offline'
              : newer(p.version, local.pack.version)
                ? 'update'
                : p.version === local.pack.version &&
                    meta.digest !== local.digest
                  ? 'conflict'
                  : 'installed',
        };
      })
      .filter((p) =>
        search
          .toLowerCase()
          .split(/\s+/)
          .every((term) =>
            [
              p.title,
              p.name,
              p.description,
              ...p.keywords,
              ...p.kinds,
              ...Object.keys(p.requires),
            ]
              .join(' ')
              .toLowerCase()
              .includes(term),
          ),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      revision,
      total: items.length,
      items: items.slice(offset, offset + limit),
      nextOffset: offset + limit < items.length ? offset + limit : null,
    };
  }
  async function read(raw: unknown) {
    const { name } = identity.parse(raw);
    const { available, rows, retained } = await inventory();
    const pack = retained.get(name)?.pack ?? available.get(name);
    if (!pack && !rows.has(name))
      error('没有找到该应用。', 'RESOURCE_NOT_FOUND');
    return { candidate: pack ?? null, installed: rows.get(name) ?? null };
  }
  async function plan(raw: unknown, signal?: AbortSignal) {
    const t = target.parse(raw);
    const { available, installed, rows, retained, revision } =
      await inventory();
    for (const [name, item] of retained) available.set(name, item.pack);
    const root = 'package' in t ? checkPackage(t.package) : undefined;
    if (root) {
      checkPublic(root);
      const official = available.get(root.name);
      if (official && packageDigest(official) !== packageDigest(root))
        error('商店已有同名应用，不能被本地文件替换。');
      available.set(root.name, root);
    }
    const name = 'name' in t ? t.name : root!.name;
    const sorted = resolvePlan(name, available, installed);
    const editedPackages = new Set(
      applications
        .list()
        .computationPackages.filter((p) => p.customizedOperations.length)
        .map((p) => p.id),
    );
    const edits: z.infer<typeof localOperations> = {};
    const actions = [],
      writes: Write[] = [],
      ids: string[] = [],
      nativeIds: ApplicationId[] = [];
    const names = new Set<string>();
    const unresolved = new Set(Object.keys(t.resolutions ?? {}));
    for (const p of sorted) {
      signal?.throwIfAborted();
      if (native(p)) {
        if (p.name === name && t.mergedOperations)
          error('请通过应用更新预览合并原生工具。');
        const id = applicationId.parse(p.name);
        if (p.state === 'unavailable') error('应用存储或依赖不可用 ' + id);
        const action =
          p.state === 'absent'
            ? 'install'
            : p.state === 'disabled'
              ? 'enable'
              : 'reuse';
        if (action !== 'reuse') nativeIds.push(id);
        const retained =
          action === 'install'
            ? (
                await db.query(
                  'SELECT manifest,modules FROM application_packages WHERE id=$1',
                  [id],
                )
              ).rows[0]
            : undefined;
        const base =
          action === 'install'
            ? (retained ?? (await readBundled(id)))
            : undefined;
        if (
          base &&
          (base.manifest as { version: string }).version !== p.version
        )
          error('请先恢复原有应用再检查更新 ' + id);
        actions.push({
          name: id,
          title: p.title,
          version: p.version,
          action,
          digest: base ? packageDigest(base) : p.digest,
          resources: ['official'],
          automation: applications.list().items.find((i) => i.id === id)
            ?.automation,
        });
        continue;
      }
      const restoring = retained.get(p.name);
      const old = rows.get(p.name) ?? restoring;
      const meta = summarize(p);
      if (old?.pack.version === p.version && old.digest !== meta.digest)
        error('同一版本不能更换内容 ' + p.name, 'APPLICATION_VERSION_REUSED');
      const action = restoring
        ? 'restore'
        : old
          ? old.digest === meta.digest
            ? 'reuse'
            : 'update'
          : 'install';
      if (restoring && restoring.digest !== meta.digest)
        error('请先恢复原件再升级。');
      if (action === 'reuse' && p.name !== name) {
        const required = Object.values(old!.members).flat();
        const live = tasks.publications();
        if (required.some((id) => !live.some((s) => s.taskId === id)))
          error(
            '依赖 ' + p.name + ' 的服务已暂停或撤下，请先恢复。',
            'APPLICATION_DEPENDENCY',
          );
      }
      const computations = packageComputations(p);
      let changes =
        old && action === 'update' ? compare(old.pack, p) : undefined;
      let toolNames = computations.map((op) => op.name);
      const previousComputations = old ? packageComputations(old.pack) : [];
      const hasLocal = old && editedPackages.has(p.name);
      if (
        p.name === name &&
        t.mergedOperations &&
        Object.keys(t.mergedOperations).length &&
        (action !== 'update' || !hasLocal)
      )
        error('当前没有可合并的计算工具。');
      let conflicts: string[] = [];
      if (action === 'update' && hasLocal) {
        const state = applications.readOperations({ id: p.name });
        if (!('overrides' in state)) return conflict();
        const local = state.overrides;
        const resolutions = p.name === name ? t.mergedOperations : undefined;
        conflicts = compareOperations(previousComputations, computations, local)
          .filter((c) => c.conflict && !Object.hasOwn(resolutions ?? {}, c.key))
          .map((c) => c.key);
        if (!conflicts.length) {
          const resolved = resolveOperations(
            p.name,
            previousComputations,
            computations,
            local,
            resolutions,
          );
          await checkOperations(Object.values(resolved), signal);
          edits[p.name] = resolved;
          const after = effectiveOperations(p.name, computations, resolved)!;
          changes = computationChanges(state.operations, after);
          toolNames = after.map((op) => op.name);
        }
      }
      const grants: unknown[] = [],
        reviews: string[] = [],
        pending: string[] = [],
        services: string[] = [];
      const bindings = { ...old?.ids };
      const members = { ...old?.members };
      if (action !== 'reuse') {
        await validateCode(p, signal);
        if (
          old &&
          old.pack.resources.some(
            (r) =>
              r.kind !== 'compute' &&
              !p.resources.some((x) => x.kind === r.kind && x.id === r.id),
          )
        )
          error('不支持静默撤下已有资源。');
        const ordered = [...p.resources].sort(
          (a, b) =>
            Number(['page', 'topic'].includes(a.kind)) -
            Number(['page', 'topic'].includes(b.kind)),
        );
        for (const r of ordered) {
          const previous = old?.pack.resources.find(
            (x) => x.id === r.id && x.kind === r.kind,
          );
          if (r.kind === 'compute') continue;
          if (restoring && !['workflow', 'bundle', 'module'].includes(r.kind))
            continue;
          if (
            !restoring &&
            previous &&
            packageDigest(previous) === packageDigest(r) &&
            r.kind !== 'module'
          )
            continue;
          const d = r.definition;
          if (
            r.kind === 'workflow' ||
            r.kind === 'module' ||
            r.kind === 'bundle'
          ) {
            const resolution =
              p.name === name &&
              t.resolutions &&
              Object.hasOwn(t.resolutions, r.id)
                ? t.resolutions[r.id]
                : undefined;
            if (resolution) unresolved.delete(r.id);
            const part = await tasks.stageMarketplace(
              r.kind === 'bundle' ? d : asWorkflow(p, r),
              r.kind === 'bundle',
              resolution,
            );
            if (
              previous &&
              old?.members[r.id]?.some((id) => !part.ids.includes(id))
            )
              conflict();
            members[r.id] = part.ids;
            if (
              part.updating !== !!previous ||
              (previous && bindings[r.id] !== part.name)
            )
              error('工作流与已有应用重名或缺少原件 ' + part.name);
            for (const name of part.services) {
              if (names.has(name)) error('安装计划含同名服务 ' + name);
              names.add(name);
              services.push(name);
            }
            bindings[r.id] = part.name;
            ids.push(...part.ids);
            reviews.push(part.review);
            grants.push(...part.grants);
            writes.push(part.write);
          } else if (r.kind === 'table') {
            if (previous) error('独立表已修改，请先进行表结构迁移。');
            const table = prepareTable(d);
            bindings[r.id] = table.definition.id;
            writes.push(async (tx) => {
              await writeTable(tx, table);
              return () => {};
            });
          } else if (r.kind === 'topic' || r.kind === 'page') {
            if (!Object.hasOwn(p.requires, 'topics'))
              error('专题或页面需声明依赖 topics。');
            if (previous)
              error(
                '已有专题需要先核对本地定制。',
                'APPLICATION_MERGE_REQUIRED',
              );
            writes.push(async (tx) => {
              const topic = await createTopicService(
                sessionDb(tx),
                applications,
              ).save({
                definition: r.kind === 'page' ? { name: p.title, page: d } : d,
              });
              bindings[r.id] = topic.id;
              return () => {};
            });
          } else if (r.kind === 'adapter') {
            if (!adapters || !Object.hasOwn(p.requires, 'collection'))
              error('采集器需声明依赖 collection。');
            const value = sharedAdapter.parse(d);
            if (previous)
              error(
                '共享采集器需先核对全部使用方。',
                'APPLICATION_MERGE_REQUIRED',
              );
            const check = await adapters.validate(
              { key: value.key, code: value.code },
              signal,
            );
            if (!check.ok || !('total' in check) || check.total)
              error('采集器校验失败或存在绑定。');
            bindings[r.id] = value.key;
            writes.push(async (tx) => {
              await createCollectionStore(sessionDb(tx)).savePlatformAdapter(
                value.key,
                value,
                { previous: undefined, consumers: [] },
              );
              return () => {};
            });
          } else {
            // Credentials, prompts and third-party code must not replace live
            // settings during package import. The owner activates the template.
            pending.push(r.id);
          }
        }
        writes.push(async (tx) => {
          const key = 'market:' + p.name;
          const record = {
            id: key,
            version: p.version,
            requires: p.requires,
            ids: bindings,
            members,
            digest: meta.digest,
          };
          if (restoring) {
            const removed = await tx.query(
              "DELETE FROM application_packages WHERE id=$1 AND manifest->>'digest'=$2 RETURNING id",
              ['retired-market:' + p.name, restoring.digest],
            );
            if (!removed.rows.length) conflict();
          }
          const result =
            old && !restoring
              ? await tx.query(
                  "UPDATE application_packages SET manifest=$2::jsonb,modules=$3::jsonb WHERE id=$1 AND manifest->>'digest'=$4 RETURNING id",
                  [key, JSON.stringify(record), JSON.stringify(p), old.digest],
                )
              : await tx.query(
                  'INSERT INTO application_packages(id,manifest,modules) VALUES ($1,$2::jsonb,$3::jsonb) ON CONFLICT DO NOTHING RETURNING id',
                  [key, JSON.stringify(record), JSON.stringify(p)],
                );
          if (!result.rows.length) conflict();
          return () => {};
        });
      }
      actions.push({
        name: p.name,
        title: p.title,
        version: p.version,
        action,
        digest: meta.digest,
        resources: meta.kinds,
        ...(changes?.removedTools.length
          ? { removedTools: changes.removedTools }
          : {}),
        ...(changes?.changedInputs.length
          ? { changedInputs: changes.changedInputs }
          : {}),
        ...(toolNames.length || conflicts.length || edits[p.name]
          ? {
              tools: toolNames,
              conflicts,
              editDigest: packageDigest(edits[p.name] ?? {}),
            }
          : {}),
        grants,
        services,
        pending,
        reviews,
      });
    }
    if (unresolved.size) error('合并内容必须对应当前升级中的工作流或组合包。');
    const body = { name, revision, actions };
    const preview = { ...body, review: packageDigest(body) };
    return {
      preview,
      async apply() {
        if (
          preview.actions.some(
            (step) => 'conflicts' in step && step.conflicts?.length,
          )
        )
          error('请先合并本机计算工具的改动。', 'APPLICATION_MERGE_REQUIRED');
        if (applications.list().revision !== revision) conflict();
        if (!writes.length && !nativeIds.length) return revision;
        return tasks.commitMarketplace(ids, () =>
          applications.installGroup(
            nativeIds,
            revision,
            async (tx) => {
              signal?.throwIfAborted();
              await lockWorkflowBindings(tx);
              const results: Array<() => void> = [];
              for (const write of writes) results.push(await write(tx));
              signal?.throwIfAborted();
              return () => {
                for (const reflect of results) reflect();
              };
            },
            edits,
          ),
        );
      },
    };
  }
  return {
    list,
    read,
    build: async (raw: unknown) => {
      const result = await buildPackage(options, raw);
      await validateCode(result.package);
      return result;
    },
    preview: async (raw: unknown, signal?: AbortSignal) =>
      (await plan(raw, signal)).preview,
    async install(raw: unknown, signal?: AbortSignal) {
      const input = install.parse(raw);
      const result = await plan(input.target, signal);
      if (result.preview.review !== input.review) conflict();
      return {
        name: result.preview.name,
        revision: await result.apply(),
        actions: result.preview.actions,
      };
    },
    async activate(raw: unknown, signal?: AbortSignal) {
      const revision = applications.list().revision;
      const input = activate.parse(raw);
      const { installed } = await read({ name: input.name });
      if (!installed || installed.digest !== input.digest) return conflict();
      const r = installed.pack.resources.find(
        (entry) => entry.id === input.resource,
      );
      if (!r) return error('找不到此资源。', 'RESOURCE_NOT_FOUND');
      const d = r.definition;
      signal?.throwIfAborted();
      if (r.kind === 'operation') {
        const { id, operation } = portableOperation.parse(d);
        const state = applications.readOperations({ id, name: operation.name });
        if (!state.editable) error('请先更新所属应用以支持工具定制。');
        if (
          state.revision !== revision ||
          !('current' in state) ||
          state.current
        )
          conflict();
        await applications.changeOperation(
          { id, revision, operation, action: 'save' },
          signal,
        );
        return { kind: r.kind, id: operation.name };
      }
      if (
        r.kind === 'model-adapter' &&
        options.llmSettings &&
        applications.enabled('models')
      ) {
        await options.llmSettings.changeAdapter(
          { action: 'save', definition: d, expectedRevision: null },
          signal,
        );
        return { kind: r.kind, id: d.key };
      }
      if (
        r.kind === 'login-driver' &&
        options.auth &&
        applications.enabled('accounts')
      ) {
        const saved = await options.auth().saveDriver(d, null);
        return { kind: r.kind, id: saved.key };
      }
      if (
        (r.kind === 'skill' || r.kind === 'prompt') &&
        options.settingsStore
      ) {
        const service = createGuidanceService(options.settingsStore, (id) =>
          guidanceAvailable(applications, id),
        );
        const saved = await service.change({
          action: 'save',
          expectedRevision: null,
          definition: d,
        });
        return { kind: r.kind, id: saved.id };
      }
      if (r.kind === 'policy' && options.policies) {
        const id = policyId.parse(d.id);
        if (!applications.list().items.some((i) => i.policies.includes(id)))
          return error('应用未启用。', 'APPLICATION_DISABLED');
        const current = await options.policies.get(id);
        const trial = { id, code: d.code, sample: current.sample };
        const { hash } = await options.policies.preview(trial, signal);
        await options.policies.change(
          { action: 'save', trial, expectedRevision: null, expectedHash: hash },
          signal,
        );
        return { kind: r.kind, id };
      }
      if (
        r.kind === 'source' &&
        options.sources &&
        applications.enabled('collection')
      ) {
        const saved = await options.sources.create(
          { ...d, enabled: false },
          signal,
        );
        return { kind: r.kind, id: saved.id };
      }
      return error(
        '该资源不支持单独应用，或所属应用未启用。',
        'APPLICATION_DISABLED',
      );
    },
    async remove(raw: unknown) {
      const input = remove.parse(raw);
      const { rows, installed, revision } = await inventory();
      const row = rows.get(input.name);
      if (!row || row.digest !== input.digest || revision !== input.revision)
        conflict();
      for (const p of installed.values())
        if (Object.hasOwn(p.requires, input.name))
          error('请先处理依赖方 ' + p.name, 'APPLICATION_DEPENDENCY');
      const next = await applications.installGroup([], revision, async (tx) => {
        await lockWorkflowBindings(tx);
        for (const r of row!.pack.resources) {
          const id = row!.ids[r.id];
          if (
            r.kind === 'bundle' ||
            r.kind === 'workflow' ||
            r.kind === 'module'
          ) {
            const query =
              r.kind === 'bundle'
                ? await tx.query(
                    'SELECT id FROM application_packages WHERE id=$1',
                    ['bundle:' + id],
                  )
                : await tx.query(
                    "SELECT id FROM processing_tasks WHERE definition->'service'->>'name'=$1",
                    [id],
                  );
            if (query.rows.length)
              error(
                '请先从应用管理撤下 ' + id + '，再移除安装记录。',
                'APPLICATION_DEPENDENCY',
              );
          }
        }
        const removed = await tx.query(
          "UPDATE application_packages SET id=$3,manifest=jsonb_set(manifest,'{id}',to_jsonb($3::text)) WHERE id=$1 AND manifest->>'digest'=$2 RETURNING id",
          [
            'market:' + input.name,
            input.digest,
            'retired-market:' + input.name,
          ],
        );
        if (!removed.rows.length) conflict();
        return () => {};
      });
      return { revision: next, removed: input.name };
    },
  };
}
export type Marketplace = ReturnType<typeof createMarketplace>;
