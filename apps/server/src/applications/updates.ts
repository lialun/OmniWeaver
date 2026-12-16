import {checkOperations,workflowComputations} from './operations.ts';
import { checkWorkflowTemplate, checkStarters } from './workflow.ts';
import {
  type Scene,
  type GuidanceTextId,
  loadGuidance,
  sceneContent,
  serializeGuidance,
  mergeApplicationPrompts,
} from '../ai/guidance.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database } from '../persistence/database.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import {
  policyKey,
  policySamples,
  policyRecord,
  serializePolicies,
  type PolicyService,
} from '../policies/service.ts';
import type { Applications } from './catalog.ts';
import {
  applicationId,
  type readBundled,
  newer,
  parseManifest,
  workflowFile,
  type ApplicationId,
} from './packages.ts';

import { releaseTools } from './workflow-tools.ts';
import {compareOperations,operationResolutions} from './operation-edits.ts';
import { readCandidate } from './releases.ts';

export const updateRequest = z.strictObject({
  id: applicationId,
  revision: z.number().int().positive(),
  review: z.string().regex(/^[0-9a-f]{64}$/),
  mergedOperations:operationResolutions.optional(),
  merged: z.record(z.string(), z.string().min(1).max(65536)).default({}),
});

export function createApplicationUpdates(
  db: Database,
  applications: Applications,
  settings: SettingsStore,
  policies: PolicyService,
  loadRelease: typeof readBundled = readCandidate,
) {
  async function inspect(id: ApplicationId) {
    const { revision, items } = applications.list();
    const installed = items.find((item) => item.id === id);
    if (installed?.storageMissing)
      throw new CollectionError('APPLICATION_STORAGE_MISSING');
    if (!installed?.installedVersion)
      throw new CollectionError('APPLICATION_NOT_INSTALLED');
    const operationState=applications.readOperations({id});
    const overrides='overrides' in operationState?operationState.overrides:{};
    const [row] = (
      await db.query(
        'SELECT manifest,modules,installed_commit FROM application_packages WHERE id=$1',
        [id],
      )
    ).rows;
    if (!row) throw new CollectionError('APPLICATION_NOT_INSTALLED');
    const original = parseManifest(id, row.manifest);
    const incoming = await loadRelease(id);
    const base = z.record(z.string(), z.string()).parse(row.modules);
    if (
      original.version === incoming.manifest.version &&
      (!isDeepStrictEqual(original, incoming.manifest) ||
        !isDeepStrictEqual(base, incoming.modules))
    )
      throw new CollectionError('APPLICATION_VERSION_REUSED');
    const changes = await Promise.all(
      original.policies.map(async (key) => {
        if (!base[key]) throw new CollectionError('APPLICATION_BASE_MISSING');
        const active = await policies.get(key);
        return {
          key,
          revision: active.revision,
          original: base[key],
          current: active.code,
          incoming: incoming.modules[key],
          customized: active.code !== base[key],
        };
      }),
    );
    const addedPolicies = incoming.manifest.policies
      .filter((key) => !original.policies.includes(key))
      .map((key) => ({ key, incoming: incoming.modules[key] }));
    for (const { key, incoming: code } of addedPolicies) {
      if (!code?.trim())
        throw new CollectionError('APPLICATION_MODULE_MISSING');
      if (await settings.get(policyKey(key)))
        throw new CollectionError('APPLICATION_BASE_MISSING');
    }
    const guidance = await loadGuidance(settings);
    const installedNames = [...original.prompts, ...original.methods];
    const nextNames = [...incoming.manifest.prompts, ...incoming.manifest.methods];
    const added = nextNames
      .filter((name) => !installedNames.includes(name))
      .map((name) => {
        // A new guidance slot has no old text to merge against. If an
        // override already exists, it must be reconciled separately.
        if (guidance.some((item) => item.id === name))
          throw new CollectionError('APPLICATION_BASE_MISSING');
        const key = name + '.md';
        if (!incoming.modules[key]?.trim())
          throw new CollectionError('APPLICATION_MODULE_MISSING');
        return { key, name, incoming: incoming.modules[key] };
      });
    const prompts = installedNames.map((name) => {
      const key = name + '.md';
      if (!base[key]) throw new CollectionError('APPLICATION_BASE_MISSING');
      const removed = !nextNames.includes(name);
      if (removed && (!name.startsWith('chat-') || Object.hasOwn(incoming.modules, key)))
        throw new CollectionError('APPLICATION_INCOMPATIBLE');
      if (!removed && !incoming.modules[key]?.trim())
        throw new CollectionError('APPLICATION_MODULE_MISSING');
      const local = guidance.find((item) => item.id === name);
      const current =
        local?.mode === 'replace'
          ? local.content
          : base[key] +
            (name.startsWith('method-')
              ? local
                ? '\n\n' + local.content
                : ''
              : sceneContent(guidance, name as Scene));
      return {
        key,
        name,
        revision: local?.revision ?? null,
        original: base[key],
        current,
        incoming: removed ? null : incoming.modules[key],
        ...(removed ? { removed: true } : {}),
        // Guidance writes trim the body. Compare on the same basis, so
        // restoring the published text also restores ordinary upgrades.
        customized: current.trim() !== base[key].trim(),
      };
    });
    const currentTools = [...releaseTools(id, original.workflowTools),...workflowComputations(original.operations)];
    const nextTools = [...releaseTools(id, incoming.manifest.workflowTools),...workflowComputations(incoming.manifest.operations)];
    const workflowChanges = {
      added: nextTools.filter((name) => !currentTools.includes(name)),
      removed: currentTools.filter((name) => !nextTools.includes(name)),
    };
    const template = incoming.manifest.workflow
      ? workflowFile(incoming.manifest, incoming.modules['workflow.json'])
      : null;
    if (original.workflow) {
      if (
        !incoming.manifest.workflow ||
        original.workflow.name !== incoming.manifest.workflow.name
      )
        throw new CollectionError('APPLICATION_INCOMPATIBLE');
      if (
        !newer(incoming.manifest.workflow.version, original.workflow.version) &&
        newer(incoming.manifest.version, original.version) &&
        (incoming.manifest.workflow.version !== original.workflow.version ||
          !isDeepStrictEqual(
            workflowFile(original, base['workflow.json']),
            template,
          ))
      )
        throw new CollectionError('APPLICATION_VERSION_REUSED');
    }
    const beforeOps=new Map(original.operations?.map(op=>[op.name,op]));
    const afterOps=new Map(incoming.manifest.operations?.map(op=>[op.name,op]));
    const operationChanges={
      added:[...afterOps.keys()].filter(name=>!beforeOps.has(name)),
      removed:[...beforeOps.keys()].filter(name=>!afterOps.has(name)),
      changed:[...afterOps.keys()].filter(name=>beforeOps.has(name)&&!isDeepStrictEqual(beforeOps.get(name),afterOps.get(name))),
    };
    const evidence = {
      customizedOperations:compareOperations(original.operations,incoming.manifest.operations,overrides),
      operationChanges,
      template,
      workflowChanges,
      addedPolicies,
      id,
      revision,
      installedCommit: row.installed_commit,
      original,
      incoming: incoming.manifest,
      changes,
      prompts,
      added,
    };
    return {
      ...evidence,
      available: newer(incoming.manifest.version, original.version),
      review: createHash('sha256')
        .update(JSON.stringify(evidence))
        .digest('hex'),
    };
  }
  async function upgrade(raw: unknown, signal?: AbortSignal) {
    const { id, revision, review, merged, mergedOperations } = updateRequest.parse(raw);
    const plan = await inspect(id);
    if (!plan.available || plan.revision !== revision || plan.review !== review)
      throw new CollectionError('APPLICATION_CONFLICT');
    // No target remains for a merge. Keep local instructions available
    // until the owner migrates them and explicitly restores the old default.
    if (plan.prompts.some(item => item.removed && item.customized))
      throw new CollectionError(
        'APPLICATION_MERGE_REQUIRED',
        '新版将移除已定制的对话说明。请先迁移需要保留的内容，恢复原版说明后重新核对。',
      );
    const customized = [...plan.changes, ...plan.prompts].filter(
      (item) => item.customized,
    );
    // A local-only edit can stay in place. Older clients may still send it.
    if (
      customized.some(
        (item) => item.original !== item.incoming && !Object.hasOwn(merged, item.key),
      ) ||
      Object.keys(merged).some((key) => !customized.some((item) => item.key === key))
    )
      throw new CollectionError('APPLICATION_MERGE_REQUIRED');
    const bundle = await loadRelease(id);
    if (
      !isDeepStrictEqual(plan.incoming, bundle.manifest) ||
      (bundle.manifest.workflow &&
        !isDeepStrictEqual(
          plan.template,
          workflowFile(bundle.manifest, bundle.modules['workflow.json']),
        )) ||
      [
        ...plan.changes,
        ...plan.prompts,
        ...plan.added,
        ...plan.addedPolicies,
      ].some((item) =>
        item.incoming === null
          ? Object.hasOwn(bundle.modules, item.key)
          : item.incoming !== bundle.modules[item.key],
      )
    )
      throw new CollectionError('APPLICATION_CONFLICT');
    await checkOperations(bundle.manifest.operations,signal);
    await checkStarters(bundle.manifest.starters,signal);
    if (plan.template) await checkWorkflowTemplate(plan.template, signal);
    for (const { key, incoming: code } of plan.addedPolicies)
      for (const sample of policySamples(key))
        await policies.preview({ id: key, code, sample }, signal);
    const writes = new Map<string, string>();
    for (const change of plan.changes) {
      const { key } = change;
      const candidate = merged[key] ?? (change.customized ? change.current : change.incoming);
      const active = await policies.get(key);
      for (const sample of active.samples ?? [active.sample]) {
        signal?.throwIfAborted();
        await policies.preview({ id: key, code: candidate, sample }, signal);
      }
      if (change.original === change.incoming && candidate === change.current)
        continue;
      writes.set(
        policyKey(key),
        JSON.stringify(
          policyRecord.parse({
            code: candidate === change.incoming ? null : candidate,
            revision: randomUUID(),
            previous: null,
          }),
        ),
      );
    }
    const prompts = new Map<GuidanceTextId, string | null>();
    for (const item of plan.prompts) {
      if (!item.customized) {
        if (item.revision) prompts.set(item.name, null);
        continue;
      }
      const body = merged[item.key];
      if (item.original === item.incoming && (body === undefined || body === item.current))
        continue;
      if (!body.trim()) throw new CollectionError('APPLICATION_MERGE_REQUIRED');
      prompts.set(item.name, body === item.incoming ? null : body);
    }
    return serializePolicies(settings, () =>
      serializeGuidance(settings, async () => {
        if ((await inspect(id)).review !== review)
          throw new CollectionError('APPLICATION_CONFLICT');
        if (prompts.size) {
          const { key, document } = await mergeApplicationPrompts(
            settings,
            prompts,
          );
          writes.set(key, document);
        }
        signal?.throwIfAborted();
        return applications.publish(bundle, revision, async (tx) => {
          for (const [key, value] of writes) {
            if (!settings.writeInTransaction)
              throw new CollectionError('APPLICATION_UNAVAILABLE');
            await settings.writeInTransaction(tx, key, value);
          }
        },mergedOperations,signal);
      }),
    );
  }
  async function check() {
    const catalog = applications.list();
    const items = await Promise.all(
      catalog.items.map(async (item) => {
        if (item.state === 'unavailable')
          return { ...item, updateAvailable: false };
        if (!item.installedVersion) return item;
        try {
          const candidate = await loadRelease(item.id);
          const availableVersion = candidate.manifest.version;
          if (item.installedVersion === availableVersion) {
            const [saved] = (
              await db.query(
                'SELECT manifest, modules FROM application_packages WHERE id=$1',
                [item.id],
              )
            ).rows;
            if (
              !saved ||
              !isDeepStrictEqual(
                parseManifest(item.id, saved.manifest),
                candidate.manifest,
              ) ||
              !isDeepStrictEqual(saved.modules, candidate.modules)
            )
              throw new CollectionError('APPLICATION_VERSION_REUSED');
          }
          return {
            ...item,
            availableVersion,
            updateAvailable: newer(availableVersion, item.installedVersion),
          };
        } catch (error) {
          return {
            ...item,
            availableVersion: null,
            updateAvailable: false,
            updateError:
              error instanceof CollectionError &&
              error.code === 'APPLICATION_VERSION_REUSED'
                ? error.code
                : 'APPLICATION_INCOMPATIBLE',
          };
        }
      }),
    );
    if (applications.list().revision !== catalog.revision)
      throw new CollectionError('APPLICATION_CONFLICT');
    return { ...catalog, items };
  }
  return { inspect, upgrade, check };
}
export type ApplicationUpdates = ReturnType<typeof createApplicationUpdates>;
