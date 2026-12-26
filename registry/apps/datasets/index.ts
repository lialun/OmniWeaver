import type {
  DeclarativeColumnDef,
  DeclarativeIndexDef,
  DeclarativeTableDef,
  Json,
  AppContext,
  RecordHandle,
} from '@omniweaver/sdk';
import { buildXlsxWorkbook } from './xlsx.ts';

export interface DatasetMeta {
  dataset_key: string;
  table_name: string;
  name: string;
  description: string;
  app_id: string;
  primary_key_json: string[];
  columns_json: DeclarativeColumnDef[];
  indexes_json: DeclarativeIndexDef[];
  retention_days: number | null;
  retention_column: string;
  created_at?: string;
  updated_at?: string;
}

export type DatasetRefInput = {
  dataset?: RecordHandle<'datasets', 'dataset'>;
  datasetKey?: string;
};

const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const AUTO_COLS = new Set(['created_at', 'updated_at']);

function assertIdent(raw: string, label = '标识符'): string {
  const s = String(raw ?? '').trim();
  if (!IDENT_RE.test(s)) {
    throw new Error(`${label} 必须为合法的小写 snake_case 标识符: ${s}`);
  }
  return s;
}

function qIdent(ident: string): string {
  return `"${assertIdent(ident).replace(/"/g, '""')}"`;
}

function ensureExtraColumn(cols: DeclarativeColumnDef[]): DeclarativeColumnDef[] {
  const filtered = cols
    .filter((c) => !AUTO_COLS.has(c.name))
    .map((c) => ({
      name: assertIdent(c.name, '字段名'),
      type: String(c.type || 'text').trim().toLowerCase(),
      nullable: Boolean(c.nullable),
      ...(c.default !== undefined ? { default: String(c.default) } : {}),
      ...(c.unique ? { unique: true } : {}),
      comment: String(c.comment || '').trim(),
    }));
  if (!filtered.some((c) => c.name === 'extra')) {
    filtered.push({
      name: 'extra',
      type: 'jsonb',
      nullable: false,
      default: "'{}'::jsonb",
      comment: '灵活扩展属性 JSONB（承载低频或实验性长尾字段，避免轻微字段变更导致频繁建表改表）',
    });
  }
  return filtered;
}

async function resolveDatasetMeta(ctx: AppContext, input: DatasetRefInput): Promise<DatasetMeta> {
  let handle: RecordHandle<'datasets', 'dataset'>;
  if (input.dataset && typeof input.dataset === 'object' && input.dataset.__omniRecord === true) {
    handle = input.dataset;
  } else if (typeof input.datasetKey === 'string' && input.datasetKey.trim()) {
    const key = assertIdent(input.datasetKey.trim(), 'datasetKey');
    handle = {
      __omniRecord: true,
      id: `datasets:dataset:${key}`,
      app: 'datasets',
      type: 'dataset',
      key,
    };
  } else {
    throw new Error('DATASET_HANDLE_REQUIRED: 请通过虚拟 import 传入 dataset 句柄（import ds from "@omniweaver/records/datasets/dataset/<key>"）。');
  }

  // ctx.records.resolve enforces callerPrincipal.allowedRecords on all record/page callers!
  const resolved = await ctx.records.resolve(handle);
  const row = resolved.row;
  return {
    dataset_key: String(row.dataset_key),
    table_name: String(row.table_name),
    name: String(row.name),
    description: String(row.description ?? ''),
    app_id: String(row.app_id ?? 'workspace'),
    primary_key_json: Array.isArray(row.primary_key_json) ? row.primary_key_json.map(String) : ['id'],
    columns_json: Array.isArray(row.columns_json) ? (row.columns_json as unknown as DeclarativeColumnDef[]) : [],
    indexes_json: Array.isArray(row.indexes_json) ? (row.indexes_json as unknown as DeclarativeIndexDef[]) : [],
    retention_days: typeof row.retention_days === 'number' ? row.retention_days : null,
    retention_column: String(row.retention_column || 'created_at'),
    created_at: row.created_at ? String(row.created_at) : undefined,
    updated_at: row.updated_at ? String(row.updated_at) : undefined,
  };
}

function getAllowedColumnSet(meta: DatasetMeta): Set<string> {
  const s = new Set<string>(['created_at', 'updated_at', 'extra']);
  for (const c of meta.columns_json) s.add(c.name);
  return s;
}

function resolveColExpr(colOrPath: string, allowedCols: Set<string>): { sqlExpr: string; isJsonText: boolean } {
  if (colOrPath.startsWith('extra.')) {
    const subKey = colOrPath.slice('extra.'.length).trim();
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(subKey)) {
      throw new Error(`非法 extra 子字段名: ${subKey}`);
    }
    return { sqlExpr: `"extra"->>'${subKey}'`, isJsonText: true };
  }
  if (!allowedCols.has(colOrPath)) {
    throw new Error(`DATASET_COLUMN_UNKNOWN: 字段 "${colOrPath}" 未在数据集中声明（可用字段: ${[...allowedCols].join(', ')} 或 extra.<key>）。`);
  }
  return { sqlExpr: qIdent(colOrPath), isJsonText: false };
}

