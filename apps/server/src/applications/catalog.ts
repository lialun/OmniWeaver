import {compatible} from '../marketplace/contracts.ts';
import {installedComputations,type ComputationPackage} from '../marketplace/computations.ts';
import {legacyOperations} from './bindings/legacy.ts';
import {createHash} from 'node:crypto';
import {preparationRule,resultView} from './bindings/grants.ts';
import {prepareWrite,projectionData,workflowComputations,checkOperations,inputShape,runOperation,type OperationExecutor} from './operations.ts';
import {assertWriteTargets,effectiveOperations,localOperations,operationChange,operationRead,operationTrial,operationResolutions,resolveOperations} from './operation-edits.ts';
import {catalogChanges} from './changes.ts';
import {routeOwner, toolOwner} from './native.ts';
export {toolOwner} from './native.ts';
import { releaseTools, workflowTools } from './workflow-tools.ts';
import { methodFiles, methodId, scene } from '../ai/guidance.ts';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { Database, SqlSession } from '../persistence/database.ts';

import {
  applicationId,
  applicationContract,
  viewTitle,
  viewSections,
  validSections,
  sectionList,
  type ApplicationId,
  type Manifest,
  readBundled,
  readManifest,
  installBundled,
  parseManifest,
  workflowFile,
  promptOwner,
  methodOwners,
  newer,
} from './packages.ts';
export { applicationId, type ApplicationId } from './packages.ts';
export const applicationChange = z
  .strictObject({
    id: applicationId,
    revision: z.number().int().positive(),
    action: z.enum([
      'install',
      'enable',
      'disable',
      'uninstall',
      'show',
      'hide',
      'rename',
      'arrange',
      'pause_automation',
      'resume_automation',
    ]),
    sections: sectionList
      .nullable()
      .optional()
      .describe(
        'Only for arrange. An ordered nonempty subset of layouts[view].available from the catalog. Omitted sections are hidden. Null restores the release layout.',
      ),
    title: viewTitle
      .nullable()
      .optional()
      .describe(
        'Only for rename. Plain display label in both languages. Null restores the release title.',
      ),
    view: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Only for show/hide/rename/arrange. Use an entry from views or hiddenViews. Visibility never grants or revokes access.',
      ),
  })
  .refine(
    (value) =>
      ['show', 'hide', 'rename', 'arrange'].includes(value.action) ===
        (value.view !== undefined) &&
      (value.action === 'rename') === (value.title !== undefined) &&
      (value.action === 'arrange') === (value.sections !== undefined),
  );
const state = z.enum(['enabled', 'disabled', 'absent']);
const snapshot = z.object({
  revision: z.number().int().positive(),
  applications: z.record(applicationId, state),
  hidden_views: z.array(z.string()),
  view_titles: z.record(z.string(), viewTitle),
  operation_overrides: localOperations,
  view_sections: z.record(z.string(), sectionList),
  paused_automations: z.array(z.string()),
});
type Snapshot = z.infer<typeof snapshot>;
export type Applications = Awaited<ReturnType<typeof openApplications>>;

