import {
  compile,
  execute,
  moduleImports,
  CapabilityError,
  type Capability,
  type ExecuteOptions,
  type JsonValue,
} from '@omniweaver/runtime';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';
import {
  MODULE_SDK_NAME,
  libraryEntryCheck,
  moduleSdkDeclarations,
  runnableEntryCheck,
  type ModuleManifest,
} from './contracts.ts';
import type { DbService } from '../db/service.ts';
import type { EventBus } from '../events/bus.ts';

export type StoredModule = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  revision: number;
  files: Record<string, string>;
  updatedAt: string;
  manifest: ModuleManifest;
};

export type SecretLookup = (key: string) => Promise<string | undefined>;

export type ModuleRuntimeDeps = {
  loadModule: (id: string) => Promise<StoredModule | undefined>;
  dbService: DbService;
  eventBus: EventBus;
  http?: HttpRequester;
  getSecret?: SecretLookup;
  executeCode?: typeof execute;
};

const MODULE_IMPORT_PREFIX = '@omniweaver/modules/';

const contextFactory = `(input, call) => ({
  moduleId: input.moduleId,
  input: input.payload,
  log: (message) => { void call('log', [String(message)]); },
  http: {
    request: (options) => call('http_request', [options]),
  },
  db: {
    query: (sql, params, limit) => call('db_query', [sql, params ?? [], limit ?? 100]),
    exec: (sql, params) => call('db_exec', [sql, params ?? []]),
  },
  events: {
    publish: (topic, payload) => call('events_publish', [topic, payload]),
    recent: (topicPrefix, limit) => call('events_recent', [topicPrefix ?? '', limit ?? 20]),
  },
})`;