function buildWhereSql(
  meta: DatasetMeta,
  whereObj: Record<string, Json> | undefined,
  searchObj: { query?: string; columns?: string[] } | undefined,
  params: Json[],
): string {
  const allowed = getAllowedColumnSet(meta);
  const clauses: string[] = [];
  const pushParam = (v: Json) => {
    params.push(v);
    return `$${params.length}`;
  };

  if (whereObj && typeof whereObj === 'object' && !Array.isArray(whereObj)) {
    for (const [rawCol, rawCond] of Object.entries(whereObj)) {
      const { sqlExpr } = resolveColExpr(rawCol, allowed);
      if (rawCond === null) {
        clauses.push(`${sqlExpr} IS NULL`);
        continue;
      }
      if (typeof rawCond !== 'object' || Array.isArray(rawCond)) {
        clauses.push(`${sqlExpr} = ${pushParam(rawCond)}`);
        continue;
      }
      const ops = rawCond as Record<string, Json>;
      const opKeys = Object.keys(ops);
      if (!opKeys.length || !opKeys.every((k) => k.startsWith('$'))) {
        clauses.push(`${sqlExpr} = ${pushParam(JSON.stringify(rawCond))}::jsonb`);
        continue;
      }
      if (ops.$isNull !== undefined) {
        clauses.push(ops.$isNull ? `${sqlExpr} IS NULL` : `${sqlExpr} IS NOT NULL`);
      }
      if (ops.$eq !== undefined) {
        if (ops.$eq === null) clauses.push(`${sqlExpr} IS NULL`);
        else clauses.push(`${sqlExpr} = ${pushParam(ops.$eq)}`);
      }
      if (ops.$ne !== undefined) {
        if (ops.$ne === null) clauses.push(`${sqlExpr} IS NOT NULL`);
        else clauses.push(`${sqlExpr} <> ${pushParam(ops.$ne)}`);
      }
      if (Array.isArray(ops.$in)) {
        if (ops.$in.length === 0) {
          clauses.push('FALSE');
        } else {
          const ph = ops.$in.map((item) => pushParam(item)).join(', ');
          clauses.push(`${sqlExpr} IN (${ph})`);
        }
      }
      if (ops.$gt !== undefined) clauses.push(`${sqlExpr} > ${pushParam(ops.$gt)}`);
      if (ops.$gte !== undefined) clauses.push(`${sqlExpr} >= ${pushParam(ops.$gte)}`);
      if (ops.$lt !== undefined) clauses.push(`${sqlExpr} < ${pushParam(ops.$lt)}`);
      if (ops.$lte !== undefined) clauses.push(`${sqlExpr} <= ${pushParam(ops.$lte)}`);
      if (typeof ops.$ilike === 'string') {
        clauses.push(`${sqlExpr}::text ILIKE ${pushParam(ops.$ilike)}`);
      }
      if (ops.$contains !== undefined) {
        const colDef = meta.columns_json.find((c) => c.name === rawCol);
        if (colDef?.type.endsWith('[]')) {
          const arrVal = Array.isArray(ops.$contains) ? ops.$contains : [ops.$contains];
          clauses.push(`${sqlExpr} @> ${pushParam(arrVal as unknown as Json)}`);
        } else {
          clauses.push(`${sqlExpr}::jsonb @> ${pushParam(JSON.stringify(ops.$contains))}::jsonb`);
        }
      }
    }
  }

  if (searchObj?.query && String(searchObj.query).trim()) {
    const q = `%${String(searchObj.query).trim().toLowerCase()}%`;
    const candidateCols = Array.isArray(searchObj.columns) && searchObj.columns.length > 0
      ? searchObj.columns
      : meta.columns_json.filter((c) => c.type === 'text' || c.type.startsWith('varchar')).map((c) => c.name);
    const validCols = candidateCols.filter((c) => allowed.has(c) && c !== 'extra');
    if (validCols.length > 0) {
      const p = pushParam(q);
      clauses.push('(' + validCols.map((c) => `lower(coalesce(${qIdent(c)}::text, '')) LIKE ${p}`).join(' OR ') + ')');
    }
  }

  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

function buildOrderSql(
  meta: DatasetMeta,
  orderBy: Array<{ column: string; dir?: 'asc' | 'desc' }> | undefined,
): string {
  const allowed = getAllowedColumnSet(meta);
  if (!Array.isArray(orderBy) || orderBy.length === 0) {
    return 'ORDER BY "created_at" DESC';
  }
  const parts = orderBy.slice(0, 4).map((o) => {
    const { sqlExpr } = resolveColExpr(String(o.column), allowed);
    const dir = String(o.dir ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    return `${sqlExpr} ${dir} NULLS LAST`;
  });
  return `ORDER BY ${parts.join(', ')}`;
}

function prepareRowForTable(
  meta: DatasetMeta,
  rawRow: Record<string, Json>,
): Record<string, Json> {
  const declared = new Map(meta.columns_json.map((c) => [c.name, c]));
  const prepared: Record<string, Json> = {};
  const extraBag: Record<string, Json> =
    rawRow.extra && typeof rawRow.extra === 'object' && !Array.isArray(rawRow.extra)
      ? { ...(rawRow.extra as Record<string, Json>) }
      : {};

  for (const [k, v] of Object.entries(rawRow)) {
    if (k === 'extra' || AUTO_COLS.has(k)) continue;
    const col = declared.get(k);
    if (col) {
      if (col.type === 'jsonb' && v !== null && typeof v === 'object') {
        prepared[k] = JSON.stringify(v);
      } else {
        prepared[k] = v;
      }
    } else {
      extraBag[k] = v;
    }
  }
  prepared.extra = JSON.stringify(extraBag);
  return prepared;
}

export async function list(ctx: AppContext, input: { appId?: string } = {}) {
  const sql = input.appId
    ? 'SELECT * FROM datasets_meta WHERE app_id = $1 ORDER BY dataset_key ASC'
    : 'SELECT * FROM datasets_meta ORDER BY dataset_key ASC';
  const res = await ctx.db.query(sql, input.appId ? [input.appId] : [], 200);
  const items: Array<Record<string, Json>> = [];
  for (const r of res.rows) {
    const tbl = String(r.table_name);
    let rowCount = 0;
    try {
      const cnt = await ctx.db.query(`SELECT count(*)::int AS cnt FROM ${qIdent(tbl)}`, [], 1);
      rowCount = Number(cnt.rows[0]?.cnt ?? 0);
    } catch {
      rowCount = 0;
    }
    items.push({
      ...r,
      recordId: `datasets:dataset:${String(r.dataset_key)}`,
      importPath: `@omniweaver/records/datasets/dataset/${String(r.dataset_key)}`,
      rowCount,
    });
  }
  return { items };
}

export async function get(ctx: AppContext, input: DatasetRefInput) {
  const meta = await resolveDatasetMeta(ctx, input);
  const [cntRes, sampleRes] = await Promise.all([
    ctx.db.query(`SELECT count(*)::int AS cnt FROM ${qIdent(meta.table_name)}`, [], 1),
    ctx.db.query(`SELECT * FROM ${qIdent(meta.table_name)} ORDER BY "created_at" DESC`, [], 5),
  ]);
  return {
    dataset: meta,
    recordId: `datasets:dataset:${meta.dataset_key}`,
    importPath: `@omniweaver/records/datasets/dataset/${meta.dataset_key}`,
    rowCount: Number(cntRes.rows[0]?.cnt ?? 0),
    sampleRows: sampleRes.rows,
  };
}

export async function create(
  ctx: AppContext,
  input: {
    datasetKey: string;
    name: string;
    description: string;
    appId?: string;
    origin?: 'package' | 'local';
    primaryKey?: string[];
    columns: DeclarativeColumnDef[];
    indexes?: DeclarativeIndexDef[];
    retentionDays?: number | null;
    retentionColumn?: string;
  },
) {
  const rawKey = String(input.datasetKey ?? '').trim();
  const cleanKey = assertIdent(rawKey.startsWith('ds_') ? rawKey.slice(3) : rawKey, 'datasetKey');
  const tableName = `ds_${cleanKey}`;
  const appId = String(input.appId ?? 'workspace').trim() || 'workspace';

  const existing = await ctx.db.query('SELECT dataset_key FROM datasets_meta WHERE dataset_key=$1', [cleanKey], 1);
  if (existing.rows[0]) {
    throw new Error(`DATASET_ALREADY_EXISTS: 数据集 "${cleanKey}" 已存在；如需补充字段或索引，请调用 datasets.alter 增量演进，避免重复建表。`);
  }

  const siblingRes = await ctx.db.query('SELECT dataset_key, name FROM datasets_meta WHERE app_id=$1', [appId], 50);
  const columns = ensureExtraColumn(input.columns ?? []);
  const pk = (Array.isArray(input.primaryKey) && input.primaryKey.length > 0 ? input.primaryKey : ['id']).map((k) =>
    assertIdent(k, '主键列'),
  );
  for (const pkCol of pk) {
    if (!columns.some((c) => c.name === pkCol)) {
      throw new Error(`主键列 "${pkCol}" 必须在 columns 中显式声明。`);
    }
  }

  const indexes: DeclarativeIndexDef[] = (input.indexes ?? []).map((idx) => ({
    columns: (idx.columns ?? []).map((c) => assertIdent(c, '索引列')),
    ...(idx.unique ? { unique: true } : {}),
    ...(idx.method ? { method: idx.method } : {}),
    ...(idx.where ? { where: idx.where } : {}),
  }));

  const retentionCol = assertIdent(input.retentionColumn || 'created_at', 'retentionColumn');
  const retentionDays =
    typeof input.retentionDays === 'number' && input.retentionDays > 0 ? Math.round(input.retentionDays) : null;
  if (retentionDays && !indexes.some((idx) => idx.columns[0] === retentionCol)) {
    indexes.push({ columns: [retentionCol] });
  }

  const tableDef: DeclarativeTableDef = {
    table: tableName,
    comment: `[${input.name.trim()}] ${input.description.trim()}`,
    primaryKey: pk,
    columns,
    indexes,
  };

  await ctx.db.syncOwnedTable(tableDef);

  // Verify declared indexes via EXPLAIN
  const explainChecks: Array<{ indexColumns: string[]; ok: boolean }> = [];
  for (const idx of indexes) {
    const leadCol = idx.columns[0];
    const colDef = columns.find((c) => c.name === leadCol);
    if (leadCol && (!colDef || (!colDef.type.startsWith('vector') && !colDef.type.endsWith('[]') && colDef.type !== 'jsonb'))) {
      const probeVal: Json =
        colDef?.type === 'boolean'
          ? true
          : colDef?.type === 'integer' || colDef?.type === 'bigint' || colDef?.type === 'numeric' || colDef?.type === 'double precision' || colDef?.type === 'real'
            ? 1
            : retentionCol === leadCol || colDef?.type === 'timestamptz'
              ? '2026-01-01T00:00:00Z'
              : 'probe';
      const exp = await ctx.db.explain(`SELECT * FROM ${qIdent(tableName)} WHERE ${qIdent(leadCol)} = $1 LIMIT 10`, [probeVal]);
      explainChecks.push({ indexColumns: idx.columns, ok: Array.isArray(exp.plan) });
    }
  }

  const saved = await ctx.records.save('dataset', cleanKey, {
    appId,
    origin: input.origin ?? (appId === 'system' ? 'package' : 'local'),
    summary: `Create dataset "${input.name.trim()}" (${tableName})`,
    row: {
      dataset_key: cleanKey,
      table_name: tableName,
      name: input.name.trim(),
      description: input.description.trim(),
      app_id: appId,
      primary_key_json: pk,
      columns_json: columns as unknown as Json,
      indexes_json: indexes as unknown as Json,
      retention_days: retentionDays,
      retention_column: retentionCol,
    },
  });

  return {
    ok: true,
    datasetKey: cleanKey,
    tableName,
    recordId: saved.recordId,
    revision: saved.revision,
    importPath: `@omniweaver/records/datasets/dataset/${cleanKey}`,
    explainChecks,
    ...(siblingRes.rows.length > 0
      ? {
          modelingHint: `当前应用 "${appId}" 已拥有 ${siblingRes.rows.length + 1} 个数据集（已有: ${siblingRes.rows.map((r) => r.dataset_key).join(', ')}）；后续同类长尾属性优先复用 extra JSONB 或调用 datasets.alter 演进，避免表爆炸。`,
        }
      : {}),
  };
}

export async function alter(
  ctx: AppContext,
  input: {
    datasetKey: string;
    name?: string;
    description?: string;
    addColumns?: DeclarativeColumnDef[];
    addIndexes?: DeclarativeIndexDef[];
    retentionDays?: number | null;
    retentionColumn?: string;
  },
) {
  const cleanKey = assertIdent(input.datasetKey, 'datasetKey');
  const exRes = await ctx.db.query('SELECT * FROM datasets_meta WHERE dataset_key=$1', [cleanKey], 1);
  if (!exRes.rows[0]) {
    throw new Error(`DATASET_NOT_FOUND: 数据集 "${cleanKey}" 不存在。`);
  }
  const cur = exRes.rows[0];
  const curCols = Array.isArray(cur.columns_json) ? (cur.columns_json as unknown as DeclarativeColumnDef[]) : [];
  const curIdxs = Array.isArray(cur.indexes_json) ? (cur.indexes_json as unknown as DeclarativeIndexDef[]) : [];
  const pk = Array.isArray(cur.primary_key_json) ? cur.primary_key_json.map(String) : ['id'];

  const mergedCols = [...curCols];
  const addedColumns: string[] = [];
  for (const nc of input.addColumns ?? []) {
    const colName = assertIdent(nc.name, '新增字段名');
    if (AUTO_COLS.has(colName) || mergedCols.some((c) => c.name === colName)) continue;
    addedColumns.push(colName);
    mergedCols.push({
      name: colName,
      type: String(nc.type || 'text').trim().toLowerCase(),
      nullable: Boolean(nc.nullable),
      ...(nc.default !== undefined ? { default: String(nc.default) } : {}),
      ...(nc.unique ? { unique: true } : {}),
      comment: String(nc.comment || '').trim(),
    });
  }

  const mergedIdxs = [...curIdxs];
  for (const ni of input.addIndexes ?? []) {
    const cols = (ni.columns ?? []).map((c) => assertIdent(c, '索引列'));
    const sig = `${cols.join(',')}|:${Boolean(ni.unique)}|:${ni.method || 'btree'}`;
    const exists = mergedIdxs.some((x) => `${x.columns.join(',')}|:${Boolean(x.unique)}|:${x.method || 'btree'}` === sig);
    if (!exists) {
      mergedIdxs.push({
        columns: cols,
        ...(ni.unique ? { unique: true } : {}),
        ...(ni.method ? { method: ni.method } : {}),
        ...(ni.where ? { where: ni.where } : {}),
      });
    }
  }

  const nextName = input.name?.trim() || String(cur.name);
  const nextDesc = input.description !== undefined ? input.description.trim() : String(cur.description ?? '');
  const nextRetDays =
    input.retentionDays !== undefined
      ? (input.retentionDays && input.retentionDays > 0 ? Math.round(input.retentionDays) : null)
      : (typeof cur.retention_days === 'number' ? cur.retention_days : null);
  const nextRetCol = input.retentionColumn ? assertIdent(input.retentionColumn, 'retentionColumn') : String(cur.retention_column || 'created_at');
  const tableName = String(cur.table_name);

  const synced = await ctx.db.syncOwnedTable({
    table: tableName,
    comment: `[${nextName}] ${nextDesc || nextName}`,
    primaryKey: pk,
    columns: ensureExtraColumn(mergedCols),
    indexes: mergedIdxs,
  });

  const appId = String(cur.app_id || 'workspace');
  const saved = await ctx.records.save('dataset', cleanKey, {
    appId,
    summary: `Alter dataset "${nextName}" (${tableName})`,
    row: {
      dataset_key: cleanKey,
      table_name: tableName,
      name: nextName,
      description: nextDesc,
      app_id: appId,
      primary_key_json: pk,
      columns_json: ensureExtraColumn(mergedCols) as unknown as Json,
      indexes_json: mergedIdxs as unknown as Json,
      retention_days: nextRetDays,
      retention_column: nextRetCol,
    },
  });

  return {
    ok: true,
    datasetKey: cleanKey,
    tableName,
    recordId: saved.recordId,
    revision: saved.revision,
    addedColumns,
    columns: synced.columns,
  };
}

export async function delete_dataset(ctx: AppContext, input: { datasetKey: string }) {
  const cleanKey = assertIdent(input.datasetKey, 'datasetKey');
  const exRes = await ctx.db.query('SELECT table_name FROM datasets_meta WHERE dataset_key=$1', [cleanKey], 1);
  if (!exRes.rows[0]) {
    throw new Error(`DATASET_NOT_FOUND: 数据集 "${cleanKey}" 不存在。`);
  }
  const tableName = String(exRes.rows[0].table_name);
  // ctx.records.delete checks reverse-dependency blockers in platform_edges first!
  await ctx.records.delete('dataset', cleanKey, { forceInternal: true });
  await ctx.db.dropOwnedTable(tableName).catch(() => {});
  return { deleted: true, datasetKey: cleanKey, droppedTable: tableName };
}

export async function insert(
  ctx: AppContext,
  input: DatasetRefInput & { rows: Array<Record<string, Json>>; onConflictDoNothing?: boolean },
) {
  const meta = await resolveDatasetMeta(ctx, input);
  const rows = Array.isArray(input.rows) ? input.rows.slice(0, 500) : [];
  if (!rows.length) return { ok: true, count: 0 };

  let inserted = 0;
  const colTypes = new Map(meta.columns_json.map((c) => [c.name, c.type]));

  for (const rawRow of rows) {
    const prepared = prepareRowForTable(meta, rawRow);
    const cols = Object.keys(prepared);
    const colList = cols.map(qIdent).join(', ');
    const vals: Json[] = [];
    const ph = cols.map((c) => {
      vals.push(prepared[c]);
      const t = colTypes.get(c) || '';
      if (t === 'jsonb') return `$${vals.length}::jsonb`;
      if (t.startsWith('vector')) return `$${vals.length}::${t}`;
      return `$${vals.length}`;
    });
    const conflictSql = input.onConflictDoNothing
      ? ` ON CONFLICT (${meta.primary_key_json.map(qIdent).join(', ')}) DO NOTHING`
      : '';
    const res = await ctx.db.exec(
      `INSERT INTO ${qIdent(meta.table_name)} (${colList}) VALUES (${ph.join(', ')})${conflictSql} RETURNING ${qIdent(meta.primary_key_json[0])}`,
      vals,
    );
    inserted += res.rows.length;
  }

  return { ok: true, datasetKey: meta.dataset_key, inserted };
}

export async function upsert(
  ctx: AppContext,
  input: DatasetRefInput & { rows: Array<Record<string, Json>> },
) {
  const meta = await resolveDatasetMeta(ctx, input);
  const rows = Array.isArray(input.rows) ? input.rows.slice(0, 500) : [];
  if (!rows.length) return { ok: true, upserted: 0 };

  const pkSet = new Set(meta.primary_key_json);
  const colTypes = new Map(meta.columns_json.map((c) => [c.name, c.type]));
  let upserted = 0;

  for (const rawRow of rows) {
    const prepared = prepareRowForTable(meta, rawRow);
    for (const pkCol of meta.primary_key_json) {
      if (prepared[pkCol] === undefined || prepared[pkCol] === null || prepared[pkCol] === '') {
        throw new Error(`DATASET_PK_MISSING: upsert 记录缺少主键字段 "${pkCol}"。`);
      }
    }
    const cols = Object.keys(prepared);
    const colList = cols.map(qIdent).join(', ');
    const vals: Json[] = [];
    const ph = cols.map((c) => {
      vals.push(prepared[c]);
      const t = colTypes.get(c) || '';
      if (t === 'jsonb') return `$${vals.length}::jsonb`;
      if (t.startsWith('vector')) return `$${vals.length}::${t}`;
      return `$${vals.length}`;
    });

    const updateCols = cols.filter((c) => !pkSet.has(c));
    const setParts = updateCols.map((c) =>
      c === 'extra'
        ? `"extra" = COALESCE(${qIdent(meta.table_name)}."extra", '{}'::jsonb) || EXCLUDED."extra"`
        : `${qIdent(c)} = EXCLUDED.${qIdent(c)}`,
    );
    setParts.push('"updated_at" = clock_timestamp()');

    await ctx.db.exec(
      `INSERT INTO ${qIdent(meta.table_name)} (${colList})
       VALUES (${ph.join(', ')})
       ON CONFLICT (${meta.primary_key_json.map(qIdent).join(', ')})
       DO UPDATE SET ${setParts.join(', ')}`,
      vals,
    );
    upserted += 1;
  }

  return { ok: true, datasetKey: meta.dataset_key, upserted };
}

export async function query(
  ctx: AppContext,
  input: DatasetRefInput & {
    where?: Record<string, Json>;
    search?: { query: string; columns?: string[] };
    select?: string[];
    orderBy?: Array<{ column: string; dir?: 'asc' | 'desc' }>;
    limit?: number;
    offset?: number;
    includeTotal?: boolean;
    explain?: boolean;
  },
) {
  const meta = await resolveDatasetMeta(ctx, input);
  const allowed = getAllowedColumnSet(meta);
  const selectSql =
    Array.isArray(input.select) && input.select.length > 0
      ? input.select
          .map((c) => {
            if (!allowed.has(c)) throw new Error(`未知查询列: ${c}`);
            return qIdent(c);
          })
          .join(', ')
      : '*';

  const params: Json[] = [];
  const whereSql = buildWhereSql(meta, input.where, input.search, params);
  const orderSql = buildOrderSql(meta, input.orderBy);
  const limit = Math.max(1, Math.min(500, Math.round(Number(input.limit ?? 50))));
  const offset = Math.max(0, Math.round(Number(input.offset ?? 0)));

  const dataSql = `SELECT ${selectSql} FROM ${qIdent(meta.table_name)} ${whereSql} ${orderSql} LIMIT ${limit} OFFSET ${offset}`;
  const [dataRes, totalRes, explainRes] = await Promise.all([
    ctx.db.query(dataSql, params, limit),
    input.includeTotal
      ? ctx.db.query(`SELECT count(*)::int AS total FROM ${qIdent(meta.table_name)} ${whereSql}`, params, 1)
      : Promise.resolve(null),
    input.explain ? ctx.db.explain(dataSql, params) : Promise.resolve(null),
  ]);

  return {
    datasetKey: meta.dataset_key,
    items: dataRes.rows,
    count: dataRes.rows.length,
    limit,
    offset,
    ...(totalRes ? { total: Number(totalRes.rows[0]?.total ?? 0) } : {}),
    ...(explainRes ? { explain: explainRes } : {}),
  };
}

export async function aggregate(
  ctx: AppContext,
  input: DatasetRefInput & {
    where?: Record<string, Json>;
    groupBy?: string[];
    metrics?: Array<{ fn: 'count' | 'sum' | 'avg' | 'min' | 'max'; column?: string; as?: string }>;
    orderBy?: Array<{ column: string; dir?: 'asc' | 'desc' }>;
    limit?: number;
  },
) {
  const meta = await resolveDatasetMeta(ctx, input);
  const allowed = getAllowedColumnSet(meta);
  const groupCols = (input.groupBy ?? []).slice(0, 6).map((c) => {
    if (!allowed.has(c) || c === 'extra') throw new Error(`不支持按列 "${c}" 分组`);
    return c;
  });

  const metrics =
    Array.isArray(input.metrics) && input.metrics.length > 0
      ? input.metrics.slice(0, 8)
      : [{ fn: 'count' as const, as: 'count' }];

  const selectParts: string[] = groupCols.map(qIdent);
  const aliasSet = new Set<string>(groupCols);

  for (const m of metrics) {
    const fn = m.fn;
    if (!['count', 'sum', 'avg', 'min', 'max'].includes(fn)) {
      throw new Error(`不支持的聚合函数: ${String(fn)}`);
    }
    const alias = assertIdent(m.as || `${fn}_${m.column || 'all'}`, '指标别名');
    aliasSet.add(alias);
    if (fn === 'count' && !m.column) {
      selectParts.push(`count(*)::int AS ${qIdent(alias)}`);
    } else {
      const col = String(m.column || '');
      if (!allowed.has(col)) throw new Error(`未知聚合列: ${col}`);
      const expr = fn === 'count' ? `count(${qIdent(col)})::int` : `${fn}(${qIdent(col)})`;
      selectParts.push(`${expr} AS ${qIdent(alias)}`);
    }
  }

  const params: Json[] = [];
  const whereSql = buildWhereSql(meta, input.where, undefined, params);
  const groupSql = groupCols.length ? `GROUP BY ${groupCols.map(qIdent).join(', ')}` : '';

  let orderSql = '';
  if (Array.isArray(input.orderBy) && input.orderBy.length > 0) {
    const ord = input.orderBy.slice(0, 4).map((o) => {
      const col = String(o.column);
      if (!aliasSet.has(col)) throw new Error(`排序列 "${col}" 必须属于 groupBy 或 metrics 别名`);
      const dir = String(o.dir ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      return `${qIdent(col)} ${dir} NULLS LAST`;
    });
    orderSql = `ORDER BY ${ord.join(', ')}`;
  } else if (groupCols.length > 0) {
    const firstAlias = [...aliasSet].find((a) => !groupCols.includes(a)) || groupCols[0];
    orderSql = `ORDER BY ${qIdent(firstAlias)} DESC NULLS LAST`;
  }

  const limit = Math.max(1, Math.min(500, Math.round(Number(input.limit ?? 100))));
  const res = await ctx.db.query(
    `SELECT ${selectParts.join(', ')} FROM ${qIdent(meta.table_name)} ${whereSql} ${groupSql} ${orderSql} LIMIT ${limit}`,
    params,
    limit,
  );
  return { datasetKey: meta.dataset_key, items: res.rows };
}

export async function remove(
  ctx: AppContext,
  input: DatasetRefInput & { where?: Record<string, Json>; truncate?: boolean },
) {
  const meta = await resolveDatasetMeta(ctx, input);
  const params: Json[] = [];
  const whereSql = buildWhereSql(meta, input.where, undefined, params);
  if (!whereSql && !input.truncate) {
    throw new Error('DATASET_DELETE_GUARD: 为防止误清空整张表，未传 where 过滤条件时必须显式指定 truncate: true。');
  }
  const res = await ctx.db.exec(
    `DELETE FROM ${qIdent(meta.table_name)} ${whereSql} RETURNING ${qIdent(meta.primary_key_json[0])}`,
    params,
  );
  return { ok: true, datasetKey: meta.dataset_key, deletedCount: res.rows.length };
}

export async function cleanup_expired(ctx: AppContext, input: { datasetKey?: string } = {}) {
  const sql = input.datasetKey
    ? 'SELECT * FROM datasets_meta WHERE dataset_key = $1 AND retention_days IS NOT NULL AND retention_days > 0'
    : 'SELECT * FROM datasets_meta WHERE retention_days IS NOT NULL AND retention_days > 0';
  const res = await ctx.db.query(sql, input.datasetKey ? [input.datasetKey] : [], 200);
  const cleaned: Array<{ datasetKey: string; deletedCount: number }> = [];

  for (const r of res.rows) {
    const key = String(r.dataset_key);
    const tbl = String(r.table_name);
    const col = String(r.retention_column || 'created_at');
    const days = Math.max(1, Number(r.retention_days));
    const pk0 = Array.isArray(r.primary_key_json) && r.primary_key_json[0] ? String(r.primary_key_json[0]) : 'created_at';
    const delRes = await ctx.db.exec(
      `DELETE FROM ${qIdent(tbl)} WHERE ${qIdent(col)} < now() - ($1::int || ' days')::interval RETURNING ${qIdent(pk0)}`,
      [days],
    );
    cleaned.push({ datasetKey: key, deletedCount: delRes.rows.length });
  }
  return { ok: true, cleaned };
}

function escapeCsvCell(val: Json): string {
  if (val === null || val === undefined) return '';
  const str = typeof val === 'string' ? val : JSON.stringify(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function export_data(
  ctx: AppContext,
  input: DatasetRefInput & {
    format: 'json' | 'csv' | 'xlsx' | 'rss';
    where?: Record<string, Json>;
    orderBy?: Array<{ column: string; dir?: 'asc' | 'desc' }>;
    limit?: number;
    sheetName?: string;
    columns?: Array<string | { key: string; label?: string }>;
    rssOptions?: {
      titleField?: string;
      linkField?: string;
      descriptionField?: string;
      pubDateField?: string;
      feedTitle?: string;
      feedLink?: string;
    };
  },
) {
  const meta = await resolveDatasetMeta(ctx, input);
  const params: Json[] = [];
  const whereSql = buildWhereSql(meta, input.where, undefined, params);
  const orderSql = buildOrderSql(meta, input.orderBy);
  const maxRows = Math.max(1, Math.min(5000, Math.round(Number(input.limit ?? 500))));

  const rows: Array<Record<string, Json>> = [];
  for (let offset = 0; offset < maxRows; offset += 500) {
    const chunkLimit = Math.min(500, maxRows - offset);
    const chunk = await ctx.db.query(
      `SELECT * FROM ${qIdent(meta.table_name)} ${whereSql} ${orderSql} LIMIT ${chunkLimit} OFFSET ${offset}`,
      params,
      chunkLimit,
    );
    rows.push(...chunk.rows);
    if (chunk.rows.length < chunkLimit) break;
  }

  const defaultHeaders = [
    ...meta.columns_json.filter((c) => c.name !== 'extra').map((c) => c.name),
    'extra',
    'created_at',
    'updated_at',
  ];
  const colSpecs: Array<{ key: string; label: string }> =
    Array.isArray(input.columns) && input.columns.length > 0
      ? input.columns
          .map((c) =>
            typeof c === 'string'
              ? { key: c.trim(), label: c.trim() }
              : { key: String(c?.key || '').trim(), label: String(c?.label || c?.key || '').trim() },
          )
          .filter((c) => c.key.length > 0)
      : defaultHeaders.map((h) => ({ key: h, label: h }));
  const headers = colSpecs.map((c) => c.key);
  const headerLabels = colSpecs.map((c) => c.label);
  const projectedRows: Array<Record<string, Json>> = rows.map((r) => {
    const extraObj =
      r.extra && typeof r.extra === 'object' && !Array.isArray(r.extra)
        ? (r.extra as Record<string, Json>)
        : {};
    const out: Record<string, Json> = {};
    for (const spec of colSpecs) {
      const val = Object.prototype.hasOwnProperty.call(r, spec.key)
        ? r[spec.key]
        : extraObj[spec.key] ?? null;
      out[spec.label] = val ?? null;
    }
    return out;
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const format = input.format;
  let ext = format === 'rss' ? 'xml' : format;
  let content: string | Uint8Array;

  if (format === 'json') {
    content = JSON.stringify({ datasetKey: meta.dataset_key, name: meta.name, exportedAt: new Date().toISOString(), items: rows }, null, 2);
  } else if (format === 'csv') {
    const lines = [
      headerLabels.map((h) => escapeCsvCell(h)).join(','),
      ...projectedRows.map((r) => headerLabels.map((h) => escapeCsvCell(r[h] ?? null)).join(',')),
    ];
    content = '\uFEFF' + lines.join('\r\n');
  } else if (format === 'xlsx') {
    ext = 'xlsx';
    content = buildXlsxWorkbook(input.sheetName || meta.name || meta.dataset_key, headerLabels, projectedRows);
  } else if (format === 'rss') {
    const opts = input.rssOptions ?? {};
    const tCol = opts.titleField || headers.find((h) => /title|name|headline/i.test(h)) || meta.primary_key_json[0];
    const lCol = opts.linkField || headers.find((h) => /url|link/i.test(h)) || '';
    const dCol = opts.descriptionField || headers.find((h) => /summary|digest|content|description/i.test(h)) || '';
    const pCol = opts.pubDateField || headers.find((h) => /published_at|date|created_at/i.test(h)) || 'created_at';
    const feedTitle = escapeXmlText(opts.feedTitle || meta.name || meta.dataset_key);
    const feedLink = escapeXmlText(opts.feedLink || 'http://127.0.0.1');

    const rssItems = rows.map((r) => {
      const title = escapeXmlText(String(r[tCol] ?? r[meta.primary_key_json[0]] ?? 'Untitled'));
      const link = lCol && r[lCol] ? escapeXmlText(String(r[lCol])) : feedLink;
      const desc = dCol && r[dCol] ? escapeXmlText(String(r[dCol])) : '';
      const rawDate = r[pCol] ? new Date(String(r[pCol])) : new Date();
      const pubDate = Number.isNaN(rawDate.getTime()) ? new Date().toUTCString() : rawDate.toUTCString();
      const guid = escapeXmlText(meta.primary_key_json.map((k) => String(r[k] ?? '')).join(':'));
      return `    <item>
      <title>${title}</title>
      <link>${link}</link>
      <guid isPermaLink="false">${guid}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>${desc}</description>
    </item>`;
    });

    content = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${feedTitle}</title>
    <link>${feedLink}</link>
    <description>${escapeXmlText(meta.description || meta.name)}</description>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${rssItems.join('\n')}
  </channel>
</rss>`;
  } else {
    throw new Error(`不支持的导出格式: ${String(format)}`);
  }

  const fileName = `${meta.dataset_key}-${stamp}.${ext}`;
  const relPath = `exports/${fileName}`;
  const savedFile = await ctx.files.write(relPath, content);

  const mimeType =
    format === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : format === 'csv'
        ? 'text/csv;charset=utf-8'
        : format === 'rss'
          ? 'application/rss+xml;charset=utf-8'
          : 'application/json;charset=utf-8';
  const rawBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  const inlineBase64 = rawBuf.byteLength <= 25 * 1024 * 1024 ? rawBuf.toString('base64') : undefined;

  return {
    ok: true,
    datasetKey: meta.dataset_key,
    format,
    mimeType,
    count: rows.length,
    fileName,
    fileUrl: savedFile.url,
    bytes: savedFile.bytes,
    ...(inlineBase64 ? { base64: inlineBase64 } : {}),
    ...(typeof content === 'string' ? { preview: content.slice(0, 1200) } : {}),
  };
}

