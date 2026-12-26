import { createHash } from 'node:crypto';
import { join, posix } from 'node:path';
import esbuild from 'esbuild';
import ts from 'typescript';
import {
  APP_SDK_NAME,
  appSdkDeclarations,
  type AppManifest,
} from './contracts.ts';
import { parseRecordId } from '../kernel/ids.ts';

export const APP_IMPORT_PREFIX = '@omniweaver/apps/';
export const RECORD_IMPORT_PREFIX = '@omniweaver/records/';

const FORBIDDEN_HOST_MODULES = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'child_process',
  'node:child_process',
  'worker_threads',
  'node:worker_threads',
  'cluster',
  'node:cluster',
  'dgram',
  'node:dgram',
  'net',
  'node:net',
  'tls',
  'node:tls',
  'vm',
  'node:vm',
  'v8',
  'node:v8',
  'inspector',
  'node:inspector',
  'inspector/promises',
  'node:inspector/promises',
  'module',
  'node:module',
  'pg',
  '@electric-sql/pglite',
]);

export type CompileSourceApp = {
  id: string;
  files: Record<string, string>;
  manifest: AppManifest;
};

export type ExtractedCodeScan = {
  specifiers: string[];
  appDeps: string[];
  recordDeps: string[];
  securityViolations: string[];
};

export type CompilerDeps = {
  loadApp: (id: string) => Promise<CompileSourceApp | undefined>;
  recordExists: (recordId: string) => Promise<boolean>;
};

export class CompilerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Single-pass TypeScript AST scan extracting all virtual imports (`@omniweaver/apps/*`, `@omniweaver/records/*`)
 * while enforcing compile-time security bans (`fs`, `child_process`, `worker_threads`, `pg`, `process.env`, variable `import()`).
 */
export function scanTypeScriptSource(
  source: string,
  fileLabel = 'entry.ts',
  options?: { allowSystemDriver?: boolean },
): ExtractedCodeScan {
  const sf = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers = new Set<string>();
  const appDeps = new Set<string>();
  const recordDeps = new Set<string>();
  const violations: string[] = [];

  function locPrefix(node: ts.Node): string {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return `L${pos.line + 1}:${pos.character + 1}`;
  }

  function recordSpecifier(text: string, node: ts.Node) {
    specifiers.add(text);
    if (!options?.allowSystemDriver && FORBIDDEN_HOST_MODULES.has(text)) {
      violations.push(
        `${locPrefix(node)} [FORBIDDEN_HOST_IMPORT] Direct import of host module "${text}" is forbidden (use ctx.files for files, ctx.db for SQL, or virtual @omniweaver/apps/* imports).`,
      );
      return;
    }
    if (text.startsWith(APP_IMPORT_PREFIX)) {
      const rest = text.slice(APP_IMPORT_PREFIX.length);
      const slash = rest.indexOf('/');
      const aId = slash === -1 ? rest : rest.slice(0, slash);
      if (aId) appDeps.add(aId);
      return;
    }
    if (text.startsWith(RECORD_IMPORT_PREFIX)) {
      const rest = text.slice(RECORD_IMPORT_PREFIX.length);
      const parts = rest.split('/');
      if (parts.length < 3 || !parts[0] || !parts[1] || !parts.slice(2).join('/')) {
        violations.push(
          `${locPrefix(node)} [RECORD_IMPORT_INVALID] Invalid virtual record import "${text}" (expected @omniweaver/records/<appId>/<recordType>/<recordKey>).`,
        );
        return;
      }
      const aId = parts[0];
      const recType = parts[1];
      const recKey = parts.slice(2).join('/');
      recordDeps.add(`${aId}:${recType}:${recKey}`);
      return;
    }
    if (text.startsWith('@omniweaver/') && text !== APP_SDK_NAME) {
      violations.push(
        `${locPrefix(node)} [INVALID_OMNIWEAVER_IMPORT] Invalid virtual import "${text}" (only "${APP_SDK_NAME}", "${APP_IMPORT_PREFIX}<appId>", and "${RECORD_IMPORT_PREFIX}<appId>/<recordType>/<recordKey>" are supported).`,
      );
    }
  }

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        recordSpecifier(node.moduleSpecifier.text, node.moduleSpecifier);
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (!arg || !ts.isStringLiteral(arg)) {
          violations.push(
            `${locPrefix(node)} [DYNAMIC_IMPORT_FORBIDDEN] Non-literal dynamic import() is forbidden; all dependencies must use static string literal virtual imports.`,
          );
        } else {
          recordSpecifier(arg.text, arg);
        }
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const arg = node.arguments[0];
        if (!arg || !ts.isStringLiteral(arg)) {
          violations.push(`${locPrefix(node)} [DYNAMIC_IMPORT_FORBIDDEN] Non-literal dynamic require() is forbidden.`);
        } else {
          recordSpecifier(arg.text, arg);
        }
      }
    } else if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'env' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process'
    ) {
      violations.push(
        `${locPrefix(node)} [FORBIDDEN_PROCESS_ENV] Direct access to process.env is forbidden (use ctx.secrets for credentials and owned tables for configuration).`,
      );
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      node.argumentExpression &&
      ts.isStringLiteral(node.argumentExpression) &&
      node.argumentExpression.text === 'env'
    ) {
      violations.push(`${locPrefix(node)} [FORBIDDEN_PROCESS_ENV] Direct access to process['env'] is forbidden.`);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return {
    specifiers: [...specifiers],
    appDeps: [...appDeps],
    recordDeps: [...recordDeps],
    securityViolations: violations,
  };
}