export function createModuleRuntime(deps: ModuleRuntimeDeps) {
  const runSandbox = deps.executeCode ?? execute;

  async function resolveImports(
    source: string,
    ownerId: string,
    visited = new Set<string>(),
  ): Promise<Record<string, string>> {
    const resolved: Record<string, string> = {};
    const specifiers = await moduleImports(source);
    for (const spec of specifiers) {
      if (!spec.startsWith(MODULE_IMPORT_PREFIX)) continue;
      if (visited.has(spec)) continue;
      visited.add(spec);
      const rest = spec.slice(MODULE_IMPORT_PREFIX.length);
      const slash = rest.indexOf('/');
      const targetId = slash === -1 ? rest : rest.slice(0, slash);
      const filePath = slash === -1 ? undefined : rest.slice(slash + 1);
      if (targetId === ownerId && !filePath) continue;
      const target = await deps.loadModule(targetId);
      if (!target) {
        throw new Error(`引用的模块不存在: ${spec}`);
      }
      const resolvedPath = filePath ?? target.manifest.entry ?? 'index.ts';
      const code = target.files[resolvedPath];
      if (typeof code !== 'string') {
        throw new Error(`模块 ${targetId} 中不存在文件 ${resolvedPath}`);
      }
      resolved[spec] = code;
      const nested = await resolveImports(code, targetId, visited);
      Object.assign(resolved, nested);
    }
    return resolved;
  }

  async function compileModuleFile(
    mod: StoredModule,
    filePath: string,
    asLibrary: boolean,
    signal?: AbortSignal,
  ) {
    const source = mod.files[filePath];
    if (typeof source !== 'string') {
      throw new Error(`模块 ${mod.id} 缺少代码文件 ${filePath}`);
    }
    const modules = await resolveImports(source, mod.id);
    // Also expose intra-module TS files if imported via @omniweaver/modules/<self>/<file>
    for (const [path, content] of Object.entries(mod.files)) {
      if (path !== filePath && path.endsWith('.ts')) {
        modules[`${MODULE_IMPORT_PREFIX}${mod.id}/${path}`] = content;
      }
    }
    return compile(
      source,
      {
        moduleName: MODULE_SDK_NAME,
        declarations: moduleSdkDeclarations,
        entryCheck: asLibrary ? libraryEntryCheck : runnableEntryCheck,
      },
      { modules, signal },
    );
  }

  function checkDbAccess(manifest: ModuleManifest, needed: 'read' | 'write') {
    const level = manifest.permissions?.db ?? 'none';
    if (level === 'none') {
      throw new CapabilityError('模块未声明 db 访问权限。');
    }
    if (needed === 'write' && level !== 'write') {
      throw new CapabilityError('模块仅有 db 只读权限，无法执行写入。');
    }
  }

  async function runModule(
    mod: StoredModule,
    options: {
      entry?: string;
      input?: JsonValue;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ) {
    const entry = options.entry ?? mod.manifest.entry ?? 'index.ts';
    const prepared = await compileModuleFile(mod, entry, false, options.signal);
    const logs: string[] = [];
    const startedAt = Date.now();

    const capabilities: Record<string, Capability> = {
      log: async ([message]) => {
        if (logs.length < 200) logs.push(String(message ?? '').slice(0, 2000));
        return null;
      },
      http_request: async ([raw], signal) => {
        if (!mod.manifest.permissions?.http) {
          throw new CapabilityError('模块未声明 http 权限。');
        }
        if (!deps.http) {
          throw new CapabilityError('HTTP 能力未配置。');
        }
        const req = (raw ?? {}) as {
          url?: string;
          method?: string;
          headers?: Record<string, string>;
          body?: string;
          timeoutMs?: number;
          secretHeader?: { secret: string; header: string; prefix?: string };
        };
        if (typeof req.url !== 'string' || !/^https?:\/\//i.test(req.url)) {
          throw new CapabilityError('仅支持 http/https URL。');
        }
        const headers: Record<string, string> = { ...(req.headers ?? {}) };
        if (req.secretHeader) {
          const allowed = mod.manifest.permissions.secrets ?? [];
          if (!allowed.includes(req.secretHeader.secret)) {
            throw new CapabilityError(`模块未声明凭据 ${req.secretHeader.secret} 的使用权限。`);
          }
          const secretValue = await deps.getSecret?.(req.secretHeader.secret);
          if (!secretValue) {
            throw new CapabilityError(`凭据 ${req.secretHeader.secret} 不存在。`);
          }
          headers[req.secretHeader.header] =
            (req.secretHeader.prefix ?? '') + secretValue;
        }
        try {
          const res = await deps.http(
            req.url,
            {
              method: (req.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD',
              headers,
              ...(req.body !== undefined ? { body: req.body } : {}),
              ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
            },
            signal,
          );
          return {
            status: res.status,
            url: res.url,
            headers: res.headers,
            text: res.body.toString('utf8'),
          };
        } catch (error) {
          console.error('[module:http_request]', error);
          throw new CapabilityError(
            error instanceof Error ? error.message : 'HTTP request failed',
          );
        }
      },
      db_query: async ([sql, params, limit]) => {
        checkDbAccess(mod.manifest, 'read');
        try {
          return (await deps.dbService.query({
            sql: String(sql ?? ''),
            params: Array.isArray(params) ? params : [],
            limit: typeof limit === 'number' ? limit : 100,
          })) as unknown as JsonValue;
        } catch (error) {
          throw new CapabilityError(error instanceof Error ? error.message : 'DB query failed');
        }
      },
      db_exec: async ([sql, params]) => {
        checkDbAccess(mod.manifest, 'write');
        try {
          return (await deps.dbService.exec({
            sql: String(sql ?? ''),
            params: Array.isArray(params) ? params : [],
          })) as unknown as JsonValue;
        } catch (error) {
          throw new CapabilityError(error instanceof Error ? error.message : 'DB exec failed');
        }
      },
      events_publish: async ([topic, payload]) => {
        if (!mod.manifest.permissions?.events) {
          throw new CapabilityError('模块未声明 events 权限。');
        }
        const ev = deps.eventBus.publish(String(topic ?? ''), payload ?? null, mod.id);
        return { id: ev.id, topic: ev.topic, timestamp: ev.timestamp };
      },
      events_recent: async ([prefix, limit]) => {
        if (!mod.manifest.permissions?.events) {
          throw new CapabilityError('模块未声明 events 权限。');
        }
        const items = deps.eventBus.recent(
          prefix ? String(prefix) : undefined,
          typeof limit === 'number' ? limit : 20,
        );
        return items.map((e) => ({
          id: e.id,
          topic: e.topic,
          payload: e.payload,
          timestamp: e.timestamp,
        }));
      },
    };

    const execOpts: ExecuteOptions = {
      prepared,
      input: { moduleId: mod.id, payload: options.input ?? null },
      contextFactory,
      capabilities,
      limits: { timeoutMs: options.timeoutMs ?? 30_000 },
      signal: options.signal,
    };
    const output = await runSandbox(execOpts);
    return {
      ok: true as const,
      moduleId: mod.id,
      entry,
      output,
      logs,
      durationMs: Date.now() - startedAt,
    };
  }

  return {
    compileModuleFile,
    runModule,
  };
}

export type ModuleRuntime = ReturnType<typeof createModuleRuntime>;
