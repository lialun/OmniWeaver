import pg from 'pg';
import type { Database, SqlSession } from './database.ts';

export function connectPostgres(connectionString: string, maxConnections = 5): Database {
  const pool = new pg.Pool({
    connectionString,
    max: maxConnections,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 15_000,
  });
  // pg emits idle-client errors separately from query rejections.
  pool.on('error', () => console.error('Database connection failed'));
  return {
    query: (sql, params) => pool.query(sql, params),
    exec: async (sql) => {
      await pool.query(sql);
    },
    async transaction(fn) {
      const client = await pool.connect();
      let connectionError: Error | undefined;
      const onConnectionError = (error: Error) => { connectionError = error; };
      client.on('error', onConnectionError);
      try {
        await client.query('BEGIN');
        const session: SqlSession = {
          query: (sql, params) => client.query(sql, params),
          exec: async (sql) => {
            await client.query(sql);
          },
        };
        const result = await fn(session);
        if (connectionError) throw connectionError;
        await client.query('COMMIT');
        return result;
      } catch (error) {
        if (!connectionError) await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.removeListener('error', onConnectionError);
        client.release(connectionError);
      }
    },
    close: () => pool.end(),
  };
}
