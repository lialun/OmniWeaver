import { z } from 'zod';
import type { Database, SqlSession } from '../persistence/database.ts';

export class DbError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export const DATA_SCHEMA = 'app_data';
export const EXT_SCHEMA = 'extensions';

const RESERVED_IDENTIFIERS = new Set([
  'select', 'from', 'where', 'table', 'index', 'user', 'order', 'group',
  'limit', 'offset', 'insert', 'update', 'delete', 'drop', 'alter', 'create',
  'primary', 'foreign', 'references', 'default', 'null', 'true', 'false',
]);

export const pgIdentifier = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/, '标识符必须使用小写 snake_case（字母开头，仅含小写字母、数字和下划线）')
  .refine((name) => !RESERVED_IDENTIFIERS.has(name), '不能使用 SQL 保留字作为表名或列名');

const ALLOWED_TYPES = new Set([
  'text',
  'integer',
  'bigint',
  'smallint',
  'numeric',
  'double precision',
  'real',
  'boolean',
  'timestamptz',
  'date',
  'uuid',
  'jsonb',
  'text[]',
  'integer[]',
  'real[]',
  'double precision[]',
  'vector',
]);

export const pgColumnType = z
  .string()
  .trim()
  .toLowerCase()
  .refine(
    (t) =>
      ALLOWED_TYPES.has(t) ||
      /^numeric\(\d{1,2},\s*\d{1,2}\)$/.test(t) ||
      /^varchar\(\d{1,4}\)$/.test(t) ||
      /^vector\(\d{1,4}\)$/.test(t),
    `不支持的字段类型。允许的类型: ${[...ALLOWED_TYPES].join(', ')}, numeric(p,s), varchar(n), vector(n)`,
  );

export const columnDefSchema = z
  .object({
    name: pgIdentifier,
    type: pgColumnType,
    nullable: z.boolean().default(false),
    default: z.string().trim().max(120).optional(),
    primaryKey: z.boolean().optional(),
    unique: z.boolean().optional(),
    comment: z.string().trim().min(2, '每个字段必须提供有意义的注释（至少 2 个字符）').max(300),
  })
  .strict();

export const indexDefSchema = z
  .object({
    columns: z.array(pgIdentifier).min(1).max(6),
    unique: z.boolean().default(false),
    method: z.enum(['btree', 'gin', 'hnsw']).default('btree'),
    where: z.string().trim().max(200).optional(),
  })
  .strict();

export const declarativeTableSchema = z
  .object({
    table: pgIdentifier,
    comment: z.string().trim().min(4, '建表必须提供清晰的业务表注释（至少 4 个字符）').max(500),
    columns: z.array(columnDefSchema).min(1).max(64),
    primaryKey: z.array(pgIdentifier).min(1).max(6).optional(),
    indexes: z.array(indexDefSchema).max(16).optional(),
  })
  .strict();

export type DeclarativeTableDef = z.output<typeof declarativeTableSchema>;

export const sqlQueryInput = z
  .object({
    sql: z.string().trim().min(1).max(16_384).describe('Read-only SQL SELECT/WITH query targeting app_data tables.'),
    params: z.array(z.json()).max(64).default([]).describe('Positional query parameters ($1, $2, ...).'),
    limit: z.number().int().min(1).max(500).default(100).describe('Maximum number of rows to return (1-500, default 100).'),
  })
  .strict();

export const sqlExecInput = z
  .object({
    sql: z.string().trim().min(1).max(16_384).describe('Parameterized SQL mutation statement targeting app_data tables.'),
    params: z.array(z.json()).max(64).default([]).describe('Positional query parameters ($1, $2, ...).'),
  })
  .strict();

export const sqlExplainInput = z
  .object({
    sql: z.string().trim().min(1).max(16_384).describe('SQL query to analyze with PostgreSQL EXPLAIN (no mutation executed).'),
    params: z.array(z.json()).max(64).default([]).describe('Positional query parameters ($1, $2, ...).'),
  })
  .strict();

export function quoteIdent(ident: string): string {
  pgIdentifier.parse(ident);
  return `"${ident}"`;
}

function quoteLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

const SAFE_DEFAULT_RE =
  /^(?:clock_timestamp\(\)|now\(\)|gen_random_uuid\(\)|true|false|-?\d+(?:\.\d+)?|'[^']*'|'\{\}'::jsonb|'\[\]'::jsonb|ARRAY\[\]::text\[\])$/i;

