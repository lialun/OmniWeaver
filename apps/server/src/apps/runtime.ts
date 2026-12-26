import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import type {
  ActionDescriptor,
  AppAction,
  AppManifest,
  JsonValue,
  SkillDescriptor,
} from './contracts.ts';
import type { AppCompiler } from './compiler.ts';
import { declarativeTableSchema, pgIdentifier, type DbService } from '../db/service.ts';
import { baseLanguageOf, createTranslator, loadAppLocaleBundles, normalizeLocaleTag, resolveLocalizedText, type LocalizedText } from './i18n.ts';
import type { EventBus, EventEnvelope, EventSubscriptionFilter } from '../events/bus.ts';
import type { Database } from '../persistence/database.ts';
import type { FileService, ScopedFileApi } from '../kernel/files.ts';
import type { GraphService } from '../kernel/graph.ts';
import type { RecordHandle } from '../kernel/ids.ts';
import {
  assertCanAccessSecret,
  assertCanAccessTable,
  assertCanInvokeApp,
  assertCanPublishEvent,
  CapabilityError,
  resolveFileOwner,
  type Principal,
} from '../kernel/principal.ts';
import type { RecordService } from '../kernel/records.ts';

export type StoredApp = {
  id: string;
  name: string;
  description: string;
  version: string;
  origin: 'builtin' | 'local' | 'store';
  protected: boolean;
  autoInstalled: boolean;
  revision: number;
  files: Record<string, string>;
  installedAt: string;
  updatedAt: string;
  manifest: AppManifest;
};

