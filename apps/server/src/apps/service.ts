import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import type { SettingsStore } from '../persistence/settings.ts';
import type { DbService } from '../db/service.ts';
import { extractSubscriptionDependencies, type EventBus } from '../events/bus.ts';
import type { AuditService } from '../kernel/audit.ts';
import type { FileService } from '../kernel/files.ts';
import type { GraphService, OutgoingEdgeInput } from '../kernel/graph.ts';
import { ConfirmationTokenStore } from '../kernel/ids.ts';
import { assertCanInvokeApp, assertCanUseRecord, type Principal } from '../kernel/principal.ts';
import type { RecordService } from '../kernel/records.ts';
import { createTelemetryService, type TelemetryService } from '../kernel/telemetry.ts';
import {
  APP_SDK_NAME,
  appIdSchema,
  appManifestSchema,
  appSdkDeclarations,
  BUILTIN_SIDEBAR_GROUPS,
  type ActionDescriptor,
  type AppManifest,
  type AppRecordType,
  type BuiltinSidebarGroupId,
  type DaemonStatusDescriptor,
  type JsonValue,
  type LocalizedText,
  type SkillDescriptor,
} from './contracts.ts';
import {
  buildAppLocaleBootScript,
  createTranslator,
  loadAppLocaleBundles,
  normalizeLocaleTag,
} from './i18n.ts';
import { createAppCompiler, scanHtmlDependencies } from './compiler.ts';
import {
  createAppRuntime,
  type SecretApi,
  type StoredApp,
} from './runtime.ts';
import {
  AppError,
  appCheckInput,
  appCreateInput,
  appFileDeleteInput,
  appFileReadInput,
  appFileWriteInput,
  appFilesListInput,
  appsListInput,
  BANNED_SKILL_PATTERNS,
  CJK_RE,
  collectExportedNamesFromTs,
  parseManifest,
  rawToStoredApp,
  resolveAppManifest,
  resolveDefaultText,
  resolveLocalizedText,
  rowToRawApp,
  SIDEBAR_GROUP_META,
  type AppDetail,
  type AppDetailRecord,
  type AppDetailSkill,
  type AppDetailTable,
  type AppPrimaryEntry,
  type AppRecordGroupSummary,
  type RawAppRow,
} from './manifest-helpers.ts';
import {
  BUILTIN_PLATFORM_ACTIONS,
  BUILTIN_PLATFORM_SKILLS,
  createBuiltinPlatformActionHandler,
} from './platform-builtins.ts';
import {
  loadPlatformCatalogContext,
  createPackageAssistant,
} from './package-assistant.ts';
import { createPackageLifecycle } from './package-lifecycle.ts';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export {
  AppError,
  appsListInput,
  appCreateInput,
  appFilesListInput,
  appFileReadInput,
  appFileWriteInput,
  appFileDeleteInput,
  appCheckInput,
  parseManifest,
  resolveAppManifest,
  type AppPrimaryEntry,
  type AppRecordGroupSummary,
  type AppDetailTable,
  type AppDetailSkill,
  type AppDetailRecord,
  type AppDetail,
};

