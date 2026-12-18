import { z } from 'zod';
import { CompilationError, type JsonValue } from '@omniweaver/runtime';
import type { Database } from '../persistence/database.ts';
import type { EventBus } from '../events/bus.ts';
import type { DbService } from '../db/service.ts';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';
import {
  moduleIdSchema,
  moduleManifestSchema,
  modulePathSchema,
  moduleSdkDeclarations,
  type ModuleManifest,
} from './contracts.ts';
import {
  createModuleRuntime,
  type SecretLookup,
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
    timeoutMs: z.number().int().min(1000).max(60_000).default(30_000),
  })
  .strict();

export const moduleToggleInput = z
  .object({
    moduleId: moduleIdSchema,
    enabled: z.boolean(),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();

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
  http?: HttpRequester;
  getSecret?: SecretLookup;
  executeCode?: Parameters<typeof createModuleRuntime>[0]['executeCode'];
}) {
  const { db, eventBus } = options;

  async function loadModule(id: string): Promise<StoredModule | undefined> {
    const res = await db.query('SELECT * FROM platform_modules WHERE id=$1', [
      moduleIdSchema.parse(id),
    ]);
    return res.rows[0] ? rowToStoredModule(res.rows[0]) : undefined;
  }

  const runtime = createModuleRuntime({
    loadModule,
    dbService: options.dbService,
    eventBus,
    http: options.http,
    getSecret: options.getSecret,
    executeCode: options.executeCode,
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

  async function validateCandidate(
    files: Record<string, string>,
    signal?: AbortSignal,
  ) {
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
        await runtime.compileModuleFile(candidate, file, manifest.library, signal);
      } catch (error) {
        diagnostics.push({
          severity: 'error',
          file,
          message:
            error instanceof CompilationError || error instanceof Error
              ? error.message
              : String(error),
        });
      }
    }
    return { manifest, diagnostics };
  }

  return {
    syncTriggers,
    close() {
      while (cleanups.length) cleanups.pop()?.();
    },
    schema() {
      return {
        manifestSchema: z.toJSONSchema(moduleManifestSchema, { io: 'input' }),
        sdkModule: '@omniweaver/sdk',
        sdkDeclarations: moduleSdkDeclarations,
        crossModuleImport: '@omniweaver/modules/<moduleId> (or @omniweaver/modules/<moduleId>/<file.ts>)',
        uiBridge: {
          description:
            'HTML/JS files under ui/ run in a sandboxed iframe with window.omni injected by the platform shell.',
          methods: [
            'omni.db.query(sql, params?, limit?)',
            'omni.db.exec(sql, params?)',
            'omni.call(moduleId, input?, entry?)',
            'omni.events.publish(topic, payload)',
            'omni.events.recent(topicPrefix?, limit?)',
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
                permissions: { http: true, events: true, db: 'read' },
                views: [{ id: 'main', slot: 'sidebar', title: 'Hello', entry: 'ui/index.html' }],
              },
              null,
              2,
            ),
            'index.ts':
              "import type { ModuleContext } from '@omniweaver/sdk';\nexport default async function run(ctx: ModuleContext) {\n  return { ok: true, input: ctx.input };\n}\n",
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

    async create(rawInput: unknown, signal?: AbortSignal) {
      const { files, enabled, mode } = moduleCreateInput.parse(rawInput);
      const { manifest, diagnostics } = await validateCandidate(files, signal);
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

    async writeFile(rawInput: unknown, signal?: AbortSignal) {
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
      const { manifest, diagnostics } = await validateCandidate(nextFiles, signal);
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

    async check(rawInput: unknown, signal?: AbortSignal) {
      const { moduleId } = moduleCheckInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      const { diagnostics } = await validateCandidate(mod.files, signal);
      return {
        ok: diagnostics.length === 0,
        moduleId: mod.id,
        revision: mod.revision,
        diagnostics,
      };
    },

    async run(rawInput: unknown, signal?: AbortSignal) {
      const { moduleId, entry, input, timeoutMs } = moduleRunInput.parse(rawInput);
      const mod = await loadModule(moduleId);
      if (!mod) throw new ModuleError('MODULE_NOT_FOUND', `模块不存在: ${moduleId}`);
      if (mod.manifest.library && !entry) {
        const checked = await validateCandidate(mod.files, signal);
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
        timeoutMs,
        signal,
      });
    },

    async handleWebhook(moduleId: string, hookId: string, payload: JsonValue, signal?: AbortSignal) {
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
        signal,
      });
    },
  };
}

export type ModuleService = ReturnType<typeof createModuleService>;