export async function openApplications(
  db: Database,
  preset = 'default',
  lifecycle?: Pick<
    ReturnType<typeof import('./lifecycle.ts').applicationLifecycle>,
    'prepare' | 'apply' | 'storageReady'
  >,
  loadRelease = readBundled,
  loadManifest = loadRelease === readBundled ? readManifest :
    async (id: ApplicationId) => (await loadRelease(id)).manifest,
) {
  if (!['default', 'empty'].includes(preset))
    throw new Error('INVALID_APPLICATION_PRESET');
  const available = new Map<ApplicationId, Manifest>();
  // A restart uses the installed PG bodies. Read package files only for
  // the initial preset or an upgrade from before accounts had a catalog entry.
  // Keep disk IO outside the installation lock and recheck state in the transaction.
  const [initialState] = (await db.query(
    'SELECT legacy,applications FROM application_installation WHERE id=1',
  )).rows;
  if (!initialState) throw new Error('APPLICATION_INSTALLATION_MISSING');
  const firstInstall = initialState.applications === null &&
    (preset !== 'empty' || initialState.legacy);
  const formerlyBuiltIn = ['models','chat','workflows'] as const;
  const missingBuiltIn = (id: ApplicationId, saved: object) =>
    formerlyBuiltIn.some(key => key === id && !Object.hasOwn(saved,key));
  const migrateAccounts = initialState.applications !== null &&
    !Object.hasOwn(initialState.applications as object,'accounts');
  const bundles: Awaited<ReturnType<typeof readBundled>>[] = [];
  for (const result of await Promise.allSettled(applicationId.options.map(async id => {
    if(firstInstall || (id === 'accounts' && migrateAccounts) || (initialState.applications && missingBuiltIn(id,initialState.applications as object))) {
      const bundle = await loadRelease(id);
      return {manifest:bundle.manifest,bundle};
    }
    return {manifest:await loadManifest(id)};
  }))) {
    if(result.status === 'rejected') continue;
    available.set(result.value.manifest.id,result.value.manifest);
    if (result.value.bundle) bundles.push(result.value.bundle);
  }
  // A removed application keeps its one comparison base alongside retained
  // user data. Only the installation state admits calls or exposes a version.
  const bases = new Map<ApplicationId, Manifest>();
  const broken = new Set<ApplicationId>();
  let computations=new Map<string,ComputationPackage>();
  let current = await db.transaction(async (tx) => {
    const row = (
      await tx.query(
        'SELECT * FROM application_installation WHERE id=1 FOR UPDATE',
      )
    ).rows[0];
    if (!row) throw new Error('APPLICATION_INSTALLATION_MISSING');
    const empty = preset === 'empty' && !row.legacy;
    const initial = Object.fromEntries(
      applicationId.options.map((id) => [
        id,
        empty || !available.has(id) ? 'absent' : 'enabled',
      ]),
    );
    // Before accounts had an installation state, connections were always
    // available. Preserve existing instances, including otherwise bare ones
    // that already have a driver. Never resurrect an explicit uninstall.
    const previous = row.applications === null ? null : z.partialRecord(applicationId,state).parse(row.applications);
    const legacyAccounts = previous !== null && !Object.hasOwn(previous, 'accounts');
    if (legacyAccounts) {
      const configured = Object.values(previous).some(state => state !== 'absent') ||
        (lifecycle?.storageReady('accounts') !== false &&
         (await tx.query('SELECT 1 FROM auth_drivers LIMIT 1')).rows.length > 0);
      const accounts = configured && available.has('accounts') ? 'enabled' : 'absent';
      await tx.query(
        'UPDATE application_installation SET applications=$1::jsonb,revision=revision+1 WHERE id=1',
        [JSON.stringify({...previous,accounts})],
      );
      row.applications = {...previous,accounts};
      row.revision = Number(row.revision) + 1;
    }
    const migrated = previous && formerlyBuiltIn.filter(id => missingBuiltIn(id,previous));
    if (migrated?.length) {
      const next = {...row.applications as object};
      for (const id of migrated) {
        if (!available.has(id)) throw Error('APPLICATION_MODULE_MISSING: '+id);
        Object.assign(next,{[id]:'enabled'});
      }
      row.applications = next;
      row.revision = Number(row.revision)+1;
      await tx.query('UPDATE application_installation SET applications=$1::jsonb,revision=revision+1 WHERE id=1',[JSON.stringify(next)]);
    }
    const saved = snapshot.parse(
      row.applications !== null
        ? row
        : (
            await tx.query(
              'UPDATE application_installation SET applications=$1::jsonb WHERE id=1 RETURNING *',
              [JSON.stringify(initial)],
            )
          ).rows[0],
    );
    const present = (
      await tx.query(
        `SELECT id,manifest, ARRAY(SELECT jsonb_object_keys(modules)) AS keys FROM application_packages WHERE id=ANY($1::text[])`,
        [applicationId.options],
      )
    ).rows;
    for (const record of present) {
      const id = applicationId.parse(record.id);
      try {
        const manifest = parseManifest(id, record.manifest);
        if (
          !isDeepStrictEqual(
            [
              ...(manifest.workflow ? ['workflow.json'] : []),
              ...manifest.policies,
              ...manifest.methods.map((name) => name + '.md'),
              ...manifest.prompts.map((name) => name + '.md'),
            ].sort(),
            (record.keys as string[]).sort(),
          )
        )
          throw new Error('APPLICATION_MODULE_MISSING');
        bases.set(id, manifest);
      } catch {
        broken.add(id);
      }
    }
    for (const bundle of bundles) {
      const id = bundle.manifest.id;
      if (saved.applications[id] === 'absent' || bases.has(id)) continue;
      if (row.applications !== null && !(legacyAccounts && id === 'accounts') && !migrated?.some(key=>key===id)) {
        // Losing an installed base must not silently replace it with a different release.
        broken.add(id);
        continue;
      }
      await installBundled(tx, bundle);
      bases.set(id, bundle.manifest);
    }
    for (const id of applicationId.options)
      if (saved.applications[id] !== 'absent' && !bases.has(id)) broken.add(id);
    computations=await installedComputations(tx,saved.operation_overrides,true);
    for(const pack of computations.values()){
      try { effectiveOperations(pack.id,pack.operations,saved.operation_overrides[pack.id]); }
      catch { pack.broken=true; }
    }
    return saved;
  });
  bundles.length = 0;
  const changes = catalogChanges();
  function updateSnapshot(saved: Snapshot) {
    current = saved;
    cached=undefined;
    changes.notify();
  }
  const manifest = (id: ApplicationId) =>
    bases.get(id) ??
    available.get(id) ??
    ({
      id,
      title: id,
      englishTitle: id,
      version: '0.0.0',
      automation: null,
      contract: applicationContract,
      policies: [],
      prompts: [],
      methods: [],
      views: [],
      requires: [],
    } as Manifest);
  const storageReady = (id: ApplicationId) =>
    lifecycle?.storageReady(id) ?? true;
  function enabled(id: ApplicationId, depth = 0): boolean {
    return (
      depth < applicationId.options.length &&
      current.applications[id] === 'enabled' &&
      storageReady(id) &&
      !broken.has(id) &&
      manifest(id).requires.every((dep) => enabled(dep, depth + 1))
    );
  }
  // One immutable dispatch snapshot per committed catalog revision.
  let cached: ReturnType<typeof collectOperations>|undefined;
  function packageEnabled(pack:ComputationPackage){
    return !pack.broken && Object.entries(pack.requires).every(([name,min])=>{
      const native=applicationId.safeParse(name);
      return native.success && enabled(native.data) && compatible(manifest(native.data).version,min);
    });
  }
  function operations(){
    return cached??=collectOperations(applicationId.options.filter(id=>enabled(id)).map(manifest),current.operation_overrides,
      [...computations.values()].filter(packageEnabled));
  }
  function operationOwner(id:string,requireActive=false){
    const native=applicationId.safeParse(id);
    if(native.success){
      if(requireActive&&!enabled(native.data))throw new CollectionError('APPLICATION_DISABLED');
      if(current.applications[native.data]!=='absent' && bases.has(native.data))return manifest(native.data);
    }else{
      const pack=computations.get(id);
      if(pack){
        if(pack.broken)throw new CollectionError('APPLICATION_CONFLICT');
        if(requireActive&&!packageEnabled(pack))throw new CollectionError('APPLICATION_DISABLED');
        return pack;
      }
    }
    throw new CollectionError('APPLICATION_NOT_INSTALLED');
  }
  function readOperations(raw:unknown){
    const {id,name}=operationRead.parse(raw);
    const owner=operationOwner(id);
    const base=owner.operations;
    const overrides=current.operation_overrides[id]??{};
    const all=effectiveOperations(id,base,overrides);
    const original=base?.find(op=>op.name===name)??null;
    const selected=all?.find(op=>op.name===name)??null;
    const target=selected?.handler;
    const preparation=target?.kind==='binding'||target?.kind==='variant'?preparationRule(target.key):undefined;
    return structuredClone({id,revision:current.revision,installedVersion:owner.version,
      editable:Boolean(all),customized:Object.keys(overrides),
      ...(name?{original,preparation,current:selected}:{operations:all??[],overrides})});
  }
  function withEdits(id:string,edits:Snapshot["operation_overrides"][string]){
    const next={...current.operation_overrides};
    if(Object.keys(edits).length)next[id]=edits;
    else delete next[id];
    return next;
  }
  async function trialOperation(raw:unknown,execute:OperationExecutor|undefined,signal?:AbortSignal){
    const {id,revision,operation,input,result}=operationTrial.parse(raw);
    if(current.revision!==revision)throw new CollectionError('APPLICATION_CONFLICT');
    const base=operationOwner(id,true).operations;
    if(!base)throw new CollectionError('APPLICATION_INCOMPATIBLE');
    const effective=effectiveOperations(id,base,{...current.operation_overrides[id],[operation.name]:operation});
    assertWriteTargets(effectiveOperations(id,base,current.operation_overrides[id]),effective);
    const {handler}=operation;
    if(handler.kind==='variant'){
      const parent=effective?.find(item=>item.name===handler.key)?.handler;
      if(parent?.kind!=='binding')throw new CollectionError('APPLICATION_INCOMPATIBLE');
      const first=await prepareWrite(execute,handler.key,handler.code,input,signal);
      if(first.skipped)throw new CollectionError('INVALID_ARGUMENT');
      const last=parent.prepare?await prepareWrite(execute,handler.key,parent.prepare,first.request,signal):first;
      if(current.revision!==revision)throw new CollectionError('APPLICATION_CONFLICT');
      return {revision,target:handler.key,result:last.fields,skipped:false};
    }
    if(handler.kind==='binding'&&handler.prepare){
      const trial=await prepareWrite(execute,handler.key,handler.prepare,input,signal);
      if(current.revision!==revision)throw new CollectionError('APPLICATION_CONFLICT');
      return {revision,result:trial.fields,skipped:trial.skipped};
    }
    if(!handler.code)throw new CollectionError('INVALID_ARGUMENT');
    const data=handler.kind==='compute'?{input:inputShape(handler.input,undefined,handler.optional).parse(input)}:{input,result:projectionData(handler,result)};
    const output=await runOperation(execute,handler.code,data,signal);
    if(current.revision!==revision)throw new CollectionError('APPLICATION_CONFLICT');
    return {revision,...output};
  }
  async function changeOperation(raw:unknown,signal?:AbortSignal){
    const input=operationChange.parse(raw);
    const {id,revision}=input;
    if(current.revision!==revision)throw new CollectionError('APPLICATION_CONFLICT');
    const base=operationOwner(id,true).operations;
    if(!base)throw new CollectionError('APPLICATION_INCOMPATIBLE');
    const local={...current.operation_overrides[id]};
    const prior=effectiveOperations(id,base,local);
    const name=input.action==='reset'?input.name:input.operation.name;
    if(input.action==='reset'){
      if(!Object.hasOwn(local,name))throw new CollectionError('RESOURCE_NOT_FOUND');
      delete local[name];
    }else{
      if(isDeepStrictEqual(base.find(op=>op.name===name),input.operation))delete local[name];
      else local[name]=input.operation;
      await checkOperations([input.operation],signal);
    }
    assertWriteTargets(prior,effectiveOperations(id,base,local));
    signal?.throwIfAborted();
    const [row]=(await db.query(
      'UPDATE application_installation SET operation_overrides=$2::jsonb,revision=revision+1 WHERE id=1 AND revision=$1 RETURNING *',
      [revision,JSON.stringify(withEdits(id,local))])).rows;
    if(!row)throw new CollectionError('APPLICATION_CONFLICT');
    if(!base.length&&!Object.keys(local).length)computations.delete(id);
    updateSnapshot(snapshot.parse(row));
    return {id,name,revision:current.revision,customized:Object.hasOwn(local,name),available:operations().entries.has(name)};
  }
  function workflowToolAvailable(name: string) {
    if(name.includes('__'))return operations().workflow.includes(name);
    if (!Object.hasOwn(workflowTools, name)) return true;
    const { owner } = workflowTools[name];
    return (
      enabled(owner) && operations().entries.has(name) &&
      releaseTools(owner, manifest(owner).workflowTools).includes(name)
    );
  }
  function automationFor(id: ApplicationId) {
    const spec = manifest(id).automation;
    return spec && enabled(id) && !current.paused_automations.includes(id)
      ? spec
      : undefined;
  }
  const list = () => ({
    revision: current.revision,
    operationEntries:operations().shortcuts,
    computationPackages:[...computations.values()].map(pack=>{
      const {id,title,description,version}=pack;
      const active=packageEnabled(pack);
      const names=active?effectiveOperations(id,pack.operations,current.operation_overrides[id])!.map(op=>op.name):[];
      return {id,title,description,installedVersion:version,state:active?'enabled' as const:'unavailable' as const,
        operationNames:names,workflowTools:names.filter(name=>operations().workflow.includes(name)),customizedOperations:Object.keys(current.operation_overrides[id]??{})};
    }),
    items: applicationId.options.map((id) => ({
      id,
      ...(!storageReady(id) ? { storageMissing: true } : {}),
      title: manifest(id).title,
      description: manifest(id).description ?? available.get(id)?.description ?? manifest(id).title,
      keywords: [...(manifest(id).keywords??[])],
      automation: manifest(id).automation
        ? {
            ...manifest(id).automation,
            paused: current.paused_automations.includes(id),
          }
        : null,
      sourceAction:
        enabled(id) &&
        !current.hidden_views.includes(manifest(id).sourceAction?.view ?? '')
          ? manifest(id).sourceAction
          : undefined,
      operationNames: enabled(id)&&manifest(id).operations?[...operations().entries.keys()].filter(name=>toolOwner(name)===id):undefined,
      customizedOperations: Object.keys(current.operation_overrides[id]??{}),
      starters: enabled(id) ? manifest(id).starters : undefined,
      modelDefaults: enabled(id) ? manifest(id).modelDefaults : undefined,
      workflow: enabled(id) ? manifest(id).workflow : undefined,
      policies: enabled(id) ? [...manifest(id).policies] : [],
      workflowTools: enabled(id)
        ? [...releaseTools(id,manifest(id).workflowTools).filter(workflowToolAvailable),
          ...operations().workflow.filter(name=>toolOwner(name)===id)]
        : [],
      prompts: enabled(id) ? [...manifest(id).prompts] : [],
      methods: enabled(id) ? [...manifest(id).methods] : [],
      englishTitle: manifest(id).englishTitle,
      layouts: Object.fromEntries(
        manifest(id)
          .views.filter((view) => viewSections[view])
          .map((view) => {
            const available = viewSections[view];
            // Older collection packages showed just the type and site.
            const defaults = manifest(id).layouts?.[view] ??
              (view === 'source.list' ? ['sourceType', 'origin'] : available);
            const local = current.view_sections[view];
            return [
              view,
              {
                available,
                defaults,
                sections: local ?? defaults,
                customized: !!local,
              },
            ];
          }),
      ),
      viewTitles: manifest(id).viewTitles,
      customTitles: Object.fromEntries(
        manifest(id).views.flatMap((view) =>
          current.view_titles[view] ? [[view, current.view_titles[view]]] : [],
        ),
      ),
      views: manifest(id).views.filter(
        (view) => !current.hidden_views.includes(view),
      ),
      hiddenViews: manifest(id).views.filter((view) =>
        current.hidden_views.includes(view),
      ),
      contract: manifest(id).contract,
      installedVersion:
        current.applications[id] === 'absent'
          ? null
          : (bases.get(id)?.version ?? null),
      availableVersion: available.get(id)?.version ?? null,
      updateAvailable:
        storageReady(id) &&
        current.applications[id] !== 'absent' &&
        available.has(id) &&
        bases.has(id) &&
        newer(available.get(id)!.version, manifest(id).version),
      state:
        !storageReady(id) ||
        (!available.has(id) && !bases.has(id)) ||
        broken.has(id) ||
        (current.applications[id] === 'enabled' && !enabled(id))
          ? ('unavailable' as const)
          : current.applications[id],
      requires: [...manifest(id).requires],
    })),
  });
  async function change(input: z.infer<typeof applicationChange>) {
    const { id, revision, action } = applicationChange.parse(input);
    if (!storageReady(id))
      throw new CollectionError('APPLICATION_STORAGE_MISSING');
    if (current.revision !== revision)
      throw new CollectionError('APPLICATION_CONFLICT');
    if (action === 'pause_automation' || action === 'resume_automation') {
      if (!enabled(id) || !manifest(id).automation)
        throw new CollectionError(
          'INVALID_ARGUMENT',
          '应用未启用或没有独立的自动任务。',
        );
      const paused = new Set(current.paused_automations);
      const pause = action === 'pause_automation';
      if (paused.has(id) === pause)
        throw new CollectionError('APPLICATION_CONFLICT');
      if (pause) paused.add(id);
      else paused.delete(id);
      const [row] = (
        await db.query(
          'UPDATE application_installation SET paused_automations=$1::text[],revision=revision+1 WHERE id=1 AND revision=$2 RETURNING *',
          [[...paused].sort(), revision],
        )
      ).rows;
      if (!row) throw new CollectionError('APPLICATION_CONFLICT');
      updateSnapshot(snapshot.parse(row));
      await lifecycle?.apply(id, true, automationFor(id));
      return list();
    }
    if (
      action === 'show' ||
      action === 'hide' ||
      action === 'rename' ||
      action === 'arrange'
    ) {
      const view = input.view;
      if (
        !view ||
        current.applications[id] === 'absent' ||
        !bases.get(id)?.views.includes(view)
      )
        throw new CollectionError('INVALID_ARGUMENT', '此应用没有对应的入口。');
      const hidden = new Set(current.hidden_views);
      const titles = { ...current.view_titles };
      const layouts = { ...current.view_sections };
      if (action === 'arrange') {
        if (
          !viewSections[view] ||
          (input.sections && !validSections(view, input.sections))
        )
          throw new CollectionError(
            'INVALID_ARGUMENT',
            '请从当前入口可用的内容中选择，每项只能出现一次。',
          );
        if (input.sections) layouts[view] = input.sections;
        else delete layouts[view];
      } else if (action === 'rename') {
        if (view === 'source.repair' && bases.get(id)?.sourceAction === null)
          throw new CollectionError('INVALID_ARGUMENT');
        if (input.title) titles[view] = input.title;
        else delete titles[view];
      } else if (action === 'show') hidden.delete(view);
      else hidden.add(view);
      const [row] = (
        await db.query(
          'UPDATE application_installation SET hidden_views=$1::text[],view_titles=$3::jsonb,view_sections=$4::jsonb,revision=revision+1 WHERE id=1 AND revision=$2 RETURNING *',
          [
            [...hidden].sort(),
            revision,
            JSON.stringify(titles),
            JSON.stringify(layouts),
          ],
        )
      ).rows;
      if (!row) throw new CollectionError('APPLICATION_CONFLICT');
      updateSnapshot(snapshot.parse(row));
      return list();
    }
    const before = current.applications[id];
    if (action === 'install' && !bases.has(id) && !available.has(id))
      throw new CollectionError('APPLICATION_UNAVAILABLE');
    if (broken.has(id)) throw new CollectionError('APPLICATION_BASE_MISSING');
    const after =
      action === 'uninstall'
        ? 'absent'
        : action === 'disable'
          ? 'disabled'
          : 'enabled';
    if ((action === 'install') !== (before === 'absent') || before === after)
      throw new CollectionError('INVALID_ARGUMENT', '应用状态与操作不匹配。');
    if (after === 'enabled') {
      for (const dep of manifest(id).requires) {
        if (!enabled(dep))
          throw new CollectionError(
            'APPLICATION_DEPENDENCY',
            '请先启用' + manifest(dep).title,
          );
      }
    } else {
      for (const dep of applicationId.options) {
        if (
          manifest(dep).requires.includes(id) &&
          (current.applications[dep] === 'enabled' ||
            (after === 'absent' && current.applications[dep] !== 'absent'))
        )
          throw new CollectionError(
            'APPLICATION_DEPENDENCY',
            '请先处理依赖应用 ' + manifest(dep).title,
          );
      }
    }
    if (after === 'enabled') await lifecycle?.prepare(id);
    const next: Snapshot['applications'] = {
      ...current.applications,
      [id]: after,
    };
    const bundle =
      action === 'install' && !bases.has(id)
        ? await loadRelease(id)
        : undefined;
    if (
      bundle &&
      JSON.stringify(bundle.manifest) !== JSON.stringify(available.get(id))
    )
      throw new CollectionError('APPLICATION_CONFLICT');
    const saved = await db.transaction(async (tx) => {
      const [row] = (
        await tx.query(
          'UPDATE application_installation SET applications=$1::jsonb,revision=revision+1 WHERE id=1 AND revision=$2 RETURNING *',
          [JSON.stringify(next), revision],
        )
      ).rows;
      if (!row) throw new CollectionError('APPLICATION_CONFLICT');
      if (after !== 'enabled') {
        const [consumer]=(await tx.query(
          "SELECT id FROM application_packages WHERE id LIKE 'market:%' AND manifest->'requires' ? $1 LIMIT 1",[id],
        )).rows;
        if (consumer) throw new CollectionError('APPLICATION_DEPENDENCY','请先卸载依赖方 '+String(consumer.id).slice(7));
      }
      if (bundle) await installBundled(tx, bundle);
      if (action === 'install' && !bundle) {
        const [base] = (
          await tx.query(
            'SELECT manifest FROM application_packages WHERE id=$1 FOR UPDATE',
            [id],
          )
        ).rows;
        if (
          !base ||
          !isDeepStrictEqual(parseManifest(id, base.manifest), bases.get(id))
        )
          throw new CollectionError('APPLICATION_BASE_MISSING');
      }
      return row;
    });
    if (bundle) bases.set(id, bundle.manifest);
    updateSnapshot(snapshot.parse(saved));
    await lifecycle?.apply(id, enabled(id), automationFor(id));
    return list();
  }
  // Prepare native dependencies in dependency order. Never publish a partially
  // installed catalog or run guest code while the installation row is locked.
  async function installGroup(ids: ApplicationId[], revision: number, write: (tx:SqlSession)=>Promise<()=>void>,
    edits:Snapshot['operation_overrides']={}) {
    if (current.revision!==revision) throw new CollectionError('APPLICATION_CONFLICT');
    const next = {...current.applications};
    const fresh: Awaited<ReturnType<typeof readBundled>>[] = [];
    for(const id of ids) {
      if (!storageReady(id) || broken.has(id)) throw new CollectionError('APPLICATION_STORAGE_MISSING');
      if (next[id] === 'enabled') continue;
      if (manifest(id).requires.some(dep=>next[dep]!=='enabled'))
        throw new CollectionError('APPLICATION_DEPENDENCY');
      if(!bases.has(id)){
        const bundle=await loadRelease(id);
        if (!isDeepStrictEqual(bundle.manifest,available.get(id))) throw new CollectionError('APPLICATION_CONFLICT');
        fresh.push(bundle);
      }
      next[id]='enabled';
      await lifecycle?.prepare(id);
    }
    const overrides={...current.operation_overrides};
    for(const [owner,local] of Object.entries(edits)){
      if(applicationId.safeParse(owner).success)throw new CollectionError('APPLICATION_INCOMPATIBLE');
      if(Object.keys(local).length)overrides[owner]=local;
      else delete overrides[owner];
    }
    const {row,reflect,packages}=await db.transaction(async tx=>{
      const [row]=(await tx.query(
        'UPDATE application_installation SET applications=$1::jsonb, revision=revision+1, operation_overrides=$3::jsonb WHERE id=1 AND revision=$2 RETURNING *',
        [JSON.stringify(next),revision,JSON.stringify(overrides)],
      )).rows;
      if(!row)throw new CollectionError('APPLICATION_CONFLICT');
      for (const bundle of fresh) await installBundled(tx,bundle);
      const reflect=await write(tx);
      const packages=await installedComputations(tx,overrides);
      for(const pack of packages.values())effectiveOperations(pack.id,pack.operations,overrides[pack.id]);
      return {row,reflect,packages};
    });
    computations=packages;
    for(const bundle of fresh)bases.set(bundle.manifest.id,bundle.manifest);
    updateSnapshot(snapshot.parse(row));
    reflect();
    for(const id of ids)await lifecycle?.apply(id,enabled(id),automationFor(id));
    return current.revision;
  }
  async function publish(
    bundle: Awaited<ReturnType<typeof readBundled>>,
    revision: number,
    commit: (tx: SqlSession) => Promise<void>,
    resolutions:z.infer<typeof operationResolutions>={},
    signal?:AbortSignal,
  ) {
    const { id, version } = bundle.manifest;
    const incoming = parseManifest(id, bundle.manifest);
    if (!storageReady(id))
      throw new CollectionError('APPLICATION_STORAGE_MISSING');
    const previous = bases.get(id);
    if (
      current.applications[id] === 'absent' ||
      !previous ||
      !newer(version, previous.version) ||
      current.revision !== revision
    )
      throw new CollectionError('APPLICATION_CONFLICT');
    // View membership can change within the registered slots. Keep the
    // executable contract, methods and required prompts intact. Only the
    // optional operator contribution is read conditionally from the manifest.
    for (const [owner, existing] of bases) {
      if (
        owner !== id &&
        existing.methods.some((name) => bundle.manifest.methods.includes(name))
      )
        throw new CollectionError('APPLICATION_INCOMPATIBLE');
    }
    if (
      (previous.operations !== undefined && incoming.operations === undefined) ||
      !isDeepStrictEqual(previous.requires, bundle.manifest.requires) ||
      previous.policies.some(
        (name) => !bundle.manifest.policies.includes(name),
      ) ||
      previous.methods.some(
        (name) => !bundle.manifest.methods.includes(name),
      ) ||
      previous.prompts.some(
        (name) => !name.startsWith('chat-') && !incoming.prompts.includes(name),
      )
    )
      throw new CollectionError('APPLICATION_INCOMPATIBLE');
    const local=resolveOperations(id,previous.operations,incoming.operations,current.operation_overrides[id],resolutions);
    await checkOperations(Object.values(local),signal);
    signal?.throwIfAborted();
    // Adding a trigger changes what can run without a manual request.
    // Record the pause in the same transaction as the incoming manifest.
    const paused = new Set(current.paused_automations);
    if (!previous.automation && incoming.automation) paused.add(id);
    const saved = await db.transaction(async (tx) => {
      const [row] = (
        await tx.query(
          'UPDATE application_installation SET revision=revision+1,paused_automations=$2::text[],operation_overrides=$3::jsonb WHERE id=1 AND revision=$1 RETURNING *',
          [revision,[...paused].sort(),JSON.stringify(withEdits(id,local))],
        )
      ).rows;
      if (!row) throw new CollectionError('APPLICATION_CONFLICT');
      await commit(tx);
      await tx.query('DELETE FROM application_packages WHERE id=$1', [id]);
      await installBundled(tx, bundle);
      return snapshot.parse(row);
    });
    bases.set(id, incoming);
    updateSnapshot(saved);
    await lifecycle?.apply(id, enabled(id), automationFor(id));
    return list();
  }
  async function workflow(id: ApplicationId) {
    applicationId.parse(id);
    if (!enabled(id)) throw new CollectionError('APPLICATION_DISABLED');
    const installed = bases.get(id);
    if (!installed?.workflow)
      throw new CollectionError('APPLICATION_MODULE_MISSING');
    const [row] = (
      await db.query(
        "SELECT modules->>'workflow.json' AS content FROM application_packages WHERE id=$1",
        [id],
      )
    ).rows;
    if (!enabled(id) || bases.get(id) !== installed)
      throw new CollectionError('APPLICATION_CONFLICT');
    return workflowFile(installed, row?.content);
  }
  // One statement reads just the declared operator text for this turn. Never
  // fall back to image files when a package is missing from the instance.
  async function operatorPrompts() {
    const revision = current.revision;
    const owners = applicationId.options.filter(id =>
      enabled(id) && manifest(id).prompts.some(name => name === 'chat-' + id),
    );
    if (!owners.length) return [];
    const {rows} = await db.query(
      `SELECT id, modules->>('chat-' || id || '.md') AS body
       FROM application_packages WHERE id=ANY($1::text[])`, [owners],
    );
    if (current.revision !== revision)
      throw new CollectionError('APPLICATION_CONFLICT');
    return owners.map(id => {
      const name = scene.parse('chat-' + id);
      const body = rows.find(row => row.id === id)?.body;
      if (typeof body !== 'string' || !body.trim())
        throw new CollectionError('AGENT_PROMPT_MISSING');
      return {name, body};
    });
  }
  async function methodBodies() {
    const ids = applicationId.options.filter(
      (id) => enabled(id) && manifest(id).methods.length,
    );
    if (!ids.length) return {};
    const result: Record<string, string> = Object.create(null);
    const { rows } = await db.query(
      `SELECT id,entry.key,entry.value FROM application_packages
      CROSS JOIN LATERAL jsonb_each_text(modules) entry
      WHERE id=ANY($1::text[]) AND entry.key LIKE 'method-%.md'`,
      [ids],
    );
    for (const row of rows) {
      const name = String(row.key).slice(0, -3);
      const owner = manifest(applicationId.parse(row.id));
      if (
        !owner.methods.some((item) => item === name) ||
        !String(row.value).trim() ||
        result[name] !== undefined
      )
        throw new CollectionError('APPLICATION_MODULE_MISSING');
      result[name] = String(row.value);
    }
    for (const id of ids)
      if (manifest(id).methods.some((name) => !result[name]))
        throw new CollectionError('APPLICATION_MODULE_MISSING');
    return result;
  }
  return {
    enabled,
    operations, readOperations, trialOperation, changeOperation,
    modelDefault(usages: string[]) {
      const defaults = manifest('models').modelDefaults;
      for (const usage of usages)
        if (defaults && Object.hasOwn(defaults,usage)) return defaults[usage as keyof typeof defaults];
    },
    onChange: changes.subscribe,
    workflowToolAvailable,
    workflow,
    automationFor,
    list,
    change,
    publish,
    installGroup,
    methodBodies,
    operatorPrompts,
  };
}