function validateDefaultExpr(expr: string): string {
  if (!SAFE_DEFAULT_RE.test(expr.trim())) {
    throw new DbError(
      'DB_DEFAULT_INVALID',
      `不支持的默认值表达式: ${expr}（仅允许常量、true/false、数字、单引号字符串、clock_timestamp()、now()、gen_random_uuid() 或空 JSONB/数组）。`,
    );
  }
  return expr.trim();
}

function stripSqlCommentsAndStrings(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");
}

const SQL_SKIP_KEYWORDS = new Set([
  'lateral', 'only', 'select', 'where', 'on', 'using', 'set', 'values', 'returning',
  'as', 'inner', 'left', 'right', 'full', 'cross', 'outer', 'natural', 'join',
]);

const FROM_EXPR_FUNCTIONS = new Set(['extract', 'trim', 'btrim', 'ltrim', 'rtrim', 'substring', 'position', 'overlay']);

/**
 * Extracts physical `app_data` table names referenced by a SQL statement while accurately ignoring:
 * - CTE aliases declared in `WITH [RECURSIVE] name AS (...)`
 * - `EXTRACT(... FROM ...)`, `TRIM(... FROM ...)`, `SUBSTRING(... FROM ...)`
 * - `IS [NOT] DISTINCT FROM`
 * - Table-valued set-returning functions (`FROM unnest(...)`, `FROM jsonb_array_elements(...)`)
 */
export function extractSqlTables(sql: string): string[] {
  const cleaned = stripSqlCommentsAndStrings(sql);
  // Tokenize words, quoted identifiers, and single punctuation chars
  const tokenRe = /"([a-zA-Z0-9_]+)"|([a-zA-Z_][a-zA-Z0-9_]*)|([(),.])|\S/g;
  const tokens: Array<{ value: string; lower: string; isIdent: boolean }> = [];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    if (m[1] !== undefined) {
      tokens.push({ value: m[1], lower: m[1].toLowerCase(), isIdent: true });
    } else if (m[2] !== undefined) {
      tokens.push({ value: m[2], lower: m[2].toLowerCase(), isIdent: true });
    } else {
      tokens.push({ value: m[0], lower: m[0].toLowerCase(), isIdent: false });
    }
  }

  const cteNames = new Set<string>();
  const parenCallStack: string[] = [];

  // Pass 1: collect all CTE names (`WITH [RECURSIVE] cte1 [(...)] AS (...), cte2 AS (...)`)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.lower !== 'with') continue;
    let j = i + 1;
    if (j < tokens.length && tokens[j].lower === 'recursive') j++;
    while (j < tokens.length) {
      const nameTok = tokens[j];
      if (!nameTok.isIdent) break;
      const candidateCte = nameTok.lower;
      j++;
      // Optional column list: `cte(col1, col2)`
      if (j < tokens.length && tokens[j].value === '(') {
        let depth = 1;
        j++;
        while (j < tokens.length && depth > 0) {
          if (tokens[j].value === '(') depth++;
          else if (tokens[j].value === ')') depth--;
          j++;
        }
      }
      if (j < tokens.length && tokens[j].lower === 'as') {
        j++;
        if (j < tokens.length && (tokens[j].lower === 'materialized' || tokens[j].lower === 'not')) {
          if (tokens[j].lower === 'not') j++;
          if (j < tokens.length && tokens[j].lower === 'materialized') j++;
        }
        if (j < tokens.length && tokens[j].value === '(') {
          cteNames.add(candidateCte);
          let depth = 1;
          j++;
          while (j < tokens.length && depth > 0) {
            if (tokens[j].value === '(') depth++;
            else if (tokens[j].value === ')') depth--;
            j++;
          }
          if (j < tokens.length && tokens[j].value === ',') {
            j++;
            continue;
          }
        }
      }
      break;
    }
  }

  // Pass 2: collect physical tables after FROM / JOIN / UPDATE / INSERT INTO / DELETE FROM
  const tables = new Set<string>();
  function readTableTarget(startIdx: number): number {
    let idx = startIdx;
    while (idx < tokens.length && (tokens[idx].lower === 'only' || tokens[idx].lower === 'lateral')) {
      idx++;
    }
    if (idx >= tokens.length || !tokens[idx].isIdent) return idx;

    let ident = tokens[idx].lower;
    if (
      ident === DATA_SCHEMA &&
      idx + 2 < tokens.length &&
      tokens[idx + 1].value === '.' &&
      tokens[idx + 2].isIdent
    ) {
      idx += 2;
      ident = tokens[idx].lower;
    }

    // If immediately followed by `(`, it is a set-returning SQL function call (e.g. unnest(...))
    if (idx + 1 < tokens.length && tokens[idx + 1].value === '(') {
      return idx + 1;
    }
    if (!SQL_SKIP_KEYWORDS.has(ident) && !cteNames.has(ident)) {
      tables.add(ident);
    }
    return idx + 1;
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.value === '(') {
      const prev = i > 0 && tokens[i - 1].isIdent ? tokens[i - 1].lower : '';
      parenCallStack.push(prev);
      continue;
    }
    if (tok.value === ')') {
      parenCallStack.pop();
      continue;
    }

    if (tok.lower === 'from') {
      // Ignore `IS [NOT] DISTINCT FROM`
      if (i >= 2 && tokens[i - 1].lower === 'distinct') {
        const before = tokens[i - 2].lower;
        if (before === 'is' || before === 'not') continue;
      }
      // Ignore `EXTRACT(... FROM ...)`, `TRIM(... FROM ...)`, `SUBSTRING(... FROM ...)`
      const enclosingFn = parenCallStack[parenCallStack.length - 1] ?? '';
      if (FROM_EXPR_FUNCTIONS.has(enclosingFn)) continue;

      let cursor = readTableTarget(i + 1);
      // Handle comma-separated tables in FROM a [AS x], b [AS y]
      let parenDepth = 0;
      while (cursor < tokens.length) {
        const t = tokens[cursor];
        if (t.value === '(') {
          parenDepth++;
          cursor++;
          continue;
        }
        if (t.value === ')') {
          if (parenDepth === 0) break;
          parenDepth--;
          cursor++;
          continue;
        }
        if (parenDepth === 0) {
          if (
            ['where', 'join', 'inner', 'left', 'right', 'full', 'cross', 'group', 'order', 'limit', 'offset', 'having', 'union', 'intersect', 'except', 'window', 'returning', 'set'].includes(
              t.lower,
            )
          ) {
            break;
          }
          if (t.value === ',') {
            cursor = readTableTarget(cursor + 1);
            continue;
          }
        }
        cursor++;
      }
      continue;
    }

    if (tok.lower === 'join') {
      readTableTarget(i + 1);
      continue;
    }

    if (tok.lower === 'into' && i > 0 && tokens[i - 1].lower === 'insert') {
      readTableTarget(i + 1);
      continue;
    }

    if (tok.lower === 'update') {
      // Ignore `ON CONFLICT ... DO UPDATE SET`
      if (i > 0 && tokens[i - 1].lower === 'do') continue;
      // Ignore `FOR UPDATE`
      if (i > 0 && tokens[i - 1].lower === 'for') continue;
      readTableTarget(i + 1);
    }
  }

  return [...tables];
}

