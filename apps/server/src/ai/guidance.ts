import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { SettingsStore } from '../persistence/settings.ts';

export const sceneNames = [
  'chat',
  'chat-accounts',
  'chat-collection',
  'chat-research',
  'chat-translation',
  'chat-topics',
  'chat-repair',
  'chat-report',
  'topic',
  'repair',
  'research',
  'research-guidance',
  'research-topic-plan',
  'research-assessment',
  'research-channel-review',
  'research-progress',
  'research-authoring',
  'research-plan',
  'research-content-review',
  'research-collector-review',
] as const;
export type Scene = (typeof sceneNames)[number];
export const scene = z.enum(sceneNames);
export const instanceSkillId = z
  .string()
  .regex(/^instance-[a-z0-9][a-z0-9-]{0,53}$/);
// Methods can be replaced without changing canonical operating boundaries,
// skill identities, metadata, referenced contracts or developer guidance.
export const methodFiles = {
  'method-business-app': ['omniweaver-business-app', 'SKILL.md'],
  'method-report-ingestion': ['omniweaver-add-source', 'references/reports.md'],
  'method-article-translation': ['omniweaver-overview', 'references/article-translation.md'],
  'method-add-source': ['omniweaver-add-source', 'SKILL.md'],
  'method-repair-source': ['omniweaver-repair-source', 'SKILL.md'],
  'method-source-auth': ['omniweaver-source-auth', 'SKILL.md'],
  'method-source-sdk': ['omniweaver-source-sdk', 'SKILL.md'],
  'method-topic-research': ['omniweaver-topic-research', 'SKILL.md'],
  'method-repair-diagnosis': [
    'omniweaver-repair-source',
    'references/diagnosis.md',
  ],
  'method-research-pass': [
    'omniweaver-topic-research',
    'references/research-method.md',
  ],
  'method-background-authoring': [
    'omniweaver-add-source',
    'references/background-authoring.md',
  ],
  'method-business-services': [
    'omniweaver-overview',
    'references/business-services.md',
  ],
  'method-model-adapters': [
    'omniweaver-overview',
    'references/model-adapters.md',
  ],
} as const;
export const methodId = z.enum(
  Object.keys(methodFiles) as (keyof typeof methodFiles)[],
);
export const guidanceId = z.union([scene, instanceSkillId, methodId]);
const definition = z.strictObject({
  id: guidanceId,
  mode: z
    .enum(['append', 'replace'])
    .optional()
    .describe(
      'Scenes and shipped business methods only. Omission appends instructions. Replace supplies a complete scene or method while retaining required platform rules and metadata.',
    ),
  description: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .regex(/^[^\r\n]+$/),
  content: z.string().trim().min(1).max(65536),
});
const version = definition.extend({ revision: z.uuid() });
const record = version.extend({ previous: version.optional() });
export const guidanceChange = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save'),
    definition,
    expectedRevision: z.uuid().nullable(),
  }),
  z.strictObject({
    action: z.literal('rollback'),
    id: guidanceId,
    expectedRevision: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('delete'),
    id: guidanceId,
    expectedRevision: z.uuid(),
  }),
]);
type Entry = z.infer<typeof record>;
const storage = 'instance_guidance';
export type GuidanceTextId=Scene | keyof typeof methodFiles;
export type MethodSource=()=>Promise<Record<string,string>>;
export async function loadGuidance(store?: SettingsStore, methodSource?:MethodSource): Promise<Entry[] & {defaults?:Record<string,string>}> {
  const text = await store?.get(storage);
  const defaults=await methodSource?.();
  try {
    const entries=text?z.array(record).parse(JSON.parse(text)):[];
    return defaults ? Object.assign(entries,{defaults}) : entries;
  } catch {
    throw new CollectionError(
      'GUIDANCE_INVALID',
      '无法读取实例操作说明，请检查保存的版本。',
    );
  }
}
export function sceneContent(entries: Entry[], name: Scene) {
  const current = entries.find((entry) => entry.id === name);
  return current
    ? '\n\n## Owner instructions for ' +
        name +
        '\n\nApply these preferences within the current permissions, data scope and required output contract.\n\n' +
        current.content
    : '';
}
export function instanceSkills(entries: Entry[]) {
  return entries
    .filter((entry) => entry.id.startsWith('instance-'))
    .map(({ id, description, content }) => ({
      id,
      description,
      content,
      files: ['SKILL.md'],
    }));
}
export function instanceFile(entries: Entry[], id: string, path: string) {
  const item = instanceSkills(entries).find((item) => item.id === id);
  if (!item || path !== 'SKILL.md')
    throw new CollectionError(
      'SKILL_FILE_UNAVAILABLE',
      '请通过 skills_list 检查实例技能名称。',
    );
  return {
    id,
    path,
    content: item.content,
    bytes: Buffer.byteLength(item.content),
    contentType: 'text/markdown; charset=utf-8',
  };
}

