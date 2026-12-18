import { createHash } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import ts from 'typescript';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import {
  MODULE_SDK_NAME,
  isSecretAllowed,
  moduleSdkDeclarations,
  type ActionDescriptor,
  type JsonValue,
  type ModuleAction,
  type ModuleManifest,
  type SkillDescriptor,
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

export type SecretApi = {
  getPlaintext(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<{ key: string; updatedAt: string }>;
  delete(key: string): Promise<{ deleted: boolean }>;
};

export type ModuleRuntimeDeps = {
  loadModule: (id: string) => Promise<StoredModule | undefined>;
  dbService: DbService;
  eventBus: EventBus;
  vault?: SecretApi;
  getProxyUrl?: () => Promise<string | null>;
  callAction?: (actionId: string, input: JsonValue, depth: number) => Promise<JsonValue>;
  listActions?: (filter?: { moduleId?: string; publicOnly?: boolean; query?: string }) => Promise<ActionDescriptor[]>;
  listSkills?: (filter?: { moduleId?: string; query?: string }) => Promise<SkillDescriptor[]>;
  readSkill?: (moduleId: string, skillId: string) => Promise<{ uri: string; title: string; content: string }>;
};

export class ModuleRuntimeError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

const MODULE_IMPORT_PREFIX = '@omniweaver/modules/';
const CACHE_DIR = join(process.cwd(), 'node_modules', '.cache', 'omniweaver-modules');
const MAX_ACTION_DEPTH = 16;

type CompiledCacheEntry = {
  hash: string;
  filePath: string;
  exports: Record<string, unknown>;
};

const ajv = new (Ajv as unknown as new (opts: Record<string, unknown>) => {
  compile: (schema: Record<string, unknown>) => ((data: unknown) => boolean) & { errors?: Array<{ instancePath?: string; message?: string }> };
})({ allErrors: true, useDefaults: true, strict: false });
(addFormats as unknown as (instance: unknown) => void)(ajv);

function extractModuleSpecifiers(source: string): string[] {
  const sf = ts.createSourceFile('entry.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found = new Set<string>();
  function visit(node: ts.Node) {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      spec = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      spec = node.arguments[0];
    }
    if (spec && ts.isStringLiteral(spec)) {
      found.add(spec.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return [...found];
}

export function createModuleRuntime(deps: ModuleRuntimeDeps) {
  const compiledCache = new Map<string, CompiledCacheEntry>();
  let cacheDirReady: Promise<void> | undefined;

  async function ensureCacheDir() {
    if (!cacheDirReady) {
      cacheDirReady = mkdir(CACHE_DIR, { recursive: true }).then(() => undefined);
    }
    return cacheDirReady;
  }

  async function resolveVirtualModules(
    mod: StoredModule,
    entryFile: string,
  ): Promise<Map<string, string>> {
    const resolved = new Map<string, string>();
    const visited = new Set<string>();

    // Expose intra-module TS files for both relative imports and @omniweaver/modules/<self>/<file>
    for (const [p, content] of Object.entries(mod.files)) {
      if (p.endsWith('.ts')) {
        resolved.set(`${MODULE_IMPORT_PREFIX}${mod.id}/${p}`, content);
      }
    }

    async function walk(source: string, ownerId: string) {
      for (const spec of extractModuleSpecifiers(source)) {
        if (!spec.startsWith(MODULE_IMPORT_PREFIX)) continue;
        if (visited.has(spec)) continue;
        visited.add(spec);
        const rest = spec.slice(MODULE_IMPORT_PREFIX.length);
        const slash = rest.indexOf('/');
        const targetId = slash === -1 ? rest : rest.slice(0, slash);
        const filePath = slash === -1 ? undefined : rest.slice(slash + 1);
        if (targetId === ownerId && !filePath) continue;
        const target = targetId === mod.id ? mod : await deps.loadModule(targetId);
        if (!target) {
          throw new ModuleRuntimeError('MODULE_IMPORT_NOT_FOUND', `引用的模块不存在: ${spec}`);
        }
        const targetPath = filePath ?? target.manifest.entry ?? 'index.ts';
        const code = target.files[targetPath];
        if (typeof code !== 'string') {
          throw new ModuleRuntimeError('MODULE_FILE_MISSING', `模块 ${targetId} 中不存在文件 ${targetPath}`);
        }
        resolved.set(spec, code);
        await walk(code, targetId);
      }
    }

    const entrySource = mod.files[entryFile];
    if (typeof entrySource !== 'string') {
      throw new ModuleRuntimeError('MODULE_FILE_MISSING', `模块 ${mod.id} 缺少代码文件 ${entryFile}`);
    }
    await walk(entrySource, mod.id);
    return resolved;
  }

  function computeHash(mod: StoredModule, entryFile: string, virtualModules: Map<string, string>): string {
    const h = createHash('sha256');
    h.update(mod.id);
    h.update('\0');
    h.update(entryFile);
    h.update('\0');
    for (const [p, c] of Object.entries(mod.files).sort(([a], [b]) => a.localeCompare(b))) {
      if (p.endsWith('.ts')) {
        h.update(`file:${p}\0${c}\0`);
      }
    }
    for (const [spec, code] of [...virtualModules.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      h.update(`dep:${spec}\0${code}\0`);
    }
    return h.digest('hex');
  }

  async function diagnoseModuleFile(mod: StoredModule, filePath: string): Promise<string[]> {
    const source = mod.files[filePath];
    if (typeof source !== 'string') {
      return [`模块 ${mod.id} 缺少代码文件 ${filePath}`];
    }
    const virtualModules = await resolveVirtualModules(mod, filePath);
    const virtualFiles = new Map<string, string>();
    const rootDir = join(process.cwd(), '__omniweaver_virtual__');
    const entryVirtualPath = `${rootDir}/${filePath}`;
    virtualFiles.set(entryVirtualPath, source);
    virtualFiles.set(`${rootDir}/node_modules/${MODULE_SDK_NAME}/index.d.ts`, moduleSdkDeclarations);
    for (const [p, c] of Object.entries(mod.files)) {
      if (p.endsWith('.ts')) {
        virtualFiles.set(`${rootDir}/${p}`, c);
      }
    }
    for (const [spec, code] of virtualModules.entries()) {
      const rest = spec.slice(MODULE_IMPORT_PREFIX.length);
      virtualFiles.set(`${rootDir}/node_modules/${MODULE_IMPORT_PREFIX}${rest}.ts`, code);
      if (!rest.includes('/')) {
        virtualFiles.set(`${rootDir}/node_modules/${MODULE_IMPORT_PREFIX}${rest}/index.ts`, code);
      }
    }

    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      esModuleInterop: true,
    };

    const defaultHost = ts.createCompilerHost(compilerOptions);
    const host: ts.CompilerHost = {
      ...defaultHost,
      fileExists: (f) => virtualFiles.has(f) || defaultHost.fileExists(f),
      readFile: (f) => virtualFiles.get(f) ?? defaultHost.readFile(f),
      getSourceFile: (fileName, languageVersion, onError, shouldCreate) => {
        const content = virtualFiles.get(fileName);
        if (content !== undefined) {
          return ts.createSourceFile(fileName, content, languageVersion, true);
        }
        return defaultHost.getSourceFile(fileName, languageVersion, onError, shouldCreate);
      },
      resolveModuleNameLiterals: (literals, containingFile, redirectedRef, opts) => {
        return literals.map((lit) => {
          const name = lit.text;
          if (name === MODULE_SDK_NAME) {
            return {
              resolvedModule: {
                resolvedFileName: `${rootDir}/node_modules/${MODULE_SDK_NAME}/index.d.ts`,
                extension: ts.Extension.Dts,
                isExternalLibraryImport: true,
              },
            };
          }
          if (name.startsWith(MODULE_IMPORT_PREFIX)) {
            const rest = name.slice(MODULE_IMPORT_PREFIX.length);
            const candidate = `${rootDir}/node_modules/${MODULE_IMPORT_PREFIX}${rest}.ts`;
            if (virtualFiles.has(candidate)) {
              return {
                resolvedModule: {
                  resolvedFileName: candidate,
                  extension: ts.Extension.Ts,
                  isExternalLibraryImport: false,
                },
              };
            }
          }
          if (name.startsWith('./') || name.startsWith('../')) {
            const clean = name.replace(/^\.\//, '');
            const candidates = [
              `${rootDir}/${clean}`,
              `${rootDir}/${clean}.ts`,
              `${rootDir}/${clean.replace(/\.js$/, '.ts')}`,
            ];
            for (const c of candidates) {
              if (virtualFiles.has(c)) {
                return {
                  resolvedModule: {
                    resolvedFileName: c,
                    extension: ts.Extension.Ts,
                    isExternalLibraryImport: false,
                  },
                };
              }
            }
          }
          return ts.resolveModuleName(name, containingFile, opts, host, undefined, redirectedRef);
        });
      },
    };

    const program = ts.createProgram([entryVirtualPath], compilerOptions, host);
    const allDiagnostics = [
      ...program.getSyntacticDiagnostics(program.getSourceFile(entryVirtualPath)),
      ...program.getSemanticDiagnostics(program.getSourceFile(entryVirtualPath)),
    ];
    return allDiagnostics.map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file && d.start !== undefined) {
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
        return `L${line + 1}:${character + 1} ${msg}`;
      }
      return msg;
    });
  }

  async function loadCompiledModule(
    mod: StoredModule,
    entryFile: string,
  ): Promise<Record<string, unknown>> {
    const virtualModules = await resolveVirtualModules(mod, entryFile);
    const hash = computeHash(mod, entryFile, virtualModules);
    const cacheKey = `${mod.id}:${entryFile}`;
    const existing = compiledCache.get(cacheKey);
    if (existing && existing.hash === hash) {
      return existing.exports;
    }

    const entrySource = mod.files[entryFile];
    if (typeof entrySource !== 'string') {
      throw new ModuleRuntimeError('MODULE_FILE_MISSING', `模块 ${mod.id} 缺少代码文件 ${entryFile}`);
    }

    const virtualPlugin: esbuild.Plugin = {
      name: 'omniweaver-virtual-modules',
      setup(build) {
        build.onResolve({ filter: /^@omniweaver\/sdk$/ }, () => ({
          path: MODULE_SDK_NAME,
          namespace: 'omni-sdk',
        }));
        build.onLoad({ filter: /.*/, namespace: 'omni-sdk' }, () => ({
          contents: 'export {};',
          loader: 'ts',
        }));
        build.onResolve({ filter: /^@omniweaver\/modules\// }, (args) => ({
          path: args.path,
          namespace: 'omni-mod',
        }));
        build.onLoad({ filter: /.*/, namespace: 'omni-mod' }, (args) => {
          const code = virtualModules.get(args.path);
          if (code === undefined) {
            return { errors: [{ text: `Unresolved module import: ${args.path}` }] };
          }
          return { contents: code, loader: 'ts', resolveDir: process.cwd() };
        });
        build.onResolve({ filter: /^\.\.?\// }, (args) => {
          if (args.namespace && args.namespace !== 'file' && args.namespace !== 'omni-local') return null;
          const clean = args.path.replace(/^\.\//, '');
          const candidate = mod.files[clean] !== undefined
            ? clean
            : mod.files[`${clean}.ts`] !== undefined
              ? `${clean}.ts`
              : undefined;
          if (!candidate) return null;
          return { path: candidate, namespace: 'omni-local' };
        });
        build.onLoad({ filter: /.*/, namespace: 'omni-local' }, (args) => ({
          contents: mod.files[args.path] ?? '',
          loader: 'ts',
          resolveDir: process.cwd(),
        }));
      },
    };

    const result = await esbuild.build({
      stdin: {
        contents: entrySource,
        loader: 'ts',
        sourcefile: `${mod.id}/${entryFile}`,
        resolveDir: process.cwd(),
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      write: false,
      packages: 'external',
      plugins: [virtualPlugin],
    });

    const js = result.outputFiles?.[0]?.text;
    if (!js) {
      throw new ModuleRuntimeError('MODULE_COMPILE_FAILED', `模块 ${mod.id} 编译产出为空。`);
    }

    await ensureCacheDir();
    const safeFile = entryFile.replace(/[^a-zA-Z0-9_-]/g, '_');
    const outPath = join(CACHE_DIR, `${mod.id}-${safeFile}-${hash.slice(0, 12)}.mjs`);
    await writeFile(outPath, js, 'utf8');
    const exportsObj = (await import(pathToFileURL(outPath).href)) as Record<string, unknown>;

    if (existing && existing.filePath !== outPath) {
      void unlink(existing.filePath).catch(() => {});
    }
    compiledCache.set(cacheKey, { hash, filePath: outPath, exports: exportsObj });
    return exportsObj;
  }

  function checkDbAccess(manifest: ModuleManifest, needed: 'read' | 'write') {
    const level = manifest.permissions?.db ?? 'none';
    if (level === 'none') {
      throw new ModuleRuntimeError('PERMISSION_DENIED', '模块未声明 db 访问权限。');
    }
    if (needed === 'write' && level !== 'write') {
      throw new ModuleRuntimeError('PERMISSION_DENIED', '模块仅有 db 只读权限，无法执行写入。');
    }
  }

  async function buildContext(
    mod: StoredModule,
    input: JsonValue,
    logs: string[],
    depth: number,
  ) {
    const proxyUrl = (await deps.getProxyUrl?.()) ?? null;
    return {
      moduleId: mod.id,
      input,
      proxyUrl,
      log(message: string) {
        if (logs.length < 200) logs.push(String(message ?? '').slice(0, 2000));
      },
      db: {
        async query(sql: string, params: JsonValue[] = [], limit = 100) {
          checkDbAccess(mod.manifest, 'read');
          return deps.dbService.query({ sql, params, limit });
        },
        async exec(sql: string, params: JsonValue[] = []) {
          checkDbAccess(mod.manifest, 'write');
          return deps.dbService.exec({ sql, params });
        },
      },
      events: {
        async publish(topic: string, payload: JsonValue) {
          if (!mod.manifest.permissions?.events) {
            throw new ModuleRuntimeError('PERMISSION_DENIED', '模块未声明 events 权限。');
          }
          const ev = deps.eventBus.publish(String(topic), payload ?? null, mod.id);
          return { id: ev.id, topic: ev.topic, timestamp: ev.timestamp };
        },
        async recent(topicPrefix?: string, limit = 20) {
          if (!mod.manifest.permissions?.events) {
            throw new ModuleRuntimeError('PERMISSION_DENIED', '模块未声明 events 权限。');
          }
          return deps.eventBus.recent(topicPrefix || undefined, limit).map((e) => ({
            id: e.id,
            topic: e.topic,
            payload: e.payload,
            timestamp: e.timestamp,
          }));
        },
      },
      secrets: {
        async get(key: string) {
          if (!isSecretAllowed(mod.manifest.permissions?.secrets, key)) {
            throw new ModuleRuntimeError('PERMISSION_DENIED', `模块未声明凭据 ${key} 的访问权限。`);
          }
          return (await deps.vault?.getPlaintext(key)) ?? null;
        },
        async set(key: string, value: string) {
          if (!isSecretAllowed(mod.manifest.permissions?.secrets, key)) {
            throw new ModuleRuntimeError('PERMISSION_DENIED', `模块未声明凭据 ${key} 的写入权限。`);
          }
          if (!deps.vault) {
            throw new ModuleRuntimeError('VAULT_UNAVAILABLE', '凭据保险箱未配置。');
          }
          return deps.vault.set(key, value);
        },
        async delete(key: string) {
          if (!isSecretAllowed(mod.manifest.permissions?.secrets, key)) {
            throw new ModuleRuntimeError('PERMISSION_DENIED', `模块未声明凭据 ${key} 的删除权限。`);
          }
          if (!deps.vault) {
            throw new ModuleRuntimeError('VAULT_UNAVAILABLE', '凭据保险箱未配置。');
          }
          return deps.vault.delete(key);
        },
      },
      actions: {
        async call<T = JsonValue>(actionId: string, actionInput: JsonValue = {}): Promise<T> {
          if (!deps.callAction) {
            throw new ModuleRuntimeError('ACTIONS_UNAVAILABLE', 'Actions 通道未配置。');
          }
          if (depth >= MAX_ACTION_DEPTH) {
            throw new ModuleRuntimeError('ACTION_RECURSION_LIMIT', `模块方法递归调用超过上限 (${MAX_ACTION_DEPTH})。`);
          }
          return (await deps.callAction(actionId, actionInput, depth + 1)) as T;
        },
        async list(filter?: { moduleId?: string; publicOnly?: boolean; query?: string }) {
          if (!deps.listActions) return [];
          return deps.listActions(filter);
        },
      },
      skills: {
        async list(filter?: { moduleId?: string; query?: string }) {
          if (!deps.listSkills) return [];
          return deps.listSkills(filter);
        },
        async read(moduleId: string, skillId: string) {
          if (!deps.readSkill) {
            throw new ModuleRuntimeError('SKILLS_UNAVAILABLE', 'Skills 服务未配置。');
          }
          return deps.readSkill(moduleId, skillId);
        },
      },
      runtime: {
        async check(code: string) {
          const synthetic: StoredModule = {
            ...mod,
            id: `${mod.id}__script`,
            files: { 'script.ts': code },
          };
          const diagnostics = await diagnoseModuleFile(synthetic, 'script.ts');
          return { ok: diagnostics.length === 0, diagnostics };
        },
        async run<T = JsonValue>(
          code: string,
          scriptInput: JsonValue = null,
          scriptOpts?: { cacheKey?: string },
        ): Promise<T> {
          if (depth >= MAX_ACTION_DEPTH) {
            throw new ModuleRuntimeError('ACTION_RECURSION_LIMIT', `动态脚本递归调用超过上限 (${MAX_ACTION_DEPTH})。`);
          }
          const safeKey = (scriptOpts?.cacheKey || 'adhoc').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
          const synthetic: StoredModule = {
            ...mod,
            id: `${mod.id}__${safeKey}`,
            files: { 'script.ts': code },
          };
          const exportsObj = await loadCompiledModule(synthetic, 'script.ts');
          const fn = exportsObj.default;
          if (typeof fn !== 'function') {
            throw new ModuleRuntimeError('SCRIPT_ENTRY_INVALID', '动态脚本必须 default export 一个函数。');
          }
          const scriptCtx = await buildContext(mod, scriptInput, logs, depth + 1);
          return (await fn(scriptCtx, scriptInput)) as T;
        },
      },
    };
  }

  async function runModule(
    mod: StoredModule,
    options: {
      entry?: string;
      input?: JsonValue;
      depth?: number;
    } = {},
  ) {
    const entry = options.entry ?? mod.manifest.entry ?? 'index.ts';
    const exportsObj = await loadCompiledModule(mod, entry);
    const fn = exportsObj.default;
    if (typeof fn !== 'function') {
      throw new ModuleRuntimeError('MODULE_ENTRY_INVALID', `模块 ${mod.id} 的入口文件 ${entry} 必须 default export 一个函数。`);
    }
    const logs: string[] = [];
    const startedAt = Date.now();
    const ctx = await buildContext(mod, options.input ?? null, logs, options.depth ?? 0);
    const output = (await fn(ctx)) as JsonValue;
    return {
      ok: true as const,
      moduleId: mod.id,
      entry,
      output: output ?? null,
      logs,
      durationMs: Date.now() - startedAt,
    };
  }

  async function runAction(
    mod: StoredModule,
    action: ModuleAction,
    input: JsonValue,
    depth = 0,
  ) {
    const payload = input === null || input === undefined ? {} : input;
    const validate = ajv.compile(action.inputSchema as unknown as Record<string, unknown>);
    if (!validate(payload)) {
      const detail = (validate.errors ?? [])
        .map((e) => `${e.instancePath || 'input'} ${e.message ?? 'invalid'}`)
        .join('; ');
      throw new ModuleRuntimeError('ACTION_INPUT_INVALID', `方法 ${mod.id}.${action.name} 入参校验失败: ${detail}`);
    }
    const entry = action.entry ?? mod.manifest.entry ?? 'index.ts';
    const exportsObj = await loadCompiledModule(mod, entry);
    const fn =
      typeof exportsObj[action.name] === 'function'
        ? (exportsObj[action.name] as (ctx: unknown, input: unknown) => Promise<unknown>)
        : typeof (exportsObj.actions as Record<string, unknown> | undefined)?.[action.name] === 'function'
          ? ((exportsObj.actions as Record<string, unknown>)[action.name] as (ctx: unknown, input: unknown) => Promise<unknown>)
          : undefined;
    if (!fn) {
      throw new ModuleRuntimeError(
        'ACTION_HANDLER_MISSING',
        `模块 ${mod.id} 声明了方法 ${action.name}，但 ${entry} 未导出同名函数。`,
      );
    }
    const logs: string[] = [];
    const startedAt = Date.now();
    const ctx = await buildContext(mod, payload, logs, depth);
    const output = (await fn(ctx, payload)) as JsonValue;
    return {
      ok: true as const,
      actionId: `${mod.id}.${action.name}`,
      output: output ?? null,
      logs,
      durationMs: Date.now() - startedAt,
    };
  }

  return {
    diagnoseModuleFile,
    loadCompiledModule,
    runModule,
    runAction,
  };
}

export type ModuleRuntime = ReturnType<typeof createModuleRuntime>;
