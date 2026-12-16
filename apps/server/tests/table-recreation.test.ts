import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTableService,
  prepareTable,
  writeTable,
} from '../src/tables/service.ts';
import { setup } from './helpers.ts';

const original = {
  id: 'inventory',
  title: 'Old app',
  schema: { type: 'object' },
};
const replacement = { ...original, title: 'New app' };

test('recreating a table rejects previous owners even after a failed package installation', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const tables = createTableService(db);
  const first = await tables.save(original);
  assert.equal(first.revision, 1);
  const edited = await tables.save(
    { ...original, title: 'Edited' },
    first.revision,
  );
  assert.equal(edited.revision, 2);
  await tables.delete(original.id, edited.revision);
  await assert.rejects(
    db.transaction(async (tx) => {
      await writeTable(tx, prepareTable(replacement));
      throw new Error('fixture rollback');
    }),
    /fixture rollback/,
  );
  const next = await tables.save(replacement);
  assert.equal(next.revision, 3);
  for (const old of [first, edited]) {
    await assert.rejects(tables.save(original, old.revision), {
      code: 'TABLE_REVISION_CONFLICT',
    });
    await assert.rejects(tables.delete(original.id, old.revision), {
      code: 'TABLE_REVISION_CONFLICT',
    });
  }
  assert.equal((await tables.get(original.id)).title, replacement.title);
  await tables.delete(next.id, next.revision);
  assert.equal((await tables.save(original)).revision, 4);
  assert.equal(
    (await tables.save({ ...original, id: 'independent' })).revision,
    1,
  );
  assert.deepEqual(
    (await db.query('SELECT id FROM data_table_revision_floors')).rows,
    [],
  );
});

test('row versions and empty-table read guards cannot cross a table recreation', async (t) => {
  const { db } = await setup();
  t.after(() => db.close());
  const tables = createTableService(db);
  const { id, revision } = await tables.save(original);
  const empty = await tables.dataRevision(id);
  assert.equal(empty.revision, '0');
  await tables.putRow(id, 'x', { units: 1 });
  const old = await tables.getRow(id, 'x');
  await tables.deleteRow(id, 'x');
  await tables.delete(id, revision);
  await tables.save(replacement);
  await assert.rejects(
    tables.commitRows({
      tableVersions: [{ tableId: id, revision: empty.revision }],
      batches: [
        {
          tableId: id,
          operations: [
            {
              operation: 'put',
              key: 'x',
              value: { units: 3 },
              ifVersion: null,
            },
          ],
        },
      ],
    }),
    { code: 'DATA_ROW_VERSION_CONFLICT' },
  );
  await tables.putRow(id, 'x', { units: 2 });
  await assert.rejects(
    tables.applyRows(id, [
      { operation: 'delete', key: 'x', ifVersion: old!.version },
    ]),
    { code: 'DATA_ROW_VERSION_CONFLICT' },
  );
  assert.deepEqual((await tables.getRow(id, 'x'))?.value, { units: 2 });
});
