import { isBuiltin } from 'node:module';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { build, transform } from 'esbuild';
import type { PreparedCode, CompileContract } from './contracts.ts';
import { CompilationError } from './contracts.ts';

const libDirectory = dirname(ts.getDefaultLibFilePath({}));

export async function compile(
  source: string,
  contract: CompileContract,
  options: {
    maxSourceBytes?: number;
    dependencies?: Record<string, string>;
    /** Trusted caller supplies dynamic modules; imports remain isolated from host files. */
    modules?: Record<string, string>;
  } = {},
): Promise<PreparedCode> {
  const modulePath = '/contract-0.d.ts';
  const modulePaths = new Map([[contract.moduleName, modulePath]]);
  const maxSourceBytes = options.maxSourceBytes ?? 64 * 1024;
  const modules = new Map(Object.entries(options.modules ?? {}));
  if (
    Buffer.byteLength(source) +
      [...modules.values()].reduce(
        (sum, text) => sum + Buffer.byteLength(text),
        0,
      ) >
    maxSourceBytes
  )
    throw new Error('SOURCE_LIMIT');
  const ast = ts.createSourceFile(
    '/entry.ts',
    source,
    ts.ScriptTarget.ES2023,
    true,
  );
  const dependencies = { ...options.dependencies };
  for (const [name, version] of Object.entries(dependencies)) {
    if (
      !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) ||
      !version ||
      version.length > 200
    )
      throw new Error('DEPENDENCY_INVALID');
  }
  let native = Object.keys(dependencies).length > 0;
  function imported(name: string) {
    if (modules.has(name)) return;
    native = true;
    if (
      isBuiltin(name) ||
      name.startsWith('.') ||
      name.startsWith('/') ||
      name.startsWith('file:')
    )
      return;
    if (name.includes(':')) throw new Error('DEPENDENCY_INVALID');
    const root = name.startsWith('@')
      ? name.split('/').slice(0, 2).join('/')
      : name.split('/')[0];
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(root))
      throw new Error('DEPENDENCY_INVALID');
    dependencies[root] ??= 'latest';
  }
  function visit(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      imported(node.moduleSpecifier.text);
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      imported(node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      imported(node.arguments[0].text);
    if (
      ts.isIdentifier(node) &&
      [
        'process',
        'Buffer',
        'fetch',
        'require',
        '__dirname',
        '__filename',
      ].includes(node.text)
    )
      native = true;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  for (const [name, text] of modules) {
    const path = `/dynamic-${modulePaths.size}.ts`;
    modulePaths.set(name, path);
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.ES2023, true));
  }

  const virtual = new Map<string, string>([
    ['/entry.ts', source],
    ['/check.ts', contract.entryCheck],
    [
      '/node-globals.d.ts',
      `declare const process: any, Buffer: any, require: any, module: any, exports: any, __dirname: string, __filename: string, global: any; type Buffer = Uint8Array; declare const fetch: any, URL: any, URLSearchParams: any, Headers: any, Request: any, Response: any, AbortController: any, AbortSignal: any, TextEncoder: any, TextDecoder: any, WebSocket: any, console: any; declare function setTimeout(...args: any[]): any; declare function clearTimeout(...args: any[]): void; declare function setInterval(...args: any[]): any; declare function clearInterval(...args: any[]): void; declare function queueMicrotask(callback: () => void): void;`,
    ],
    [modulePath, contract.declarations],
  ]);
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    types: [],
    lib: ['lib.es2023.d.ts'],
    skipLibCheck: true,
  };
  for (const [name, text] of modules) virtual.set(modulePaths.get(name)!, text);
  const host = ts.createCompilerHost(compilerOptions);
  const originalRead = host.readFile.bind(host);
  const allowedLibrary = (path: string) =>
    dirname(resolve(path)) === libDirectory &&
    /^lib\.[\w.]+\.d\.ts$/.test(path.split(/[\\/]/).at(-1) ?? '');
  host.readFile = (path) =>
    virtual.get(path) ??
    (allowedLibrary(path) ? originalRead(path) : undefined);
  host.fileExists = (path) =>
    virtual.has(path) || (allowedLibrary(path) && ts.sys.fileExists(path));
  host.getSourceFile = (path, languageVersion) => {
    const text = host.readFile(path);
    return text === undefined
      ? undefined
      : ts.createSourceFile(path, text, languageVersion, true);
  };
  host.resolveModuleNames = (names) =>
    names.map((name) => {
      const resolvedFileName =
        modulePaths.get(name) ??
        (name === './entry.js' ? '/entry.ts' : undefined);
      return resolvedFileName
        ? {
            resolvedFileName,
            extension: resolvedFileName.endsWith('.d.ts')
              ? ts.Extension.Dts
              : ts.Extension.Ts,
          }
        : undefined;
    });
  const program = ts.createProgram(
    ['/node-globals.d.ts', '/check.ts', '/entry.ts'],
    compilerOptions,
    host,
  );
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(
      (diagnostic) => !(native && [2307, 2503].includes(diagnostic.code)),
    );
  if (diagnostics.length) {
    throw new CompilationError(
      diagnostics
        .slice(0, 8)
        .map((d) => {
          const position = d.file?.getLineAndCharacterOfPosition(d.start ?? 0);
          return `TYPE_ERROR${position ? `:${position.line + 1}:${position.character + 1}` : ''}: ${ts.flattenDiagnosticMessageText(
            d.messageText,
            '\n',
          )}`;
        })
        .join('\n'),
    );
  }

  const code = modules.size
    ? (
        await build({
          entryPoints: ['omniweaver-entry'],
          bundle: true,
          write: false,
          format: 'esm',
          platform: 'node',
          target: 'es2022',
          logLevel: 'silent',
          plugins: [
            {
              name: 'dynamic-modules',
              setup(builder) {
                builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
                  if (!importer && path === 'omniweaver-entry')
                    return { path, namespace: 'dynamic' };
                  if (modules.has(path)) return { path, namespace: 'dynamic' };
                  // Never resolve dependencies or relative imports against the host filesystem.
                  return { path, external: true };
                });
                builder.onLoad(
                  { filter: /.*/, namespace: 'dynamic' },
                  ({ path }) => ({
                    contents:
                      path === 'omniweaver-entry' ? source : modules.get(path)!,
                    loader: 'ts',
                  }),
                );
              },
            },
          ],
        })
      ).outputFiles![0]!.text
    : (
        await transform(source, {
          loader: 'ts',
          format: 'esm',
          target: 'es2022',
          sourcemap: false,
          sourcefile: 'entry.ts',
        })
      ).code;
  return {
    code,
    dependencies,
    hash: createHash('sha256')
      .update(code)
      .update(
        Object.keys(dependencies).length
          ? JSON.stringify(Object.entries(dependencies).sort())
          : '',
      )
      .digest('hex'),
  };
}
