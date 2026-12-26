import { connectPostgres } from '../apps/server/src/persistence/postgres.ts';
import { runMigrations } from '../apps/server/src/persistence/migrations.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Set DATABASE_URL to run database migrations.');
  process.exitCode = 1;
} else {
  const db = connectPostgres(databaseUrl);
  try {
    const res = await runMigrations(db);
    console.log(`Database schema ready (version ${res.currentVersion})`);
  } finally {
    await db.close();
  }
}