const HTML_MODULE_SCRIPT_RE = /<script\b([^>]*\btype\s*=\s*["']module["'][^>]*)>([\s\S]*?)<\/script>/gi;
const HTML_ANY_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;

export function extractHtmlModuleScripts(html: string): Array<{ fullMatch: string; attrs: string; code: string }> {
  const out: Array<{ fullMatch: string; attrs: string; code: string }> = [];
  HTML_MODULE_SCRIPT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_MODULE_SCRIPT_RE.exec(html)) !== null) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    out.push({ fullMatch: m[0], attrs: m[1], code: m[2] });
  }
  return out;
}

function scanScriptCrossAppUiViolations(code: string, ownerAppId: string, scriptLabel: string): string[] {
  const violations: string[] = [];
  const sf = ts.createSourceFile(scriptLabel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  function getOmniMethod(expr: ts.Expression): string | null {
    if (!ts.isPropertyAccessExpression(expr)) return null;
    const obj = expr.expression;
    if (ts.isIdentifier(obj) && obj.text === 'omni') return expr.name.text;
    if (
      ts.isPropertyAccessExpression(obj) &&
      obj.name.text === 'omni' &&
      ts.isIdentifier(obj.expression) &&
      (obj.expression.text === 'window' || obj.expression.text === 'globalThis' || obj.expression.text === 'self')
    ) {
      return expr.name.text;
    }
    return null;
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const method = getOmniMethod(node.expression);
      const arg0 = node.arguments[0];
      if (method === 'action' && arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
        const actionId = arg0.text.trim();
        const dot = actionId.indexOf('.');
        if (dot > 0) {
          const targetApp = actionId.slice(0, dot);
          if (targetApp !== ownerAppId) {
            const pos = sf.getLineAndCharacterOfPosition(arg0.getStart(sf));
            violations.push(
              `(${scriptLabel} L${pos.line + 1}:${pos.character + 1}) [CROSS_APP_UI_ACTION_FORBIDDEN] App "${ownerAppId}" UI must not hardcode calls to cross-app action "${actionId}". Use declarative extension points (window.omni.mountControls / extensionBlocks / mountSections), window.omni.openModal, or a virtual import "@omniweaver/apps/${targetApp}" inside <script type="module">.`,
            );
          }
        }
      } else if (method === 'navigate' && arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
        const routeStr = arg0.text.trim();
        const appRoute = /^app:([a-z][a-z0-9_-]{0,63}):/.exec(routeStr);
        if (appRoute && appRoute[1] !== ownerAppId) {
          const pos = sf.getLineAndCharacterOfPosition(arg0.getStart(sf));
          violations.push(
            `(${scriptLabel} L${pos.line + 1}:${pos.character + 1}) [CROSS_APP_UI_NAVIGATE_FORBIDDEN] App "${ownerAppId}" UI must not hardcode navigation to cross-app route "${routeStr}". Have "${appRoute[1]}" contribute declarative navigation via extension points so uninstalling it leaves zero dead links.`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function resolveLocalAppFile(
  appFiles: Record<string, string> | undefined,
  entryPath: string | undefined,
  spec: string,
): string | undefined {
  if (!appFiles) return undefined;
  const cleanSpec = spec.split(/[?#]/)[0]?.trim() ?? '';
  if (!cleanSpec || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(cleanSpec)) return undefined;
  const baseDir = entryPath ? posix.dirname(entryPath) : '.';
  const norm = posix.normalize(baseDir === '.' ? cleanSpec : posix.join(baseDir, cleanSpec)).replace(/^\.\//, '');
  if (norm.startsWith('..')) return undefined;
  if (appFiles[norm] !== undefined) return norm;
  for (const ext of ['.js', '.ts', '.mjs']) {
    if (appFiles[`${norm}${ext}`] !== undefined) return `${norm}${ext}`;
  }
  return undefined;
}

const HTML_LOCAL_STYLESHEET_RE = /<link\b([^>]*\brel\s*=\s*["']stylesheet["'][^>]*)>/gi;

export function scanHtmlDependencies(
  html: string,
  options?: { ownerAppId?: string; appFiles?: Record<string, string>; entryPath?: string },
): {
  appDeps: string[];
  recordDeps: string[];
  securityViolations: string[];
} {
  const appDeps = new Set<string>();
  const recordDeps = new Set<string>();
  const violations: string[] = [];
  const visitedLocal = new Set<string>();

  const walkLocalModule = (filePath: string, code: string, label: string) => {
    const scan = scanTypeScriptSource(code, label);
    for (const a of scan.appDeps) appDeps.add(a);
    for (const r of scan.recordDeps) recordDeps.add(r);
    for (const v of scan.securityViolations) violations.push(`(${label}) ${v}`);
    if (options?.ownerAppId) {
      for (const v of scanScriptCrossAppUiViolations(code, options.ownerAppId, label)) {
        violations.push(v);
      }
    }
    if (!options?.appFiles) return;
    for (const spec of scan.specifiers) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const targetPath = resolveLocalAppFile(options.appFiles, filePath, spec);
      if (!targetPath || visitedLocal.has(targetPath)) continue;
      visitedLocal.add(targetPath);
      walkLocalModule(targetPath, options.appFiles[targetPath]!, `UI module ${targetPath}`);
    }
  };

  const scripts = extractHtmlModuleScripts(html);
  scripts.forEach((blk, idx) => {
    const label = `HTML <script #${idx + 1}>`;
    const scan = scanTypeScriptSource(blk.code, `script_${idx + 1}.ts`);
    for (const a of scan.appDeps) appDeps.add(a);
    for (const r of scan.recordDeps) recordDeps.add(r);
    for (const v of scan.securityViolations) violations.push(`(${label}) ${v}`);
    if (options?.appFiles) {
      for (const spec of scan.specifiers) {
        if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
        const targetPath = resolveLocalAppFile(options.appFiles, options.entryPath, spec);
        if (!targetPath || visitedLocal.has(targetPath)) continue;
        visitedLocal.add(targetPath);
        walkLocalModule(targetPath, options.appFiles[targetPath]!, `UI module ${targetPath}`);
      }
    }
  });

  if (options?.ownerAppId) {
    HTML_ANY_SCRIPT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    let idx = 0;
    while ((m = HTML_ANY_SCRIPT_RE.exec(html)) !== null) {
      if (/\bsrc\s*=/i.test(m[1])) continue;
      idx += 1;
      for (const v of scanScriptCrossAppUiViolations(m[2], options.ownerAppId, `HTML <script #${idx}>`)) {
        violations.push(v);
      }
    }
  }

  return {
    appDeps: [...appDeps],
    recordDeps: [...recordDeps],
    securityViolations: violations,
  };
}

function recordSpecToId(spec: string): { id: string; app: string; type: string; key: string } {
  const rest = spec.slice(RECORD_IMPORT_PREFIX.length);
  const parts = rest.split('/');
  const app = parts[0] ?? '';
  const type = parts[1] ?? '';
  const key = parts.slice(2).join('/');
  return parseRecordId(`${app}:${type}:${key}`);
}

export function createAppCompiler(deps: CompilerDeps) {
  const htmlCompileCache = new Map<string, string>();

  async function resolveVirtualGraph(
    app: CompileSourceApp,
    entryFile: string,
  ): Promise<{
    virtualApps: Map<string, { code: string; targetApp: CompileSourceApp; isEntry: boolean }>;
    virtualRecords: Map<string, { id: string; app: string; type: string; key: string }>;
    directAppDeps: Set<string>;
    directRecordDeps: Set<string>;
    securityViolations: string[];
  }> {
    const virtualApps = new Map<string, { code: string; targetApp: CompileSourceApp; isEntry: boolean }>();
    const virtualRecords = new Map<string, { id: string; app: string; type: string; key: string }>();
    const directAppDeps = new Set<string>();
    const directRecordDeps = new Set<string>();
    const securityViolations: string[] = [];
    const visited = new Set<string>();

    for (const [p, content] of Object.entries(app.files)) {
      if (p.endsWith('.ts')) {
        virtualApps.set(`${APP_IMPORT_PREFIX}${app.id}/${p}`, {
          code: content,
          targetApp: app,
          isEntry: false,
        });
      }
    }

    async function walk(source: string, ownerApp: CompileSourceApp, isRootApp: boolean, fileLabel: string) {
      const scan = scanTypeScriptSource(source, fileLabel, {
        allowSystemDriver: Boolean(ownerApp.manifest.systemDriver),
      });
      if (isRootApp) {
        for (const v of scan.securityViolations) {
          securityViolations.push(fileLabel === entryFile ? v : `(${fileLabel}) ${v}`);
        }
        for (const aId of scan.appDeps) {
          if (aId !== app.id) directAppDeps.add(aId);
        }
        for (const rId of scan.recordDeps) {
          directRecordDeps.add(rId);
        }
      }

      for (const spec of scan.specifiers) {
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const baseDir = posix.dirname(fileLabel);
          const normRel = posix.normalize(baseDir === '.' ? spec : posix.join(baseDir, spec)).replace(/^\.\//, '');
          const candidate =
            ownerApp.files[normRel] !== undefined
              ? normRel
              : ownerApp.files[`${normRel}.ts`] !== undefined
                ? `${normRel}.ts`
                : ownerApp.files[normRel.replace(/\.js$/, '.ts')] !== undefined
                  ? normRel.replace(/\.js$/, '.ts')
                  : undefined;
          if (candidate) {
            const localKey = `${APP_IMPORT_PREFIX}${ownerApp.id}/${candidate}`;
            virtualApps.set(localKey, {
              code: ownerApp.files[candidate],
              targetApp: ownerApp,
              isEntry: false,
            });
            const visitKey = `local:${localKey}`;
            if (!visited.has(visitKey)) {
              visited.add(visitKey);
              await walk(ownerApp.files[candidate], ownerApp, isRootApp, candidate);
            }
          }
          continue;
        }

        if (spec.startsWith(RECORD_IMPORT_PREFIX)) {
          if (visited.has(spec)) continue;
          visited.add(spec);
          const parsed = recordSpecToId(spec);
          const exists = await deps.recordExists(parsed.id);
          if (!exists) {
            throw new CompilerError(
              'RECORD_IMPORT_NOT_FOUND',
              `Referenced configuration record not found: ${spec} (missing registered record ${parsed.id})`,
            );
          }
          virtualRecords.set(spec, parsed);
          continue;
        }

        if (!spec.startsWith(APP_IMPORT_PREFIX)) continue;
        if (visited.has(spec)) continue;
        visited.add(spec);
        const rest = spec.slice(APP_IMPORT_PREFIX.length);
        const slash = rest.indexOf('/');
        const targetId = slash === -1 ? rest : rest.slice(0, slash);
        const filePath = slash === -1 ? undefined : rest.slice(slash + 1);
        if (targetId === ownerApp.id && !filePath) continue;

        const target = targetId === app.id ? app : await deps.loadApp(targetId);
        if (!target) {
          throw new CompilerError('APP_IMPORT_NOT_FOUND', `Referenced application not found: ${spec}`);
        }
        const targetPath = filePath ?? target.manifest.entry ?? 'index.ts';
        const code = target.files[targetPath];
        if (typeof code !== 'string') {
          throw new CompilerError('APP_FILE_MISSING', `File "${targetPath}" does not exist in application "${targetId}"`);
        }
        virtualApps.set(spec, {
          code,
          targetApp: target,
          isEntry: !filePath,
        });
        await walk(code, target, false, targetPath);
      }
    }

    const entrySource = app.files[entryFile];
    if (typeof entrySource !== 'string') {
      throw new CompilerError('APP_FILE_MISSING', `Application "${app.id}" is missing source file "${entryFile}"`);
    }
    await walk(entrySource, app, true, entryFile);
    return {
      virtualApps,
      virtualRecords,
      directAppDeps,
      directRecordDeps,
      securityViolations,
    };
  }

  async function diagnoseFile(app: CompileSourceApp, filePath: string): Promise<{
    diagnostics: string[];
    appDeps: string[];
    recordDeps: string[];
  }> {
    const source = app.files[filePath];
    if (typeof source !== 'string') {
      return {
        diagnostics: [`Application "${app.id}" is missing source file "${filePath}"`],
        appDeps: [],
        recordDeps: [],
      };
    }

    const graph = await resolveVirtualGraph(app, filePath);
    if (graph.securityViolations.length > 0) {
      return {
        diagnostics: graph.securityViolations,
        appDeps: [...graph.directAppDeps],
        recordDeps: [...graph.directRecordDeps],
      };
    }

    const virtualFiles = new Map<string, string>();
    const rootDir = join(process.cwd(), '__omniweaver_virtual__').replace(/\\/g, '/');
    const entryVirtualPath = `${rootDir}/${filePath}`;
    virtualFiles.set(entryVirtualPath, source);
    virtualFiles.set(`${rootDir}/node_modules/${APP_SDK_NAME}/index.d.ts`, appSdkDeclarations);

    for (const [p, c] of Object.entries(app.files)) {
      if (p.endsWith('.ts')) {
        virtualFiles.set(`${rootDir}/${p}`, c);
      }
    }
    for (const [spec, item] of graph.virtualApps.entries()) {
      const rest = spec.slice(APP_IMPORT_PREFIX.length);
      if (!rest.includes('/')) {
        virtualFiles.set(`${rootDir}/node_modules/${APP_IMPORT_PREFIX}${rest}/index.ts`, item.code);
        virtualFiles.set(`${rootDir}/node_modules/${APP_IMPORT_PREFIX}${rest}.ts`, item.code);
      } else {
        const fileRel = rest.endsWith('.ts') ? rest : `${rest}.ts`;
        virtualFiles.set(`${rootDir}/node_modules/${APP_IMPORT_PREFIX}${fileRel}`, item.code);
      }
    }
    for (const [spec, rec] of graph.virtualRecords.entries()) {
      const rest = spec.slice(RECORD_IMPORT_PREFIX.length);
      const dts = `import type { RecordHandle } from '${APP_SDK_NAME}';\ndeclare const handle: RecordHandle<${JSON.stringify(rec.app)}, ${JSON.stringify(rec.type)}, ${JSON.stringify(rec.key)}>;\nexport default handle;\n`;
      virtualFiles.set(`${rootDir}/node_modules/${RECORD_IMPORT_PREFIX}${rest}.d.ts`, dts);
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
          if (name === APP_SDK_NAME) {
            return {
              resolvedModule: {
                resolvedFileName: `${rootDir}/node_modules/${APP_SDK_NAME}/index.d.ts`,
                extension: ts.Extension.Dts,
                isExternalLibraryImport: true,
              },
            };
          }
          if (name.startsWith(RECORD_IMPORT_PREFIX)) {
            const rest = name.slice(RECORD_IMPORT_PREFIX.length);
            const resolved = `${rootDir}/node_modules/${RECORD_IMPORT_PREFIX}${rest}.d.ts`;
            if (virtualFiles.has(resolved)) {
              return {
                resolvedModule: {
                  resolvedFileName: resolved,
                  extension: ts.Extension.Dts,
                  isExternalLibraryImport: true,
                },
              };
            }
          }
          if (name.startsWith(APP_IMPORT_PREFIX)) {
            const rest = name.slice(APP_IMPORT_PREFIX.length);
            const candidates = rest.includes('/')
              ? [
                  `${rootDir}/node_modules/${APP_IMPORT_PREFIX}${rest}`,
                  `${rootDir}/node_modules/${APP_IMPORT_PREFIX}${rest}.ts`,
                ]
              : [
                  `${rootDir}/node_modules/${APP_IMPORT_PREFIX}${rest}/index.ts`,
                  `${rootDir}/node_modules/${APP_IMPORT_PREFIX}${rest}.ts`,
                ];
            for (const candidate of candidates) {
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
          }
          if (name.startsWith('./') || name.startsWith('../')) {
            const baseDir = posix.dirname(containingFile.replace(/\\/g, '/'));
            const rawTarget = posix.resolve(baseDir, name);
            const candidates = [rawTarget, `${rawTarget}.ts`, rawTarget.replace(/\.js$/, '.ts')];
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
    const localFiles = program
      .getSourceFiles()
      .filter(
        (sf) =>
          sf.fileName.startsWith(`${rootDir}/`) &&
          !sf.fileName.startsWith(`${rootDir}/node_modules/`),
      );
    const allDiagnostics = localFiles.flatMap((sf) => [
      ...program.getSyntacticDiagnostics(sf),
      ...program.getSemanticDiagnostics(sf),
    ]);
    const formatted = allDiagnostics.map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file && d.start !== undefined) {
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
        const rel = d.file.fileName.startsWith(`${rootDir}/`)
          ? d.file.fileName.slice(rootDir.length + 1)
          : d.file.fileName;
        const prefix = rel === filePath ? '' : `(${rel}) `;
        return `${prefix}L${line + 1}:${character + 1} ${msg}`;
      }
      return msg;
    });

    return {
      diagnostics: formatted,
      appDeps: [...graph.directAppDeps],
      recordDeps: [...graph.directRecordDeps],
    };
  }

  /**
   * Bundles a backend TypeScript app/script via in-process `esbuild`, automatically wrapping cross-app
   * stateful imports in a context gate so target apps run under their own table/file/secret scope.
   */
  async function bundleBackend(app: CompileSourceApp, entryFile: string): Promise<{
    js: string;
    hash: string;
    appDeps: string[];
    recordDeps: string[];
  }> {
    const graph = await resolveVirtualGraph(app, entryFile);
    if (graph.securityViolations.length > 0) {
      throw new CompilerError('APP_SECURITY_VIOLATION', graph.securityViolations.join('\n'));
    }

    const h = createHash('sha256');
    h.update(`${app.id}\0${entryFile}\0`);
    for (const [p, c] of Object.entries(app.files).sort(([a], [b]) => a.localeCompare(b))) {
      if (p.endsWith('.ts')) h.update(`file:${p}\0${c}\0`);
    }
    for (const [spec, item] of [...graph.virtualApps.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      h.update(`app:${spec}\0${item.code}\0`);
    }
    for (const spec of [...graph.virtualRecords.keys()].sort()) {
      h.update(`rec:${spec}\0`);
    }
    const hash = h.digest('hex');

    const entrySource = app.files[entryFile]!;
    const virtualPlugin: esbuild.Plugin = {
      name: 'omniweaver-virtual-backend',
      setup(build) {
        build.onResolve({ filter: /^@omniweaver\/sdk$/ }, () => ({
          path: APP_SDK_NAME,
          namespace: 'omni-sdk',
        }));
        build.onLoad({ filter: /.*/, namespace: 'omni-sdk' }, () => ({
          contents: 'export {};',
          loader: 'ts',
        }));

        build.onResolve({ filter: /^@omniweaver\/records\// }, (args) => ({
          path: args.path,
          namespace: 'omni-rec',
        }));
        build.onLoad({ filter: /.*/, namespace: 'omni-rec' }, (args) => {
          const rec = graph.virtualRecords.get(args.path);
          if (!rec) {
            return { errors: [{ text: `Unresolved record import: ${args.path}` }] };
          }
          const contents = `export default Object.freeze({ __omniRecord: true, id: ${JSON.stringify(rec.id)}, app: ${JSON.stringify(rec.app)}, type: ${JSON.stringify(rec.type)}, key: ${JSON.stringify(rec.key)} });\n`;
          return { contents, loader: 'js' };
        });

        build.onResolve({ filter: /^@omniweaver\/apps\// }, (args) => {
          const item = graph.virtualApps.get(args.path);
          if (item && item.targetApp.id !== app.id && !item.targetApp.manifest.library) {
            return { path: args.path, namespace: 'omni-app-gate' };
          }
          return { path: args.path, namespace: 'omni-app-raw' };
        });

        build.onResolve({ filter: /^__omni_raw__:/ }, (args) => ({
          path: args.path.slice('__omni_raw__:'.length),
          namespace: 'omni-app-raw',
        }));

        build.onLoad({ filter: /.*/, namespace: 'omni-app-gate' }, (args) => {
          const item = graph.virtualApps.get(args.path);
          if (!item) return { errors: [{ text: `Unresolved app import: ${args.path}` }] };
          const targetId = item.targetApp.id;
          const actionNames = new Set((item.targetApp.manifest.actions ?? []).map((a) => a.name));
          const valueExports = new Set<string>();
          const visitedFiles = new Set<string>();

          const collectValueExports = (sourceCode: string, currentRelFile: string) => {
            if (visitedFiles.has(currentRelFile)) return;
            visitedFiles.add(currentRelFile);
            const sf = ts.createSourceFile(currentRelFile, sourceCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
            for (const stmt of sf.statements) {
              if (
                (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
                stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
                stmt.name
              ) {
                if (!stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
                  valueExports.add(stmt.name.text);
                }
              } else if (ts.isVariableStatement(stmt) && stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
                for (const decl of stmt.declarationList.declarations) {
                  if (ts.isIdentifier(decl.name)) valueExports.add(decl.name.text);
                }
              } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
                if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
                  const specStr = stmt.moduleSpecifier.text;
                  if (specStr.startsWith('./') || specStr.startsWith('../')) {
                    const baseDir = posix.dirname(currentRelFile);
                    const normRel = posix.normalize(baseDir === '.' ? specStr : posix.join(baseDir, specStr)).replace(/^\.\//, '');
                    const candidate =
                      item.targetApp.files[normRel] !== undefined
                        ? normRel
                        : item.targetApp.files[`${normRel}.ts`] !== undefined
                          ? `${normRel}.ts`
                          : item.targetApp.files[normRel.replace(/\.js$/, '.ts')] !== undefined
                            ? normRel.replace(/\.js$/, '.ts')
                            : undefined;
                    if (candidate) {
                      collectValueExports(item.targetApp.files[candidate], candidate);
                    }
                  }
                } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
                  for (const el of stmt.exportClause.elements) {
                    if (!el.isTypeOnly) valueExports.add(el.name.text);
                  }
                }
              }
            }
          };

          const relEntry = args.path.startsWith(`${APP_IMPORT_PREFIX}${targetId}/`)
            ? args.path.slice(`${APP_IMPORT_PREFIX}${targetId}/`.length)
            : (item.targetApp.manifest.entry ?? 'index.ts');
          collectValueExports(item.code, relEntry);

          const lines: string[] = [
            `import * as __raw from ${JSON.stringify(`__omni_raw__:${args.path}`)};`,
            `function __wrap(name: string, val: unknown, isAction: boolean): any {`,
            `  if (typeof val !== 'function') return val;`,
            `  return function(this: unknown, ...args: any[]) {`,
            `    const first = args[0];`,
            `    if (first && typeof first === 'object' && first.__omniSwitchApp) {`,
            `      return first.__omniSwitchApp(${JSON.stringify(targetId)}, (targetCtx: unknown) => (val as any).call(this, targetCtx, ...args.slice(1)));`,
            `    }`,
            `    if (isAction) {`,
            `      const als = (globalThis as any).__OMNI_CTX_ALS__;`,
            `      const activeSwitch = als && typeof als.getStore === 'function' ? als.getStore() : undefined;`,
            `      if (typeof activeSwitch === 'function') {`,
            `        return activeSwitch(${JSON.stringify(targetId)}, (targetCtx: unknown) => (val as any).call(this, targetCtx, ...args));`,
            `      }`,
            `    }`,
            `    return (val as any).apply(this, args);`,
            `  };`,
            `}`,
          ];
          for (const expName of valueExports) {
            lines.push(
              `export const ${expName} = __wrap(${JSON.stringify(expName)}, (__raw as any)[${JSON.stringify(expName)}], ${actionNames.has(expName) ? 'true' : 'false'});`,
            );
          }
          return { contents: lines.join('\n'), loader: 'ts', resolveDir: process.cwd() };
        });

        build.onLoad({ filter: /.*/, namespace: 'omni-app-raw' }, (args) => {
          const item = graph.virtualApps.get(args.path);
          if (!item) {
            return { errors: [{ text: `Unresolved app import: ${args.path}` }] };
          }
          return { contents: item.code, loader: 'ts', resolveDir: process.cwd() };
        });

        build.onResolve({ filter: /^\.\.?\// }, (args) => {
          const clean = args.path.replace(/^\.\//, '');
          if (args.namespace === 'omni-app-raw' || args.namespace === 'omni-app-gate') {
            const ownerAndPath = args.importer.slice(APP_IMPORT_PREFIX.length);
            const slash = ownerAndPath.indexOf('/');
            const ownerId = slash === -1 ? ownerAndPath : ownerAndPath.slice(0, slash);
            const importerDir = slash === -1 ? '.' : posix.dirname(ownerAndPath.slice(slash + 1));
            const relBase = posix.normalize(importerDir === '.' ? clean : posix.join(importerDir, clean)).replace(/^\.\//, '');
            for (const cand of [relBase, `${relBase}.ts`, relBase.replace(/\.js$/, '.ts')]) {
              const key = `${APP_IMPORT_PREFIX}${ownerId}/${cand}`;
              if (graph.virtualApps.has(key)) {
                return { path: key, namespace: 'omni-app-raw' };
              }
            }
            return null;
          }
          if (args.namespace && args.namespace !== 'file' && args.namespace !== 'omni-local') return null;
          const importerDir = args.importer ? posix.dirname(args.importer) : '.';
          const relBase =
            args.namespace === 'omni-local'
              ? posix.normalize(importerDir === '.' ? clean : posix.join(importerDir, clean)).replace(/^\.\//, '')
              : clean;
          const candidate =
            app.files[relBase] !== undefined
              ? relBase
              : app.files[`${relBase}.ts`] !== undefined
                ? `${relBase}.ts`
                : app.files[relBase.replace(/\.js$/, '.ts')] !== undefined
                  ? relBase.replace(/\.js$/, '.ts')
                  : undefined;
          if (!candidate) return null;
          return { path: candidate, namespace: 'omni-local' };
        });

        build.onLoad({ filter: /.*/, namespace: 'omni-local' }, (args) => ({
          contents: app.files[args.path] ?? '',
          loader: 'ts',
          resolveDir: process.cwd(),
        }));
      },
    };

    const result = await esbuild.build({
      stdin: {
        contents: entrySource,
        loader: 'ts',
        sourcefile: `${app.id}/${entryFile}`,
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
      throw new CompilerError('APP_COMPILE_FAILED', `应用 ${app.id} 编译产出为空。`);
    }
    return {
      js,
      hash,
      appDeps: [...graph.directAppDeps],
      recordDeps: [...graph.directRecordDeps],
    };
  }

  /**
   * Transforms `<script type="module">` blocks inside UI / Pages HTML using in-process `esbuild`,
   * inlines local `<link rel="stylesheet" href="./...">` stylesheets, bundles relative `./` / `../`
   * local JS/TS modules from `options.appFiles`, and resolves `@omniweaver/records/*` to frozen
   * RecordHandles and `@omniweaver/apps/*` to `window.omni.action` RPC stubs.
   */
  async function compileHtmlPage(
    html: string,
    cacheTag = '',
    options?: { appFiles?: Record<string, string>; entryPath?: string },
  ): Promise<{
    html: string;
    appDeps: string[];
    recordDeps: string[];
  }> {
    const appFiles = options?.appFiles;
    const entryPath = options?.entryPath;
    const scan = scanHtmlDependencies(html, { appFiles, entryPath });
    if (scan.securityViolations.length > 0) {
      throw new CompilerError('HTML_SCRIPT_SECURITY_VIOLATION', scan.securityViolations.join('\n'));
    }

    // Resolve and inline local relative stylesheets (`<link rel="stylesheet" href="./...">`)
    const inlinedStyles: string[] = [];
    let htmlWithStyles = html;
    if (appFiles) {
      HTML_LOCAL_STYLESHEET_RE.lastIndex = 0;
      const replacements: Array<{ full: string; css: string; path: string }> = [];
      let m: RegExpExecArray | null;
      while ((m = HTML_LOCAL_STYLESHEET_RE.exec(html)) !== null) {
        const attrs = m[1] ?? '';
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
        const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '').trim() : '';
        if (!href || /^(?:https?:|data:|\/\/|\/)/i.test(href)) continue;
        const resolvedCss = resolveLocalAppFile(appFiles, entryPath, href);
        if (resolvedCss && typeof appFiles[resolvedCss] === 'string') {
          replacements.push({ full: m[0], css: appFiles[resolvedCss]!, path: resolvedCss });
          inlinedStyles.push(`${resolvedCss}:${appFiles[resolvedCss]!}`);
        }
      }
      for (const rep of replacements) {
        const styleTag = `<style data-omni-inlined="${rep.path.replace(/"/g, '&quot;')}">\n${rep.css}\n</style>`;
        htmlWithStyles = htmlWithStyles.replace(rep.full, () => styleTag);
      }
    }

    const scripts = extractHtmlModuleScripts(htmlWithStyles);
    if (!scripts.length) {
      return { html: htmlWithStyles, appDeps: [], recordDeps: [] };
    }

    const targetApps = new Map<string, CompileSourceApp>();
    for (const aId of scan.appDeps) {
      const a = await deps.loadApp(aId);
      if (!a) {
        throw new CompilerError('APP_IMPORT_NOT_FOUND', `Page script references unknown application: @omniweaver/apps/${aId}`);
      }
      targetApps.set(aId, a);
    }
    for (const rId of scan.recordDeps) {
      if (!(await deps.recordExists(rId))) {
        throw new CompilerError('RECORD_IMPORT_NOT_FOUND', `Page script references missing configuration record: ${rId}`);
      }
    }

    const localFilesHashPart = appFiles
      ? Object.entries(appFiles)
          .filter(([k]) => !k.endsWith('.html') && /\.(?:js|mjs|ts|css)$/i.test(k))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}\0${v}`)
          .join('\0')
      : '';
    const cacheKey = createHash('sha256')
      .update(
        `${cacheTag}\0${html}\0${inlinedStyles.join('\0')}\0${localFilesHashPart}\0${[...targetApps.values()]
          .map((a) => `${a.id}:${(a.manifest.actions ?? []).map((act) => act.name).join(',')}`)
          .join('|')}`,
      )
      .digest('hex');
    const cached = htmlCompileCache.get(cacheKey);
    if (cached !== undefined) {
      return { html: cached, appDeps: scan.appDeps, recordDeps: scan.recordDeps };
    }

    let transformedHtml = htmlWithStyles;
    for (const blk of scripts) {
      const browserPlugin: esbuild.Plugin = {
        name: 'omniweaver-virtual-browser',
        setup(build) {
          build.onResolve({ filter: /^@omniweaver\/sdk$/ }, () => ({
            path: APP_SDK_NAME,
            namespace: 'omni-browser-sdk',
          }));
          build.onLoad({ filter: /.*/, namespace: 'omni-browser-sdk' }, () => ({
            contents: 'export {};',
            loader: 'js',
          }));
          build.onResolve({ filter: /^@omniweaver\/records\// }, (args) => ({
            path: args.path,
            namespace: 'omni-browser-rec',
          }));
          build.onLoad({ filter: /.*/, namespace: 'omni-browser-rec' }, (args) => {
            const rec = recordSpecToId(args.path);
            return {
              contents: `export default Object.freeze({ __omniRecord: true, id: ${JSON.stringify(rec.id)}, app: ${JSON.stringify(rec.app)}, type: ${JSON.stringify(rec.type)}, key: ${JSON.stringify(rec.key)} });`,
              loader: 'js',
            };
          });
          build.onResolve({ filter: /^@omniweaver\/apps\// }, (args) => ({
            path: args.path.slice(APP_IMPORT_PREFIX.length).split('/')[0],
            namespace: 'omni-browser-app',
          }));
          build.onLoad({ filter: /.*/, namespace: 'omni-browser-app' }, (args) => {
            const a = targetApps.get(args.path);
            if (!a) {
              return { errors: [{ text: `Unknown app: ${args.path}` }] };
            }
            const lines: string[] = [];
            for (const act of a.manifest.actions ?? []) {
              lines.push(
                `export async function ${act.name}(input = {}) { const r = await window.omni.action(${JSON.stringify(`${a.id}.${act.name}`)}, input); return r && typeof r === 'object' && 'output' in r ? r.output : r; }`,
              );
            }
            lines.push(
              `export default new Proxy({}, { get(_t, prop) { return async (input = {}) => { const r = await window.omni.action(${JSON.stringify(a.id)} + '.' + String(prop), input); return r && typeof r === 'object' && 'output' in r ? r.output : r; }; } });`,
            );
            return { contents: lines.join('\n'), loader: 'js' };
          });
          if (appFiles) {
            build.onResolve({ filter: /^\.\.?\// }, (args) => {
              const importerPath =
                args.namespace === 'omni-browser-local' ? args.importer : entryPath;
              const resolved = resolveLocalAppFile(appFiles, importerPath, args.path);
              if (!resolved) {
                return { errors: [{ text: `Local UI module not found: "${args.path}" (imported from "${importerPath ?? 'inline'}")` }] };
              }
              return { path: resolved, namespace: 'omni-browser-local' };
            });
            build.onLoad({ filter: /.*/, namespace: 'omni-browser-local' }, (args) => {
              const contents = appFiles[args.path];
              if (typeof contents !== 'string') {
                return { errors: [{ text: `Local UI module missing: "${args.path}"` }] };
              }
              return {
                contents,
                loader: args.path.endsWith('.ts') ? 'ts' : 'js',
              };
            });
          }
        },
      };

      const built = await esbuild.build({
        stdin: {
          contents: blk.code,
          loader: 'ts',
          sourcefile: entryPath ? `${entryPath}.inline.ts` : 'page-script.ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        write: false,
        plugins: [browserPlugin],
      });
      const outJs = built.outputFiles?.[0]?.text ?? blk.code;
      const cleanedAttrs = blk.attrs.replace(/\blang\s*=\s*["']ts["']/gi, '').trim();
      const replacement = `<script ${cleanedAttrs}>\n${outJs}</script>`;
      transformedHtml = transformedHtml.replace(blk.fullMatch, () => replacement);
    }

    if (htmlCompileCache.size >= 256) {
      const oldest = htmlCompileCache.keys().next().value;
      if (oldest) htmlCompileCache.delete(oldest);
    }
    htmlCompileCache.set(cacheKey, transformedHtml);
    return {
      html: transformedHtml,
      appDeps: scan.appDeps,
      recordDeps: scan.recordDeps,
    };
  }

  return {
    diagnoseFile,
    bundleBackend,
    compileHtmlPage,
  };
}

export type AppCompiler = ReturnType<typeof createAppCompiler>;
