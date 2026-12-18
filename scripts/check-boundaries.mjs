import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const failures = [];

try {
  if ((await readdir(join(root, 'collectors'))).length) {
    failures.push('collectors/: concrete provider artifacts belong in platform_modules, not this repository');
  }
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
      let specifier;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        specifier = node.moduleSpecifier;
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        specifier = node.arguments[0];
      }
      if (specifier && ts.isStringLiteral(specifier)) {
        const value = specifier.text;
        if (owner === 'web' && value.startsWith('node:')) {
          failures.push(`${relative(root, path)}: host API in web: ${value}`);
        }
        if (value.startsWith('@omniweaver/runtime') || value.startsWith('@omniweaver/collector-')) {
          failures.push(`${relative(root, path)}: removed legacy package import: ${value}`);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(ast);
  }
}

await scan(join(root, 'apps/web/src'), 'web');
await scan(join(root, 'apps/server/src'), 'server');

if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log('Module boundaries checked');
}