function assertSafeDataSql(
  sql: string,
  mode: 'read' | 'write',
  allowedTables?: ReadonlySet<string>,
): { targetTable?: string; op?: string; referencedTables: string[] } {
  const cleaned = stripSqlCommentsAndStrings(sql).trim().replace(/;+\s*$/, '');
  if (!cleaned) throw new DbError('DB_SQL_INVALID', 'SQL 不能为空。');
  if (cleaned.includes(';')) {
    throw new DbError('DB_SQL_MULTI_STATEMENT', '禁止一次执行多条 SQL 语句。');
  }
  const lower = cleaned.toLowerCase();

  if (
    /\b(public|pg_catalog|information_schema|pg_toast)\s*\./i.test(cleaned) ||
    /\b(set\s+search_path|alter\s+role|create\s+role|copy\s+|pg_read_file|pg_ls_dir|dblink|lo_import|lo_export)\b/i.test(cleaned)
  ) {
    throw new DbError(
      'DB_ACCESS_DENIED',
      '禁止访问平台系统 Schema（public/pg_catalog）或执行管理级 SQL。所有业务表均位于 app_data Schema，请直接写表名。',
    );
  }

  const referencedTables = extractSqlTables(sql);
  if (allowedTables) {
    for (const tbl of referencedTables) {
      if (!allowedTables.has(tbl)) {
        throw new DbError(
          'TABLE_NOT_OWNED',
          `越权访问表 "${tbl}" 被拒绝：当前应用仅允许访问自身声明拥有的表 (${[...allowedTables].join(', ') || '无'})，跨应用读写请通过虚拟 import 调用所有者应用的公开接口。`,
        );
      }
    }
  }

  if (mode === 'read') {
    if (!/^(select|with)\b/i.test(lower)) {
      throw new DbError('DB_READONLY_REQUIRED', 'db_query 仅允许执行只读 SELECT / WITH 查询。');
    }
    if (/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i.test(lower)) {
      throw new DbError('DB_READONLY_REQUIRED', 'db_query 禁止包含写操作或 DDL 关键字。');
    }
    return { referencedTables };
  }

  const writeMatch = /^(insert\s+into|update|delete\s+from)\s+(?:app_data\.)?"?([a-z][a-z0-9_]*)"?/i.exec(cleaned);
  if (!writeMatch) {
    throw new DbError(
      'DB_WRITE_INVALID',
      'db.exec 仅允许参数化 INSERT INTO / UPDATE / DELETE FROM（表结构必须通过应用 manifest.tables 或 datasets 声明式管理）。',
    );
  }
  if (/\b(drop|alter|create|truncate|grant|revoke)\b/i.test(lower)) {
    throw new DbError('DB_DDL_NOT_ALLOWED', 'db.exec 禁止执行 DDL。');
  }
  const opWord = writeMatch[1].toLowerCase().split(/\s+/)[0];
  const targetTable = writeMatch[2].toLowerCase();
  if (allowedTables && !allowedTables.has(targetTable)) {
    throw new DbError(
      'TABLE_NOT_OWNED',
      `越权写入表 "${targetTable}" 被拒绝：该表不属于当前应用。`,
    );
  }
  return { targetTable, op: opWord, referencedTables };
}