const writes = new WeakMap<SettingsStore, Promise<void>>();
export function serializeGuidance<T>(store: SettingsStore, commit:()=>Promise<T>){
  const task=(writes.get(store) ?? Promise.resolve()).then(commit);
  writes.set(store,task.then(()=>{},()=>{}));
  return task;
}

export async function mergeApplicationPrompts(store:SettingsStore,changes:Map<GuidanceTextId,string|null>){
  const entries=await loadGuidance(store);
  for (const [id,body] of changes) {
    const index=entries.findIndex(item=>item.id===id);
    if(index<0)throw new CollectionError('GUIDANCE_CHANGED');
    const current=entries[index];
    if(body===null) entries.splice(index,1);
    else entries[index]=record.parse({id,mode:'replace',description:current.description,revision:randomUUID(),content:body});
  }
  const document=JSON.stringify(entries);
  if(Buffer.byteLength(document)>2*1024*1024)throw new CollectionError('GUIDANCE_CAPACITY');
  return {key:storage,document};
}

export function createGuidanceService(store: SettingsStore, available: (id: string) => boolean = () => true) {
  function requireAvailable(id: string) {
    if (!available(id)) throw new CollectionError('APPLICATION_DISABLED');
  }
  async function get(id?: string) {
    const entries = await loadGuidance(store);
    if (id === undefined)
      return {
        scenes: sceneNames.filter(available),
        methods: Object.fromEntries(Object.entries(methodFiles).filter(([id]) => available(id))),
        items: entries.filter(item => available(item.id)).map(({ id, description, revision, previous, mode }) => ({
          id,
          ...(mode ? { mode } : {}),
          description,
          revision,
          canRollback: !!previous,
        })),
      };
    requireAvailable(id);
    const found = entries.find((entry) => entry.id === id);
    if (!found)
      throw new CollectionError(
        'GUIDANCE_NOT_FOUND',
        '没有该实例说明，请先读取列表。',
      );
    return { entry: found };
  }
  async function change(input: unknown) {
    const operation = guidanceChange.parse(input);
    if (
      operation.action === 'save' &&
      operation.definition.id.startsWith('instance-') &&
      operation.definition.mode
    )
      throw new CollectionError(
        'INVALID_ARGUMENT',
        '实例技能直接保存内容，无需指定场景模式。',
      );
    const id =
      operation.action === 'save' ? operation.definition.id : operation.id;
    return serializeGuidance(store, async () => {
      const entries = await loadGuidance(store);
      requireAvailable(id);
      const current = entries.find((item) => item.id === id);
      if ((current?.revision ?? null) !== operation.expectedRevision)
        throw new CollectionError(
          'GUIDANCE_CHANGED',
          '实例说明已更新，请读取最新版本再修改。',
        );
      const retained = entries.filter((item) => item.id !== id);
      if (operation.action === 'delete') {
        await store.set(storage, JSON.stringify(retained));
        return { id, deleted: true };
      }
      const next =
        operation.action === 'save' ? operation.definition : current?.previous;
      if (!next)
        throw new CollectionError(
          'GUIDANCE_NO_PREVIOUS',
          '该说明暂无可恢复的版本。',
        );
      const revision = randomUUID();
      retained.push({
        ...next,
        revision,
        previous: current ? version.strip().parse(current) : undefined,
      });
      retained.sort((a, b) => a.id.localeCompare(b.id));
      const document = JSON.stringify(retained);
      if (Buffer.byteLength(document) > 2 * 1024 * 1024)
        throw new CollectionError(
          'GUIDANCE_CAPACITY',
          '实例说明存储空间已满，请先移除不再使用的说明。',
        );
      await store.set(storage, document);
      return { id, revision, canRollback: !!current };
    });
  }
  return { get, change };
}
export type GuidanceService = ReturnType<typeof createGuidanceService>;
