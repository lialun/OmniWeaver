import { readFile } from 'node:fs/promises';
import { connectPostgres } from '../apps/server/src/persistence/postgres.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Set DATABASE_URL in .env. See .env.example.');
  process.exitCode = 1;
} else {
  const db = connectPostgres(databaseUrl);
  try {
    await db.exec(
      await readFile(new URL('../apps/server/schema.sql', import.meta.url), 'utf8'),
    );
    console.log('Database schema applied');
  } finally {
    await db.close();
  }
}
