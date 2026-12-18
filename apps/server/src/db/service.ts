import { z } from 'zod';
import type { Database } from '../persistence/database.ts';
import type { EventBus } from '../events/bus.ts';

export class DbError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

export const DATA_SCHEMA = 'app_data';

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
]);

export const pgColumnType = z
  .string()
  .trim()
  .toLowerCase()
  .refine(
    (t) => ALLOWED_TYPES.has(t) || /^numeric\(\d{1,2},\s*\d{1,2}\)$/.test(t) || /^varchar\(\d{1,4}\)$/.test(t),
    `不支持的字段类型。允许的类型: ${[...ALLOWED_TYPES].join(', ')}, numeric(p,s), varchar(n)`,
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
    method: z.enum(['btree', 'gin']).default('btree'),
    where: z.string().trim().max(200).optional(),
  })
  .strict();

export const createTableInput = z
  .object({
    table: pgIdentifier,
    comment: z.string().trim().min(4, '建表必须提供清晰的业务表注释（至少 4 个字符）').max(500),
    columns: z.array(columnDefSchema).min(1).max(64),
    primaryKey: z.array(pgIdentifier).min(1).max(6).optional(),
    indexes: z.array(indexDefSchema).max(16).optional(),
  })
  .strict();

export const alterTableInput = z
  .object({
    table: pgIdentifier,
    comment: z.string().trim().min(4).max(500).optional(),
    addColumns: z.array(columnDefSchema).max(16).optional(),
    columnComments: z.record(pgIdentifier, z.string().trim().min(2).max(300)).optional(),
  })
  .strict()
  .refine(
    (v) => v.comment !== undefined || (v.addColumns?.length ?? 0) > 0 || (v.columnComments && Object.keys(v.columnComments).length > 0),
    '至少需要提供 comment、addColumns 或 columnComments 之一。',
  );

export const createIndexInput = z
  .object({
    table: pgIdentifier,
    columns: z.array(pgIdentifier).min(1).max(6),
    unique: z.boolean().default(false),
    method: z.enum(['btree', 'gin']).default('btree'),
    where: z.string().trim().max(200).optional(),
  })
  .strict();

export const sqlQueryInput = z
  .object({
    sql: z.string().trim().min(1).max(16_384),
    params: z.array(z.json()).max(64).default([]),
    limit: z.number().int().min(1).max(500).default(100),
  })
  .strict();

export const sqlExecInput = z
  .object({
    sql: z.string().trim().min(1).max(16_384),
    params: z.array(z.json()).max(64).default([]),
  })
  .strict();

export const sqlExplainInput = z
  .object({
    sql: z.string().trim().min(1).max(16_384),
    params: z.array(z.json()).max(64).default([]),
  })
  .strict();

