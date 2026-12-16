import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApiServer } from '../src/http/server.ts';
import {
  createPlatformTools,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import { setup } from './helpers.ts';
import { createAdapterService } from '../src/source/adapters.ts';
import { createCollectionStore } from '../src/persistence/collection-store.ts';
import type { Database } from '../src/persistence/database.ts';
import {
  createCollectorEngine,
  type CollectionStore,
} from '@omniweaver/collector-engine';

async function fixture() {
  const app = await setup();
  const token = 'adapter-fixture-owner-token-only';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tools = createPlatformTools({ engine: app.engine } as PlatformServices);
  const request = (key: string, method: string, value?: unknown, revision?:string) =>
    fetch(`${origin}/api/platform-adapters/${key}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(revision && {'if-match':JSON.stringify(revision)}),
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  const adapter = (
    code = 'export const entries = async () => [{externalId:"fixture",content:"Fixture"}];',
  ) => ({ name: 'Fixture', description: 'Shared protocol fixture', code });
  return {
    ...app,
    tools,
    request,
    adapter,
    async close() {
      await server.shutdown();
      await app.db.close();
    },
  };
}

test('HTTP adapter saves reject invalid code just like the shared tools', async () => {
  const f = await fixture();
  try {
    const response = await f.request(
      'fixture',
      'PUT',
      f.adapter('export const entries = ;'),
    );
    assert.equal(response.status, 400);
    assert.equal(await f.store.getPlatformAdapter('fixture'), undefined);
  } finally {
    await f.close();
  }
});

test('saving a shared adapter cannot remove an export used by a retained source', async () => {
  const f = await fixture();
  try {
    await f.tools.invoke('platform_adapters_save', {
      key: 'fixture',
      ...f.adapter(),
    });
    await f.engine.saveSource({
      name: 'Consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "import {entries} from '@omniweaver/adapters/fixture'; export default async()=>entries();",
    });
    await assert.rejects(
      f.tools.invoke('platform_adapters_save', {
        key: 'fixture',
        expectedUpdatedAt:(await f.store.getPlatformAdapter('fixture'))!.updatedAt,
        ...f.adapter('export const renamed = true;'),
      }),
    );
    assert.match(
      (await f.store.getPlatformAdapter('fixture'))!.code,
      /entries/,
    );
  } finally {
    await f.close();
  }
});

test('adapter deletion ignores quoted/commented imports and other keys sharing its prefix', async () => {
  const f = await fixture();
  try {
    await f.tools.invoke('platform_adapters_save', {
      key: 'fixture',
      ...f.adapter(),
    });
    await f.tools.invoke('platform_adapters_save', {
      key: 'fixture-other',
      ...f.adapter(),
    });
    await f.engine.saveSource({
      name: 'Other consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "// import {entries} from '@omniweaver/adapters/fixture';\nimport {entries} from '@omniweaver/adapters/fixture-other'; export default async()=>entries();",
    });
    const response = await f.request('fixture', 'DELETE',undefined,(await f.store.getPlatformAdapter('fixture'))!.updatedAt);
    assert.equal(response.status, 200);
    assert.ok(await f.store.getPlatformAdapter('fixture-other'));
  } finally {
    await f.close();
  }
});

test('an adapter key accepted by tools is addressable through HTTP', async () => {
  const f = await fixture();
  try {
    const key = 'fixture_' + 'a'.repeat(75);
    await f.tools.invoke('platform_adapters_save', { key, ...f.adapter() });
    assert.equal((await f.request(key, 'GET')).status, 200);
    assert.equal((await f.request(key, 'DELETE',undefined,(await f.store.getPlatformAdapter(key))!.updatedAt)).status, 200);
  } finally {
    await f.close();
  }
});

test('type-only adapter imports are resolved and protect their exported contracts', async () => {
  const f = await fixture();
  try {
    const adapters = createAdapterService(f.engine);
    const code =
      'export interface Entry { externalId:string;content:string; } export const entries=async():Promise<Entry[]>=>[];';
    await adapters.save({ key: 'fixture', ...f.adapter(code) });
    await f.engine.saveSource({
      name: 'Typed consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "import type {Entry} from '@omniweaver/adapters/fixture'; export default async()=>{const item:Entry={externalId:'fixture',content:'Fixture'};return [item];}",
    });
    const check = await adapters.validate({
      key: 'fixture',
      code: code.replace('externalId:string', 'externalId:number'),
    });
    assert.equal(check.ok, false);
    await assert.rejects(adapters.delete('fixture',(await adapters.get('fixture')).updatedAt), {
      code: 'ADAPTER_IN_USE',
    });
  } finally {
    await f.close();
  }
});

test('a literal template import resolves the database adapter and protects it from deletion', async () => {
  const f = await fixture();
  try {
    const adapters = createAdapterService(f.engine);
    await adapters.save({ key: 'fixture', ...f.adapter() });
    const source = await f.engine.saveSource({
      name: 'Literal template consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: 'export default async()=> (await import(`@omniweaver/adapters/fixture`)).entries();',
    });
    assert.equal((await f.engine.runSource(source.id)).status, 'succeeded');
    await assert.rejects(adapters.delete('fixture',(await adapters.get('fixture')).updatedAt), {
      code: 'ADAPTER_IN_USE',
    });
  } finally {
    await f.close();
  }
});

test('regular collection records the currently compiled adapter rather than the source save hash', async () => {
  const f = await fixture();
  try {
    const adapters = createAdapterService(f.engine);
    await adapters.save({ key: 'fixture', ...f.adapter() });
    const input = {
      name: 'Current code evidence',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "import {entries} from '@omniweaver/adapters/fixture'; export default async()=>entries();",
    };
    const source = await f.engine.saveSource(input);
    await adapters.save({
      key: 'fixture',
      expectedUpdatedAt:(await adapters.get('fixture')).updatedAt,
      ...f.adapter(
        'export const entries = async () => [{externalId:"updated",content:"Updated"}];',
      ),
    });
    const run = await f.engine.runSource(source.id);
    assert.equal(run.status, 'succeeded', run.error ?? undefined);
    assert.notEqual(run.codeHash, source.codeHash);
    const current = await f.engine.saveSource(input, source.id);
    assert.equal(run.codeHash, current.codeHash);
  } finally {
    await f.close();
  }
});

test('source creation rejects an adapter changed after compilation instead of committing a stale binding', async () => {
  const f = await fixture();
  try {
    await f.store.savePlatformAdapter('fixture', f.adapter());
    const entered = Promise.withResolvers<void>(),
      proceed = Promise.withResolvers<void>();
    const engine = createCollectorEngine({
      store: {
        ...f.store,
        async saveSource(...args) {
          entered.resolve();
          await proceed.promise;
          return f.store.saveSource(...args);
        },
      },
      capabilities: () => ({}),
    });
    const saving = engine.saveSource({
      name: 'Racing consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "import {entries} from '@omniweaver/adapters/fixture'; export default async()=>entries();",
    });
    try {
      await entered.promise;
      await createAdapterService(f.engine).save({
        key: 'fixture',
        expectedUpdatedAt:(await f.store.getPlatformAdapter('fixture'))!.updatedAt,
        ...f.adapter('export const renamed = true;'),
      });
      proceed.resolve();
      await assert.rejects(saving, { code: 'ADAPTER_CHANGED' });
      assert.equal((await f.store.listSources()).length, 0);
    } finally {
      proceed.resolve();
      await saving.catch(() => {});
    }
  } finally {
    await f.close();
  }
});

test('adapter save refuses an outdated validated consumer snapshot', async () => {
  const f = await fixture();
  try {
    await f.store.savePlatformAdapter('fixture', f.adapter());
    const source = await f.engine.saveSource({
      name: 'Old consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "import {entries} from '@omniweaver/adapters/fixture'; export default async()=>entries();",
    });
    const entered = Promise.withResolvers<void>(),
      proceed = Promise.withResolvers<void>();
    const engine = {
      ...f.engine,
      store: {
        ...f.store,
        async savePlatformAdapter(
          ...args: Parameters<CollectionStore['savePlatformAdapter']>
        ) {
          entered.resolve();
          await proceed.promise;
          return f.store.savePlatformAdapter(...args);
        },
      },
    };
    const saving = createAdapterService(engine).save({
      expectedUpdatedAt:(await f.store.getPlatformAdapter('fixture'))!.updatedAt,
      key: 'fixture',
      ...f.adapter('export const entries = async () => [];'),
    });
    try {
      await entered.promise;
      await f.db.query(
        "UPDATE sources SET config='{}',code=code||E'\\n// changed consumer',updated_at=$2 WHERE id=$1",
        [source.id, source.updatedAt],
      );
      proceed.resolve();
      await assert.rejects(saving, { code: 'ADAPTER_CHANGED' });
      assert.equal(
        (await f.store.getPlatformAdapter('fixture'))!.code,
        f.adapter().code,
      );
    } finally {
      proceed.resolve();
      await saving.catch(() => {});
    }
  } finally {
    await f.close();
  }
});

test('adapter validation does not disguise a storage outage as invalid source code', async () => {
  const f = await fixture();
  try {
    const outage = new Error('fixture storage unavailable');
    const adapters = createAdapterService({
      ...f.engine,
      store: {
        ...f.store,
        async listSources() {
          throw outage;
        },
      },
    });
    await assert.rejects(
      adapters.validate({ key: 'fixture', code: f.adapter().code }),
      (error) => error === outage,
    );
    await assert.rejects(
      adapters.save({ key: 'fixture', ...f.adapter() }),
      (error) => error === outage,
    );
    assert.equal(await f.store.getPlatformAdapter('fixture'), undefined);
  } finally {
    await f.close();
  }
});

function gateMutation(db: Database, statement: string) {
  const entered = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>();
  const database: Database = {
    ...db,
    transaction: (operation) =>
      db.transaction((tx) =>
        operation({
          ...tx,
          async query(sql, params) {
            if (sql.includes(statement)) {
              entered.resolve();
              await proceed.promise;
            }
            return tx.query(sql, params);
          },
        }),
      ),
  };
  return { database, entered, proceed };
}

for (const winner of ['source', 'deletion'] as const) {
  test(`adapter deletion and source binding serialize when ${winner} owns the transaction first`, async () => {
    const f = await fixture();
    const gate = gateMutation(
      f.db,
      winner === 'source'
        ? 'INSERT INTO sources('
        : 'DELETE FROM platform_adapters',
    );
    let source: Promise<unknown> | undefined,
      deletion: Promise<unknown> | undefined;
    try {
      await f.store.savePlatformAdapter('fixture', f.adapter());
      const store = createCollectionStore(gate.database);
      const engine = createCollectorEngine({ store, capabilities: () => ({}) });
      const input = {
        name: 'Concurrent consumer',
        type: 'custom',
        url: 'https://fixture.example',
        enabled: false,
        code: "import {entries} from '@omniweaver/adapters/fixture'; export default async()=>entries();",
      };
      const settle = <T>(promise: Promise<T>) =>
        promise.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
      const reviewed=(await f.store.getPlatformAdapter('fixture'))!.updatedAt;
      if (winner === 'source') {
        source = settle(engine.saveSource(input));
        await gate.entered.promise;
        deletion = settle(createAdapterService(f.engine).delete('fixture',reviewed));
      } else {
        deletion = settle(createAdapterService(engine).delete('fixture',reviewed));
        await gate.entered.promise;
        source = settle(f.engine.saveSource(input));
      }
      let finished = false;
      const loser = (winner === 'source' ? deletion : source).then(() => {
        finished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(finished, false);
      gate.proceed.resolve();
      await loser;
      if (winner === 'source') {
        assert.ok('value' in ((await source) as object));
        assert.equal(
          ((await deletion) as { error: { code: string } }).error.code,
          'ADAPTER_IN_USE',
        );
        assert.equal((await f.store.listSources()).length, 1);
        assert.ok(await f.store.getPlatformAdapter('fixture'));
      } else {
        assert.ok('value' in ((await deletion) as object));
        assert.equal(
          ((await source) as { error: { code: string } }).error.code,
          'ADAPTER_NOT_FOUND',
        );
        assert.equal((await f.store.listSources()).length, 0);
        assert.equal(await f.store.getPlatformAdapter('fixture'), undefined);
      }
    } finally {
      gate.proceed.resolve();
      await Promise.allSettled([source, deletion]);
      await f.close();
    }
  });
}

test('cancelled adapter validation cannot proceed to publication', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>();
  let saving: Promise<unknown> | undefined;
  try {
    await f.store.savePlatformAdapter('fixture', f.adapter());
    await f.engine.saveSource({
      name: 'Cancellation consumer',
      type: 'custom',
      url: 'https://fixture.example',
      enabled: false,
      code: "import {entries} from '@omniweaver/adapters/fixture'; export default async()=>entries();",
    });
    const controller = new AbortController();
    const adapters = createAdapterService({
      ...f.engine,
      async validateAdapterBinding(...args) {
        await f.engine.validateAdapterBinding(...args);
        entered.resolve();
        await proceed.promise;
      },
    });
    saving = adapters.save(
      { key: 'fixture', expectedUpdatedAt:(await adapters.get('fixture')).updatedAt, ...f.adapter('export const entries=async()=>[];') },
      controller.signal,
    );
    await entered.promise;
    controller.abort();
    proceed.resolve();
    await assert.rejects(saving, { code: 'EXECUTION_CANCELLED' });
    assert.equal(
      (await f.store.getPlatformAdapter('fixture'))!.code,
      f.adapter().code,
    );
  } finally {
    proceed.resolve();
    await saving?.catch(() => {});
    await f.close();
  }
});

test('adapter publication returns the stored revision and stale edits and deletes cannot replace reused keys', async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  const key='revision-test';
  const input={key,...f.adapter()};
  const created=await f.tools.invoke('platform_adapters_save',input) as {updatedAt:string};
  const read=await f.request(key,'GET');
  assert.equal(read.headers.get('etag'),JSON.stringify(created.updatedAt));
  assert.equal((await read.json()).updatedAt,created.updatedAt);
  await assert.rejects(f.tools.invoke('platform_adapters_save',input),{code:'ADAPTER_CHANGED'});
  const old={key,expectedUpdatedAt:created.updatedAt};
  const edited=await f.tools.invoke('platform_adapters_save',{...input,...old,name:'Updated'}) as {updatedAt:string};
  assert.notEqual(edited.updatedAt,created.updatedAt);
  await assert.rejects(f.tools.invoke('platform_adapters_delete',old),{code:'ADAPTER_CHANGED'});
  assert.equal((await f.request(key,'DELETE',undefined,edited.updatedAt)).status,200);
  await f.tools.invoke('platform_adapters_save',input);
  assert.equal((await f.request(key,'DELETE',undefined,edited.updatedAt)).status,409);
  assert.equal((await f.store.getPlatformAdapter(key))!.name,input.name);
});

test('one full collector serves independent sources and a reviewed update rejects changes to the consumer set', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const key = 'team-feed';
  const code =
    "import type { CollectorContext } from '@omniweaver/collector-sdk'; export async function collect(ctx:CollectorContext){return [{externalId:'first',content:ctx.sourceUrl}]}";
  const inspect = async (offset = 0) =>
    (await f.tools.invoke('platform_adapters_validate', {
      key,
      code,
      asCollector: true,
      offset,
      limit: 1,
    })) as {
      ok: boolean;
      review: string;
      total: number;
      collectorCode: string;
      nextOffset: number | null;
      consumers: { id: string; name: string }[];
    };
  const invalid = (await f.tools.invoke('platform_adapters_validate', {
    key,
    code: 'export const collect = async()=>42',
    asCollector: true,
  })) as { ok: boolean };
  assert.equal(invalid.ok, false);
  const empty = await inspect();
  assert.equal(empty.ok, true);
  assert.equal(empty.total, 0);
  const saved = (await f.tools.invoke('platform_adapters_save', {
    key,
    ...f.adapter(code),
    expectedReview: empty.review,
  })) as { updatedAt: string };
  const create = (name: string) =>
    f.engine.saveSource({
      name,
      type: 'custom',
      url: 'https://fixture.example/' + name,
      enabled: false,
      config: { secretPlaceholder: 'never-in-review' },
      code: empty.collectorCode,
    });
  const one = await create('a');
  const reviewed = await inspect();
  assert.equal(reviewed.total, 1);
  const two = await create('b');
  const update = (review: string, source = code) =>
    f.tools.invoke('platform_adapters_save', {
      key,
      ...f.adapter(source),
      expectedUpdatedAt: saved.updatedAt,
      expectedReview: review,
    });
  await assert.rejects(update(reviewed.review), { code: 'ADAPTER_CHANGED' });
  const first = await inspect();
  const second = await inspect(first.nextOffset!);
  assert.equal(first.review, second.review);
  assert.equal(second.nextOffset, null);
  assert.deepEqual(
    [...first.consumers, ...second.consumers].map((x) => x.id).sort(),
    [one.id, two.id].sort(),
  );
  assert.ok(!JSON.stringify(first).includes('never-in-review'));
  await assert.rejects(update(first.review, code + '\n// unreviewed'), {
    code: 'ADAPTER_CHANGED',
  });
  await f.engine.saveSource({name:'b changed',type:'custom',url:two.url,enabled:false,code:empty.collectorCode},two.id);
  await assert.rejects(update(first.review), {code:'ADAPTER_CHANGED'});
  const http=await f.request(key+'/validate','POST',{code,asCollector:true});
  assert.equal(http.status,200);
  const latest=await http.json();
  assert.equal(latest.collectorCode,empty.collectorCode);
  await update(latest.review);
  for (const source of [one, two]) {
    assert.equal((await f.engine.runSource(source.id)).status, 'succeeded');
    const [item] = await f.store.listItems(source.id, 1, 0);
    assert.equal(item.content, source.url);
  }
});

test('a shared collector transfers as data through HTTP and AI without adopting source records or replacing the target', async t=>{
  const source=await fixture(),target=await fixture();
  t.after(async()=>{await source.close();await target.close()});
  const key='transfer-feed';
  const code="import type {CollectorContext} from '@omniweaver/collector-sdk';export async function collect(ctx:CollectorContext){return [{externalId:'test',content:ctx.sourceUrl}]}";
  const definition={key,...source.adapter(code)};
  const review=await source.tools.invoke('platform_adapters_validate',{key,code,asCollector:true}) as {review:string;collectorCode:string};
  await source.tools.invoke('platform_adapters_save',{...definition,expectedReview:review.review});
  const consumer=await source.engine.saveSource({name:'Private source',type:'custom',enabled:false,url:'https://original.example/',code:review.collectorCode});
  const file=await source.tools.invoke('platform_adapters_get',{key,portable:true});
  assert.deepEqual(file,{format:'omniweaver.adapter/1',definition});
  assert.deepEqual(await (await source.request(key+'?portable=1','GET')).json(),file);
  const page=await source.tools.invoke('platform_resources_read',{uri:'omniweaver://adapters/'+key+'/package'}) as {content:string};
  assert.deepEqual(JSON.parse(page.content),file);
  assert.ok(!page.content.includes(consumer.id));
  const check=await (await target.request(key+'/validate','POST',{code,asCollector:true})).json();
  assert.equal(check.total,0);
  const request={...definition,expectedReview:check.review,expectedUpdatedAt:null};
  assert.equal((await target.request(key,'PUT',request)).status,200);
  assert.equal((await target.request(key,'PUT',request)).status,409);
  assert.equal((await target.store.listSources()).length,0);
  const next=await target.engine.saveSource({name:'Target',type:'custom',url:'https://target.example/feed',enabled:false,code:check.collectorCode});
  assert.equal((await target.engine.runSource(next.id)).status,'succeeded');
  assert.equal((await target.store.listItems(next.id,1,0))[0].content,next.url);
});
