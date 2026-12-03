export interface QueryResult {
  rows: Record<string, unknown>[];
}
export interface SqlSession {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  exec(sql: string): Promise<void>;
}
export interface Database extends SqlSession {
  transaction<T>(fn: (session: SqlSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