// A guidance read may span multiple PG queries. A disable followed by an
// immediate enable is still a different installation snapshot.
export function guardCatalogRead(apps?: Applications) {
  const revision = apps?.list().revision;
  return () => {
    if (apps && apps.list().revision !== revision)
      throw new CollectionError('APPLICATION_CONFLICT');
  };
}

export function toolAvailable(apps: Applications | undefined, name: string) {
  if (!apps) return true;
  const owner = toolOwner(name);
  if (owner) {
    if (!apps.enabled(owner)) return false;
    const snapshot=apps.operations?.();
    if (snapshot) return snapshot.entries.has(name);
    return !name.includes('__');
  }
  if (name.startsWith('settings_policy_'))
    return apps.list().items.some((item) => item.policies.length > 0);
  return true;
}

export function routeAvailable(apps: Applications | undefined, path: string) {
  const owner = routeOwner(path);
  return !owner || !apps || apps.enabled(owner);
}

export function skillAvailable(
  apps: Applications | undefined,
  id: string,
  path = 'SKILL.md',
): boolean {
  if (!apps) return true;
  const entry = methodId.options.find((name) => {
    const [owner, file] = methodFiles[name];
    return owner === id && file === path;
  });
  if (entry && methodOwners[entry]) {
    const owner = methodOwners[entry];
    return apps
      .list()
      .items.some((item) => item.id === owner && item.methods.includes(entry));
  }
  // Other references inherit the availability of their Skill's main file.
  return path === 'SKILL.md' || skillAvailable(apps, id);
}