function normalizePgValue(value: unknown): unknown {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Array.isArray(value)) return value.map(normalizePgValue);
  return value;
}

function normalizePgRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = normalizePgValue(v);
  }
  return out;
}

function makeIndexName(table: string, columns: string[], unique: boolean): string {
  const prefix = unique ? 'uq' : 'idx';
  const raw = `${prefix}_${table}_${columns.join('_')}`;
  return raw.slice(0, 63);
}

function collectPlanFindings(node: Record<string, unknown>, findings: string[] = []): string[] {
  const nodeType = String(node['Node Type'] ?? '');
  const relation = node['Relation Name'] ? String(node['Relation Name']) : '';
  const filter = node['Filter'] ? String(node['Filter']) : '';
  if (nodeType === 'Seq Scan' && relation) {
    findings.push(
      `全表扫描 (Seq Scan) 表 "${relation}"${filter ? `，过滤条件: ${filter}` : ''} —— 如该查询高频且数据量增长，请在应用 manifest.tables.indexes 中补充索引。`,
    );
  }
  const plans = node['Plans'];
  if (Array.isArray(plans)) {
    for (const child of plans) {
      if (child && typeof child === 'object') {
        collectPlanFindings(child as Record<string, unknown>, findings);
      }
    }
  }
  return findings;
}

