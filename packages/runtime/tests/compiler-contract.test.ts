import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, type CompileContract } from '../src/index.ts';

const contract: CompileContract = {
  moduleName: '@fixture/sdk',
  declarations: 'export interface Context { read(): Promise<string> }',
  entryCheck:
    "import entry from './entry.js';import type {Context} from '@fixture/sdk';const checked:(ctx:Context)=>string|Promise<string>=entry;",
};

for (const [name, source] of [
  [
    'native global',
    "import type {Context} from '@fixture/sdk/typo';export default async(ctx:Context)=>{void process.version;return ctx.notDeclared();}",
  ],
  [
    'ordinary property name',
    "import type {Context} from '@fixture/sdk/typo';const value={process:1};export default async(ctx:Context)=>ctx.notDeclared();",
  ],
  [
    'unrelated native dependency',
    "import fs from 'node:fs';import type {Context} from '@fixture/sdk/typo';export default async(ctx:Context)=>ctx.notDeclared();",
  ],
  [
    'undeclared namespace',
    'export default async(ctx:MissingNamespace.Context):Promise<string>=>{void process.version;return ctx.notDeclared();}',
  ],
] as const) {
  test(`native compilation retains SDK contract errors with ${name}`, async () => {
    await assert.rejects(compile(source, contract), /TYPE_ERROR/);
  });
}

test('a supplied dynamic module cannot replace the trusted contract', async () => {
  await assert.rejects(
    compile(
      "import type {Context} from '@fixture/sdk';export default async(ctx:Context)=>ctx.notDeclared();",
      contract,
      {
        modules: { '@fixture/sdk': 'export type Context=any;' },
      },
    ),
    /TYPE_ERROR/,
  );
});

for (const name of ['./entry.js', 'omniweaver-entry']) {
  test(`a supplied dynamic module cannot replace the trusted entry ${name}`, async () => {
    const source =
      name === './entry.js'
        ? 'export default async()=>({notAString:true});'
        : "import {answer} from 'omniweaver-entry';export default async()=>answer;";
    await assert.rejects(
      compile(source, contract, {
        modules: {
          [name]:
            "export const answer:string='ok';export default async()=> 'ok';",
        },
      }),
      /TYPE_ERROR/,
    );
  });
}

test('a native import cannot hide a broken trusted entry check', async () => {
  await assert.rejects(
    compile('export default async()=>String(process.version);', {
      ...contract,
      entryCheck:
        "import entry from './entry.js';import type {Context} from '@fixture/sdk/typo';const checked:(ctx:Context)=>string|Promise<string>=entry;",
    }),
    /TYPE_ERROR/,
  );
});

test('native syntax in a dynamic module does not disable that module contract checking', async () => {
  await assert.rejects(
    compile("import run from 'dynamic-fixture';export default run;", contract, {
      modules: {
        'dynamic-fixture':
          "import type {Context} from '@fixture/sdk/typo';export default async(ctx:Context)=>{void process.version;return ctx.notDeclared();}",
      },
    }),
    /TYPE_ERROR/,
  );
});

test('native builtins and declared external types remain guest imports with a typed SDK context', async () => {
  const prepared = await compile(
    "import fs from 'node:fs';import type * as External from 'fixture-native-package';import type {Context} from '@fixture/sdk';export default async(ctx:Context):Promise<string>=>{const value=null as unknown as External.Reply;void value;void fs.existsSync;return ctx.read();}",
    contract,
    {
      dependencies: { 'fixture-native-package': '1.0.0' },
    },
  );
  assert.equal(prepared.dependencies?.['fixture-native-package'], '1.0.0');
  await assert.rejects(
    compile(
      "import fs from 'node:fs';import type {Context} from '@fixture/sdk';export default async(ctx:Context)=>ctx.notDeclared();",
      contract,
    ),
    /TYPE_ERROR/,
  );
});

test('NodeJS annotations do not depend on an unrelated process identifier', async () => {
  const prepared = await compile(
    "import type {Context} from '@fixture/sdk';export default async(ctx:Context):Promise<string>=>{const timer=null as unknown as NodeJS.Timeout;void timer;return ctx.read();}",
    contract,
  );
  assert.deepEqual(prepared.dependencies, {});
});

for (const name of ['constructor', '__proto__', 'ordinary-fixture-package']) {
  test(`automatic dependency registration owns the accepted package root ${name}`, async () => {
    const source = `import dependency from ${JSON.stringify(name + '/entry.js')};export default async()=>{void dependency;return 'ok';}`;
    const automatic = await compile(source, contract);
    assert.ok(automatic.dependencies);
    assert.equal(Object.hasOwn(automatic.dependencies, name), true);
    assert.equal(
      new Map(Object.entries(automatic.dependencies)).get(name),
      'latest',
    );
    const pinned = await compile(source, contract, {
      dependencies: Object.fromEntries([[name, '1.2.3']]),
    });
    assert.equal(
      new Map(Object.entries(pinned.dependencies ?? {})).get(name),
      '1.2.3',
    );
    assert.equal(Object.getPrototypeOf(pinned.dependencies), Object.prototype);
    assert.equal(
      Object.hasOwn(Object.prototype, 'ordinary-fixture-package'),
      false,
    );
  });
}
