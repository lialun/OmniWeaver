import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSourceStorage } from '../src/source/storage.ts';

function measurements(
  readBytes: (id: string) => Promise<number>,
  readItems: () => Promise<[]> = async () => [],
) {
  return createSourceStorage(
    {
      sourceDataBytes: readBytes,
      sourceReferencedAssetIds: async function* () {},
      sourceFileItems: readItems,
    } as unknown as Parameters<typeof createSourceStorage>[0],
    {
      inspectSource: async () => ({ bytes: 0, count: 0, files: [] }),
    } as unknown as Parameters<typeof createSourceStorage>[1],
    {
      status: async () => null,
    } as unknown as Parameters<typeof createSourceStorage>[2],
  );
}

test('storage measurements retain different sources requested during an active pass', async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<number>();
  const seen: string[] = [];
  const storage = measurements(async (id) => {
    seen.push(id);
    if (id === 'first') {
      entered.resolve();
      return held.promise;
    }
    return 24;
  });
  const first = storage.schedule(['first']);
  try {
    await entered.promise;
    const later = storage.schedule(['first', 'second', 'second']);
    held.resolve(12);
    await Promise.all([first, later]);
    assert.deepEqual(seen, ['first', 'second']);
    assert.equal(storage.usage('first')?.dataBytes, 12);
    assert.equal(storage.usage('second')?.dataBytes, 24);
  } finally {
    held.resolve(12);
    await storage.close();
  }
});

test('storage measurements replace an invalidated active measurement with its newer request', async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<number>();
  let reads = 0;
  const storage = measurements(async () => {
    if (++reads === 1) {
      entered.resolve();
      return held.promise;
    }
    return 24;
  });
  const first = storage.schedule(['source']);
  try {
    await entered.promise;
    storage.invalidate('source');
    const newer = storage.schedule(['source']);
    held.resolve(12);
    await Promise.all([first, newer]);
    assert.equal(storage.usage('source')?.dataBytes, 24);
    assert.equal(reads, 2);
  } finally {
    held.resolve(12);
    await storage.close();
  }
});

test('storage measurements retain requests arriving between pass completion and owner cleanup', async () => {
  const entered = Promise.withResolvers<void>();
  const lastRead = Promise.withResolvers<[]>();
  const seen: string[] = [];
  let reads = 0;
  const storage = measurements(
    async (id) => {
      seen.push(id);
      return 12;
    },
    () => {
      if (++reads === 1) {
        entered.resolve();
        return lastRead.promise;
      }
      return Promise.resolve([]);
    },
  );
  const first = storage.schedule(['first']);
  try {
    await entered.promise;
    void lastRead.promise.then(() => {
      storage.schedule(['second']);
    });
    lastRead.resolve([]);
    await first;
    assert.deepEqual(seen, ['first', 'second']);
    assert.equal(storage.usage('second')?.dataBytes, 12);
  } finally {
    lastRead.resolve([]);
    await storage.close();
  }
});

test('storage measurements discard invalidated waiting sources and allow a later fresh request', async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<number>();
  const seen: string[] = [];
  const storage = measurements(async (id) => {
    seen.push(id);
    if (id === 'first') {
      entered.resolve();
      return held.promise;
    }
    return 24;
  });
  const first = storage.schedule(['first']);
  try {
    await entered.promise;
    storage.schedule(['second']);
    storage.invalidate('second');
    held.resolve(12);
    await first;
    assert.deepEqual(seen, ['first']);
    assert.equal(storage.usage('second'), null);
    await storage.schedule(['second']);
    assert.equal(storage.usage('second')?.dataBytes, 24);
  } finally {
    held.resolve(12);
    await storage.close();
  }
});

test('storage measurements close drains the current source and rejects waiting work', async () => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<number>();
  const seen: string[] = [];
  const storage = measurements(async (id) => {
    seen.push(id);
    entered.resolve();
    return held.promise;
  });
  storage.schedule(['first']);
  await entered.promise;
  storage.schedule(['second']);
  let closed = false;
  const closing = storage.close().then(() => {
    closed = true;
  });
  try {
    storage.schedule(['after-close']);
    await Promise.resolve();
    assert.equal(closed, false);
    held.resolve(12);
    await closing;
    assert.deepEqual(seen, ['first']);
    assert.equal(storage.usage('second'), null);
  } finally {
    held.resolve(12);
    await storage.close();
  }
});

test('storage measurements retain the last evidence on failure and continue independent sources', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const entered = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<number>();
  let reads = 0;
  const storage = measurements(async (id) => {
    if (id === 'first' && ++reads === 2) {
      entered.resolve();
      return failed.promise;
    }
    return id === 'first' ? 12 : 24;
  });
  try {
    await storage.schedule(['first']);
    const previous = storage.usage('first');
    assert.ok(previous);
    t.mock.timers.setTime(now + 61_000);
    const refresh = storage.schedule(['first']);
    await entered.promise;
    storage.schedule(['second']);
    failed.reject(new Error('Measurement fixture failure'));
    await refresh;
    assert.equal(storage.usage('first'), previous);
    assert.equal(storage.usage('first')?.measuredAt, previous.measuredAt);
    assert.equal(storage.usage('second')?.dataBytes, 24);
    await storage.schedule(['first']);
    assert.equal(reads, 2);
  } finally {
    failed.resolve(12);
    await storage.close();
  }
});
