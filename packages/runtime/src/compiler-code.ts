import { createRequire, isBuiltin } from 'node:module';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type ts from 'typescript';
import type { PreparedCode, CompileContract } from './contracts.ts';
import { CompilationError } from './contracts.ts';

export interface CompilerInput {
  source: string;
  contract: CompileContract;
  dependencies: Record<string, string>;
  modules: Array<[string, string]>;
}
const entrySpecifier = './entry.js';
const bundleEntry = 'omniweaver-entry';

function moduleSpecifier(
  node: ts.Node,
  compiler: typeof ts,
  includeTypes = false,
): string | undefined {
  if (
    compiler.isImportDeclaration(node) &&
    (includeTypes ||
      !(
        node.importClause?.isTypeOnly ||
        (!node.importClause?.name &&
          node.importClause?.namedBindings &&
          compiler.isNamedImports(node.importClause.namedBindings) &&
          node.importClause.namedBindings.elements.length > 0 &&
          node.importClause.namedBindings.elements.every(
            (item) => item.isTypeOnly,
          ))
      )) &&
    compiler.isStringLiteral(node.moduleSpecifier)
  )
    return node.moduleSpecifier.text;
  if (
    compiler.isExportDeclaration(node) &&
    (includeTypes ||
      !(
        node.isTypeOnly ||
        (node.exportClause &&
          compiler.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((item) => item.isTypeOnly))
      )) &&
    node.moduleSpecifier &&
    compiler.isStringLiteral(node.moduleSpecifier)
  )
    return node.moduleSpecifier.text;
  if (
    compiler.isCallExpression(node) &&
    (node.expression.kind === compiler.SyntaxKind.ImportKeyword ||
      (compiler.isIdentifier(node.expression) &&
        node.expression.text === 'require')) &&
    node.arguments[0] &&
    compiler.isStringLiteralLike(node.arguments[0])
  )
    return node.arguments[0].text;
  return undefined;
}

const requireCompiler = createRequire(import.meta.url);
let parser: typeof ts | undefined;
/** Trusted source inspection shares the compiler's literal dependency syntax. */
export function moduleImports(
  source: string,
  options: { includeTypes?: boolean } = {},
): string[] {
  // Inspection and compilation share this parser inside the compiler process.
  const compiler = (parser ??= requireCompiler('typescript') as typeof ts);
  const file = compiler.createSourceFile(
    '/entry.ts',
    source,
    compiler.ScriptTarget.ES2023,
    true,
  );
  const imports = new Set<string>();
  function visit(node: ts.Node) {
    const specifier = moduleSpecifier(node, compiler, options.includeTypes);
    if (specifier !== undefined) imports.add(specifier);
    compiler.forEachChild(node, visit);
  }
  visit(file);
  return [...imports];
}

export async function compileCode({
  source,
  contract,
  dependencies,
  modules: entries,
}: CompilerInput): Promise<PreparedCode> {
  const modules = new Map(entries);
  const [{ default: ts }, { build, transform }] = await Promise.all([
    import('typescript'),
    import('esbuild'),
  ]);
  const libDirectory = dirname(ts.getDefaultLibFilePath({}));
  const modulePath = '/contract-0.d.ts';
  const modulePaths = new Map([[contract.moduleName, modulePath]]);
  const ast = ts.createSourceFile(
    '/entry.ts',
    source,
    ts.ScriptTarget.ES2023,
    true,
  );
  for (const [name, version] of Object.entries(dependencies)) {
    if (
      !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) ||
      typeof version !== 'string' ||
      !version ||
      version.length > 200
    )
      throw new CompilationError('DEPENDENCY_INVALID');
  }
  const sourceFiles = new Set(['/entry.ts']);
  const sourceLiterals = new Map<string, Map<number, string>>();
  function imported(name: string) {
    if (modules.has(name)) return;
    if (
      isBuiltin(name) ||
      name.startsWith('.') ||
      name.startsWith('/') ||
      name.startsWith('file:')
    )
      return;
    if (name.includes(':')) throw new CompilationError('DEPENDENCY_INVALID');
    const root = name.startsWith('@')
      ? name.split('/').slice(0, 2).join('/')
      : name.split('/')[0];
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(root))
      throw new CompilationError('DEPENDENCY_INVALID');
    // An inherited constructor/prototype member is not a registered version.
    if (!Object.hasOwn(dependencies, root))
      Object.defineProperty(dependencies, root, {
        value: 'latest',
        enumerable: true,
        configurable: true,
        writable: true,
      });
  }
  function visit(node: ts.Node): void {
    const specifier = moduleSpecifier(node, ts);
    if (specifier !== undefined) imported(specifier);
    if (ts.isStringLiteralLike(node)) {
      const file = node.getSourceFile();
      let literals = sourceLiterals.get(file.fileName);
      if (!literals) sourceLiterals.set(file.fileName, (literals = new Map()));
      literals.set(node.getStart(file), node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  for (const [name, text] of modules) {
    const path = `/dynamic-${modulePaths.size}.ts`;
    modulePaths.set(name, path);
    sourceFiles.add(path);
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
        (name === entrySpecifier ? '/entry.ts' : undefined);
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
  function externalSpecifier(name: string) {
    if (
      name === contract.moduleName ||
      name.startsWith(contract.moduleName + '/') ||
      modulePaths.has(name)
    )
      return false;
    if (
      isBuiltin(name) ||
      name.startsWith('.') ||
      name.startsWith('/') ||
      name.startsWith('file:')
    )
      return true;
    const root = name.startsWith('@')
      ? name.split('/').slice(0, 2).join('/')
      : name.split('/')[0];
    return Object.hasOwn(dependencies, root);
  }
  const diagnostics = ts.getPreEmitDiagnostics(program).filter((diagnostic) => {
    const file = diagnostic.file;
    if (
      !file ||
      diagnostic.start === undefined ||
      !sourceFiles.has(file.fileName)
    )
      return true;
    // Only guest dependencies lack host type files. Contract modules and
    // the trusted entry check must retain their errors independently of
    // unrelated native globals, property names or imports.
    if (diagnostic.code === 2307) {
      const name = sourceLiterals.get(file.fileName)?.get(diagnostic.start);
      return !name || !externalSpecifier(name);
    }
    if (diagnostic.code === 2503)
      return (
        file.text.slice(
          diagnostic.start,
          diagnostic.start + (diagnostic.length ?? 0),
        ) !== 'NodeJS'
      );
    return true;
  });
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
          entryPoints: [bundleEntry],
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
                  if (!importer && path === bundleEntry)
                    return { path, namespace: 'dynamic' };
                  if (modules.has(path)) return { path, namespace: 'dynamic' };
                  // Never resolve dependencies or relative imports against the host filesystem.
                  return { path, external: true };
                });
                builder.onLoad(
                  { filter: /.*/, namespace: 'dynamic' },
                  ({ path }) => ({
                    contents:
                      path === bundleEntry ? source : modules.get(path)!,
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
