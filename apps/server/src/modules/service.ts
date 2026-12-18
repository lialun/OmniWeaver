import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import type { EventBus } from '../events/bus.ts';
import type { DbService } from '../db/service.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import {
  moduleIdSchema,
  moduleManifestSchema,
  modulePathSchema,
  moduleSdkDeclarations,
  type ActionDescriptor,
  type JsonValue,
  type ModuleManifest,
  type SkillDescriptor,
} from './contracts.ts';
import {
  createModuleRuntime,
  type SecretApi,
  type StoredModule,
} from './runtime.ts';

export class ModuleError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export const modulesListInput = z
  .object({
    query: z.string().trim().max(120).optional(),
    enabledOnly: z.boolean().optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict();

export const moduleCreateInput = z
  .object({
    files: z.record(modulePathSchema, z.string()),
    enabled: z.boolean().default(false),
    mode: z.enum(['preview', 'save']).default('save'),
  })
  .strict();

export const moduleFilesListInput = z.object({ moduleId: moduleIdSchema }).strict();

export const moduleFileReadInput = z
  .object({
    moduleId: moduleIdSchema,
    path: modulePathSchema,
    startLine: z.number().int().min(1).default(1),
    maxLines: z.number().int().min(1).max(500).default(200),
  })
  .strict();

export const moduleFileWriteInput = z
  .object({
    moduleId: moduleIdSchema,
    path: modulePathSchema,
    content: z.string().max(512 * 1024),
    expectedRevision: z.number().int().positive(),
    mode: z.enum(['preview', 'save']).default('save'),
  })
  .strict();

export const moduleFileDeleteInput = z
  .object({
    moduleId: moduleIdSchema,
    path: modulePathSchema,
    expectedRevision: z.number().int().positive(),
  })
  .strict();

export const moduleCheckInput = z.object({ moduleId: moduleIdSchema }).strict();

export const moduleRunInput = z
  .object({
    moduleId: moduleIdSchema,
    entry: modulePathSchema.optional(),
    input: z.json().optional(),
  })
  .strict();

export const moduleToggleInput = z
  .object({
    moduleId: moduleIdSchema,
    enabled: z.boolean(),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();

const VISIBILITY_SETTINGS_KEY = 'action_visibility_overrides';

function parseManifest(files: Record<string, string>): ModuleManifest {
  const raw = files['manifest.json'];
  if (typeof raw !== 'string') {
    throw new ModuleError('MANIFEST_MISSING', '模块必须包含 manifest.json。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ModuleError(
      'MANIFEST_INVALID',
      `manifest.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const checked = moduleManifestSchema.safeParse(parsed);
  if (!checked.success) {
    throw new ModuleError(
      'MANIFEST_INVALID',
      checked.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`).join('; '),
    );
  }
  const manifest = checked.data;
  for (const view of manifest.views ?? []) {
    if (typeof files[view.entry] !== 'string') {
      throw new ModuleError('MODULE_FILE_MISSING', `视图 ${view.id} 指向的文件不存在: ${view.entry}`);
    }
  }
  for (const skill of manifest.skills ?? []) {
    if (typeof files[skill.file] !== 'string') {
      throw new ModuleError('MODULE_FILE_MISSING', `Skill ${skill.id} 指向的文件不存在: ${skill.file}`);
    }
  }
  return manifest;
}

function rowToStoredModule(row: Record<string, unknown>): StoredModule {
  const files = (row.files ?? {}) as Record<string, string>;
  const manifest = parseManifest(files);
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    enabled: Boolean(row.enabled),
    revision: Number(row.revision),
    files,
    updatedAt: new Date(row.updated_at as string).toISOString(),
    manifest,
  };
}

export function createModuleService(options: {
  db: Database;
  dbService: DbService;
  eventBus: EventBus;
  vault?: SecretApi;
  settings?: SettingsStore;
  defaultProxyUrl?: string;
}) {
  const { db, eventBus } = options;

  async function loadModule(id: string): Promise<StoredModule | undefined> {
    const res = await db.query('SELECT * FROM platform_modules WHERE id=$1', [
      moduleIdSchema.parse(id),
    ]);
    return res.rows[0] ? rowToStoredModule(res.rows[0]) : undefined;
  }

  async function readVisibilityOverrides(): Promise<Record<string, boolean>> {
    const raw = await options.settings?.get(VISIBILITY_SETTINGS_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, boolean>;
      }
    } catch {
      // ignore invalid JSON
    }
    return {};
  }

  async function listActions(filter?: {
    moduleId?: string;
    publicOnly?: boolean;
    query?: string;
    includeDisabled?: boolean;
  }): Promise<ActionDescriptor[]> {
    const { rows } = await db.query(
      filter?.includeDisabled
        ? 'SELECT * FROM platform_modules ORDER BY id'
        : 'SELECT * FROM platform_modules WHERE enabled=true ORDER BY id',
    );
    const overrides = await readVisibilityOverrides();
    const needle = filter?.query?.trim().toLowerCase();
    const result: ActionDescriptor[] = [];

    for (const row of rows) {
      let mod: StoredModule;
      try {
        mod = rowToStoredModule(row);
      } catch {
        continue;
      }
      if (filter?.moduleId && mod.id !== filter.moduleId) continue;
      for (const act of mod.manifest.actions ?? []) {
        const actionId = `${mod.id}.${act.name}`;
        const effectivePublic =
          typeof overrides[actionId] === 'boolean' ? overrides[actionId] : act.public;
        if (filter?.publicOnly && !effectivePublic) continue;
        if (
          needle &&
          !`${actionId} ${mod.name} ${act.title} ${act.description}`.toLowerCase().includes(needle)
        ) {
          continue;
        }
        result.push({
          actionId,
          moduleId: mod.id,
          moduleName: mod.name,
          name: act.name,
          title: act.title,
          description: act.description,
          public: effectivePublic,
          defaultPublic: act.public,
          ...(act.uiHint ? { uiHint: act.uiHint } : {}),
          ...(act.requiresSkills?.length ? { requiresSkills: act.requiresSkills } : {}),
          inputSchema: act.inputSchema,
          ...(act.outputSchema ? { outputSchema: act.outputSchema } : {}),
        });
      }
    }
    return result;
  }

  async function setActionVisibility(actionId: string, isPublic: boolean | null) {
    if (!options.settings) {
      throw new ModuleError('SETTINGS_UNAVAILABLE', 'Settings store is unavailable.');
    }
    const overrides = await readVisibilityOverrides();
    if (isPublic === null) {
      delete overrides[actionId];
    } else {
      overrides[actionId] = isPublic;
    }
    await options.settings.set(VISIBILITY_SETTINGS_KEY, JSON.stringify(overrides));
    return { actionId, override: isPublic };
  }

  async function getProxyUrl(): Promise<string | null> {
    const saved = (await options.settings?.get('proxy_url'))?.trim();
    if (saved) return saved;
    const fallback = options.defaultProxyUrl?.trim();
    return fallback || null;
  }

  async function invokeActionInternal(
    actionId: string,
    input: JsonValue,
    depth: number,
    requirePublic = false,
  ): Promise<JsonValue> {
    const dot = actionId.indexOf('.');
    if (dot <= 0 || dot === actionId.length - 1) {
      throw new ModuleError('ACTION_ID_INVALID', `无效的 actionId: ${actionId}（格式应为 moduleId.actionName）`);
    }
    const moduleId = actionId.slice(0, dot);
    const actionName = actionId.slice(dot + 1);
    const mod = await loadModule(moduleId);
    if (!mod || !mod.enabled) {
      throw new ModuleError('MODULE_NOT_FOUND', `模块未启用或不存在: ${moduleId}`);
    }
    const action = mod.manifest.actions?.find((a) => a.name === actionName);
    if (!action) {
      throw new ModuleError('ACTION_NOT_FOUND', `模块 ${moduleId} 未声明方法: ${actionName}`);
    }
    if (requirePublic) {
      const overrides = await readVisibilityOverrides();
      const effectivePublic =
        typeof overrides[actionId] === 'boolean' ? overrides[actionId] : action.public;
      if (!effectivePublic) {
        throw new ModuleError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
      }
    }
    const res = await runtime.runAction(mod, action, input, depth);
    return res.output;
  }

  const BUILTIN_PLATFORM_SKILLS: Array<SkillDescriptor & { content: string }> = [
    {
      uri: 'skill://platform/engineering-principles',
      moduleId: 'platform',
      moduleName: 'OmniWeaver 平台底座',
      skillId: 'engineering-principles',
      title: '平台核心开发红线（零兼容代码 · 模块边界 · 契约质量）',
      whenToUse: '在平台上创建或修改任何模块、系统应用、数据表或接口之前必读。',
      content: `# OmniWeaver 平台开发核心红线

1. **零兼容代码，一步到位**：绝不编写任何向后兼容垫片、老接口适配层、过渡分支或废弃别名；重构或迁移时直接干净重写到新原生契约。
2. **系统应用零业务硬编码**：系统应用（如 \`ingest\`、\`accounts\`）只提供通用框架与扩展契约；具体站点登录驱动（\`auth_driver_*\`）、共享协议适配器（\`adapter_*\`）必须是独立模块。
3. **数据存储强治理**：所有业务表建在 \`app_data\` Schema 下，强制 \`snake_case\`、表/列注释、显式主键，并在建表后使用 \`db_explain\` 验证索引。
4. **Actions 强契约**：\`manifest.json\` 中每个 \`action\` 的 \`inputSchema.properties\` 每个字段必须写清 \`description\` 和 \`required\`；默认 \`public: false\`（仅对内），确认需要暴露给 AI/MCP 时才设 \`public: true\`。
5. **动态代码统一走底座**：需要在业务表中存放并执行动态 TypeScript 代码时，统一调用 \`ctx.runtime.check(code)\` 校验和 \`ctx.runtime.run(code, input)\` 热执行，绝不私造编译器。
`,
    },
  ];

  async function listSkills(filter?: { moduleId?: string; query?: string }): Promise<SkillDescriptor[]> {
    const needle = filter?.query?.trim().toLowerCase();
    const out: SkillDescriptor[] = [];
    for (const s of BUILTIN_PLATFORM_SKILLS) {
      if (filter?.moduleId && filter.moduleId !== 'platform') continue;
      if (needle && !`${s.uri} ${s.title} ${s.whenToUse}`.toLowerCase().includes(needle)) continue;
      out.push({
        uri: s.uri,
        moduleId: s.moduleId,
        moduleName: s.moduleName,
        skillId: s.skillId,
        title: s.title,
        whenToUse: s.whenToUse,
      });
    }
    const { rows } = await db.query('SELECT * FROM platform_modules WHERE enabled=true ORDER BY id');
    for (const row of rows) {
      let mod: StoredModule;
      try { mod = rowToStoredModule(row); } catch { continue; }
      if (filter?.moduleId && mod.id !== filter.moduleId) continue;
      for (const sk of mod.manifest.skills ?? []) {
        const uri = `skill://${mod.id}/${sk.id}`;
        if (needle && !`${uri} ${mod.name} ${sk.title} ${sk.whenToUse}`.toLowerCase().includes(needle)) continue;
        out.push({
          uri,
          moduleId: mod.id,
          moduleName: mod.name,
          skillId: sk.id,
          title: sk.title,
          whenToUse: sk.whenToUse,
        });
      }
    }
    return out;
  }

  async function readSkill(moduleId: string, skillId: string) {
    if (moduleId === 'platform') {
      const found = BUILTIN_PLATFORM_SKILLS.find((s) => s.skillId === skillId);
      if (!found) throw new ModuleError('SKILL_NOT_FOUND', `内置 Skill 不存在: platform/${skillId}`);
      return { uri: found.uri, title: found.title, content: found.content };
    }
    const mod = await loadModule(moduleId);
    if (!mod || !mod.enabled) throw new ModuleError('MODULE_NOT_FOUND', `模块未启用或不存在: ${moduleId}`);
    const sk = mod.manifest.skills?.find((s) => s.id === skillId);
    if (!sk) throw new ModuleError('SKILL_NOT_FOUND', `模块 ${moduleId} 未声明 Skill: ${skillId}`);
    const content = mod.files[sk.file];
    if (typeof content !== 'string') throw new ModuleError('MODULE_FILE_NOT_FOUND', `Skill 文件不存在: ${sk.file}`);
    return { uri: `skill://${mod.id}/${sk.id}`, title: sk.title, content };
  }

  const runtime = createModuleRuntime({
    loadModule,
    dbService: options.dbService,
    eventBus,
    vault: options.vault,
    getProxyUrl,
    callAction: (actionId, input, depth) => invokeActionInternal(actionId, input, depth, false),
    listActions: (filter) => listActions(filter),
    listSkills: (filter) => listSkills(filter),
    readSkill: (moduleId, skillId) => readSkill(moduleId, skillId),
  });

  // Live in-memory triggers (cron timers + event bus subscriptions)
  const cleanups: Array<() => void> = [];
  const runningTriggers = new Set<string>();

  async function syncTriggers() {
    while (cleanups.length) cleanups.pop()?.();
    const { rows } = await db.query(
      'SELECT * FROM platform_modules WHERE enabled=true ORDER BY id',
    );
    for (const row of rows) {
      let mod: StoredModule;
      try {
        mod = rowToStoredModule(row);
      } catch {
        continue;
      }
      for (const ev of mod.manifest.triggers?.events ?? []) {
        const key = `${mod.id}:event:${ev.id}`;
        const unsub = eventBus.subscribe(ev.topic, async (busEvent) => {
          if (runningTriggers.has(key)) return;
          runningTriggers.add(key);
          try {
            const latest = await loadModule(mod.id);
            if (!latest?.enabled) return;
            await runtime.runModule(latest, {
              entry: ev.entry,
              input: {
                trigger: 'event',
                eventId: busEvent.id,
                topic: busEvent.topic,
                payload: busEvent.payload,
                timestamp: busEvent.timestamp,
              },
            });
          } catch (error) {
            console.error(`[module:${mod.id}] event trigger "${ev.id}" failed:`, error);
          } finally {
            runningTriggers.delete(key);
          }
        });
        cleanups.push(unsub);
      }
      for (const cron of mod.manifest.triggers?.cron ?? []) {
        const key = `${mod.id}:cron:${cron.id}`;
        const timer = setInterval(() => {
          if (runningTriggers.has(key)) return;
          runningTriggers.add(key);
          void (async () => {
            try {
              const latest = await loadModule(mod.id);
              if (!latest?.enabled) return;
              await runtime.runModule(latest, {
                entry: cron.entry,
                input: (cron.input as JsonValue) ?? { trigger: 'cron', id: cron.id },
              });
            } catch (error) {
              console.error(`[module:${mod.id}] cron trigger "${cron.id}" failed:`, error);
            } finally {
              runningTriggers.delete(key);
            }
          })();
        }, cron.intervalSeconds * 1000);
        timer.unref?.();
        cleanups.push(() => clearInterval(timer));
      }
    }
  }

  async function validateCandidate(files: Record<string, string>) {
    const manifest = parseManifest(files);
    const candidate: StoredModule = {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      enabled: false,
      revision: 1,
      files,
      updatedAt: new Date().toISOString(),
      manifest,
    };
    const diagnostics: Array<{ severity: 'error'; file: string; message: string }> = [];
    const entryFiles = new Set<string>();
    if (manifest.entry && files[manifest.entry] !== undefined) {
      entryFiles.add(manifest.entry);
    } else if (files['index.ts'] !== undefined) {
      entryFiles.add('index.ts');
    }
    for (const a of manifest.actions ?? []) {
      if (a.entry) entryFiles.add(a.entry);
    }
    for (const c of manifest.triggers?.cron ?? []) {
      if (c.entry) entryFiles.add(c.entry);
    }
    for (const e of manifest.triggers?.events ?? []) {
      if (e.entry) entryFiles.add(e.entry);
    }
    for (const w of manifest.triggers?.webhooks ?? []) {
      if (w.entry) entryFiles.add(w.entry);
    }
    for (const file of entryFiles) {
      if (!file.endsWith('.ts')) continue;
      try {
        const tsErrors = await runtime.diagnoseModuleFile(candidate, file);
        for (const msg of tsErrors) {
          diagnostics.push({ severity: 'error', file, message: msg });
        }
      } catch (error) {
        diagnostics.push({
          severity: 'error',
          file,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { manifest, diagnostics };
  }

  return {
    syncTriggers,
    listActions,
    setActionVisibility,
    listSkills,
    readSkill,
    async callAction(
      actionId: string,
      input: JsonValue = {},
      callOpts?: { requirePublic?: boolean },
    ) {
      const dot = actionId.indexOf('.');
      if (dot <= 0 || dot === actionId.length - 1) {
        throw new ModuleError('ACTION_ID_INVALID', `无效的 actionId: ${actionId}`);
      }
      const moduleId = actionId.slice(0, dot);
      const actionName = actionId.slice(dot + 1);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      const action = mod.manifest.actions?.find((a) => a.name === actionName);
      if (!action) {
        throw new ModuleError('ACTION_NOT_FOUND', `模块 ${moduleId} 未声明方法: ${actionName}`);
      }
      if (callOpts?.requirePublic) {
        const overrides = await readVisibilityOverrides();
        const effectivePublic =
          typeof overrides[actionId] === 'boolean' ? overrides[actionId] : action.public;
        if (!effectivePublic) {
          throw new ModuleError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
        }
      }
      return runtime.runAction(mod, action, input, 0);
    },
    close() {
      while (cleanups.length) cleanups.pop()?.();
    },
    schema() {
      return {
        manifestSchema: z.toJSONSchema(moduleManifestSchema, { io: 'input' }),
        sdkModule: '@omniweaver/sdk',
        sdkDeclarations: moduleSdkDeclarations,
        crossModuleImport: '@omniweaver/modules/<moduleId> (or @omniweaver/modules/<moduleId>/<file.ts>)',
        runtimeModel:
          'In-process ESM plugin hot-reload (Node 24). Modules use native fetch() directly and read optional ctx.proxyUrl when proxying.',
        actionsRules:
          'Declare actions in manifest.json with clear description on every inputSchema property and explicit required[]. Export matching named functions from entry. Default public:false (internal-only); set public:true to expose to agent/MCP.',
        uiBridge: {
          description:
            'HTML/JS files under ui/ run in a sandboxed iframe with window.omni injected by the platform shell.',
          methods: [
            'omni.db.query(sql, params?, limit?)',
            'omni.db.exec(sql, params?)',
            'omni.action(actionId, input?)',
            'omni.call(moduleId, input?, entry?)',
            'omni.events.publish(topic, payload)',
            'omni.events.recent(topicPrefix?, limit?)',
            'omni.events.subscribe(topicPrefix, onEvent)',
          ],
        },
        examples: {
          library: {
            'manifest.json': JSON.stringify(
              {
                id: 'math_utils',
                name: 'Math Utils',
                description: 'Reusable helper library',
                entry: 'index.ts',
                library: true,
              },
              null,
              2,
            ),
            'index.ts': 'export function add(a: number, b: number) { return a + b; }\n',
          },
          runnable: {
            'manifest.json': JSON.stringify(
              {
                id: 'hello_app',
                name: 'Hello App',
                entry: 'index.ts',
                permissions: { events: true, db: 'read', secrets: ['hello_*'] },
                actions: [
                  {
                    name: 'greet',
                    title: 'Greet user',
                    description: 'Return a friendly greeting.',
                    public: true,
                    inputSchema: {
                      type: 'object',
                      properties: {
                        name: { type: 'string', description: 'Person name to greet' },
                      },
                      required: ['name'],
                    },
                  },
                ],
                views: [{ id: 'main', slot: 'sidebar', title: 'Hello', entry: 'ui/index.html' }],
              },
              null,
              2,
            ),
            'index.ts':
              "import type { ModuleContext } from '@omniweaver/sdk';\nexport async function greet(ctx: ModuleContext, input: { name: string }) {\n  return { message: `Hello, ${input.name}!`, moduleId: ctx.moduleId };\n}\nexport default async function run(ctx: ModuleContext) {\n  return { ok: true, input: ctx.input };\n}\n",
            'ui/index.html': '<!doctype html><html><body><h1>Hello OmniWeaver</h1></body></html>\n',
          },
        },
      };
    },

    async list(rawInput?: unknown) {
      const q = modulesListInput.parse(rawInput ?? {});
      const { rows } = await db.query('SELECT * FROM platform_modules ORDER BY id');
      const needle = q.query?.toLowerCase();
      const all = rows
        .map(rowToStoredModule)
        .filter((m) => {
          if (q.enabledOnly && !m.enabled) return false;
          if (!needle) return true;
          return `${m.id} ${m.name} ${m.description}`.toLowerCase().includes(needle);
        });
      const page = all.slice(q.offset, q.offset + q.limit);
      return {
        total: all.length,
        nextOffset: q.offset + page.length < all.length ? q.offset + page.length : null,
        items: page.map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description,
          enabled: m.enabled,
          revision: m.revision,
          library: m.manifest.library,
          actionsCount: m.manifest.actions?.length ?? 0,
          views: m.manifest.views ?? [],
          files: Object.keys(m.files).sort(),
          updatedAt: m.updatedAt,
        })),
      };
    },

    async get(id: string) {
      const mod = await loadModule(id);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${id}`);
      return mod;
    },

    async create(rawInput: unknown) {
      const { files, enabled, mode } = moduleCreateInput.parse(rawInput);
      const { manifest, diagnostics } = await validateCandidate(files);
      if (diagnostics.length) {
        throw new ModuleError(
          'MODULE_CHECK_FAILED',
          diagnostics.map((d) => `${d.file}: ${d.message}`).join('\n'),
        );
      }
      if (mode === 'preview') {
        return { ok: true, mode: 'preview', moduleId: manifest.id, diagnostics: [] };
      }
      const existing = await loadModule(manifest.id);
      if (existing) {
        throw new ModuleError('MODULE_EXISTS', `模块 ${manifest.id} 已存在。`);
      }
      const { rows } = await db.query(
        `INSERT INTO platform_modules(id, name, description, enabled, revision, files)
         VALUES($1, $2, $3, $4, 1, $5::jsonb) RETURNING *`,
        [manifest.id, manifest.name, manifest.description, enabled, JSON.stringify(files)],
      );
      const saved = rowToStoredModule(rows[0]);
      if (enabled) await syncTriggers();
      eventBus.publish('module:changed', { moduleId: saved.id, action: 'create', revision: saved.revision }, 'modules');
      return {
        ok: true,
        mode: 'save',
        moduleId: saved.id,
        revision: saved.revision,
        enabled: saved.enabled,
        files: Object.keys(saved.files).sort(),
      };
    },

    async listFiles(rawInput: unknown) {
      const { moduleId } = moduleFilesListInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      return {
        moduleId: mod.id,
        name: mod.name,
        enabled: mod.enabled,
        revision: mod.revision,
        files: Object.entries(mod.files)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, content]) => ({
            path,
            bytes: Buffer.byteLength(content, 'utf8'),
            lines: content.split('\n').length,
          })),
      };
    },

    async readFile(rawInput: unknown) {
      const { moduleId, path, startLine, maxLines } = moduleFileReadInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      const content = mod.files[path];
      if (typeof content !== 'string') {
        throw new ModuleError('MODULE_FILE_NOT_FOUND', `文件不存在: ${path}`);
      }
      const allLines = content.split('\n');
      const startIdx = Math.min(startLine - 1, allLines.length);
      const slice = allLines.slice(startIdx, startIdx + maxLines);
      const endLine = startIdx + slice.length;
      return {
        moduleId: mod.id,
        path,
        revision: mod.revision,
        startLine: startIdx + 1,
        endLine,
        totalLines: allLines.length,
        hasMore: endLine < allLines.length,
        content: slice.join('\n'),
      };
    },

    async writeFile(rawInput: unknown) {
      const { moduleId, path, content, expectedRevision, mode } =
        moduleFileWriteInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      if (mod.revision !== expectedRevision) {
        throw new ModuleError(
          'MODULE_REVISION_CONFLICT',
          `模块已变更（期望 ${expectedRevision}，当前 ${mod.revision}），请重新读取。`,
        );
      }
      const nextFiles = { ...mod.files, [path]: content };
      const { manifest, diagnostics } = await validateCandidate(nextFiles);
      if (manifest.id !== mod.id) {
        throw new ModuleError('MANIFEST_INVALID', 'manifest.json 中的 id 不能修改。');
      }
      if (diagnostics.length) {
        throw new ModuleError(
          'MODULE_CHECK_FAILED',
          diagnostics.map((d) => `${d.file}: ${d.message}`).join('\n'),
        );
      }
      if (mode === 'preview') {
        return { ok: true, mode: 'preview', moduleId: mod.id, path, diagnostics: [] };
      }
      const { rows } = await db.query(
        `UPDATE platform_modules
         SET name=$2, description=$3, files=$4::jsonb, revision=revision+1, updated_at=clock_timestamp()
         WHERE id=$1 AND revision=$5 RETURNING *`,
        [mod.id, manifest.name, manifest.description, JSON.stringify(nextFiles), expectedRevision],
      );
      if (!rows[0]) {
        throw new ModuleError('MODULE_REVISION_CONFLICT', '模块并发修改冲突，请重试。');
      }
      const saved = rowToStoredModule(rows[0]);
      if (saved.enabled) await syncTriggers();
      eventBus.publish('module:changed', { moduleId: saved.id, action: 'write', path, revision: saved.revision }, 'modules');
      return {
        ok: true,
        mode: 'save',
        moduleId: saved.id,
        path,
        revision: saved.revision,
      };
    },

    async deleteFile(rawInput: unknown) {
      const { moduleId, path, expectedRevision } = moduleFileDeleteInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      if (mod.revision !== expectedRevision) {
        throw new ModuleError('MODULE_REVISION_CONFLICT', '模块已变更，请重新读取。');
      }
      if (path === 'manifest.json') {
        const { rows } = await db.query(
          'DELETE FROM platform_modules WHERE id=$1 AND revision=$2 RETURNING id',
          [mod.id, expectedRevision],
        );
        if (!rows[0]) throw new ModuleError('MODULE_REVISION_CONFLICT', '模块已变更。');
        await syncTriggers();
        eventBus.publish('module:changed', { moduleId: mod.id, action: 'delete' }, 'modules');
        return { deleted: true, moduleDeleted: true, moduleId: mod.id, path };
      }
      if (!(path in mod.files)) {
        throw new ModuleError('MODULE_FILE_NOT_FOUND', `文件不存在: ${path}`);
      }
      const nextFiles = { ...mod.files };
      delete nextFiles[path];
      parseManifest(nextFiles);
      const { rows } = await db.query(
        `UPDATE platform_modules SET files=$2::jsonb, revision=revision+1, updated_at=clock_timestamp()
         WHERE id=$1 AND revision=$3 RETURNING revision`,
        [mod.id, JSON.stringify(nextFiles), expectedRevision],
      );
      if (!rows[0]) throw new ModuleError('MODULE_REVISION_CONFLICT', '模块已变更。');
      if (mod.enabled) await syncTriggers();
      return {
        deleted: true,
        moduleDeleted: false,
        moduleId: mod.id,
        path,
        revision: Number(rows[0].revision),
      };
    },

    async setEnabled(rawInput: unknown) {
      const { moduleId, enabled, expectedRevision } = moduleToggleInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      if (expectedRevision !== undefined && mod.revision !== expectedRevision) {
        throw new ModuleError('MODULE_REVISION_CONFLICT', '模块已变更，请重新读取。');
      }
      const { rows } = await db.query(
        `UPDATE platform_modules SET enabled=$2, revision=revision+1, updated_at=clock_timestamp()
         WHERE id=$1 AND revision=$3 RETURNING *`,
        [mod.id, enabled, mod.revision],
      );
      if (!rows[0]) throw new ModuleError('MODULE_REVISION_CONFLICT', '模块已变更。');
      const saved = rowToStoredModule(rows[0]);
      await syncTriggers();
      eventBus.publish('module:changed', { moduleId: saved.id, action: enabled ? 'enable' : 'disable', revision: saved.revision }, 'modules');
      return {
        moduleId: saved.id,
        enabled: saved.enabled,
        revision: saved.revision,
      };
    },

    async check(rawInput: unknown) {
      const { moduleId } = moduleCheckInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      const { diagnostics } = await validateCandidate(mod.files);
      return {
        ok: diagnostics.length === 0,
        moduleId: mod.id,
        revision: mod.revision,
        diagnostics,
      };
    },

    async run(rawInput: unknown) {
      const { moduleId, entry, input } = moduleRunInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      if (mod.manifest.library && !entry) {
        const checked = await validateCandidate(mod.files);
        return {
          ok: checked.diagnostics.length === 0,
          moduleId: mod.id,
          library: true,
          diagnostics: checked.diagnostics,
        };
      }
      return runtime.runModule(mod, {
        entry,
        input: (input as JsonValue) ?? null,
      });
    },

    async handleWebhook(moduleId: string, hookId: string, payload: JsonValue) {
      const mod = await loadModule(moduleId);
      if (!mod || !mod.enabled) {
        throw new ModuleError('MODULE_NOT_FOUND', '模块未启用或不存在。');
      }
      const hook = mod.manifest.triggers?.webhooks?.find((w) => w.id === hookId);
      if (!hook) {
        throw new ModuleError('WEBHOOK_NOT_FOUND', `Webhook ${hookId} 不存在。`);
      }
      return runtime.runModule(mod, {
        entry: hook.entry,
        input: payload,
      });
    },
  };
}

export type ModuleService = ReturnType<typeof createModuleService>;