export function createDbService(db: Database) {
  let schemaReady: Promise<void> | undefined;

  async function ensureSchema() {
    if (!schemaReady) {
      schemaReady = (async () => {
        await db.exec(`CREATE SCHEMA IF NOT EXISTS ${DATA_SCHEMA}`);
        await db.exec(`CREATE SCHEMA IF NOT EXISTS ${EXT_SCHEMA}`);
        await db.exec(`
          DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
              IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
                CREATE EXTENSION vector WITH SCHEMA ${EXT_SCHEMA};
              ELSIF EXISTS (
                SELECT 1 FROM pg_extension e
                JOIN pg_namespace n ON n.oid = e.extnamespace
                WHERE e.extname = 'vector' AND n.nspname <> '${EXT_SCHEMA}'
              ) THEN
                ALTER EXTENSION vector SET SCHEMA ${EXT_SCHEMA};
              END IF;
            END IF;
          EXCEPTION WHEN OTHERS THEN
            NULL;
          END $$;
        `);
      })().catch((err) => {
        schemaReady = undefined;
        throw err;
      });
    }
    return schemaReady;
  }

  function formatIndexColumns(method: 'btree' | 'gin' | 'hnsw', columns: string[], unique: boolean): string {
    if ((method === 'gin' || method === 'hnsw') && unique) {
      throw new DbError('DB_INDEX_INVALID', `${method.toUpperCase()} 索引不支持 UNIQUE。`);
    }
    if (method === 'hnsw') {
      if (columns.length !== 1) {
        throw new DbError('DB_INDEX_INVALID', 'HNSW 向量索引只能包含单列 vector(n) 字段。');
      }
      return `${quoteIdent(columns[0])} vector_cosine_ops`;
    }
    return columns.map(quoteIdent).join(', ');
  }

  function validateTableDef(rawInput: unknown): {
    input: DeclarativeTableDef;
    finalCols: Array<z.output<typeof columnDefSchema>>;
    pkCols: string[];
  } {
    const input = declarativeTableSchema.parse(rawInput);
    const colNames = input.columns.map((c) => c.name);
    if (new Set(colNames).size !== colNames.length) {
      throw new DbError('DB_DUPLICATE_COLUMN', `表 ${input.table} 存在重复的列名。`);
    }
    const businessCols = input.columns.filter(
      (c) => c.name !== 'id' && c.name !== 'created_at' && c.name !== 'updated_at',
    );
    if (businessCols.length === 1 && businessCols[0].type === 'jsonb') {
      throw new DbError(
        'DB_SCHEMA_ANTIPATTERN',
        `表 ${input.table} 禁止退化为单个 jsonb 垃圾桶列，请将核心查询/筛选/排序字段拆分为强类型列。`,
      );
    }
    const inlinePk = input.columns.filter((c) => c.primaryKey).map((c) => c.name);
    const pkCols = input.primaryKey ?? inlinePk;
    if (!pkCols.length) {
      throw new DbError('DB_PRIMARY_KEY_REQUIRED', `表 ${input.table} 必须声明主键（primaryKey 或列上 primaryKey: true）。`);
    }
    for (const pk of pkCols) {
      if (!colNames.includes(pk)) {
        throw new DbError('DB_PRIMARY_KEY_INVALID', `表 ${input.table} 主键列 ${pk} 不在 columns 列表中。`);
      }
    }

    const finalCols = [...input.columns];
    if (!colNames.includes('created_at')) {
      finalCols.push({
        name: 'created_at',
        type: 'timestamptz',
        nullable: false,
        default: 'clock_timestamp()',
        comment: '记录创建时间（底座自动维护）',
      });
    }
    if (!colNames.includes('updated_at')) {
      finalCols.push({
        name: 'updated_at',
        type: 'timestamptz',
        nullable: false,
        default: 'clock_timestamp()',
      comment: '记录最后更新时间（底座自动维护）',
      });
    }
    for (const idx of input.indexes ?? []) {
      for (const col of idx.columns) {
        if (!finalCols.some((c) => c.name === col)) {
          throw new DbError('DB_INDEX_COLUMN_INVALID', `表 ${input.table} 索引列 ${col} 不存在。`);
        }
      }
    }
    return { input, finalCols, pkCols };
  }

  async function syncTableInSession(tx: SqlSession, rawInput: unknown) {
    const { input, finalCols, pkCols } = validateTableDef(rawInput);
    const fqTable = `${DATA_SCHEMA}.${quoteIdent(input.table)}`;
    await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}, ${EXT_SCHEMA}`);

    const existsRes = await tx.query(
      `SELECT 1
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'r'`,
      [DATA_SCHEMA, input.table],
    );

    const ensuredIndexes: string[] = [];
    if (!existsRes.rows.length) {
      const colSql = finalCols.map((c) => {
        const parts = [quoteIdent(c.name), c.type];
        if (!c.nullable || pkCols.includes(c.name)) parts.push('NOT NULL');
        if (c.unique && !(pkCols.length === 1 && pkCols[0] === c.name)) parts.push('UNIQUE');
        if (c.default !== undefined) parts.push(`DEFAULT ${validateDefaultExpr(c.default)}`);
        return '  ' + parts.join(' ');
      });
      colSql.push(`  PRIMARY KEY (${pkCols.map(quoteIdent).join(', ')})`);
      await tx.exec(`CREATE TABLE ${fqTable} (\n${colSql.join(',\n')}\n)`);
    } else {
      const existingColsRes = await tx.query(
        `SELECT a.attname AS column_name
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped`,
        [DATA_SCHEMA, input.table],
      );
      const existingCols = new Set(existingColsRes.rows.map((r) => String(r.column_name)));
      for (const c of finalCols) {
        if (!existingCols.has(c.name)) {
          if (!c.nullable && c.default === undefined) {
            throw new DbError(
              'DB_ALTER_DEFAULT_REQUIRED',
              `向已有表 ${input.table} 增量追加非空列 ${c.name} 时必须提供 default 值，或设置 nullable: true。`,
            );
          }
          const parts = [quoteIdent(c.name), c.type];
          if (!c.nullable) parts.push('NOT NULL');
          if (c.unique) parts.push('UNIQUE');
          if (c.default !== undefined) parts.push(`DEFAULT ${validateDefaultExpr(c.default)}`);
          await tx.exec(`ALTER TABLE ${fqTable} ADD COLUMN ${parts.join(' ')}`);
        }
      }
    }

    await tx.exec(`COMMENT ON TABLE ${fqTable} IS ${quoteLiteral(input.comment)}`);
    for (const c of finalCols) {
      await tx.exec(
        `COMMENT ON COLUMN ${fqTable}.${quoteIdent(c.name)} IS ${quoteLiteral(c.comment)}`,
      );
    }
    for (const idx of input.indexes ?? []) {
      const colExpr = formatIndexColumns(idx.method, idx.columns, idx.unique);
      const idxName = makeIndexName(input.table, idx.columns, idx.unique);
      const whereClause = idx.where ? ` WHERE ${idx.where}` : '';
      await tx.exec(
        `CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${fqTable} USING ${idx.method} (${colExpr})${whereClause}`,
      );
      ensuredIndexes.push(idxName);
    }

    return {
      created: !existsRes.rows.length,
      table: input.table,
      columns: finalCols.map((c) => c.name),
      primaryKey: pkCols,
      indexes: ensuredIndexes,
    };
  }

  return {
    ensureSchema,
    validateTableDef,

    guide() {
      return {
        schema: DATA_SCHEMA,
        principles: [
          '1. Single-owner declarative DDL: declare every fixed business table in manifest.tables (idempotently created, extended with new columns, and indexed by the microkernel on save/install). Use the datasets app for dynamic user-defined tables.',
          '2. Separate configuration definitions from runtime state: config tables contain pure definition columns (supporting whole-row snapshot rollback and export). Store cursors, retries, and scheduler state in separate *_states tables.',
          '3. Strict lowercase snake_case naming: never use camelCase or SQL reserved words. Every table and column must have a meaningful comment and an explicit primaryKey (created_at / updated_at are added automatically).',
          '4. Anti-patterns forbidden: never collapse an entire table into a single catch-all jsonb column; never create SQL foreign keys across configs — model cross-app/record dependencies in platform_edges.',
          '5. Index governance & runtime isolation: declare btree/gin/hnsw indexes for hot filters and vector(n) columns (hnsw/gin MUST use unique: false), and verify zero unintended Seq Scans via db_explain. Runtime ctx.db blocks access to tables not owned by the app (TABLE_NOT_OWNED).',
        ],
        minimalTemplate: {
          table: 'my_items',
          comment: 'Items managed by my_app',
          columns: [
            { name: 'item_id', type: 'text', nullable: false, comment: 'Stable unique item ID' },
            { name: 'status', type: 'text', nullable: false, default: "'active'", comment: 'Lifecycle status' },
            { name: 'tags', type: 'text[]', nullable: false, default: 'ARRAY[]::text[]', comment: 'Search tags' },
          ],
          primaryKey: ['item_id'],
          indexes: [
            { columns: ['status'], unique: false, method: 'btree' },
            { columns: ['tags'], unique: false, method: 'gin' },
          ],
        },
        safeDefaultsRule:
          "Allowed default expressions: clock_timestamp(), now(), gen_random_uuid(), true, false, numeric literals, single-quoted strings, '{}'::jsonb, '[]'::jsonb, ARRAY[]::text[]. When appending a NOT NULL column to an existing table, you MUST provide default or set nullable: true (otherwise DB_ALTER_DEFAULT_REQUIRED).",
        explainChecklist: [
          'Verify hot WHERE / ORDER BY / JOIN columns use Index Scan or Index Only Scan rather than Seq Scan on large tables.',
          'For vector(n) similarity queries, use HNSW index with unique: false and matching distance operator.',
          'For jsonb containment (@>) or text[] overlap (&&) queries, use GIN index with unique: false.',
          'Add partial index where clause (e.g. "status = \'active\'") when queries always filter a small active subset.',
        ],
        allowedTypes: [...ALLOWED_TYPES, 'numeric(p,s)', 'varchar(n)', 'vector(n)'],
        autoColumns: [
          'created_at timestamptz NOT NULL DEFAULT clock_timestamp()',
          'updated_at timestamptz NOT NULL DEFAULT clock_timestamp()',
        ],
      };
    },

    async listTables(query?: string, tableOwners?: ReadonlyMap<string, string>) {
      await ensureSchema();
      const tablesRes = await db.query(
        `SELECT c.relname AS table_name,
                coalesce(obj_description(c.oid, 'pg_class'), '') AS table_comment,
                greatest(c.reltuples::bigint, 0) AS approx_rows
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r'
         ORDER BY c.relname`,
        [DATA_SCHEMA],
      );

      const colsRes = await db.query(
        `SELECT c.relname AS table_name,
                a.attname AS column_name,
                pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                NOT a.attnotnull AS nullable,
                pg_get_expr(ad.adbin, ad.adrelid) AS column_default,
                coalesce(col_description(c.oid, a.attnum), '') AS column_comment
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
         WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY c.relname, a.attnum`,
        [DATA_SCHEMA],
      );

      const idxRes = await db.query(
        `SELECT tablename AS table_name, indexname AS index_name, indexdef AS index_def
         FROM pg_indexes
         WHERE schemaname = $1
         ORDER BY tablename, indexname`,
        [DATA_SCHEMA],
      );

      const colsByTable = new Map<string, Array<Record<string, unknown>>>();
      for (const col of colsRes.rows) {
        const name = String(col.table_name);
        const list = colsByTable.get(name) ?? [];
        list.push({
          name: String(col.column_name),
          type: String(col.data_type),
          nullable: Boolean(col.nullable),
          default: col.column_default ? String(col.column_default) : null,
          comment: String(col.column_comment),
        });
        colsByTable.set(name, list);
      }

      const idxByTable = new Map<string, Array<{ name: string; definition: string }>>();
      for (const idx of idxRes.rows) {
        const name = String(idx.table_name);
        const list = idxByTable.get(name) ?? [];
        list.push({ name: String(idx.index_name), definition: String(idx.index_def) });
        idxByTable.set(name, list);
      }

      const needle = query?.trim().toLowerCase();
      const items = tablesRes.rows
        .map((t) => {
          const tableName = String(t.table_name);
          return {
            table: tableName,
            ownerApp: tableOwners?.get(tableName) ?? null,
            comment: String(t.table_comment),
            approxRows: Number(t.approx_rows ?? 0),
            columns: colsByTable.get(tableName) ?? [],
            indexes: idxByTable.get(tableName) ?? [],
          };
        })
        .filter((item) => {
          if (!needle) return true;
          const text = [
            item.table,
            item.ownerApp ?? '',
            item.comment,
            ...item.columns.map((c) => `${c.name} ${c.comment}`),
          ]
            .join(' ')
            .toLowerCase();
          return text.includes(needle);
        });

      return { schema: DATA_SCHEMA, items };
    },

    async browseTable(
      tableName: string,
      options?: { page?: number; pageSize?: number; q?: string },
    ) {
      await ensureSchema();
      const safeTable = pgIdentifier.parse(tableName);
      const page = Math.max(1, Math.floor(Number(options?.page ?? 1) || 1));
      const pageSize = Math.min(200, Math.max(1, Math.floor(Number(options?.pageSize ?? 50) || 50)));
      const q = (options?.q ?? '').trim();

      const tableRes = await db.query(
        `SELECT c.oid,
                coalesce(obj_description(c.oid, 'pg_class'), '') AS table_comment
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'r'`,
        [DATA_SCHEMA, safeTable],
      );
      if (!tableRes.rows[0]) {
        throw new DbError('TABLE_NOT_FOUND', `数据表不存在: ${safeTable}`);
      }

      const [colsRes, pkRes] = await Promise.all([
        db.query(
          `SELECT a.attname AS column_name,
                  pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                  NOT a.attnotnull AS nullable,
                  coalesce(col_description(c.oid, a.attnum), '') AS column_comment
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
           ORDER BY a.attnum`,
          [DATA_SCHEMA, safeTable],
        ),
        db.query(
          `SELECT a.attname AS column_name
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
           WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary
           ORDER BY array_position(i.indkey, a.attnum)`,
          [DATA_SCHEMA, safeTable],
        ),
      ]);

      const columns = colsRes.rows.map((col) => ({
        name: String(col.column_name),
        type: String(col.data_type),
        nullable: Boolean(col.nullable),
        comment: String(col.column_comment ?? ''),
      }));
      const primaryKey = pkRes.rows.map((r) => String(r.column_name));
      const colNames = new Set(columns.map((c) => c.name));

      const fqTable = `${DATA_SCHEMA}.${quoteIdent(safeTable)}`;
      const params: unknown[] = [];
      let whereSql = '';
      if (q) {
        const searchable = columns.filter((c) => !c.type.startsWith('vector'));
        if (searchable.length > 0) {
          params.push(`%${q}%`);
          whereSql = ` WHERE (${searchable.map((c) => `CAST(${quoteIdent(c.name)} AS text) ILIKE $1`).join(' OR ')})`;
        }
      }

      let orderSql = '';
      if (colNames.has('updated_at')) {
        orderSql = ' ORDER BY "updated_at" DESC NULLS LAST';
      } else if (colNames.has('created_at')) {
        orderSql = ' ORDER BY "created_at" DESC NULLS LAST';
      } else if (primaryKey.length > 0) {
        orderSql = ` ORDER BY ${primaryKey.map(quoteIdent).join(', ')} ASC`;
      }

      const offset = (page - 1) * pageSize;
      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;

      const { total, rows } = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}, ${EXT_SCHEMA}`);
        await tx.exec('SET TRANSACTION READ ONLY');
        const countRes = await tx.query(`SELECT count(*)::bigint AS cnt FROM ${fqTable}${whereSql}`, params);
        const dataRes = await tx.query(
          `SELECT * FROM ${fqTable}${whereSql}${orderSql} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
          [...params, pageSize, offset],
        );
        return {
          total: Number(countRes.rows[0]?.cnt ?? 0),
          rows: dataRes.rows.map(normalizePgRow),
        };
      });

      return {
        table: safeTable,
        comment: String(tableRes.rows[0].table_comment ?? ''),
        primaryKey,
        columns,
        total,
        page,
        pageSize,
        rows,
      };
    },

    async syncDeclarativeTable(rawInput: unknown, tx?: SqlSession) {
      await ensureSchema();
      if (tx) {
        return syncTableInSession(tx, rawInput);
      }
      return db.transaction((session) => syncTableInSession(session, rawInput));
    },

    async countRows(tableName: string, tx?: SqlSession): Promise<number> {
      await ensureSchema();
      const runner = tx ?? db;
      const fq = `${DATA_SCHEMA}.${quoteIdent(tableName)}`;
      try {
        const { rows } = await runner.query(`SELECT count(*)::bigint AS cnt FROM ${fq}`);
        return Number(rows[0]?.cnt ?? 0);
      } catch {
        return 0;
      }
    },

    async dropOwnedTable(tableName: string, tx: SqlSession): Promise<void> {
      const fq = `${DATA_SCHEMA}.${quoteIdent(tableName)}`;
      await tx.exec(`DROP TABLE IF EXISTS ${fq} CASCADE`);
    },

    async explain(rawInput: unknown, allowedTables?: ReadonlySet<string>) {
      await ensureSchema();
      const { sql, params } = sqlExplainInput.parse(rawInput);
      assertSafeDataSql(sql, 'read', allowedTables);
      const cleaned = sql.trim().replace(/;+\s*$/, '');
      const planRows = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}, ${EXT_SCHEMA}`);
        await tx.exec('SET TRANSACTION READ ONLY');
        const { rows } = await tx.query(`EXPLAIN (FORMAT JSON) ${cleaned}`, params);
        return rows;
      });
      const planJson = planRows[0]?.['QUERY PLAN'] as Array<{ Plan?: Record<string, unknown> }> | undefined;
      const rootPlan = planJson?.[0]?.Plan;
      const warnings = rootPlan ? collectPlanFindings(rootPlan) : [];
      return {
        schema: DATA_SCHEMA,
        hasSeqScan: warnings.length > 0,
        recommendations: warnings,
        plan: planJson ?? [],
      };
    },

    async query(rawInput: unknown, allowedTables?: ReadonlySet<string>) {
      await ensureSchema();
      const { sql, params, limit } = sqlQueryInput.parse(rawInput);
      assertSafeDataSql(sql, 'read', allowedTables);
      const cleaned = sql.trim().replace(/;+\s*$/, '');
      const rows = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}, ${EXT_SCHEMA}`);
        await tx.exec('SET TRANSACTION READ ONLY');
        const { rows: result } = await tx.query(cleaned, params);
        return result;
      });
      const truncated = rows.length > limit;
      return {
        rows: rows.slice(0, limit).map(normalizePgRow),
        rowCount: Math.min(rows.length, limit),
        truncated,
      };
    },

    async exec(rawInput: unknown, allowedTables?: ReadonlySet<string>) {
      await ensureSchema();
      const { sql, params } = sqlExecInput.parse(rawInput);
      const { targetTable, op } = assertSafeDataSql(sql, 'write', allowedTables);
      const cleaned = sql.trim().replace(/;+\s*$/, '');
      const rows = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}, ${EXT_SCHEMA}`);
        const { rows: result } = await tx.query(cleaned, params);
        return result;
      });
      return {
        ok: true,
        table: targetTable ?? null,
        operation: op ?? 'write',
        rows: rows.map(normalizePgRow),
      };
    },
  };
}

export type DbService = ReturnType<typeof createDbService>;
