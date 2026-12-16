import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollectorEngine, sourceAdapterKeys } from '../src/index.ts';
import type { CollectionStore } from '../src/persistence.ts';

test('adapter dependency scope comes from syntax, not comments or quoted code', async () => {
  assert.deepEqual(
    await sourceAdapterKeys(`
    // import { ignored } from '@omniweaver/adapters/comment';
    /* import { ignored } from '@omniweaver/adapters/block'; */
    const text = "import { ignored } from '@omniweaver/adapters/string';";
    const template = \`import { ignored } from '@omniweaver/adapters/template';\`;
    import { entries as collect } from '@omniweaver/adapters/actual';
    export default async () => collect();
  `),
    ['actual'],
  );
});

test('nonexistent imports in comments neither load adapters nor authorize an override', async () => {
  let lookups = 0;
  const engine = createCollectorEngine({
    store: {
      getPlatformAdapter: async () => {
        lookups++;
        return undefined;
      },
      saveSource: async (_input: unknown, codeHash: string) => ({ codeHash }),
    } as unknown as CollectionStore,
    capabilities: () => ({}),
  });
  const source = {
    name: 'No adapter dependency',
    url: 'https://example.com',
    type: 'custom',
    code: "// import { unused } from '@omniweaver/adapters/unrelated';\nexport default async () => [];",
  };
  await engine.saveSource(source);
  assert.equal(lookups, 0);
  await assert.rejects(
    engine.preview(source, undefined, undefined, {
      key: 'unrelated',
      code: 'export const unused = true;',
    }),
    { code: 'REPAIR_SCOPE_DENIED' },
  );
});

test('adapter preparation uses current database modules with isolated names and named aliases', async () => {
  let code = `import type {CollectorContext} from '@omniweaver/collector-sdk';
    const config = 'first'; export async function entries(ctx:CollectorContext) { return [{ externalId:config }]; }`;
  const engine = createCollectorEngine({
    store: {
      getPlatformAdapter: async (key: string) =>
        key === 'fixture' ? { key, code } : undefined,
      saveSource: async (_input: unknown, codeHash: string) => ({ codeHash }),
    } as unknown as CollectionStore,
    capabilities: () => ({}),
  });
  const source = `import type {CollectorContext} from '@omniweaver/collector-sdk';
    import { entries as collect } from '@omniweaver/adapters/fixture';
    const config = 'source'; export default async function(ctx:CollectorContext) { return collect(ctx); }`;
  const save = (code: string) =>
    engine.saveSource({
      name: 'Fixture',
      url: 'https://example.com',
      type: 'custom',
      code,
    });
  const before = await save(source);
  code = code.replace("'first'", "'second'");
  const after = await save(source);
  assert.notEqual(before.codeHash, after.codeHash);
  await assert.rejects(save(source.replace('/fixture', '/absent')), {
    code: 'ADAPTER_NOT_FOUND',
  });
  await assert.rejects(
    save(source.replace('entries as collect', 'missing as collect')),
    /TYPE_ERROR.*no exported member/,
  );
});
