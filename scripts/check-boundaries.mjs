import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const rules = {
  runtime: [],
  'collector-sdk': ['@omniweaver/runtime', '@omniweaver/collector-sdk'],
  'collector-engine': [
    '@omniweaver/runtime',
    '@omniweaver/collector-sdk',
    '@omniweaver/collector-engine',
  ],
};
const failures = [];
// The core packages and transport adapters must discover new operations from
// the catalog. Application services can still name their bounded permissions.
const publicOperations = new Set();
const hosts = new Set();
const releases = join(root, 'apps/server/applications');
for (const app of await readdir(releases, { withFileTypes: true }).catch(
  (error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  },
)) {
  if (!app.isDirectory()) continue;
  const host = join(releases, app.name, 'host');
  if (
    (await readdir(join(releases, app.name), { withFileTypes: true })).some(
      (entry) => entry.name === 'host' && entry.isDirectory(),
    )
  )
    hosts.add(host);
  const manifest = JSON.parse(
    await readFile(join(releases, app.name, 'manifest.json'), 'utf8'),
  );
  for (const operation of manifest.operations ?? [])
    publicOperations.add(operation.name);
}
try {
  if ((await readdir(join(root, 'collectors'))).length)
    failures.push(
      'collectors/: concrete provider artifacts belong in the platform database, not this repository',
    );
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
async function scan(directory, owner) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['node_modules', 'dist'].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await scan(path, owner);
      continue;
    }
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const ast = ts.createSourceFile(
      path,
      await readFile(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    // Include object keys, localized labels and recovery hints, not just
    // string literals that exactly equal a tool name.
    if (!hosts.has(directory)) {
      const tokens = new Set(ast.text.match(/\b[a-z][a-z0-9_]+\b/g));
      for (const name of publicOperations)
        if (tokens.has(name))
          failures.push(
            `${relative(root, path)}: literal application operation in shared code: ${name}`,
          );
    }
    function inspect(node) {
      if (
        (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) &&
        /(?:^|\/)collectors(?:\/|$)/.test(node.text)
      )
        failures.push(
          `${relative(root, path)}: framework cannot reference repository provider artifacts: ${node.text}`,
        );
      let specifier;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        specifier = node.moduleSpecifier;
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === 'require'))
      )
        specifier = node.arguments[0];
      if (specifier && ts.isStringLiteral(specifier)) {
        const value = specifier.text;
        const fail = (reason) =>
          failures.push(`${relative(root, path)}: ${reason}: ${value}`);
        if (owner === 'server' && value.startsWith('.')) {
          const target = join(path, '..', value);
          if (target.startsWith(releases + '/')) {
            const host = join(target, '..');
            const entry = relative(
              join(root, 'apps/server/src/applications/bindings'),
              path,
            );
            const trusted =
              hosts.has(host) &&
              ts.isImportDeclaration(node) &&
              (join(path, '..') === host ||
                (entry === 'agent-scope.ts' &&
                  relative(host, target) === 'scope.ts') ||
                (['repair', 'research'].some(
                  (app) =>
                    entry === '../../' + app + '/host.ts' &&
                    host === join(releases, app, 'host'),
                ) &&
                  [
                    'lifecycle.ts',
                    'exploration.ts',
                    'agent.ts',
                    'search.ts',
                  ].includes(relative(host, target))) ||
                (entry === 'index.ts' &&
                  ['service.ts', 'collection-settings.ts'].includes(
                    relative(host, target),
                  )) ||
                ([
                  'grants.ts',
                  '../workflow-tools.ts',
                  '../packages.ts',
                ].includes(entry) &&
                  relative(host, target) === 'permissions.ts') ||
                (entry === '../../ai/resources.ts' &&
                  relative(host, target) === 'resources.ts') ||
                (entry === '../../ai/tools/exposure.ts' &&
                  relative(host, target) === 'exposure.ts'));
            if (!trusted)
              fail(
                'application modules must be loaded as data through the installed catalog',
              );
          }
        }
        if (value.startsWith('@omniweaver/')) {
          const base = value.split('/').slice(0, 2).join('/');
          if (rules[owner] && !rules[owner].includes(base))
            fail('forbidden module dependency');
          const subpath = value.split('/').slice(2).join('/');
          if (
            subpath &&
            ![
              'contracts',
              'guest',
              'host',
              'persistence',
              'auth',
              'auth/host',
            ].includes(subpath)
          )
            fail('private package import');
          if (owner === 'web' && subpath !== 'contracts')
            fail('web may only import public contracts');
        }
        if (
          value.startsWith('.') &&
          /(?:^|\/)\.\.\/(?:\.\.\/)*packages\//.test(value)
        )
          fail('cross-package relative import');
        if (
          ['runtime', 'collector-sdk', 'collector-engine'].includes(owner) &&
          value.startsWith('.')
        ) {
          const resolved = join(path, '..', value);
          if (!resolved.startsWith(join(root, 'packages', owner) + '/'))
            fail('relative import leaves package');
        }
        if (owner === 'web' && value.startsWith('node:'))
          fail('host API in web');
        if (
          owner === 'collector-sdk' &&
          /\/(guest|contracts)(?:\/|\.[cm]?[jt]sx?$)/.test(path) &&
          (value.startsWith('node:') ||
            value.includes('/host') ||
            (value.startsWith('@omniweaver/runtime') &&
              value !== '@omniweaver/runtime/contracts'))
        )
          fail('guest/contracts import host implementation');
      }
      ts.forEachChild(node, inspect);
    }
    inspect(ast);
  }
}
for (const owner of Object.keys(rules)) {
  const metadata = JSON.parse(
    await readFile(join(root, 'packages', owner, 'package.json'), 'utf8'),
  );
  for (const name of Object.keys(metadata.dependencies ?? {})) {
    if (name.startsWith('@omniweaver/') && !rules[owner].includes(name))
      failures.push(`${owner}: forbidden package dependency: ${name}`);
  }
  await scan(join(root, 'packages', owner, 'src'), owner);
}
await scan(join(root, 'apps/web/src'), 'web');
await scan(join(root, 'apps/server/src'), 'server');
for (const host of hosts) await scan(host, 'server');
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else console.log('Module boundaries checked');