export type SecretApi = {
  getPlaintext(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<{ key: string; updatedAt: string }>;
  delete(key: string): Promise<{ deleted: boolean }>;
};

export type AppRuntimeDeps = {
  db?: Database;
  compiler: AppCompiler;
  loadApp: (id: string) => Promise<StoredApp | undefined>;
  dbService: DbService;
  eventBus: EventBus;
  graph: GraphService;
  files: FileService;
  records: RecordService;
  vault?: SecretApi;
  getProxyUrl?: () => Promise<string | null>;
  getLocalEmbeddingUrl?: () => string | null;
  getLanguage?: () => Promise<string>;
  callAction?: (actionId: string, input: JsonValue, depth: number, callerPrincipal?: Principal) => Promise<JsonValue>;
  listActions?: (filter?: { appId?: string; publicOnly?: boolean; query?: string }) => Promise<ActionDescriptor[]>;
  listSkills?: (filter?: { appId?: string; query?: string }) => Promise<SkillDescriptor[]>;
  readSkill?: (appId: string, skillId: string) => Promise<{ uri: string; title: string; content: string }>;
  evaluateBlockExtensions?: (
    point: string,
    payload: JsonValue,
  ) => Promise<Array<{ contributorId: string; appId: string; blocks: JsonValue }>>;
};

export class AppRuntimeError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

const CACHE_DIR = join(process.cwd(), 'node_modules', '.cache', 'omniweaver-apps');
const MAX_ACTION_DEPTH = 16;

type CompiledCacheEntry = {
  hash: string;
  filePath: string;
  exports: Record<string, unknown>;
};

type ContextSwitchFn = <T>(targetAppId: string, fn: (targetCtx: unknown) => Promise<T> | T) => Promise<T>;

const contextSwitchAls = new AsyncLocalStorage<ContextSwitchFn>();
(globalThis as Record<string, unknown>).__OMNI_CTX_ALS__ = contextSwitchAls;

const ajv = new (Ajv as unknown as new (opts: Record<string, unknown>) => {
  compile: (schema: Record<string, unknown>) => ((data: unknown) => boolean) & { errors?: Array<{ instancePath?: string; message?: string }> };
})({ allErrors: true, useDefaults: true, strict: false });
(addFormats as unknown as (instance: unknown) => void)(ajv);

function makeStatelessLibraryFilesProxy(appId: string): ScopedFileApi {
  const deny = (): never => {
    throw new CapabilityError(
      'LIBRARY_STATELESS_VIOLATION',
      `纯工具库应用 ${appId} (library: true) 严禁读写任何文件系统目录。`,
    );
  };
  return {
    appId,
    write: async () => deny(),
    read: async () => deny(),
    readText: async () => deny(),
    exists: async () => deny(),
    stat: async () => deny(),
    list: async () => deny(),
    delete: async () => deny(),
    usage: async () => deny(),
    grant: () => deny(),
    importFrom: async () => deny(),
    url: () => deny(),
    resolveTempDir: async () => deny(),
  };
}

export function createAppRuntime(deps: AppRuntimeDeps) {
  const compiledCache = new Map<string, CompiledCacheEntry>();
  const compilingInFlight = new Map<string, Promise<Record<string, unknown>>>();
  let cacheDirReady: Promise<void> | undefined;

  async function ensureCacheDir() {
    if (!cacheDirReady) {
      cacheDirReady = mkdir(CACHE_DIR, { recursive: true }).then(() => undefined);
    }
    return cacheDirReady;
  }

  async function loadCompiledApp(
    app: StoredApp,
    entryFile: string,
  ): Promise<Record<string, unknown>> {
    const bundled = await deps.compiler.bundleBackend(app, entryFile);
    const cacheKey = `${app.id}:${entryFile}`;
    const existing = compiledCache.get(cacheKey);
    if (existing && existing.hash === bundled.hash) {
      return existing.exports;
    }

    const flightKey = `${cacheKey}:${bundled.hash}`;
    const inflight = compilingInFlight.get(flightKey);
    if (inflight) {
      return inflight;
    }

    const loadPromise = (async () => {
      await ensureCacheDir();
      const safeFile = entryFile.replace(/[^a-zA-Z0-9_-]/g, '_');
      const outPath = join(CACHE_DIR, `${app.id}-${safeFile}-${bundled.hash.slice(0, 12)}.mjs`);
      const tmpPath = `${outPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await writeFile(tmpPath, bundled.js, 'utf8');
      await rename(tmpPath, outPath);
      const exportsObj = (await import(pathToFileURL(outPath).href)) as Record<string, unknown>;

      if (existing && existing.filePath !== outPath) {
        void unlink(existing.filePath).catch(() => {});
      }
      compiledCache.set(cacheKey, { hash: bundled.hash, filePath: outPath, exports: exportsObj });
      return exportsObj;
    })();

    compilingInFlight.set(flightKey, loadPromise);
    try {
      return await loadPromise;
    } finally {
      compilingInFlight.delete(flightKey);
    }
  }

  async function resolveAppPrincipal(app: StoredApp): Promise<Principal> {
    if (app.manifest.library) {
      return {
        kind: 'app',
        appId: app.id,
        library: true,
        ownedTables: new Set(),
        allowedApps: new Set(),
        allowedRecords: new Set(),
      };
    }
    const [ownedTables, targets] = await Promise.all([
      deps.graph.getOwnedTables(app.id),
      deps.graph.getAllowedTargets('app', app.id),
    ]);
    return {
      kind: 'app',
      appId: app.id,
      library: false,
      ownedTables,
      allowedApps: targets.apps,
      allowedRecords: targets.records,
    };
  }

  async function resolveRecordPrincipal(
    hostApp: StoredApp,
    recordId: string,
    ownerAppId?: string,
  ): Promise<Principal> {
    const targets = await deps.graph.getAllowedTargets('record', recordId);
    return {
      kind: 'record',
      recordId,
      hostApp: hostApp.id,
      appId: ownerAppId ?? 'workspace',
      allowedApps: targets.apps,
      allowedRecords: targets.records,
    };
  }

  async function buildContext(
    app: StoredApp,
    principal: Principal,
    input: JsonValue,
    logs: string[],
    depth: number,
    signal?: AbortSignal,
    callerPrincipal?: Principal,
  ) {
    const proxyUrl = (await deps.getProxyUrl?.()) ?? null;
    const localEmbeddingUrl = deps.getLocalEmbeddingUrl?.() ?? null;
    const locale = normalizeLocaleTag((await deps.getLanguage?.()) ?? 'zh-CN', 'zh-CN');
    const language = baseLanguageOf(locale);
    const defaultLocale = app.manifest.defaultLocale;
    const appBundles = loadAppLocaleBundles(app.files, app.manifest.locales);
    const t = createTranslator(appBundles, locale, defaultLocale);
    const localize = (text: LocalizedText | undefined, fallback = '') =>
      resolveLocalizedText(text, locale, { defaultLocale, fallback });

    const filesApi: ScopedFileApi =
      principal.kind === 'app' && principal.library
        ? makeStatelessLibraryFilesProxy(app.id)
        : (() => {
            const owner = resolveFileOwner(principal);
            return deps.files.scopeFor(owner.appId);
          })();

    const switchToTargetApp = async <T>(
      targetAppId: string,
      fn: (targetCtx: unknown) => Promise<T> | T,
    ): Promise<T> => {
      assertCanInvokeApp(principal, targetAppId);
      if (depth >= MAX_ACTION_DEPTH) {
        throw new AppRuntimeError('ACTION_RECURSION_LIMIT', `跨应用调用嵌套超过上限 (${MAX_ACTION_DEPTH})。`);
      }
      const targetApp = await deps.loadApp(targetAppId);
      if (!targetApp) {
        throw new AppRuntimeError('APP_NOT_FOUND', `依赖的目标应用不存在: ${targetAppId}`);
      }
      const targetPrincipal = await resolveAppPrincipal(targetApp);
      const targetCtx = await buildContext(targetApp, targetPrincipal, input, logs, depth + 1, signal, principal);
      return await contextSwitchAls.run(targetCtx.__omniSwitchApp, () => Promise.resolve(fn(targetCtx)));
    };

    const caller =
      callerPrincipal && callerPrincipal.kind !== 'system'
        ? callerPrincipal.kind === 'record'
          ? {
              kind: 'record' as const,
              id: `record:${callerPrincipal.recordId}`,
              appId: callerPrincipal.appId,
              recordId: callerPrincipal.recordId,
              hostApp: callerPrincipal.hostApp,
            }
          : callerPrincipal.kind === 'page'
            ? {
                kind: 'page' as const,
                id: `page:${callerPrincipal.pageId}`,
                appId: callerPrincipal.appId,
              }
            : {
                kind: 'app' as const,
                id: `app:${callerPrincipal.appId}`,
                appId: callerPrincipal.appId,
              }
        : undefined;

    const ctxObj = {
      __omniCtx: true as const,
      __omniSwitchApp: switchToTargetApp,
      appId: app.id,
      ownerAppId: principal.kind === 'record' ? principal.appId : app.id,
      caller,
      input,
      signal,
      proxyUrl,
      localEmbeddingUrl,
      language,
      locale,
      t,
      localize,
      log(message: string) {
        if (logs.length < 200) logs.push(String(message ?? '').slice(0, 2000));
      },
      db: {
        async query(sql: string, params: JsonValue[] = [], limit = 100) {
          if (principal.kind !== 'app' || principal.library) {
            assertCanAccessTable(principal, '*');
          }
          const owned = principal.kind === 'app' ? principal.ownedTables : new Set<string>();
          return deps.dbService.query({ sql, params, limit }, owned);
        },
        async exec(sql: string, params: JsonValue[] = []) {
          if (principal.kind !== 'app' || principal.library) {
            assertCanAccessTable(principal, '*');
          }
          const owned = principal.kind === 'app' ? principal.ownedTables : new Set<string>();
          return deps.dbService.exec({ sql, params }, owned);
        },
        async explain(sql: string, params: JsonValue[] = []) {
          if (principal.kind !== 'app' || principal.library) {
            assertCanAccessTable(principal, '*');
          }
          const owned = principal.kind === 'app' ? principal.ownedTables : new Set<string>();
          return deps.dbService.explain({ sql, params }, owned);
        },
        async syncOwnedTable(rawDef: unknown) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('DDL_DENIED', '仅功能应用可管理本应用专属治理数据表。');
          }
          if (!deps.db) {
            throw new AppRuntimeError('DB_SESSION_UNAVAILABLE', '底层数据库事务通道未配置。');
          }
          const def = declarativeTableSchema.parse(rawDef);
          const owner = await deps.graph.getTableOwner(def.table);
          if (owner && owner !== app.id) {
            throw new CapabilityError(
              'TABLE_OWNED_BY_OTHER_APP',
              `数据表 "${def.table}" 已归属应用 "${owner}"，单一所有者原则禁止跨应用建表或改表。`,
            );
          }
          const synced = await deps.db.transaction(async (tx) => {
            const res = await deps.dbService.syncDeclarativeTable(def, tx);
            if (!owner) {
              await deps.graph.upsertEdge(tx, 'app', app.id, {
                toKind: 'table',
                toId: def.table,
                via: 'dynamic.owned_table',
                origin: 'local',
              });
            }
            return res;
          });
          (principal.ownedTables as Set<string>).add(def.table);
          return synced;
        },
        async dropOwnedTable(rawTable: string) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('DDL_DENIED', '仅功能应用可删除本应用专属动态数据表。');
          }
          if (!deps.db) {
            throw new AppRuntimeError('DB_SESSION_UNAVAILABLE', '底层数据库事务通道未配置。');
          }
          const table = pgIdentifier.parse(rawTable);
          if (app.manifest.tables?.some((t) => t.table === table)) {
            throw new CapabilityError(
              'MANIFEST_TABLE_PROTECTED',
              `数据表 "${table}" 在 manifest.tables 中静态声明，禁止通过 dropOwnedTable 动态删除。`,
            );
          }
          const owner = await deps.graph.getTableOwner(table);
          if (owner !== app.id) {
            throw new CapabilityError(
              'TABLE_NOT_OWNED',
              `应用 "${app.id}" 不拥有数据表 "${table}"，禁止跨应用删除数据表。`,
            );
          }
          await deps.db.transaction(async (tx) => {
            await deps.dbService.dropOwnedTable(table, tx);
            await deps.graph.removeEdge(tx, 'app', app.id, 'table', table);
          });
          (principal.ownedTables as Set<string>).delete(table);
          return { dropped: true, table };
        },
      },
      files: filesApi,
      records: {
        async save(
          type: string,
          key: string,
          saveOpts: {
            row: Record<string, JsonValue>;
            children?: Record<string, Array<Record<string, JsonValue>>>;
            appId?: string;
            origin?: 'package' | 'local';
            summary?: string;
          },
        ) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('RECORD_WRITE_DENIED', '仅宿主功能应用可调用 ctx.records.save 登记配置。');
          }
          return deps.records.save(app.id, type, key, {
            ...saveOpts,
            actor: `app:${app.id}`,
          });
        },
        async sync(
          type: string,
          key: string,
          syncOpts?: { appId?: string; origin?: 'package' | 'local'; summary?: string },
        ) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('RECORD_WRITE_DENIED', '仅宿主功能应用可调用 ctx.records.sync 同步配置。');
          }
          return deps.records.syncFromHostTable(app.id, type, key, {
            ...syncOpts,
            actor: `app:${app.id}`,
          });
        },
        async previewDelete(type: string, key: string) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('RECORD_WRITE_DENIED', '仅宿主功能应用可调用 ctx.records.previewDelete。');
          }
          return deps.records.previewDelete(`${app.id}:${type}:${key}`, { locale });
        },
        async delete(
          type: string,
          key: string,
          delOpts?: {
            confirmToken?: string;
            detachRecordIds?: string[];
            cascadeDeleteRecordIds?: string[];
            forceInternal?: boolean;
          },
        ) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('RECORD_WRITE_DENIED', '仅宿主功能应用可调用 ctx.records.delete。');
          }
          return deps.records.delete(`${app.id}:${type}:${key}`, {
            ...delOpts,
            actor: `app:${app.id}`,
          });
        },
        async resolve<TApp extends string = string, TType extends string = string>(
          handle: RecordHandle<TApp, TType>,
        ) {
          const checkPrincipal =
            principal.kind === 'system' ||
            (principal.kind !== 'page' && principal.allowedRecords?.has(handle?.id))
              ? principal
              : (callerPrincipal ?? principal);
          return deps.records.resolveHandle(checkPrincipal, handle);
        },
      },
      events: {
        async publish(
          type: string,
          data: JsonValue,
          pubOpts?: {
            record?: string | null;
            origin?: string | null;
            parentEvent?: Pick<EventEnvelope, 'id' | 'record' | 'origin' | 'trace'> | null;
          },
        ) {
          const checked = assertCanPublishEvent(principal, String(type));
          return deps.eventBus.publish(String(type), data ?? null, {
            app: checked.app,
            record: pubOpts?.record !== undefined ? pubOpts.record : checked.record,
            origin: pubOpts?.origin,
            parentEvent: pubOpts?.parentEvent ?? null,
          });
        },
        async recent(typePrefix?: string, limit = 20) {
          return deps.eventBus.recent(typePrefix || undefined, limit);
        },
        subscribe(
          filter: EventSubscriptionFilter | string,
          handler: (event: EventEnvelope) => void | Promise<void>,
          subOpts?: { subscriberId?: string; concurrency?: number; bufferSize?: number },
        ) {
          if (principal.kind !== 'app' || principal.library) {
            throw new CapabilityError('EVENT_SUBSCRIBE_DENIED', '仅功能应用可在守护进程内动态注册事件订阅通道。');
          }
          if (signal?.aborted) {
            return () => {};
          }
          const unsub = deps.eventBus.subscribe(filter, handler, subOpts);
          if (signal) {
            const onAbort = () => unsub();
            signal.addEventListener('abort', onAbort, { once: true });
            return () => {
              signal.removeEventListener('abort', onAbort);
              unsub();
            };
          }
          return unsub;
        },
        subscriptions(subscriberIdPrefix?: string) {
          const all = deps.eventBus.subscriptions();
          if (!subscriberIdPrefix) return all;
          return all.filter((s) => s.subscriberId.startsWith(subscriberIdPrefix));
        },
      },
      extensions: {
        async blocks(point: string, payload: JsonValue = {}) {
          if (!deps.evaluateBlockExtensions) return [];
          return deps.evaluateBlockExtensions(point, payload);
        },
      },
      graph: {
        async dependents(options?: { includeOwnedRecords?: boolean; includeContainment?: boolean }) {
          return deps.graph.listDependentsForApp(app.id, options);
        },
      },
      secrets: {
        async get(key: string) {
          assertCanAccessSecret(principal, key);
          return (await deps.vault?.getPlaintext(key)) ?? null;
        },
        async set(key: string, value: string) {
          assertCanAccessSecret(principal, key);
          if (!deps.vault) {
            throw new AppRuntimeError('VAULT_UNAVAILABLE', '凭据保险箱未配置。');
          }
          return deps.vault.set(key, value);
        },
        async delete(key: string) {
          assertCanAccessSecret(principal, key);
          if (!deps.vault) {
            throw new AppRuntimeError('VAULT_UNAVAILABLE', '凭据保险箱未配置。');
          }
          return deps.vault.delete(key);
        },
      },
      actions: {
        async call<T = JsonValue>(actionId: string, actionInput: JsonValue = {}): Promise<T> {
          if (!deps.callAction) {
            throw new AppRuntimeError('ACTIONS_UNAVAILABLE', 'Actions 通道未配置。');
          }
          if (depth >= MAX_ACTION_DEPTH) {
            throw new AppRuntimeError('ACTION_RECURSION_LIMIT', `应用方法递归调用超过上限 (${MAX_ACTION_DEPTH})。`);
          }
          return (await deps.callAction(actionId, actionInput, depth + 1, principal)) as T;
        },
        async list(filter?: { appId?: string; publicOnly?: boolean; query?: string }) {
          if (!deps.listActions) return [];
          return deps.listActions(filter);
        },
      },
      skills: {
        async list(filter?: { appId?: string; query?: string }) {
          if (!deps.listSkills) return [];
          return deps.listSkills(filter);
        },
        async read(appId: string, skillId: string) {
          if (!deps.readSkill) {
            throw new AppRuntimeError('SKILLS_UNAVAILABLE', 'Skills 服务未配置。');
          }
          return deps.readSkill(appId, skillId);
        },
      },
      runtime: {
        async check(code: string) {
          const synthetic = {
            id: `${app.id}__script`,
            files: { 'script.ts': code },
            manifest: app.manifest,
          };
          try {
            const res = await deps.compiler.diagnoseFile(synthetic, 'script.ts');
            return {
              ok: res.diagnostics.length === 0,
              diagnostics: res.diagnostics,
              appDeps: res.appDeps,
              recordDeps: res.recordDeps,
            };
          } catch (err) {
            return {
              ok: false,
              diagnostics: [err instanceof Error ? err.message : String(err)],
              appDeps: [],
              recordDeps: [],
            };
          }
        },
        async exports(code: string, scriptOpts?: { cacheKey?: string }) {
          const safeKey = (scriptOpts?.cacheKey || 'adhoc').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
          const synthetic: StoredApp = {
            ...app,
            id: `${app.id}__${safeKey}`,
            files: { 'script.ts': code },
          };
          const exportsObj = await loadCompiledApp(synthetic, 'script.ts');
          return Object.entries(exportsObj)
            .filter(([, v]) => typeof v === 'function')
            .map(([k]) => k);
        },
        async run<T = JsonValue>(
          code: string,
          scriptInput: unknown = null,
          scriptOpts?: {
            cacheKey?: string;
            signal?: AbortSignal;
            exportName?: string;
            recordId?: string;
            appId?: string;
          },
        ): Promise<T> {
          if (depth >= MAX_ACTION_DEPTH) {
            throw new AppRuntimeError('ACTION_RECURSION_LIMIT', `动态脚本递归调用超过上限 (${MAX_ACTION_DEPTH})。`);
          }
          const safeKey = (scriptOpts?.cacheKey || scriptOpts?.recordId || 'adhoc')
            .replace(/[^a-zA-Z0-9_-]/g, '_')
            .slice(0, 64);
          const synthetic: StoredApp = {
            ...app,
            id: `${app.id}__${safeKey}`,
            files: { 'script.ts': code },
          };
          const exportsObj = await loadCompiledApp(synthetic, 'script.ts');
          const targetExport = scriptOpts?.exportName?.trim() || 'default';
          const fn = exportsObj[targetExport];
          if (typeof fn !== 'function') {
            throw new AppRuntimeError(
              'SCRIPT_ENTRY_INVALID',
              targetExport === 'default'
                ? '动态脚本必须 default export 一个函数。'
                : `动态脚本未导出函数: ${targetExport}`,
            );
          }
          const scriptPrincipal = scriptOpts?.recordId
            ? await resolveRecordPrincipal(app, scriptOpts.recordId, scriptOpts.appId)
            : principal;
          const scriptCtx = await buildContext(
            app,
            scriptPrincipal,
            (scriptInput ?? null) as JsonValue,
            logs,
            depth + 1,
            scriptOpts?.signal ?? signal,
            principal,
          );
          return contextSwitchAls.run(scriptCtx.__omniSwitchApp, () => fn(scriptCtx, scriptInput) as Promise<T>);
        },
      },
    };
    return ctxObj;
  }

  async function runTriggerEntry(
    app: StoredApp,
    options: {
      entry?: string;
      input?: JsonValue;
      signal?: AbortSignal;
    },
  ) {
    const entry = options.entry ?? app.manifest.entry ?? 'index.ts';
    const exportsObj = await loadCompiledApp(app, entry);
    const fn = exportsObj.default;
    if (typeof fn !== 'function') {
      throw new AppRuntimeError('APP_ENTRY_INVALID', `应用 ${app.id} 的触发器入口 ${entry} 必须 default export 一个函数。`);
    }
    const logs: string[] = [];
    const startedAt = Date.now();
    const principal = await resolveAppPrincipal(app);
    const ctx = await buildContext(app, principal, options.input ?? null, logs, 0, options.signal);
    const output = (await contextSwitchAls.run(ctx.__omniSwitchApp, () => fn(ctx))) as JsonValue;
    return {
      ok: true as const,
      appId: app.id,
      entry,
      output: output ?? null,
      logs,
      durationMs: Date.now() - startedAt,
    };
  }

  async function runAction(
    app: StoredApp,
    action: AppAction,
    input: JsonValue,
    depth = 0,
    callerPrincipal?: Principal,
  ) {
    const payload = input === null || input === undefined ? {} : input;
    const validate = ajv.compile(action.inputSchema as unknown as Record<string, unknown>);
    if (!validate(payload)) {
      const detail = (validate.errors ?? [])
        .map((e) => `${e.instancePath || 'input'} ${e.message ?? 'invalid'}`)
        .join('; ');
      throw new AppRuntimeError('ACTION_INPUT_INVALID', `方法 ${app.id}.${action.name} 入参校验失败: ${detail}`);
    }
    const entry = action.entry ?? app.manifest.entry ?? 'index.ts';
    const exportsObj = await loadCompiledApp(app, entry);
    const fn =
      typeof exportsObj[action.name] === 'function'
        ? (exportsObj[action.name] as (ctx: unknown, input: unknown) => Promise<unknown>)
        : undefined;
    if (!fn) {
      throw new AppRuntimeError(
        'ACTION_HANDLER_MISSING',
        `应用 ${app.id} 声明了方法 ${action.name}，但 ${entry} 未导出同名函数。`,
      );
    }
    const logs: string[] = [];
    const startedAt = Date.now();
    const principal = await resolveAppPrincipal(app);
    const ctx = await buildContext(
      app,
      principal,
      payload,
      logs,
      depth,
      undefined,
      callerPrincipal ?? { kind: 'system', actor: 'api' },
    );
    const output = (await contextSwitchAls.run(ctx.__omniSwitchApp, () => fn(ctx, payload))) as JsonValue;
    return {
      ok: true as const,
      actionId: `${app.id}.${action.name}`,
      output: output ?? null,
      logs,
      durationMs: Date.now() - startedAt,
    };
  }

  return {
    loadCompiledApp,
    runTriggerEntry,
    runAction,
  };
}

export type AppRuntime = ReturnType<typeof createAppRuntime>;