export function createAppService(options: {
  db: Database;
  dbService: DbService;
  eventBus: EventBus;
  graph: GraphService;
  files: FileService;
  records: RecordService;
  audit: AuditService;
  confirmTokens: ConfirmationTokenStore;
  vault?: SecretApi;
  settings?: SettingsStore;
  telemetry?: TelemetryService;
  defaultProxyUrl?: string;
  localEmbeddingUrl?: string;
  registryDir?: string;
}) {
  const { db, dbService, eventBus, graph, files, records, audit, confirmTokens } = options;
  const telemetry = options.telemetry ?? createTelemetryService();
  const DEFAULT_REGISTRY_DIR = fileURLToPath(new URL('../../../../registry', import.meta.url));
  const resolvedRegistryDir = resolve(options.registryDir ?? DEFAULT_REGISTRY_DIR);

  async function loadRawApp(id: string): Promise<RawAppRow | undefined> {
    const res = await db.query('SELECT * FROM public.platform_apps WHERE id = $1', [
      appIdSchema.parse(id),
    ]);
    return res.rows[0] ? rowToRawApp(res.rows[0]) : undefined;
  }

  async function loadApp(id: string): Promise<StoredApp | undefined> {
    const raw = await loadRawApp(id);
    if (!raw) return undefined;
    return rawToStoredApp(raw);
  }

  async function tryLoadApp(id: string): Promise<StoredApp | undefined> {
    try {
      return await loadApp(id);
    } catch {
      return undefined;
    }
  }

  const pendingBundledRecordIds = new Set<string>();

  const compiler = createAppCompiler({
    loadApp: (id) => tryLoadApp(id),
    recordExists: async (recordId) =>
      pendingBundledRecordIds.has(recordId) || (await records.exists(recordId)),
  });

  async function listActions(filter?: {
    appId?: string;
    publicOnly?: boolean;
    query?: string;
  }): Promise<ActionDescriptor[]> {
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    const needle = filter?.query?.trim().toLowerCase();
    const result: ActionDescriptor[] = [];

    for (const act of BUILTIN_PLATFORM_ACTIONS) {
      if (filter?.appId && act.appId !== filter.appId) continue;
      if (filter?.publicOnly && !act.defaultPublic) continue;
      if (
        needle &&
        !`${act.actionId} ${act.appName} ${act.title} ${act.description}`.toLowerCase().includes(needle)
      ) {
        continue;
      }
      result.push({ ...act, public: act.defaultPublic });
    }

    const appLocale = await getLanguage();
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      if (filter?.appId && app.id !== filter.appId) continue;
      const appDisplayName = resolveLocalizedText(app.manifest.name, appLocale, app.name, app.manifest.defaultLocale);
      for (const act of app.manifest.actions ?? []) {
        const actionId = `${app.id}.${act.name}`;
        if (filter?.publicOnly && !act.public) continue;
        const actTitle = resolveLocalizedText(act.title, appLocale, act.name, app.manifest.defaultLocale);
        if (
          needle &&
          !`${actionId} ${appDisplayName} ${actTitle} ${act.description}`.toLowerCase().includes(needle)
        ) {
          continue;
        }
        result.push({
          actionId,
          appId: app.id,
          appName: appDisplayName,
          name: act.name,
          title: actTitle,
          description: act.description,
          public: act.public,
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

  async function getProxyUrl(): Promise<string | null> {
    const saved = (await options.settings?.get('proxy_url'))?.trim();
    if (saved) return saved;
    const fallback = options.defaultProxyUrl?.trim();
    return fallback || null;
  }

  async function getLanguage(): Promise<string> {
    const saved = (await options.settings?.get('platform_language'))?.trim();
    return normalizeLocaleTag(saved || 'zh-CN', 'zh-CN');
  }

  async function invokeActionInternal(
    actionId: string,
    input: JsonValue,
    depth: number,
    requirePublic = false,
    callerPrincipal?: Principal,
  ): Promise<JsonValue> {
    const dot = actionId.indexOf('.');
    if (dot <= 0 || dot === actionId.length - 1) {
      throw new AppError('ACTION_ID_INVALID', `无效的 actionId: ${actionId}（格式应为 appId.actionName）`);
    }
    const appId = actionId.slice(0, dot);
    const actionName = actionId.slice(dot + 1);
    if (appId === 'platform') {
      if (requirePublic) {
        const builtin = BUILTIN_PLATFORM_ACTIONS.find((a) => a.name === actionName);
        if (!builtin) throw new AppError('ACTION_NOT_FOUND', `平台底座未声明方法: ${actionName}`);
        if (!builtin.defaultPublic) {
          throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
        }
      }
      return invokeBuiltinPlatformAction(actionName, input, callerPrincipal);
    }
    const app = await loadApp(appId);
    if (!app) {
      throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
    }
    const action = app.manifest.actions?.find((a) => a.name === actionName);
    if (!action) {
      throw new AppError('ACTION_NOT_FOUND', `应用 ${appId} 未声明方法: ${actionName}`);
    }

    if (callerPrincipal && callerPrincipal.kind === 'page') {
      assertCanInvokeApp(callerPrincipal, appId);
      const props = action.inputSchema.properties ?? {};
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        for (const [paramName, propDef] of Object.entries(props)) {
          const refType = (propDef as { ref?: string }).ref;
          if (!refType) continue;
          const argVal = (input as Record<string, unknown>)[paramName];
          if (typeof argVal === 'string' && argVal.trim()) {
            const fullRecId = argVal.includes(':') ? argVal : `${refType}:${argVal}`;
            assertCanUseRecord(callerPrincipal, fullRecId);
          } else if (argVal && typeof argVal === 'object' && (argVal as { __omniRecord?: boolean }).__omniRecord) {
            assertCanUseRecord(callerPrincipal, String((argVal as { id: string }).id));
          }
        }
      }
    }

    if (requirePublic && !action.public) {
      throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
    }
    const startedAt = Date.now();
    try {
      const res = await runtime.runAction(app, action, input, depth, callerPrincipal);
      telemetry.record({
        appId,
        kind: 'action',
        target: actionId,
        status: 'ok',
        durationMs: res.durationMs,
        logs: res.logs,
        output: res.output,
      });
      return res.output;
    } catch (err) {
      telemetry.record({
        appId,
        kind: 'action',
        target: actionId,
        status: 'error',
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async function listSkills(filter?: { appId?: string; query?: string }): Promise<SkillDescriptor[]> {
    const needle = filter?.query?.trim().toLowerCase();
    const out: SkillDescriptor[] = [];
    for (const s of BUILTIN_PLATFORM_SKILLS) {
      if (filter?.appId && filter.appId !== 'platform') continue;
      if (needle && !`${s.uri} ${s.title} ${s.whenToUse}`.toLowerCase().includes(needle)) continue;
      out.push({
        uri: s.uri,
        appId: s.appId,
        appName: s.appName,
        skillId: s.skillId,
        title: s.title,
        whenToUse: s.whenToUse,
      });
    }
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      if (filter?.appId && app.id !== filter.appId) continue;
      for (const sk of app.manifest.skills ?? []) {
        const uri = `skill://${app.id}/${sk.id}`;
        if (needle && !`${uri} ${app.name} ${sk.title} ${sk.whenToUse}`.toLowerCase().includes(needle)) continue;
        out.push({
          uri,
          appId: app.id,
          appName: app.name,
          skillId: sk.id,
          title: sk.title,
          whenToUse: sk.whenToUse,
        });
      }
    }
    return out;
  }

  async function readSkill(appId: string, skillId: string) {
    if (appId === 'platform') {
      const found = BUILTIN_PLATFORM_SKILLS.find((s) => s.skillId === skillId);
      if (!found) throw new AppError('SKILL_NOT_FOUND', `内置 Skill 不存在: platform/${skillId}`);
      return { uri: found.uri, title: found.title, content: found.content };
    }
    const app = await loadApp(appId);
    if (!app) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
    const sk = app.manifest.skills?.find((s) => s.id === skillId);
    if (!sk) throw new AppError('SKILL_NOT_FOUND', `应用 ${appId} 未声明 Skill: ${skillId}`);
    const content = app.files[sk.file];
    if (typeof content !== 'string') throw new AppError('APP_FILE_NOT_FOUND', `Skill 文件不存在: ${sk.file}`);
    return { uri: `skill://${app.id}/${sk.id}`, title: sk.title, content };
  }

  async function evaluateBlockExtensionsInternal(
    point: string,
    payload: JsonValue,
  ): Promise<Array<{ contributorId: string; appId: string; blocks: JsonValue }>> {
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    const matching: Array<{ id: string; appId: string; order: number; action: string }> = [];
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      for (const ext of app.manifest.contributes?.extensions ?? []) {
        if (ext.point === point && ext.action) {
          matching.push({
            id: `${app.id}:${ext.id}`,
            appId: app.id,
            order: ext.order,
            action: `${app.id}.${ext.action}`,
          });
        }
      }
    }
    matching.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    const results = await Promise.all(
      matching.map(async (item) => {
        try {
          const blocks = await invokeActionInternal(item.action, payload, 0, false);
          return { contributorId: item.id, appId: item.appId, blocks };
        } catch (err) {
          console.warn(`[extension:${point}] contributor ${item.id} failed:`, err);
          return null;
        }
      }),
    );
    return results.filter((r): r is NonNullable<typeof r> => r !== null);
  }

  const runtime = createAppRuntime({
    db,
    compiler,
    loadApp: (id) => tryLoadApp(id),
    dbService,
    eventBus,
    graph,
    files,
    records,
    vault: options.vault,
    getProxyUrl,
    getLocalEmbeddingUrl: () => options.localEmbeddingUrl?.trim() || null,
    getLanguage,
    callAction: (actionId, input, depth, callerPrincipal) =>
      invokeActionInternal(actionId, input, depth, false, callerPrincipal),
    listActions: (filter) => listActions(filter),
    listSkills: (filter) => listSkills(filter),
    readSkill: (appId, skillId) => readSkill(appId, skillId),
    evaluateBlockExtensions: (point, payload) => evaluateBlockExtensionsInternal(point, payload),
  });

  const cleanups: Array<() => void> = [];
  const runningTriggers = new Set<string>();
  type ActiveDaemonEntry = {
    signature: string;
    abort: () => void;
    status: DaemonStatusDescriptor;
  };
  const activeDaemons = new Map<string, ActiveDaemonEntry>();

  function startManagedDaemon(
    app: StoredApp,
    daemon: NonNullable<NonNullable<AppManifest['triggers']>['daemons']>[number],
    signature: string,
  ): ActiveDaemonEntry {
    const entry = daemon.entry ?? app.manifest.entry ?? 'index.ts';
    const daemonKey = `${app.id}:${daemon.id}`;
    const controller = new AbortController();
    let backoffTimer: ReturnType<typeof setTimeout> | null = null;
    const status: DaemonStatusDescriptor = {
      daemonKey,
      appId: app.id,
      appName: app.name,
      revision: app.revision,
      daemonId: daemon.id,
      entry,
      state: 'running',
      startedAt: new Date().toISOString(),
      restarts: 0,
      consecutiveFailures: 0,
      lastError: null,
    };

    const abort = () => {
      status.state = 'stopped';
      if (backoffTimer) {
        clearTimeout(backoffTimer);
        backoffTimer = null;
      }
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Daemon ${daemonKey} stopped`));
      }
    };

    void (async () => {
      while (!controller.signal.aborted) {
        const runStarted = Date.now();
        status.state = 'running';
        status.startedAt = new Date().toISOString();
        try {
          const latest = await tryLoadApp(app.id);
          if (!latest || latest.revision !== app.revision || controller.signal.aborted) {
            break;
          }
          const res = await runtime.runTriggerEntry(latest, {
            entry,
            input: (daemon.input as JsonValue) ?? { trigger: 'daemon', id: daemon.id },
            signal: controller.signal,
          });
          if (controller.signal.aborted) break;
          status.lastError = 'Daemon exited unexpectedly without abort signal';
          telemetry.record({
            appId: app.id,
            kind: 'daemon',
            target: daemon.id,
            status: 'error',
            durationMs: res.durationMs,
            error: status.lastError,
            logs: res.logs,
            output: res.output,
          });
        } catch (error) {
          if (controller.signal.aborted) break;
          const msg = error instanceof Error ? error.message : String(error);
          status.lastError = msg.slice(0, 500);
          telemetry.record({
            appId: app.id,
            kind: 'daemon',
            target: daemon.id,
            status: 'error',
            durationMs: Date.now() - runStarted,
            error: msg,
          });
          console.error(`[app:${app.id}] daemon "${daemon.id}" error:`, error);
        }

        if (controller.signal.aborted) break;
        const aliveMs = Date.now() - runStarted;
        status.restarts += 1;
        status.consecutiveFailures = aliveMs >= 30_000 ? 1 : status.consecutiveFailures + 1;
        status.state = 'backoff';
        const baseSec = Math.max(1, daemon.restartDelaySeconds ?? 2);
        const delayMs = Math.min(baseSec * Math.pow(2, Math.min(status.consecutiveFailures - 1, 5)), 60) * 1000;
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            if (backoffTimer) {
              clearTimeout(backoffTimer);
              backoffTimer = null;
            }
            resolve();
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          backoffTimer = setTimeout(() => {
            backoffTimer = null;
            controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          backoffTimer.unref?.();
        });
      }
      status.state = 'stopped';
    })();

    return { signature, abort, status };
  }

  function listDaemons(filter?: { appId?: string }): DaemonStatusDescriptor[] {
    const out: DaemonStatusDescriptor[] = [];
    for (const item of activeDaemons.values()) {
      if (filter?.appId && item.status.appId !== filter.appId) continue;
      out.push({ ...item.status });
    }
    return out.sort((a, b) => a.daemonKey.localeCompare(b.daemonKey));
  }

  async function syncTriggers() {
    while (cleanups.length) cleanups.pop()?.();
    const desiredDaemons = new Set<string>();
    const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
    for (const row of rows) {
      let app: StoredApp;
      try {
        app = rawToStoredApp(rowToRawApp(row));
      } catch {
        continue;
      }
      for (const ev of app.manifest.triggers?.events ?? []) {
        const unsub = eventBus.subscribe(
          ev.filter as Parameters<EventBus['subscribe']>[0],
          async (envelope) => {
            const latest = await tryLoadApp(app.id);
            if (!latest) return;
            const startedAt = Date.now();
            try {
              const res = await runtime.runTriggerEntry(latest, {
                entry: ev.entry,
                input: {
                  trigger: 'event',
                  event: envelope,
                },
              });
              telemetry.record({
                appId: app.id,
                kind: 'event',
                target: ev.id,
                traceId: envelope.id,
                status: 'ok',
                durationMs: res.durationMs,
                logs: res.logs,
                output: res.output,
              });
            } catch (error) {
              telemetry.record({
                appId: app.id,
                kind: 'event',
                target: ev.id,
                traceId: envelope.id,
                status: 'error',
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error),
              });
              throw error;
            }
          },
          {
            subscriberId: `app:${app.id}:trigger:${ev.id}`,
            concurrency: ev.concurrency,
            bufferSize: ev.bufferSize,
          },
        );
        cleanups.push(unsub);
      }
      for (const cron of app.manifest.triggers?.cron ?? []) {
        const key = `${app.id}:cron:${cron.id}`;
        const timer = setInterval(() => {
          if (runningTriggers.has(key)) return;
          runningTriggers.add(key);
          void (async () => {
            const startedAt = Date.now();
            try {
              const latest = await tryLoadApp(app.id);
              if (!latest) return;
              const res = await runtime.runTriggerEntry(latest, {
                entry: cron.entry,
                input: (cron.input as JsonValue) ?? { trigger: 'cron', id: cron.id },
              });
              telemetry.record({
                appId: app.id,
                kind: 'cron',
                target: cron.id,
                status: 'ok',
                durationMs: res.durationMs,
                logs: res.logs,
                output: res.output,
              });
            } catch (error) {
              telemetry.record({
                appId: app.id,
                kind: 'cron',
                target: cron.id,
                status: 'error',
                durationMs: Date.now() - startedAt,
                error: error instanceof Error ? error.message : String(error),
              });
              console.error(`[app:${app.id}] cron trigger "${cron.id}" failed:`, error);
            } finally {
              runningTriggers.delete(key);
            }
          })();
        }, cron.intervalSeconds * 1000);
        timer.unref?.();
        cleanups.push(() => clearInterval(timer));
      }
      for (const daemon of app.manifest.triggers?.daemons ?? []) {
        const daemonKey = `${app.id}:${daemon.id}`;
        const entry = daemon.entry ?? app.manifest.entry ?? 'index.ts';
        const signature = `${app.revision}:${entry}:${JSON.stringify(daemon.input ?? null)}:${daemon.restartDelaySeconds ?? 2}`;
        desiredDaemons.add(daemonKey);
        const existing = activeDaemons.get(daemonKey);
        if (existing && existing.signature === signature) {
          continue;
        }
        existing?.abort();
        activeDaemons.delete(daemonKey);
        activeDaemons.set(daemonKey, startManagedDaemon(app, daemon, signature));
      }
    }
    for (const [daemonKey, existing] of activeDaemons.entries()) {
      if (!desiredDaemons.has(daemonKey)) {
        existing.abort();
        activeDaemons.delete(daemonKey);
      }
    }
  }

  async function validateCandidate(filesMap: Record<string, string>): Promise<{
    manifest: AppManifest;
    diagnostics: Array<{ severity: 'error' | 'warning'; file: string; message: string }>;
    edges: OutgoingEdgeInput[];
  }> {
    const manifest = parseManifest(filesMap);
    for (const tbl of manifest.tables ?? []) {
      dbService.validateTableDef(tbl);
    }

    const candidate = {
      id: manifest.id,
      files: filesMap,
      manifest,
    };
    const diagnostics: Array<{ severity: 'error' | 'warning'; file: string; message: string }> = [];
    const edges: OutgoingEdgeInput[] = [];

    for (const tbl of manifest.tables ?? []) {
      edges.push({ toKind: 'table', toId: tbl.table, via: 'manifest.tables' });
    }

    for (const ev of manifest.triggers?.events ?? []) {
      const deps = extractSubscriptionDependencies(ev.filter as Parameters<typeof extractSubscriptionDependencies>[0]);
      for (const d of deps) {
        if (d.toKind === 'app' && d.toId === manifest.id) continue;
        edges.push({ toKind: d.toKind, toId: d.toId, via: d.via });
      }
    }

    for (const sb of manifest.contributes?.sidebar ?? []) {
      if (typeof sb.group === 'object') {
        diagnostics.push({
          severity: 'warning',
          file: 'manifest.json',
          message: `Sidebar entry "${sb.id}" defines a custom group "${sb.group.id}". Prefer built-in semantic groups (${BUILTIN_SIDEBAR_GROUPS.join(', ')}) unless a distinct domain group is required.`,
        });
      }
    }

    // Validate locale JSON files (auto-discovered locales/*.json and manifest.locales entries)
    const localePaths = new Set<string>();
    for (const p of Object.keys(filesMap)) {
      if (/^locales\/[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*\.json$/.test(p)) localePaths.add(p);
    }
    if (manifest.locales) {
      for (const [tag, p] of Object.entries(manifest.locales)) {
        if (typeof filesMap[p] !== 'string') {
          diagnostics.push({ severity: 'error', file: 'manifest.json', message: `Locale "${tag}" points to missing file: ${p}` });
        } else {
          localePaths.add(p);
        }
      }
    }
    for (const lp of localePaths) {
      try {
        const parsed = JSON.parse(filesMap[lp]!);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          diagnostics.push({ severity: 'error', file: lp, message: 'Locale file must be a flat JSON object mapping keys to strings.' });
        }
      } catch (err) {
        diagnostics.push({
          severity: 'error',
          file: lp,
          message: `Invalid locale JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Static export check: every declared action must be exported by its TS entry file
    const actionExportsCache = new Map<string, Set<string>>();
    for (const act of manifest.actions ?? []) {
      const entryFile = act.entry ?? manifest.entry ?? 'index.ts';
      const src = filesMap[entryFile];
      if (typeof src === 'string' && entryFile.endsWith('.ts')) {
        let exported = actionExportsCache.get(entryFile);
        if (!exported) {
          exported = collectExportedNamesFromTs(src, entryFile);
          actionExportsCache.set(entryFile, exported);
        }
        if (!exported.has(act.name)) {
          diagnostics.push({
            severity: 'error',
            file: entryFile,
            message: `ACTION_HANDLER_MISSING: manifest declares action "${act.name}", but "${entryFile}" does not export a matching symbol.`,
          });
        }
      }
      if (act.public) {
        if (act.description.length < 20) {
          diagnostics.push({
            severity: 'warning',
            file: 'manifest.json',
            message: `Public action "${act.name}" description is too brief (<20 chars). Explain what it does, when to use it, and when NOT to use it.`,
          });
        }
        if (CJK_RE.test(act.description)) {
          diagnostics.push({
            severity: 'warning',
            file: 'manifest.json',
            message: `Public action "${act.name}" description contains CJK characters. AI/MCP tool descriptions must be written in English (see platform/prompt-and-skill-authoring).`,
          });
        }
        const props = act.inputSchema.properties ?? {};
        if (Object.keys(props).length > 0 && act.inputSchema.additionalProperties !== false) {
          diagnostics.push({
            severity: 'warning',
            file: 'manifest.json',
            message: `Public action "${act.name}" inputSchema should set "additionalProperties": false to catch parameter typos.`,
          });
        }
        for (const [pName, pDef] of Object.entries(props)) {
          const pObj = pDef as Record<string, unknown>;
          if (typeof pObj.description === 'string' && CJK_RE.test(pObj.description)) {
            diagnostics.push({
              severity: 'warning',
              file: 'manifest.json',
              message: `Public action "${act.name}" param "${pName}" description contains CJK characters. Write MCP schemas in English.`,
            });
          }
          if (pObj.type === 'array' && !pObj.items) {
            diagnostics.push({
              severity: 'warning',
              file: 'manifest.json',
              message: `Public action "${act.name}" array param "${pName}" is missing an explicit "items" schema.`,
            });
          }
        }
      }
    }

    // Skill quality & English-only checks
    for (const sk of manifest.skills ?? []) {
      if (sk.whenToUse.length < 25) {
        diagnostics.push({
          severity: 'warning',
          file: 'manifest.json',
          message: `Skill "${sk.id}" whenToUse is too brief (<25 chars). Include trigger keywords and explicit negative boundaries.`,
        });
      }
      if (CJK_RE.test(sk.whenToUse)) {
        diagnostics.push({
          severity: 'warning',
          file: 'manifest.json',
          message: `Skill "${sk.id}" whenToUse contains CJK characters. Skills must be written in English.`,
        });
      }
      const md = filesMap[sk.file];
      if (typeof md === 'string') {
        if (md.trim().length < 200) {
          diagnostics.push({
            severity: 'warning',
            file: sk.file,
            message: `Skill "${sk.id}" content is very short (<200 chars). Follow the 5-part template in platform/prompt-and-skill-authoring.`,
          });
        }
        if (!/^##\s+/m.test(md)) {
          diagnostics.push({
            severity: 'warning',
            file: sk.file,
            message: `Skill "${sk.id}" is missing "## " section headings.`,
          });
        }
        if (CJK_RE.test(md)) {
          diagnostics.push({
            severity: 'warning',
            file: sk.file,
            message: `Skill "${sk.id}" contains CJK characters. Skills must be written in English for global model consistency.`,
          });
        }
        for (const banned of BANNED_SKILL_PATTERNS) {
          if (banned.pattern.test(md)) {
            diagnostics.push({
              severity: 'warning',
              file: sk.file,
              message: `Skill "${sk.id}" contains stale reference: ${banned.reason}`,
            });
          }
        }
      }
    }

    const tsFiles = new Set<string>();
    if (manifest.entry && filesMap[manifest.entry] !== undefined) {
      tsFiles.add(manifest.entry);
    } else if (filesMap['index.ts'] !== undefined) {
      tsFiles.add('index.ts');
    }
    for (const a of manifest.actions ?? []) {
      if (a.entry) tsFiles.add(a.entry);
    }
    for (const c of manifest.triggers?.cron ?? []) {
      if (c.entry) tsFiles.add(c.entry);
    }
    for (const e of manifest.triggers?.events ?? []) {
      if (e.entry) tsFiles.add(e.entry);
    }
    for (const w of manifest.triggers?.webhooks ?? []) {
      if (w.entry) tsFiles.add(w.entry);
    }
    for (const d of manifest.triggers?.daemons ?? []) {
      if (d.entry) tsFiles.add(d.entry);
    }
    for (const p of Object.keys(filesMap)) {
      if (p.endsWith('.ts')) tsFiles.add(p);
    }

    for (const file of tsFiles) {
      if (!file.endsWith('.ts')) continue;
      try {
        const res = await compiler.diagnoseFile(candidate, file);
        for (const msg of res.diagnostics) {
          diagnostics.push({ severity: 'error', file, message: msg });
        }
        for (const aId of res.appDeps) {
          if (aId !== manifest.id) {
            edges.push({ toKind: 'app', toId: aId, via: `import:${file}` });
          }
        }
        for (const rId of res.recordDeps) {
          edges.push({ toKind: 'record', toId: rId, via: `import:${file}` });
        }
      } catch (error) {
        diagnostics.push({
          severity: 'error',
          file,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    for (const [path, content] of Object.entries(filesMap)) {
      if (!path.endsWith('.html')) continue;
      const htmlScan = scanHtmlDependencies(content, {
        ownerAppId: manifest.id,
        appFiles: filesMap,
        entryPath: path,
      });
      for (const v of htmlScan.securityViolations) {
        diagnostics.push({ severity: 'error', file: path, message: v });
      }
      for (const aId of htmlScan.appDeps) {
        if (aId !== manifest.id) {
          edges.push({ toKind: 'app', toId: aId, via: `ui-import:${path}` });
        }
      }
      for (const rId of htmlScan.recordDeps) {
        edges.push({ toKind: 'record', toId: rId, via: `ui-import:${path}` });
      }
    }

    return { manifest, diagnostics, edges };
  }

  async function computeUninstallAnalysis(appId: string) {
    const raw = await loadRawApp(appId);
    if (!raw) {
      throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
    }

    const ownedTablesSet = await graph.getOwnedTables(appId);
    const tablesToDrop: Array<{ table: string; rowCount: number }> = [];
    for (const tbl of [...ownedTablesSet].sort()) {
      const rowCount = await dbService.countRows(tbl);
      tablesToDrop.push({ table: tbl, rowCount });
    }

    const hostedRecords = await records.list({ hostApp: appId, limit: 500 });
    const coreRemovalSet = new Set<string>([
      `app:${appId}`,
      ...[...ownedTablesSet].map((t) => `table:${t}`),
      ...hostedRecords.map((r) => `record:${r.id}`),
    ]);

    const blockers = raw.protected
      ? [{ fromKind: 'app' as const, fromId: appId, toKind: 'app' as const, toId: appId, via: 'protected_builtin' }]
      : await graph.findExternalBlockers(coreRemovalSet, { ignoreAppIds: new Set(['workspace', appId]) });

    // Collect external records attached to this app via `contains` edges (plus transitive record refs)
    const directRecRes = await db.query(
      `SELECT e.to_id AS record_id, e.origin, r.title, r.host_app, r.record_type
       FROM public.platform_edges e
       JOIN public.platform_records r ON r.id = e.to_id
       WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'record'
       ORDER BY e.to_id`,
      [appId],
    );

    const candidateRecords = new Map<
      string,
      { recordId: string; title: string; hostApp: string; recordType: string; origin: 'package' | 'local' }
    >();
    const bfsQueue: string[] = [];

    for (const hr of hostedRecords) {
      candidateRecords.set(hr.id, {
        recordId: hr.id,
        title: hr.title,
        hostApp: hr.hostApp,
        recordType: hr.recordType,
        origin: 'package',
      });
      bfsQueue.push(hr.id);
    }

    for (const r of directRecRes.rows) {
      const recId = String(r.record_id);
      if (candidateRecords.has(recId)) continue;
      const origin = r.origin === 'package' ? 'package' : 'local';
      candidateRecords.set(recId, {
        recordId: recId,
        title: String(r.title ?? recId),
        hostApp: String(r.host_app),
        recordType: String(r.record_type),
        origin,
      });
      bfsQueue.push(recId);
    }

    while (bfsQueue.length > 0) {
      const cur = bfsQueue.shift()!;
      const downRes = await db.query(
        `SELECT e.to_id AS record_id, r.title, r.host_app, r.record_type
         FROM public.platform_edges e
         JOIN public.platform_records r ON r.id = e.to_id
         WHERE e.from_kind = 'record' AND e.from_id = $1 AND e.to_kind = 'record'`,
        [cur],
      );
      for (const row of downRes.rows) {
        const childId = String(row.record_id);
        if (!candidateRecords.has(childId)) {
          const pkgCheck = await db.query(
            `SELECT origin FROM public.platform_edges
             WHERE from_kind = 'app' AND from_id = $1 AND to_kind = 'record' AND to_id = $2`,
            [appId, childId],
          );
          const origin = pkgCheck.rows[0]?.origin === 'package' ? 'package' : 'local';
          candidateRecords.set(childId, {
            recordId: childId,
            title: String(row.title ?? childId),
            hostApp: String(row.host_app),
            recordType: String(row.record_type),
            origin,
          });
          bfsQueue.push(childId);
        }
      }
    }

    const fullHypotheticalRemoval = new Set<string>(coreRemovalSet);
    for (const recId of candidateRecords.keys()) {
      fullHypotheticalRemoval.add(`record:${recId}`);
    }

    const recordChoices: Array<{
      recordId: string;
      title: string;
      hostApp: string;
      recordType: string;
      origin: 'package' | 'local';
      forcedDeleteWithHostApp: boolean;
      selectable: boolean;
      defaultChecked: boolean;
      lockedBy: string[];
    }> = [];

    for (const item of candidateRecords.values()) {
      if (item.hostApp === appId) {
        recordChoices.push({
          ...item,
          forcedDeleteWithHostApp: true,
          selectable: false,
          defaultChecked: true,
          lockedBy: [],
        });
        continue;
      }
      const externalRefs = await graph.findExternalBlockers(
        new Set([`record:${item.recordId}`]),
        { ignoreAppIds: new Set(['workspace', appId]) },
      );
      const trulyExternal = externalRefs.filter(
        (b) => !fullHypotheticalRemoval.has(`${b.fromKind}:${b.fromId}`),
      );
      if (trulyExternal.length > 0) {
        recordChoices.push({
          ...item,
          forcedDeleteWithHostApp: false,
          selectable: false,
          defaultChecked: false,
          lockedBy: trulyExternal.map((b) => `${b.fromKind}:${b.fromId}`),
        });
      } else {
        recordChoices.push({
          ...item,
          forcedDeleteWithHostApp: false,
          selectable: true,
          defaultChecked: item.origin === 'package',
          lockedBy: [],
        });
      }
    }

    const filesUsage = await files.usageForApp(appId);

    const autoAppsRes = await db.query(
      `SELECT id, name FROM public.platform_apps
       WHERE auto_installed = true AND protected = false AND id <> $1`,
      [appId],
    );
    const autoremoveCandidates: Array<{ id: string; name: string }> = [];
    for (const row of autoAppsRes.rows) {
      const candAppId = String(row.id);
      const candSet = new Set<string>([`app:${candAppId}`]);
      const depsOutside = await graph.findExternalBlockers(candSet, {
        ignoreAppIds: new Set(['workspace', appId, candAppId]),
      });
      const remaining = depsOutside.filter((b) => !coreRemovalSet.has(`${b.fromKind}:${b.fromId}`));
      if (remaining.length === 0) {
        autoremoveCandidates.push({ id: candAppId, name: String(row.name) });
      }
    }

    const { files: _files, ...appMeta } = raw;
    return {
      app: appMeta,
      canUninstall: !raw.protected && blockers.length === 0,
      blockers,
      tablesToDrop,
      hostedRecordsCount: hostedRecords.length,
      recordChoices,
      filesUsage,
      autoremoveCandidates,
    };
  }

  async function loadHostRecordTypeMap(): Promise<Map<string, AppRecordType>> {
    const { rows } = await db.query('SELECT id, files FROM public.platform_apps');
    const out = new Map<string, AppRecordType>();
    for (const r of rows) {
      const f = (r.files ?? {}) as Record<string, string>;
      if (typeof f['manifest.json'] !== 'string') continue;
      try {
        const m = parseManifest(f);
        for (const rt of m.recordTypes ?? []) {
          out.set(`${m.id}:${rt.type}`, rt);
        }
      } catch {
        // ignore broken local drafts
      }
    }
    return out;
  }

  const packageLifecycle = createPackageLifecycle({
    db,
    dbService,
    eventBus,
    graph,
    files,
    records,
    audit,
    settings: options.settings,
    vault: options.vault,
    resolvedRegistryDir,
    pendingBundledRecordIds,
    loadRawApp,
    loadHostRecordTypeMap,
    getLanguage,
    getProxyUrl,
    evaluateBlockExtensionsInternal,
    validateCandidate,
    syncTriggers,
  });
  const {
    inspectPackage,
    exportPackageZip,
    consumeExportedZip,
    stagePackageZip,
    planPackageInstall,
    commitPackageInstall,
    listAppRevisions,
    rollbackPackage,
    listRegistry,
    publishPackageToGitHub,
    bootstrapPreinstalledRegistry,
    getStagedPackage,
  } = packageLifecycle;

  const packageAssistant = createPackageAssistant({
    db,
    getLanguage,
    loadRawApp,
    invokeActionInternal: (actionId, input, depth, requirePublic) =>
      invokeActionInternal(actionId, input, depth, requirePublic),
    planPackageInstall,
    commitPackageInstall,
    exportPackageZip,
    publishPackageToGitHub,
    listRegistry,
    getStagedPackage,
  });
  const { startPackageAssistantTask } = packageAssistant;

  const invokeBuiltinPlatformAction = createBuiltinPlatformActionHandler({
    telemetry,
    eventBus,
    graph,
    records,
    listDaemons,
    inspectPackage,
    exportPackageZip,
    planPackageInstall,
    commitPackageInstall,
    rollbackPackage,
    listAppRevisions,
    listRegistry,
    publishPackageToGitHub,
  });

  return {
    compiler,
    telemetry,
    syncTriggers,
    listActions,
    listDaemons,
    listSkills,
    readSkill,
    inspectPackage,
    exportPackageZip,
    consumeExportedZip,
    stagePackageZip,
    planPackageInstall,
    commitPackageInstall,
    listAppRevisions,
    rollbackPackage,
    listRegistry,
    publishPackageToGitHub,
    bootstrapPreinstalledRegistry,
    startPackageAssistantTask,

    async get(appId: string): Promise<StoredApp> {
      const app = await loadApp(appId);
      if (!app) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      return app;
    },

    async getDetail(appId: string): Promise<AppDetail> {
      const locale = await getLanguage();
      const catalogCtx = await loadPlatformCatalogContext(db, locale);
      const raw = catalogCtx.rawById.get(appId) ?? (await loadRawApp(appId));
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const manifest = catalogCtx.manifestById.get(appId) ?? resolveAppManifest(raw);

      const [ownedTableNames, tableList, containedRecRes] = await Promise.all([
        graph.getOwnedTables(appId),
        dbService.listTables(),
        db.query(
          `SELECT r.id, r.host_app, r.record_type, r.title, r.table_name, r.record_key
           FROM public.platform_edges e
           JOIN public.platform_records r ON r.id = e.to_id
           WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'record'
           ORDER BY r.host_app, r.record_type, r.title`,
          [appId],
        ),
      ]);

      const tableMetaByName = new Map(tableList.items.map((t) => [t.table, t]));
      const tablesMap = new Map<string, AppDetailTable>();

      // 1. Owned fixed/dynamic tables declared by this app
      for (const tblName of [...ownedTableNames].sort()) {
        const meta = tableMetaByName.get(tblName);
        tablesMap.set(tblName, {
          table: tblName,
          comment: meta?.comment ?? '',
          source: 'owned',
          columns: (meta?.columns ?? []).map((c) => ({
            name: String(c.name),
            type: String(c.type),
            nullable: Boolean(c.nullable),
            comment: String(c.comment ?? ''),
          })),
        });
      }

      // 2. Contained configuration records & their dynamic physical tables
      const appRecords: AppDetailRecord[] = [];
      const recordIds: string[] = [];
      for (const row of containedRecRes.rows) {
        const recId = String(row.id);
        const hostApp = String(row.host_app);
        const recordType = String(row.record_type);
        const title = String(row.title ?? recId);
        const tableName = String(row.table_name ?? '');
        const recordKey = String(row.record_key ?? '');
        const dynTable = catalogCtx.resolveDynamicTableName(hostApp, recordType, recordKey);
        recordIds.push(recId);
        appRecords.push({
          id: recId,
          hostApp,
          recordType,
          recordKey,
          typeLabel: catalogCtx.getRecordTypeLabel(hostApp, recordType),
          title,
          tableName,
          ...(dynTable ? { dynamicTable: dynTable } : {}),
          inspectTarget: catalogCtx.resolveRecordInspectTarget(appId, hostApp, recordType, recordKey),
        });
        if (dynTable) {
          const meta = tableMetaByName.get(dynTable);
          if (meta && !tablesMap.has(dynTable)) {
            tablesMap.set(dynTable, {
              table: dynTable,
              comment: meta.comment || title,
              source: 'dataset',
              datasetTitle: title,
              columns: (meta.columns ?? []).map((c) => ({
                name: String(c.name),
                type: String(c.type),
                nullable: Boolean(c.nullable),
                comment: String(c.comment ?? ''),
              })),
            });
          }
        }
      }

      // 3. Skills declared in manifest.skills
      const skills: AppDetailSkill[] = (manifest.skills ?? []).map((sk) => ({
        skillId: sk.id,
        title: sk.title,
        whenToUse: sk.whenToUse,
        file: sk.file,
      }));

      // 4. External app dependencies (direct app->app edges + contained records' host/import app edges)
      const depAppIds = new Set<string>();
      const directDepRes = await db.query(
        `SELECT DISTINCT e.to_id
         FROM public.platform_edges e
         WHERE e.from_kind = 'app' AND e.from_id = $1 AND e.to_kind = 'app' AND e.to_id <> $1`,
        [appId],
      );
      for (const r of directDepRes.rows) depAppIds.add(String(r.to_id));

      if (recordIds.length > 0) {
        const recDepRes = await db.query(
          `SELECT DISTINCT e.to_id
           FROM public.platform_edges e
           WHERE e.from_kind = 'record' AND e.from_id = ANY($1::text[]) AND e.to_kind = 'app' AND e.to_id <> $2`,
          [recordIds, appId],
        );
        for (const r of recDepRes.rows) depAppIds.add(String(r.to_id));
      }

      const dependencies: Array<{ id: string; name: string }> = [...depAppIds]
        .filter((depId) => catalogCtx.rawById.has(depId))
        .sort((a, b) => a.localeCompare(b))
        .map((depId) => ({
          id: depId,
          name: catalogCtx.appNameById.get(depId) ?? depId,
        }));

      const preUpgradeRes = await db.query(
        `SELECT revision, version, created_at
         FROM public.platform_app_revisions
         WHERE app_id = $1 AND kind = 'pre_upgrade'
         ORDER BY revision DESC
         LIMIT 1`,
        [appId],
      );
      const rollbackRow = preUpgradeRes.rows[0];
      const rollbackTarget = rollbackRow
        ? {
            revision: Number(rollbackRow.revision),
            version: String(rollbackRow.version),
            createdAt: new Date(rollbackRow.created_at as string).toISOString(),
          }
        : null;

      const primaryEntry = catalogCtx.resolveAppPrimaryEntry(
        appId,
        manifest,
        appRecords.map((r) => ({
          hostApp: r.hostApp,
          recordType: r.recordType,
          recordKey: r.recordKey ?? '',
          title: r.title,
        })),
      );
      const recordGroups = catalogCtx.summarizeRecordGroups(appRecords);
      const publicActionsCount = (manifest.actions ?? []).filter((a) => Boolean(a.public)).length;

      const { files: _files, ...appMeta } = raw;
      const isPreinstalled = Boolean(manifest.preinstalled);
      const localizedAppMeta = {
        ...appMeta,
        preinstalled: isPreinstalled,
        name: catalogCtx.appNameById.get(appId) ?? appMeta.name,
        description: catalogCtx.appDescById.get(appId) ?? appMeta.description,
        version: manifest.version || appMeta.version,
      };
      return {
        app: localizedAppMeta,
        preinstalled: isPreinstalled,
        library: Boolean(manifest.library),
        publicActionsCount,
        primaryEntry,
        recordGroups,
        tables: [...tablesMap.values()],
        skills,
        records: appRecords,
        dependencies,
        canRollback: Boolean(rollbackTarget),
        rollbackTarget,
      };
    },

    async callAction(
      actionId: string,
      input: JsonValue = {},
      callOpts?: { requirePublic?: boolean; callerPrincipal?: Principal },
    ) {
      const dot = actionId.indexOf('.');
      if (dot <= 0 || dot === actionId.length - 1) {
        throw new AppError('ACTION_ID_INVALID', `无效的 actionId: ${actionId}`);
      }
      const appId = actionId.slice(0, dot);
      const actionName = actionId.slice(dot + 1);
      if (appId === 'platform') {
        const startedAt = Date.now();
        if (callOpts?.requirePublic) {
          const builtin = BUILTIN_PLATFORM_ACTIONS.find((a) => a.name === actionName);
          if (!builtin) throw new AppError('ACTION_NOT_FOUND', `平台底座未声明方法: ${actionName}`);
          if (!builtin.defaultPublic) {
            throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
          }
        }
        const output = await invokeBuiltinPlatformAction(actionName, input, callOpts?.callerPrincipal);
        return { ok: true as const, actionId, output, logs: [], durationMs: Date.now() - startedAt };
      }
      const app = await loadApp(appId);
      if (!app) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const action = app.manifest.actions?.find((a) => a.name === actionName);
      if (!action) {
        throw new AppError('ACTION_NOT_FOUND', `应用 ${appId} 未声明方法: ${actionName}`);
      }
      if (callOpts?.callerPrincipal) {
        const output = await invokeActionInternal(
          actionId,
          input,
          0,
          Boolean(callOpts.requirePublic),
          callOpts.callerPrincipal,
        );
        return { ok: true as const, actionId, output, logs: [], durationMs: 0 };
      }
      if (callOpts?.requirePublic && !action.public) {
        throw new AppError('ACTION_NOT_PUBLIC', `方法 ${actionId} 仅限内部调用，未对外暴露。`);
      }
      const startedAt = Date.now();
      try {
        const res = await runtime.runAction(app, action, input, 0);
        telemetry.record({
          appId,
          kind: 'action',
          target: actionId,
          status: 'ok',
          durationMs: res.durationMs,
          logs: res.logs,
          output: res.output,
        });
        return res;
      } catch (err) {
        telemetry.record({
          appId,
          kind: 'action',
          target: actionId,
          status: 'error',
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },

    close() {
      while (cleanups.length) cleanups.pop()?.();
      for (const item of activeDaemons.values()) {
        item.abort();
      }
      activeDaemons.clear();
    },

    schema(section?: 'all' | 'manifest' | 'sdk' | 'bridge' | 'sidebar') {
      const want = section ?? 'all';
      const full: Record<string, unknown> = {
        virtualImports: {
          apps: '@omniweaver/apps/<appId>',
          records: '@omniweaver/records/<appId>/<recordType>/<recordKey>',
        },
        runtimeModel:
          'Microkernel + Per-App Isolation (Node 24 + in-process esbuild). Single App layer owns manifest.tables, data/files/apps/<id>/, <id>:* secrets, locales/*.json, skills, and <id>.* 8-field Pub/Sub events.',
      };
      if (want === 'all' || want === 'manifest') {
        full.manifestSchema = z.toJSONSchema(appManifestSchema, { io: 'input' });
      }
      if (want === 'all' || want === 'sdk') {
        full.sdkModule = APP_SDK_NAME;
        full.sdkDeclarations = appSdkDeclarations;
      }
      if (want === 'all' || want === 'sidebar') {
        full.builtinSidebarGroups = SIDEBAR_GROUP_META;
      }
      if (want === 'all' || want === 'bridge') {
        full.uiBridge = {
          description:
            'HTML/TS files under ui/ run in a sandboxed iframe with window.omni and server-compiled <script type="module"> virtual imports.',
          methods: [
            'omni.action(actionId, input?)',
            'omni.mountSections(containerEl, extensionPointId, contextParams?)',
            'omni.mountControls(containerEl, extensionPointId, contextParams?)',
            'omni.extensionBlocks(extensionPointId, payload?)',
            'omni.openModal({ appId, entry, params? }) => Promise<result>',
            'omni.closeModal(result?)',
            'omni.navigate(route, params?)',
            'omni.syncRoute(subPath, state?)',
            'omni.storage.get(key) / set(key, value) / remove(key)',
            'omni.theme.get() / getMode() / onChange(cb)',
            'omni.i18n.get() / getBase() / getDir() / register(bundles, opts?) / t(key, params?, fallback?) / localize(text, fallback?) / applyDom(root?) / onChange(cb)',
            'omni.fileUrl(relPath)',
            'omni.download(url, filename?)',
            'omni.reloadAndResume(resume?)',
            'omni.extension.ping(timeoutMs?) / request(action, payload?, timeoutMs?) / onReady(cb)',
            'omni.events.recent(typePrefix?, limit?) / subscribe(filterOrPrefix, onEvent)',
          ],
        };
      }
      return full;
    },

    async list(rawInput?: unknown) {
      const q = appsListInput.parse(rawInput ?? {});
      const locale = await getLanguage();
      const [catalogCtx, { rows }, recRowsRes] = await Promise.all([
        loadPlatformCatalogContext(db, locale),
        db.query(
          `SELECT a.*,
                  coalesce(
                    (SELECT array_agg(e.to_id ORDER BY e.to_id)
                     FROM public.platform_edges e
                     WHERE e.from_kind = 'app' AND e.from_id = a.id AND e.to_kind = 'table'),
                    ARRAY[]::text[]
                  ) AS owned_tables
           FROM public.platform_apps a
           ORDER BY
             CASE
               WHEN a.id = 'workspace' THEN 1
               ELSE 0
             END ASC,
             a.id ASC`,
        ),
        db.query(
          `SELECT e.from_id AS app_id, r.id, r.host_app, r.record_type, r.record_key, r.title
           FROM public.platform_edges e
           JOIN public.platform_records r ON r.id = e.to_id
           WHERE e.from_kind = 'app' AND e.to_kind = 'record'
           ORDER BY r.host_app, r.record_type, r.title`,
        ),
      ]);

      const recsByApp = new Map<
        string,
        Array<{ id: string; hostApp: string; recordType: string; recordKey: string; title: string }>
      >();
      for (const rr of recRowsRes.rows) {
        const aid = String(rr.app_id);
        let arr = recsByApp.get(aid);
        if (!arr) {
          arr = [];
          recsByApp.set(aid, arr);
        }
        arr.push({
          id: String(rr.id),
          hostApp: String(rr.host_app),
          recordType: String(rr.record_type),
          recordKey: String(rr.record_key ?? ''),
          title: String(rr.title ?? rr.id),
        });
      }

      const needle = q.query?.toLowerCase();
      const parsedRows = rows
        .map((r) => {
          const raw = rowToRawApp(r);
          const ownedSet = new Set<string>(Array.isArray(r.owned_tables) ? (r.owned_tables as string[]) : []);
          const containedRecs = recsByApp.get(raw.id) ?? [];
          for (const cr of containedRecs) {
            const dynTbl = catalogCtx.resolveDynamicTableName(cr.hostApp, cr.recordType, cr.recordKey);
            if (dynTbl) {
              ownedSet.add(dynTbl);
            }
          }
          const ownedTables = [...ownedSet].sort();
          try {
            const manifest = catalogCtx.manifestById.get(raw.id) ?? resolveAppManifest(raw);
            return { raw, manifest, ownedTables, containedRecs, manifestError: null as string | null };
          } catch (err) {
            return {
              raw,
              manifest: null,
              ownedTables,
              containedRecs,
              manifestError: err instanceof Error ? err.message : String(err),
            };
          }
        })
        .filter((item) => {
          if (!needle) return true;
          const locName = catalogCtx.appNameById.get(item.raw.id) ?? item.raw.name;
          const locDesc = catalogCtx.appDescById.get(item.raw.id) ?? item.raw.description;
          const skillText = (item.manifest?.skills ?? []).map((s) => `${s.id} ${s.title}`).join(' ');
          const tableText = item.ownedTables.join(' ');
          const recText = item.containedRecs.map((c) => `${c.title} ${c.recordKey}`).join(' ');
          return `${item.raw.id} ${locName} ${locDesc} ${item.raw.name} ${item.raw.description} ${skillText} ${tableText} ${recText}`
            .toLowerCase()
            .includes(needle);
        });

      const page = parsedRows.slice(q.offset, q.offset + q.limit);
      return {
        total: parsedRows.length,
        nextOffset: q.offset + page.length < parsedRows.length ? q.offset + page.length : null,
        items: page.map(({ raw, manifest, ownedTables, containedRecs, manifestError }) => {
          const name = manifest
            ? resolveLocalizedText(manifest.name, locale, raw.name, manifest.defaultLocale)
            : raw.name;
          const description = manifest
            ? resolveLocalizedText(manifest.description, locale, raw.description, manifest.defaultLocale)
            : raw.description;
          const recordGroups = catalogCtx.summarizeRecordGroups(containedRecs);
          const primaryEntry = catalogCtx.resolveAppPrimaryEntry(raw.id, manifest, containedRecs);
          const publicActionsCount = (manifest?.actions ?? []).filter((a) => Boolean(a.public)).length;
          return {
            id: raw.id,
            name,
            description,
            version: manifest?.version ?? raw.version,
            origin: raw.origin,
            protected: raw.protected,
            preinstalled: Boolean(manifest?.preinstalled),
            autoInstalled: raw.autoInstalled,
            revision: raw.revision,
            library: Boolean(manifest?.library),
            tables: ownedTables,
            skills: (manifest?.skills ?? []).map((s) => ({ id: s.id, title: s.title })),
            actionsCount: manifest?.actions?.length ?? 0,
            publicActionsCount,
            recordsCount: containedRecs.length,
            recordGroups,
            primaryEntry,
            files: Object.keys(raw.files).sort(),
            installedAt: raw.installedAt,
            updatedAt: raw.updatedAt,
            ...(manifestError ? { manifestError } : {}),
          };
        }),
      };
    },

    async renderUiHtml(appId: string, filePath: string): Promise<{ content: string; mime: string }> {
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const content = raw.files[filePath];
      if (typeof content !== 'string') {
        throw new AppError('APP_FILE_NOT_FOUND', `文件不存在: ${filePath}`);
      }
      if (filePath.endsWith('.html')) {
        const compiled = await compiler.compileHtmlPage(content, `${raw.id}@${raw.revision}:${filePath}`, {
          appFiles: raw.files,
          entryPath: filePath,
        });
        let html = compiled.html;
        let manifestLocales: Record<string, string> | undefined;
        let defaultLocale = 'en';
        try {
          const m = resolveAppManifest(raw);
          manifestLocales = m.locales;
          defaultLocale = m.defaultLocale ?? 'en';
        } catch {
          // ignore invalid manifest during raw html preview
        }
        const bundles = loadAppLocaleBundles(raw.files, manifestLocales);
        if (Object.keys(bundles).length > 0) {
          const bootScript = buildAppLocaleBootScript(defaultLocale, bundles);
          if (/<head[^>]*>/i.test(html)) {
            html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${bootScript}`);
          } else {
            html = `${bootScript}\n${html}`;
          }
        }
        return { content: html, mime: 'text/html; charset=utf-8' };
      }
      const mime = filePath.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : filePath.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : 'text/plain; charset=utf-8';
      return { content, mime };
    },

    async listContributions() {
      const lang = await getLanguage();
      const { rows } = await db.query('SELECT * FROM public.platform_apps ORDER BY id');
      const sidebarGroups = new Map<
        string,
        {
          id: string;
          title: string;
          order: number;
          items: Array<{
            id: string;
            appId: string;
            appName: string;
            title: string;
            icon?: string;
            order: number;
            entry?: string;
            targetAppId?: string;
            pageId?: string;
          }>;
        }
      >();

      const settingsGroups = new Map<
        string,
        {
          id: string;
          title: string;
          order: number;
          sections: Array<{
            id: string;
            appId: string;
            appName: string;
            title: string;
            width: 'half' | 'full';
            order: number;
            entry?: string;
            action?: string;
          }>;
        }
      >();

      const extensionSections = new Map<
        string,
        Array<{
          id: string;
          appId: string;
          appName: string;
          title: string;
          width: 'half' | 'full';
          order: number;
          entry?: string;
          action?: string;
          fullscreenRoute?: string;
        }>
      >();

      for (const row of rows) {
        let app: StoredApp;
        try {
          app = rawToStoredApp(rowToRawApp(row));
        } catch {
          continue;
        }
        const appDefLoc = app.manifest.defaultLocale;
        const appDisplayName = resolveLocalizedText(app.manifest.name, lang, app.name, appDefLoc);

        for (const sb of app.manifest.contributes?.sidebar ?? []) {
          const groupSpec =
            typeof sb.group === 'string'
              ? {
                  id: sb.group,
                  title: resolveLocalizedText(SIDEBAR_GROUP_META[sb.group].label, lang, sb.group),
                  order: SIDEBAR_GROUP_META[sb.group].order,
                }
              : {
                  id: sb.group.id,
                  title: resolveLocalizedText(sb.group.label, lang, sb.group.id, appDefLoc),
                  order: sb.group.order,
                };

          if (sb.entry) {
            let grp = sidebarGroups.get(groupSpec.id);
            if (!grp) {
              grp = { id: groupSpec.id, title: groupSpec.title, order: groupSpec.order, items: [] };
              sidebarGroups.set(groupSpec.id, grp);
            }
            grp.items.push({
              id: `${app.id}:${sb.id}`,
              appId: app.id,
              appName: appDisplayName,
              title: resolveLocalizedText(sb.title, lang, appDisplayName, appDefLoc),
              ...(sb.icon ? { icon: sb.icon } : {}),
              order: sb.order,
              entry: sb.entry,
            });
          } else if (sb.action) {
            try {
              const dynOut = await invokeActionInternal(`${app.id}.${sb.action}`, {}, 0, false);
              const dynList = Array.isArray((dynOut as { items?: unknown[] })?.items)
                ? (dynOut as { items: Array<Record<string, unknown>> }).items
                : Array.isArray(dynOut)
                  ? (dynOut as Array<Record<string, unknown>>)
                  : [];
              for (const dyn of dynList) {
                const dynGroupRaw =
                  typeof dyn.group === 'string' && (BUILTIN_SIDEBAR_GROUPS as readonly string[]).includes(dyn.group)
                    ? (dyn.group as BuiltinSidebarGroupId)
                    : null;
                const customGroupId =
                  !dynGroupRaw && typeof dyn.group === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(dyn.group)
                    ? dyn.group
                    : null;
                const gId = dynGroupRaw ?? customGroupId ?? groupSpec.id;
                const gTitle = dynGroupRaw
                  ? resolveLocalizedText(SIDEBAR_GROUP_META[dynGroupRaw].label, lang, dynGroupRaw)
                  : dyn.groupTitle
                    ? resolveLocalizedText(dyn.groupTitle as LocalizedText, lang, groupSpec.title, appDefLoc)
                    : groupSpec.title;
                const gOrder = dynGroupRaw
                  ? SIDEBAR_GROUP_META[dynGroupRaw].order
                  : typeof dyn.groupOrder === 'number'
                    ? dyn.groupOrder
                    : groupSpec.order;
                let grp = sidebarGroups.get(gId);
                if (!grp) {
                  grp = { id: gId, title: gTitle, order: gOrder, items: [] };
                  sidebarGroups.set(gId, grp);
                }
                grp.items.push({
                  id: String(dyn.id ?? `${app.id}:${sb.id}:${grp.items.length}`),
                  appId: app.id,
                  appName: appDisplayName,
                  title: resolveLocalizedText(dyn.title as LocalizedText | undefined, lang, appDisplayName, appDefLoc),
                  ...(typeof dyn.icon === 'string' ? { icon: dyn.icon } : {}),
                  order: typeof dyn.order === 'number' ? dyn.order : sb.order,
                  ...(typeof dyn.entry === 'string' ? { entry: dyn.entry } : {}),
                  ...(typeof dyn.appId === 'string' ? { targetAppId: dyn.appId } : {}),
                  ...(typeof dyn.pageId === 'string' ? { pageId: dyn.pageId } : {}),
                });
              }
            } catch (err) {
              console.warn(`[contributions] dynamic sidebar action ${app.id}.${sb.action} failed:`, err);
            }
          }
        }

        for (const st of app.manifest.contributes?.settings ?? []) {
          let grp = settingsGroups.get(st.group);
          const secTitle = resolveLocalizedText(st.title, lang, appDisplayName, appDefLoc);
          const grpTitle = st.groupTitle ? resolveLocalizedText(st.groupTitle, lang, secTitle, appDefLoc) : secTitle;
          if (!grp) {
            grp = { id: st.group, title: grpTitle, order: st.order, sections: [] };
            settingsGroups.set(st.group, grp);
          } else {
            grp.order = Math.min(grp.order, st.order);
            if (st.groupTitle) grp.title = grpTitle;
          }
          grp.sections.push({
            id: `${app.id}:${st.id}`,
            appId: app.id,
            appName: appDisplayName,
            title: secTitle,
            width: st.width,
            order: st.order,
            ...(st.entry ? { entry: st.entry } : {}),
            ...(st.action ? { action: `${app.id}.${st.action}` } : {}),
          });
        }

        for (const ext of app.manifest.contributes?.extensions ?? []) {
          const list = extensionSections.get(ext.point) ?? [];
          const matchingSidebar = ext.entry
            ? (app.manifest.contributes?.sidebar ?? []).find((sb) => sb.entry === ext.entry)
            : undefined;
          list.push({
            id: `${app.id}:${ext.id}`,
            appId: app.id,
            appName: appDisplayName,
            title: resolveLocalizedText(ext.title, lang, appDisplayName, appDefLoc),
            width: ext.width,
            order: ext.order,
            ...(ext.entry ? { entry: ext.entry } : {}),
            ...(matchingSidebar ? { fullscreenRoute: `app:${app.id}:${matchingSidebar.id}` } : {}),
            ...(ext.action ? { action: `${app.id}.${ext.action}` } : {}),
          });
          extensionSections.set(ext.point, list);
        }
      }

      const sortedSidebar = [...sidebarGroups.values()]
        .map((g) => ({
          ...g,
          items: g.items.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title)),
        }))
        .filter((g) => g.items.length > 0)
        .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

      const sortedSettings = [...settingsGroups.values()]
        .map((g) => ({
          ...g,
          sections: g.sections.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
        }))
        .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));

      const extensionsObj: Record<string, unknown[]> = {};
      for (const [pt, items] of extensionSections.entries()) {
        extensionsObj[pt] = items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      }

      return {
        language: lang,
        sidebarGroups: sortedSidebar,
        settingsGroups: sortedSettings,
        extensions: extensionsObj,
      };
    },

    async evaluateBlockExtensions(point: string, payload: JsonValue): Promise<Array<{
      contributorId: string;
      appId: string;
      blocks: JsonValue;
    }>> {
      return evaluateBlockExtensionsInternal(point, payload);
    },

    async create(rawInput: unknown, actor = 'mcp') {
      const parsed = appCreateInput.parse(rawInput);
      const hasFiles = Boolean(parsed.files && Object.keys(parsed.files).length > 0);

      if (!hasFiles) {
        const id = parsed.id!;
        const name = parsed.name!.trim();
        const description = (parsed.description ?? '').trim();
        const version = parsed.version ?? '1.0.0';
        if (parsed.mode === 'preview') {
          return { ok: true, mode: 'preview', appId: id, diagnostics: [] };
        }
        const existing = await loadRawApp(id);
        if (existing) {
          throw new AppError('APP_EXISTS', `应用 "${id}" 已存在。`);
        }
        const saved = await db.transaction(async (tx) => {
          const { rows } = await tx.query(
            `INSERT INTO public.platform_apps (id, name, description, version, origin, protected, auto_installed, revision, files)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 1, '{}'::jsonb)
             RETURNING *`,
            [id, name, description, version, parsed.origin, parsed.protected, parsed.autoInstalled],
          );
          await audit.log(
            {
              actor,
              action: 'app.create',
              targetKind: 'app',
              targetId: id,
              summary: `Created application "${name}" (${id}@${version})`,
            },
            tx,
          );
          return rowToRawApp(rows[0]);
        });
        return {
          ok: true,
          mode: 'save',
          appId: saved.id,
          id: saved.id,
          name: saved.name,
          version: saved.version,
          origin: saved.origin,
          protected: saved.protected,
          revision: saved.revision,
          files: [],
          diagnostics: [],
        };
      }

      const appFiles = parsed.files!;
      const { manifest, diagnostics, edges } = await validateCandidate(appFiles);
      const errors = diagnostics.filter((d) => d.severity === 'error');
      if (errors.length) {
        throw new AppError(
          'APP_CHECK_FAILED',
          errors.map((d) => `${d.file}: ${d.message}`).join('\n'),
          { diagnostics },
        );
      }
      if (parsed.mode === 'preview') {
        return { ok: true, mode: 'preview', appId: manifest.id, diagnostics };
      }
      if (manifest.systemDriver && !(parsed.origin === 'builtin' && parsed.protected)) {
        throw new AppError(
          'SYSTEM_DRIVER_FORBIDDEN',
          'systemDriver: true is reserved for built-in protected platform drivers.',
        );
      }
      const existing = await loadRawApp(manifest.id);
      if (existing) {
        throw new AppError('APP_EXISTS', `App "${manifest.id}" already exists.`);
      }
      const defaultName = resolveDefaultText(manifest.name, manifest.defaultLocale, manifest.id);
      const defaultDesc = resolveDefaultText(manifest.description, manifest.defaultLocale, '');

      const saved = await db.transaction(async (tx) => {
        for (const tbl of manifest.tables ?? []) {
          await dbService.syncDeclarativeTable(tbl, tx);
        }
        const { rows } = await tx.query(
          `INSERT INTO public.platform_apps (id, name, description, version, origin, protected, auto_installed, revision, files)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb)
           RETURNING *`,
          [
            manifest.id,
            defaultName,
            defaultDesc,
            manifest.version,
            parsed.origin,
            parsed.protected,
            parsed.autoInstalled,
            JSON.stringify(appFiles),
          ],
        );
        await graph.replaceOutgoingEdges(tx, 'app', manifest.id, edges, { onlyOrigin: 'computed' });
        await audit.log(
          {
            actor,
            action: 'app.create',
            targetKind: 'app',
            targetId: manifest.id,
            summary: `Created application "${defaultName}" (${manifest.id}@${manifest.version})`,
          },
          tx,
        );
        return rawToStoredApp(rowToRawApp(rows[0]));
      });

      await syncTriggers();
      eventBus.publish(
        'platform.app_changed',
        { appId: saved.id, action: 'create', revision: saved.revision, version: saved.version },
        { app: 'platform' },
      );
      return {
        ok: true,
        mode: 'save',
        appId: saved.id,
        id: saved.id,
        name: saved.name,
        version: saved.version,
        origin: saved.origin,
        protected: saved.protected,
        revision: saved.revision,
        files: Object.keys(saved.files).sort(),
        diagnostics,
      };
    },

    async listFiles(rawInput: unknown) {
      const { appId } = appFilesListInput.parse(rawInput);
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      return {
        appId: raw.id,
        name: raw.name,
        version: raw.version,
        origin: raw.origin,
        protected: raw.protected,
        revision: raw.revision,
        files: Object.entries(raw.files)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, content]) => ({
            path,
            bytes: Buffer.byteLength(content, 'utf8'),
            lines: content.split('\n').length,
          })),
      };
    },

    async readFile(rawInput: unknown) {
      const { appId, path, startLine, maxLines } = appFileReadInput.parse(rawInput);
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      const content = raw.files[path];
      if (typeof content !== 'string') {
        throw new AppError('APP_FILE_NOT_FOUND', `文件不存在: ${path}`);
      }
      const allLines = content.split('\n');
      const startIdx = Math.min(startLine - 1, allLines.length);
      const slice = allLines.slice(startIdx, startIdx + maxLines);
      const endLine = startIdx + slice.length;
      return {
        appId: raw.id,
        path,
        revision: raw.revision,
        startLine: startIdx + 1,
        endLine,
        totalLines: allLines.length,
        hasMore: endLine < allLines.length,
        content: slice.join('\n'),
      };
    },

    async writeFile(rawInput: unknown) {
      const parsed = appFileWriteInput.parse(rawInput);
      const { appId, expectedRevision, mode } = parsed;
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      if (raw.revision !== expectedRevision) {
        throw new AppError(
          'APP_REVISION_CONFLICT',
          `应用已变更（期望 ${expectedRevision}，当前 ${raw.revision}），请重新读取。`,
        );
      }
      const patchFiles: Record<string, string> = parsed.files
        ? parsed.files
        : { [parsed.path!]: parsed.content! };
      const nextFiles = { ...raw.files, ...patchFiles };
      const { manifest, diagnostics, edges } = await validateCandidate(nextFiles);
      if (manifest.id !== raw.id) {
        throw new AppError('MANIFEST_INVALID', 'manifest.json 中的 id 不能修改。');
      }
      const errors = diagnostics.filter((d) => d.severity === 'error');
      if (errors.length) {
        throw new AppError(
          'APP_CHECK_FAILED',
          errors.map((d) => `${d.file}: ${d.message}`).join('\n'),
          { diagnostics },
        );
      }
      const prevManifest =
        typeof raw.files['manifest.json'] === 'string'
          ? (() => {
              try {
                return parseManifest(raw.files);
              } catch {
                return null;
              }
            })()
          : null;
      if (manifest.systemDriver && !prevManifest?.systemDriver) {
        throw new AppError(
          'SYSTEM_DRIVER_FORBIDDEN',
          'systemDriver: true is reserved for verified system driver packages and cannot be enabled on local applications.',
        );
      }
      if (mode === 'preview') {
        return {
          ok: true,
          mode: 'preview',
          appId: raw.id,
          updatedPaths: Object.keys(patchFiles).sort(),
          diagnostics,
        };
      }

      const defaultName = resolveDefaultText(manifest.name, manifest.defaultLocale, raw.name);
      const defaultDesc = resolveDefaultText(manifest.description, manifest.defaultLocale, '');
      const saved = await db.transaction(async (tx) => {
        for (const tbl of manifest.tables ?? []) {
          await dbService.syncDeclarativeTable(tbl, tx);
        }
        const { rows } = await tx.query(
          `UPDATE public.platform_apps
           SET name = $2, description = $3, version = $4, files = $5::jsonb, revision = revision + 1, updated_at = clock_timestamp()
           WHERE id = $1 AND revision = $6
           RETURNING *`,
          [raw.id, defaultName, defaultDesc, manifest.version, JSON.stringify(nextFiles), expectedRevision],
        );
        if (!rows[0]) {
          throw new AppError('APP_REVISION_CONFLICT', '应用并发修改冲突，请重试。');
        }
        await graph.replaceOutgoingEdges(tx, 'app', raw.id, edges, { onlyOrigin: 'computed' });
        await audit.log(
          {
            actor: 'mcp',
            action: 'app.write',
            targetKind: 'app',
            targetId: raw.id,
            summary: `Updated ${Object.keys(patchFiles).join(', ')} on ${raw.id} (rev ${expectedRevision + 1})`,
          },
          tx,
        );
        return rawToStoredApp(rowToRawApp(rows[0]));
      });

      await syncTriggers();
      eventBus.publish(
        'platform.app_changed',
        { appId: saved.id, action: 'write', paths: Object.keys(patchFiles), revision: saved.revision },
        { app: 'platform' },
      );
      return {
        ok: true,
        mode: 'save',
        appId: saved.id,
        version: saved.version,
        updatedPaths: Object.keys(patchFiles).sort(),
        revision: saved.revision,
        diagnostics,
      };
    },

    async deleteFile(rawInput: unknown) {
      const { appId, path, expectedRevision } = appFileDeleteInput.parse(rawInput);
      if (path === 'manifest.json') {
        throw new AppError(
          'CONFIRM_PREVIEW_REQUIRED',
          '卸载整个应用必须使用两步确认流程：请先调用 app_uninstall_preview 获取影响清单与 confirmToken，经用户确认后再调用 app_uninstall。',
        );
      }
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      if (raw.revision !== expectedRevision) {
        throw new AppError('APP_REVISION_CONFLICT', '应用已变更，请重新读取。');
      }
      if (!(path in raw.files)) {
        throw new AppError('APP_FILE_NOT_FOUND', `文件不存在: ${path}`);
      }
      const nextFiles = { ...raw.files };
      delete nextFiles[path];
      const { diagnostics, edges } = await validateCandidate(nextFiles);
      const errors = diagnostics.filter((d) => d.severity === 'error');
      if (errors.length) {
        throw new AppError(
          'APP_CHECK_FAILED',
          errors.map((d) => `${d.file}: ${d.message}`).join('\n'),
        );
      }
      const newRevision = await db.transaction(async (tx) => {
        const { rows } = await tx.query(
          `UPDATE public.platform_apps
           SET files = $2::jsonb, revision = revision + 1, updated_at = clock_timestamp()
           WHERE id = $1 AND revision = $3
           RETURNING revision`,
          [raw.id, JSON.stringify(nextFiles), expectedRevision],
        );
        if (!rows[0]) throw new AppError('APP_REVISION_CONFLICT', '应用已变更。');
        await graph.replaceOutgoingEdges(tx, 'app', raw.id, edges, { onlyOrigin: 'computed' });
        await audit.log(
          {
            actor: 'mcp',
            action: 'app.delete_file',
            targetKind: 'app',
            targetId: raw.id,
            summary: `Deleted file ${path} from ${raw.id}`,
          },
          tx,
        );
        return Number(rows[0].revision);
      });
      await syncTriggers();
      return {
        deleted: true,
        appId: raw.id,
        path,
        revision: newRevision,
      };
    },

    async check(rawInput: unknown) {
      const { appId } = appCheckInput.parse(rawInput);
      const raw = await loadRawApp(appId);
      if (!raw) throw new AppError('APP_NOT_FOUND', `应用不存在: ${appId}`);
      if (typeof raw.files['manifest.json'] !== 'string') {
        return {
          ok: true,
          appId: raw.id,
          revision: raw.revision,
          dependencies: [],
          diagnostics: [],
        };
      }
      try {
        const { diagnostics, edges } = await validateCandidate(raw.files);
        const errors = diagnostics.filter((d) => d.severity === 'error');
        return {
          ok: errors.length === 0,
          appId: raw.id,
          revision: raw.revision,
          dependencies: edges,
          diagnostics,
        };
      } catch (err) {
        return {
          ok: false,
          appId: raw.id,
          revision: raw.revision,
          dependencies: [],
          diagnostics: [
            {
              severity: 'error' as const,
              file: 'manifest.json',
              message: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    },

    async attachRecord(
      appId: string,
      recordId: string,
      origin: 'package' | 'local' = 'local',
      actor = 'mcp',
    ) {
      await this.get(appId);
      if (!(await records.exists(recordId))) {
        throw new AppError('RECORD_NOT_FOUND', `配置记录不存在: ${recordId}`);
      }
      await db.transaction(async (tx) => {
        await graph.upsertEdge(tx, 'app', appId, {
          toKind: 'record',
          toId: recordId,
          via: 'contains',
          origin,
        });
        if (appId !== 'workspace') {
          await graph.removeEdge(tx, 'app', 'workspace', 'record', recordId);
        }
        await audit.log(
          {
            actor,
            action: 'app.attach_record',
            targetKind: 'app',
            targetId: appId,
            summary: `Attached record ${recordId} to app ${appId}`,
          },
          tx,
        );
      });
      return { ok: true, appId, recordId };
    },

    async detachRecord(appId: string, recordId: string, actor = 'mcp') {
      if (appId === 'workspace') {
        throw new AppError('WORKSPACE_DETACH_INVALID', '配置已在「自定义应用」中，若需彻底移除请执行配置删除。');
      }
      await this.get(appId);
      await db.transaction(async (tx) => {
        await graph.removeEdge(tx, 'app', appId, 'record', recordId);
        const remaining = await tx.query(
          `SELECT 1 FROM public.platform_edges
           WHERE from_kind = 'app' AND to_kind = 'record' AND to_id = $1 LIMIT 1`,
          [recordId],
        );
        if (!remaining.rows[0]) {
          await graph.upsertEdge(tx, 'app', 'workspace', {
            toKind: 'record',
            toId: recordId,
            via: 'contains',
            origin: 'local',
          });
        }
        await audit.log(
          {
            actor,
            action: 'app.detach_record',
            targetKind: 'app',
            targetId: appId,
            summary: `Detached record ${recordId} from app ${appId}`,
          },
          tx,
        );
      });
      return { ok: true, appId, recordId };
    },

    async previewUninstall(appId: string) {
      const locale = await getLanguage();
      const catalogCtx = await loadPlatformCatalogContext(db, locale);
      const analysis = await computeUninstallAnalysis(appId);
      const localizedName = catalogCtx.appNameById.get(appId) ?? analysis.app.name;
      const localizedDesc = catalogCtx.appDescById.get(appId) ?? analysis.app.description;
      const stateFingerprint = {
        appId,
        canUninstall: analysis.canUninstall,
        revision: analysis.app.revision,
        tables: analysis.tablesToDrop.map((t) => t.table),
        records: analysis.recordChoices.map((r) => `${r.recordId}:${r.selectable}`),
      };
      const confirmToken = analysis.canUninstall
        ? confirmTokens.issue(`app:${appId}`, stateFingerprint)
        : null;

      const UNINSTALL_LOCALES: Record<string, Record<string, string>> = {
        en: {
          protected: '"{name}" is a protected core system component and cannot be uninstalled.',
          blocked: 'Cannot uninstall "{name}" because {n} external resource(s) currently depend on it.',
          withTables: 'Uninstalling "{name}" will permanently drop {tables} owned data table(s). Confirm which attached configurations to remove below.',
          clean: 'Confirm removing "{name}" and choose which packaged configurations to clean up. Encrypted API keys and account sessions stored in Vault are preserved.',
        },
        'zh-CN': {
          protected: '「{name}」属于平台核心系统底座，受保护不可卸载。',
          blocked: '无法卸载「{name}」：当前仍有 {n} 处外部资源依赖此应用。',
          withTables: '卸载「{name}」将永久清理其自有的 {tables} 张数据表，请确认下方需一并移除的关联组件。',
          clean: '确认卸载「{name}」，并勾选需一并移除的随包组件。保存在凭据保险箱中的 API 密钥与账号登录态不会被删除。',
        },
      };
      const ut = createTranslator(UNINSTALL_LOCALES, locale, 'en');
      const warningMessage = analysis.app.protected
        ? ut('protected', { name: localizedName })
        : !analysis.canUninstall
          ? ut('blocked', { name: localizedName, n: String(analysis.blockers.length) })
          : analysis.tablesToDrop.length > 0
            ? ut('withTables', { name: localizedName, tables: String(analysis.tablesToDrop.length) })
            : ut('clean', { name: localizedName });

      return {
        ...analysis,
        app: {
          ...analysis.app,
          name: localizedName,
          description: localizedDesc,
        },
        recordChoices: analysis.recordChoices.map((rc) => ({
          ...rc,
          typeLabel: catalogCtx.getRecordTypeLabel(rc.hostApp, rc.recordType),
        })),
        warningMessage,
        confirmToken,
      };
    },

    async uninstall(
      appId: string,
      options: {
        confirmToken: string;
        deleteRecordIds?: string[];
        actor?: string;
      },
    ) {
      const analysis = await computeUninstallAnalysis(appId);
      if (analysis.app.protected) {
        throw new AppError('APP_PROTECTED', `受保护的内置应用 "${analysis.app.name}" 不可卸载。`);
      }
      if (!analysis.canUninstall) {
        throw new AppError(
          'DEPENDENCY_IN_USE',
          `无法卸载应用 "${analysis.app.name}"：仍被外部资源依赖。`,
          { blockers: analysis.blockers },
        );
      }
      confirmTokens.consume(options.confirmToken, `app:${appId}`, {
        appId,
        canUninstall: analysis.canUninstall,
        revision: analysis.app.revision,
        tables: analysis.tablesToDrop.map((t) => t.table),
        records: analysis.recordChoices.map((r) => `${r.recordId}:${r.selectable}`),
      });

      const requestedSet =
        options.deleteRecordIds !== undefined
          ? new Set(options.deleteRecordIds)
          : new Set(analysis.recordChoices.filter((r) => r.defaultChecked).map((r) => r.recordId));

      for (const reqRecId of requestedSet) {
        const choice = analysis.recordChoices.find((c) => c.recordId === reqRecId);
        if (choice && !choice.selectable && !choice.forcedDeleteWithHostApp) {
          throw new AppError(
            'RECORD_STILL_REFERENCED',
            `配置 "${reqRecId}" 仍被其他应用或配置引用 (${choice.lockedBy.join(', ')})，不可勾选删除。`,
          );
        }
      }

      // First detach app -> record edges so selectable records lose this app's incoming edge
      await db.transaction(async (tx) => {
        await tx.query(
          `DELETE FROM public.platform_edges WHERE from_kind = 'app' AND from_id = $1 AND to_kind = 'record'`,
          [appId],
        );
      });

      // Delete selected external records in reverse topological order
      const deletedRecords: string[] = [];
      const toDeleteSelectable = analysis.recordChoices
        .filter((r) => r.selectable && requestedSet.has(r.recordId))
        .map((r) => r.recordId);

      let progress = true;
      const pending = new Set(toDeleteSelectable);
      while (pending.size > 0 && progress) {
        progress = false;
        for (const recId of [...pending]) {
          const blockers = await graph.findExternalBlockers(new Set([`record:${recId}`]), {
            ignoreAppIds: new Set(['workspace', appId]),
          });
          if (blockers.length === 0) {
            await records.delete(recId, { forceInternal: true, actor: options.actor ?? 'mcp' });
            deletedRecords.push(recId);
            pending.delete(recId);
            progress = true;
          }
        }
      }

      // Re-home surviving orphan records to `workspace`
      const retainedRecords: string[] = [];
      for (const choice of analysis.recordChoices) {
        if (choice.forcedDeleteWithHostApp || deletedRecords.includes(choice.recordId)) continue;
        const stillHasApp = await db.query(
          `SELECT 1 FROM public.platform_edges
           WHERE from_kind = 'app' AND to_kind = 'record' AND to_id = $1 LIMIT 1`,
          [choice.recordId],
        );
        if (!stillHasApp.rows[0]) {
          await db.transaction(async (tx) => {
            await graph.upsertEdge(tx, 'app', 'workspace', {
              toKind: 'record',
              toId: choice.recordId,
              via: 'contains',
              origin: 'local',
            });
          });
          retainedRecords.push(choice.recordId);
        }
      }

      const hostedRecords = await records.list({ hostApp: appId, limit: 500 });
      await db.transaction(async (tx) => {
        for (const rec of hostedRecords) {
          await graph.removeNodeEdges(tx, 'record', rec.id);
        }
        for (const tbl of analysis.tablesToDrop) {
          await dbService.dropOwnedTable(tbl.table, tx);
          await graph.removeNodeEdges(tx, 'table', tbl.table);
        }
        await graph.removeNodeEdges(tx, 'app', appId);
        await tx.query(`DELETE FROM public.platform_apps WHERE id = $1`, [appId]);
        await audit.log(
          {
            actor: options.actor ?? 'mcp',
            action: 'app.uninstall',
            targetKind: 'app',
            targetId: appId,
            summary: `Uninstalled application "${analysis.app.name}" (${appId})`,
            detail: {
              droppedTables: analysis.tablesToDrop.map((t) => t.table),
              deletedRecords,
              retainedRecords,
            },
          },
          tx,
        );
      });

      await files.purgeApp(appId);
      await syncTriggers();
      eventBus.publish(
        'platform.app_changed',
        { appId, action: 'uninstall', droppedTables: analysis.tablesToDrop.map((t) => t.table) },
        { app: 'platform' },
      );

      return {
        uninstalled: true,
        appId,
        droppedTables: analysis.tablesToDrop.map((t) => t.table),
        deletedRecords,
        retainedRecords,
        autoremoveCandidates: analysis.autoremoveCandidates,
      };
    },

    async handleWebhook(appId: string, hookId: string, payload: JsonValue) {
      const app = await loadApp(appId);
      if (!app) {
        throw new AppError('APP_NOT_FOUND', '应用不存在。');
      }
      const hook = app.manifest.triggers?.webhooks?.find((w) => w.id === hookId);
      if (!hook) {
        throw new AppError('WEBHOOK_NOT_FOUND', `应用 ${appId} 未声明 Webhook: ${hookId}`);
      }
      const startedAt = Date.now();
      try {
        const res = await runtime.runTriggerEntry(app, {
          entry: hook.entry,
          input: {
            trigger: 'webhook',
            hookId,
            request: payload,
          },
        });
        telemetry.record({
          appId,
          kind: 'webhook',
          target: hookId,
          status: 'ok',
          durationMs: res.durationMs,
          logs: res.logs,
          output: res.output,
        });
        return res;
      } catch (err) {
        telemetry.record({
          appId,
          kind: 'webhook',
          target: hookId,
          status: 'error',
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  };
}

export type AppService = ReturnType<typeof createAppService>;
