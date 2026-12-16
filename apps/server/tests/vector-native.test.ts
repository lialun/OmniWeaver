import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { testDatabase } from './helpers.ts';
import { createTableService } from '../src/tables/service.ts';

test(
  'native vector projection upgrades tiny rows without business changes and preserves exact scale ranking',
  {
    skip: !process.env.OMNIWEAVER_POSTGRES_SMOKE_ADMIN,
  },
  async () => {
    const db = await testDatabase();
    const schema = await readFile(
      new URL('../schema.sql', import.meta.url),
      'utf8',
    );
    try {
      await db.exec(schema);
      const native = Boolean(
        (
          await db.query(
            "SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname='vector') AS enabled",
          )
        ).rows[0].enabled,
      );
      assert.equal(
        native,
        true,
        'run this lifecycle case with the pgvector PostgreSQL image',
      );
      const tables = createTableService(db);
      await tables.save({
        id: 'native_vectors',
        title: 'Native',
        schema: { type: 'object' },
      });
      const space = 'e'.repeat(64);
      // Simulate a stored legacy projection that failed to represent tiny vectors.
      await db.exec(
        "CREATE OR REPLACE FUNCTION logical_row_embedding(value jsonb) RETURNS vector LANGUAGE sql IMMUTABLE STRICT AS 'SELECT NULL::vector'; COMMENT ON COLUMN data_rows.search_embedding IS 'legacy';",
      );
      for (const [key, embedding] of [
        ['normal', [1, 0]],
        ['tiny', [1e-200, 0]],
        ['mixed', [1, 1e-200]],
        ['diagonal', [1e-200, 1e-200]],
      ] as const)
        await tables.putRow('native_vectors', key, {
          embeddingSpace: space,
          embedding,
        });
      const snapshot = async () => ({
        rows: (
          await db.query(
            "SELECT key,value,version::text,updated_at FROM data_rows WHERE table_id='native_vectors' ORDER BY key",
          )
        ).rows,
        revision: (await tables.dataRevision('native_vectors')).revision,
        changes: (
          await db.query(
            'SELECT sequence::text FROM data_changes ORDER BY sequence',
          )
        ).rows,
      });
      const before = await snapshot();
      assert.equal(
        Number(
          (
            await db.query(
              'SELECT count(*) AS n FROM data_rows WHERE search_embedding IS NULL',
            )
          ).rows[0].n,
        ),
        4,
      );
      await db.exec(schema);
      assert.deepEqual(await snapshot(), before);
      assert.equal(
        Number(
          (
            await db.query(
              'SELECT count(*) AS n FROM data_rows WHERE search_embedding IS NOT NULL',
            )
          ).rows[0].n,
        ),
        4,
      );
      const results = await tables.searchVectors({
        tableId: 'native_vectors',
        space,
        vector: [1e-200, 0],
      });
      assert.equal(results.compared, 4);
      for (const key of ['normal', 'tiny', 'mixed'])
        assert.ok(
          Math.abs(results.items.find((item) => item.key === key)!.score - 1) <
            1e-6,
        );
      assert.ok(
        Math.abs(
          results.items.find((item) => item.key === 'diagonal')!.score -
            Math.SQRT1_2,
        ) < 1e-6,
      );
      await db.exec(schema);
      assert.deepEqual(await snapshot(), before);
    } finally {
      await db.close();
    }
  },
);