function quoteIdent(ident: string): string {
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

function assertSafeDataSql(sql: string, mode: 'read' | 'write'): { targetTable?: string; op?: string } {
  const cleaned = stripSqlCommentsAndStrings(sql).trim().replace(/;+\s*$/, '');
  if (!cleaned) throw new DbError('DB_SQL_INVALID', 'SQL 不能为空。');
  if (cleaned.includes(';')) {
    throw new DbError('DB_SQL_MULTI_STATEMENT', '禁止一次执行多条 SQL 语句。');
  }
  const lower = cleaned.toLowerCase();

  // Block touching platform schemas or dangerous admin keywords
  if (
    /\b(public|pg_catalog|information_schema|pg_toast)\s*\./i.test(cleaned) ||
    /\b(set\s+search_path|alter\s+role|create\s+role|copy\s+|pg_read_file|pg_ls_dir|dblink|lo_import|lo_export)\b/i.test(cleaned)
  ) {
    throw new DbError(
      'DB_ACCESS_DENIED',
      '禁止访问平台系统 Schema（public/pg_catalog）或执行管理级 SQL。所有业务表均位于 app_data Schema，请直接写表名。',
    );
  }

  if (mode === 'read') {
    if (!/^(select|with)\b/i.test(lower)) {
      throw new DbError('DB_READONLY_REQUIRED', 'db_query 仅允许执行只读 SELECT / WITH 查询。');
    }
    if (/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i.test(lower)) {
      throw new DbError('DB_READONLY_REQUIRED', 'db_query 禁止包含写操作或 DDL 关键字。');
    }
    return {};
  }

  const writeMatch = /^(insert\s+into|update|delete\s+from)\s+(?:app_data\.)?"?([a-z][a-z0-9_]*)"?/i.exec(cleaned);
  if (!writeMatch) {
    throw new DbError(
      'DB_WRITE_INVALID',
      'db_exec 仅允许参数化 INSERT INTO / UPDATE / DELETE FROM（建表、改表、建索引请使用 db_table_create / db_table_alter / db_index_create）。',
    );
  }
  if (/\b(drop|alter|create|truncate|grant|revoke)\b/i.test(lower)) {
    throw new DbError('DB_DDL_NOT_ALLOWED', 'db_exec 禁止执行 DDL，请使用专用的表结构管理工具。');
  }
  const opWord = writeMatch[1].toLowerCase().split(/\s+/)[0];
  return { targetTable: writeMatch[2], op: opWord };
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
      `全表扫描 (Seq Scan) 表 "${relation}"${filter ? `，过滤条件: ${filter}` : ''} —— 如该查询高频且数据量增长，建议使用 db_index_create 为过滤/排序列补充索引。`,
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

export function createDbService(db: Database, eventBus?: EventBus) {
  async function ensureSchema() {
    await db.exec(`CREATE SCHEMA IF NOT EXISTS ${DATA_SCHEMA}`);
  }

  return {
    guide() {
      return {
        schema: DATA_SCHEMA,
        principles: [
          '1. 建表前必须先调用 db_tables 查看 app_data 下已有表的结构、注释和索引：核心实体相同则优先复用已有表（必要时用 db_table_alter 追加可选列），核心实体/生命周期/读写频率明显不同再拆新表。',
          '2. 命名强制使用小写 snake_case（如 stock_quotes、quote_time），禁止驼峰和 SQL 保留字。',
          '3. 每张表必须写清晰的业务注释（comment），每个字段必须写清晰注释（含含义、单位或枚举值）。',
          '4. 每张表必须定义明确的主键（primaryKey），底座会自动补充标准审计时间列 created_at 与 updated_at。',
          '5. 禁止反模式：禁止把所有业务字段塞进单个 jsonb 列；核心查询/筛选/排序/统计字段必须是独立强类型列（numeric/bigint/timestamptz/text 等）。',
          '6. 索引治理：建表时即为高频 WHERE / ORDER BY / 唯一业务键声明索引；新增复杂查询后必须用 db_explain 检查是否出现 Seq Scan，必要时调用 db_index_create 补充精准索引。',
          '7. 安全隔离：所有业务 SQL 自动锁定在 app_data Schema 内，禁止访问 public 系统表，禁止拼接参数（必须使用 $1, $2 占位符）。',
        ],
        allowedTypes: [...ALLOWED_TYPES, 'numeric(p,s)', 'varchar(n)'],
        autoColumns: ['created_at timestamptz NOT NULL DEFAULT clock_timestamp()', 'updated_at timestamptz NOT NULL DEFAULT clock_timestamp()'],
      };
    },

    async listTables(query?: string) {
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
        `SELECT a.attrelid::regclass::text AS rel,
                c.relname AS table_name,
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
            item.comment,
            ...item.columns.map((c) => `${c.name} ${c.comment}`),
          ]
            .join(' ')
            .toLowerCase();
          return text.includes(needle);
        });

      return { schema: DATA_SCHEMA, items };
    },

    async createTable(rawInput: unknown) {
      await ensureSchema();
      const input = createTableInput.parse(rawInput);

      // Unique column names
      const colNames = input.columns.map((c) => c.name);
      if (new Set(colNames).size !== colNames.length) {
        throw new DbError('DB_DUPLICATE_COLUMN', '存在重复的列名。');
      }

      // Guard against single-jsonb dump anti-pattern
      const businessCols = input.columns.filter(
        (c) => c.name !== 'id' && c.name !== 'created_at' && c.name !== 'updated_at',
      );
      if (businessCols.length === 1 && businessCols[0].type === 'jsonb') {
        throw new DbError(
          'DB_SCHEMA_ANTIPATTERN',
          '禁止将整张表退化为单个 jsonb 垃圾桶列，请将核心查询/筛选/排序字段拆分为强类型列。',
        );
      }

      // Resolve primary key
      const inlinePk = input.columns.filter((c) => c.primaryKey).map((c) => c.name);
      const pkCols = input.primaryKey ?? inlinePk;
      if (!pkCols.length) {
        throw new DbError('DB_PRIMARY_KEY_REQUIRED', '每张表必须声明主键（primaryKey 或在列上设置 primaryKey: true）。');
      }
      for (const pk of pkCols) {
        if (!colNames.includes(pk)) {
          throw new DbError('DB_PRIMARY_KEY_INVALID', `主键列 ${pk} 不在 columns 列表中。`);
        }
      }

      // Auto-inject standard audit columns if not declared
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

      const fqTable = `${DATA_SCHEMA}.${quoteIdent(input.table)}`;
      const colSql = finalCols.map((c) => {
        const parts = [quoteIdent(c.name), c.type];
        if (!c.nullable || pkCols.includes(c.name)) parts.push('NOT NULL');
        if (c.unique && !(pkCols.length === 1 && pkCols[0] === c.name)) parts.push('UNIQUE');
        if (c.default !== undefined) parts.push(`DEFAULT ${validateDefaultExpr(c.default)}`);
        return '  ' + parts.join(' ');
      });
      colSql.push(`  PRIMARY KEY (${pkCols.map(quoteIdent).join(', ')})`);

      const createdIndexes: string[] = [];
      await db.transaction(async (tx) => {
        await tx.exec(`CREATE TABLE ${fqTable} (\n${colSql.join(',\n')}\n)`);
        await tx.exec(`COMMENT ON TABLE ${fqTable} IS ${quoteLiteral(input.comment)}`);
        for (const c of finalCols) {
          await tx.exec(
            `COMMENT ON COLUMN ${fqTable}.${quoteIdent(c.name)} IS ${quoteLiteral(c.comment)}`,
          );
        }
        for (const idx of input.indexes ?? []) {
          for (const col of idx.columns) {
            if (!finalCols.some((c) => c.name === col)) {
              throw new DbError('DB_INDEX_COLUMN_INVALID', `索引列 ${col} 不存在。`);
            }
          }
          if (idx.method === 'gin' && idx.unique) {
            throw new DbError('DB_INDEX_INVALID', 'GIN 索引不支持 UNIQUE。');
          }
          const idxName = makeIndexName(input.table, idx.columns, idx.unique);
          const whereClause = idx.where ? ` WHERE ${idx.where}` : '';
          await tx.exec(
            `CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${fqTable} USING ${idx.method} (${idx.columns.map(quoteIdent).join(', ')})${whereClause}`,
          );
          createdIndexes.push(idxName);
        }
      });

      eventBus?.publish('db:schema_changed', { action: 'create_table', table: input.table }, 'db');
      return {
        created: true,
        schema: DATA_SCHEMA,
        table: input.table,
        columns: finalCols.map((c) => c.name),
        primaryKey: pkCols,
        indexes: createdIndexes,
      };
    },

    async alterTable(rawInput: unknown) {
      await ensureSchema();
      const input = alterTableInput.parse(rawInput);
      const fqTable = `${DATA_SCHEMA}.${quoteIdent(input.table)}`;

      await db.transaction(async (tx) => {
        if (input.comment !== undefined) {
          await tx.exec(`COMMENT ON TABLE ${fqTable} IS ${quoteLiteral(input.comment)}`);
        }
        for (const c of input.addColumns ?? []) {
          if (!c.nullable && c.default === undefined) {
            throw new DbError(
              'DB_ALTER_DEFAULT_REQUIRED',
              `为已有表追加非空列 ${c.name} 时必须提供 default 值，或设置 nullable: true。`,
            );
          }
          const parts = [quoteIdent(c.name), c.type];
          if (!c.nullable) parts.push('NOT NULL');
          if (c.unique) parts.push('UNIQUE');
          if (c.default !== undefined) parts.push(`DEFAULT ${validateDefaultExpr(c.default)}`);
          await tx.exec(`ALTER TABLE ${fqTable} ADD COLUMN ${parts.join(' ')}`);
          await tx.exec(
            `COMMENT ON COLUMN ${fqTable}.${quoteIdent(c.name)} IS ${quoteLiteral(c.comment)}`,
          );
        }
        for (const [col, comment] of Object.entries(input.columnComments ?? {})) {
          await tx.exec(
            `COMMENT ON COLUMN ${fqTable}.${quoteIdent(col)} IS ${quoteLiteral(comment)}`,
          );
        }
      });

      eventBus?.publish('db:schema_changed', { action: 'alter_table', table: input.table }, 'db');
      return { updated: true, schema: DATA_SCHEMA, table: input.table };
    },

    async createIndex(rawInput: unknown) {
      await ensureSchema();
      const input = createIndexInput.parse(rawInput);
      if (input.method === 'gin' && input.unique) {
        throw new DbError('DB_INDEX_INVALID', 'GIN 索引不支持 UNIQUE。');
      }
      const fqTable = `${DATA_SCHEMA}.${quoteIdent(input.table)}`;
      const idxName = makeIndexName(input.table, input.columns, input.unique);
      const whereClause = input.where ? ` WHERE ${input.where}` : '';
      await db.exec(
        `CREATE ${input.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${fqTable} USING ${input.method} (${input.columns.map(quoteIdent).join(', ')})${whereClause}`,
      );
      eventBus?.publish('db:schema_changed', { action: 'create_index', table: input.table, index: idxName }, 'db');
      return { created: true, table: input.table, index: idxName };
    },

    async explain(rawInput: unknown) {
      await ensureSchema();
      const { sql, params } = sqlExplainInput.parse(rawInput);
      assertSafeDataSql(sql, 'read');
      const cleaned = sql.trim().replace(/;+\s*$/, '');
      const planRows = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}`);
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

    async query(rawInput: unknown) {
      await ensureSchema();
      const { sql, params, limit } = sqlQueryInput.parse(rawInput);
      assertSafeDataSql(sql, 'read');
      const cleaned = sql.trim().replace(/;+\s*$/, '');
      const rows = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}`);
        await tx.exec('SET TRANSACTION READ ONLY');
        const { rows: result } = await tx.query(cleaned, params);
        return result;
      });
      const truncated = rows.length > limit;
      return {
        rows: rows.slice(0, limit),
        rowCount: Math.min(rows.length, limit),
        truncated,
      };
    },

    async exec(rawInput: unknown) {
      await ensureSchema();
      const { sql, params } = sqlExecInput.parse(rawInput);
      const { targetTable, op } = assertSafeDataSql(sql, 'write');
      const cleaned = sql.trim().replace(/;+\s*$/, '');
      const rows = await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path = ${DATA_SCHEMA}`);
        const { rows: result } = await tx.query(cleaned, params);
        return result;
      });
      if (targetTable) {
        eventBus?.publish(`db:${targetTable}`, { table: targetTable, operation: op ?? 'write', returned: rows.length }, 'db');
      }
      return {
        ok: true,
        table: targetTable ?? null,
        operation: op ?? 'write',
        rows,
      };
    },
  };
}

export type DbService = ReturnType<typeof createDbService>;