// Guidance discovery, direct reads and edits share the same owner check.
// Owner-specific overrides remain stored for reactivation and release review.
export function guidanceAvailable(apps: Applications | undefined, id: string) {
  if (!apps || id.startsWith('instance-')) return true;
  const method = methodId.safeParse(id);
  if (method.success) {
    const [skill, path] = methodFiles[method.data];
    return skillAvailable(apps, skill, path);
  }
  const parsed = scene.safeParse(id);
  if (!parsed.success) return false;
  const owner = promptOwner(parsed.data);
  return !owner || apps.list().items.some(item =>
    item.id === owner && item.prompts.includes(parsed.data),
  );
}

export function collectOperations(manifests:Manifest[],local:Snapshot["operation_overrides"]={},packages:ComputationPackage[]=[]){
    const entries=new Map<string,{operation:NonNullable<Manifest['operations']>[number];release:string}>();
    for (const {id,operations,version} of [...manifests,...packages]) {
      const active=effectiveOperations(id,operations,local[id])??legacyOperations(applicationId.parse(id));
      for(const operation of active){
        const suffix=local[id]?.[operation.name]?':'+createHash('sha256').update(JSON.stringify(operation)).digest('hex'):'';
        if(entries.has(operation.name))throw new CollectionError('TOOL_DUPLICATE');
        entries.set(operation.name,{operation,release:id+'@'+version+suffix});
      }
    }
    // A projected result also changes when the underlying query is revised.
    for(const item of entries.values()){
      const h=item.operation.handler;
      if(h.kind==='project')item.release+='/'+entries.get(h.key)!.release;
    }
    const shortcuts=[...entries.values()].flatMap(({operation,release})=>
      operation.entry?[{name:operation.name,title:operation.title,release,...operation.entry}]:[]);
    const workflow=workflowComputations([...entries.values()].map(entry=>entry.operation));
    const chatResults:Record<string,string>={};
    for(const {operation:{name,handler}} of entries.values()){
      if(handler.kind!=='binding'&&handler.kind!=='variant')continue;
      const view=resultView(handler.key);
      if(view)chatResults[name]=view;
    }
    const toolLabels=Object.fromEntries([...entries.values()].map(({operation:{name,title,progress,discoveryStep}})=>[name,{title,progress,discoveryStep}]));
    return {entries,workflow,shortcuts,chatResults,toolLabels};
  }
