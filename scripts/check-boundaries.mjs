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
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else console.log('Module boundaries checked');
