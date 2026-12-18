# 原生 PostgreSQL 数据治理（`app_data`）

OmniWeaver 摒弃了低效的 JSONB 虚拟大宽表方案，让所有上层应用直接使用 **PostgreSQL 原生表**（统一隔离在 `app_data` Schema 下）。与此同时，底座通过宿主代码级校验与 `EXPLAIN` 索引调优闭环，对所有建表和查询质量负责。

## 一、隔离与安全模型

- **Schema 锁定**：所有业务查询与写入都在事务内执行 `SET LOCAL search_path = app_data`。
- **只读强制保护**：`db_query` 与 `db_explain` 强制执行 `SET TRANSACTION READ ONLY`，且在语法层拦截写操作和 DDL 关键字。
- **系统表屏蔽**：禁止任何引用 `public.`、`pg_catalog.`、`information_schema.`、`pg_toast.` 或执行 `COPY`、`ALTER ROLE`、`SET search_path`、多语句（`;`）的 SQL。
- **参数化强制**：所有业务值均通过 `$1, $2` 占位符传入，杜绝 SQL 拼接注入。

## 二、建表质量硬约束（`db_table_create`）

为防止不同大模型建出风格混乱、缺注释、缺索引的表，`db_table_create` 在宿主侧强制执行以下规则：

| 约束维度 | 硬性规则 | 违反时返回错误码 |
| --- | --- | --- |
| **标识符命名** | 表名与列名必须匹配 `/^[a-z][a-z0-9_]{0,62}$/`（小写 `snake_case`），禁用 SQL 保留字 | `ZodError` 参数校验失败 |
| **业务表注释** | 必填且至少 4 个字符，写入 PostgreSQL 原生 `COMMENT ON TABLE` | `ZodError` 参数校验失败 |
| **字段注释** | 每一列必填且至少 2 个字符（说明语义/单位/枚举），写入 `COMMENT ON COLUMN` | `ZodError` 参数校验失败 |
| **显式主键** | 必须提供 `primaryKey`（数组或列上 `primaryKey: true`） | `DB_PRIMARY_KEY_REQUIRED` |
| **标准审计列** | 若未显式声明，底座自动注入 `created_at` 与 `updated_at`（`timestamptz NOT NULL DEFAULT clock_timestamp()`） | 自动注入 |
| **防垃圾桶反模式** | 禁止将整张表退化成仅含 1 个 `jsonb` 业务列 | `DB_SCHEMA_ANTIPATTERN` |
| **类型白名单** | 仅允许 `text`、`integer`、`bigint`、`smallint`、`numeric`、`numeric(p,s)`、`double precision`、`real`、`boolean`、`timestamptz`、`date`、`uuid`、`jsonb`、`text[]`、`integer[]`、`varchar(n)` | `ZodError` 参数校验失败 |
| **安全默认值** | 仅允许字面常量、`clock_timestamp()`、`now()`、`gen_random_uuid()`、空 JSONB/数组 | `DB_DEFAULT_INVALID` |

## 三、建模决策规范：复用 vs 拆表

在调用 `db_table_create` 前，必须先调用 `db_tables` 检查已有表目录：

1. **优先同模型复用**：当核心业务实体一致（例如 A 股、港股、美股实时行情都属于“股票行情快照”），复用同一张 `stock_quotes` 表并用强类型列 `market text` 区分；若需追加字段，用 `db_table_alter` 增量添加带注释的新列。
2. **合理拆表**：当核心实体、生命周期、读写频率或保留策略不同（如 `stock_quotes` 实时快照 vs `stock_daily_kline` 日线时序 vs `collection_runs` 运行日志），应独立建表。

## 四、表演进与索引调优闭环

### 1. 建表时声明初始索引
在 `db_table_create` 中即可通过 `indexes` 声明高频 `WHERE` / `ORDER BY` / 唯一业务键索引，底座自动按 `idx_<table>_<cols>` 或 `uq_<table>_<cols>` 规范命名。

### 2. 安全追加列与更新注释（`db_table_alter`）
仅允许非破坏性演进（追加列、更新表/列注释）；追加非空列时必须提供 `default` 值或设为 `nullable: true`，防止破坏存量数据。

### 3. 用 `db_explain` 发现性能隐患
新增任何业务查询（看板筛选、时间窗口统计、多表 `JOIN`）后，调用 `db_explain` 分析真实执行计划：

```json
{
  "sql": "SELECT symbol, price FROM stock_quotes WHERE market=$1 ORDER BY change_percent DESC",
  "params": ["CN"]
}
```

底座会自动遍历 `EXPLAIN (FORMAT JSON)` 计划树：
- 返回 `hasSeqScan: true` 及具体的 `recommendations`（标出全表扫描的表与过滤条件）→ 立即调用 `db_index_create` 补充精准复合索引；
- 再次执行 `db_explain` 验证已转为 `Index Scan` / `Bitmap Index Scan`（`hasSeqScan: false`）。

### 4. 写入联动事件总线
通过 `db_exec` 执行的 `INSERT` / `UPDATE` / `DELETE` 提交成功后，底座自动向内存事件总线发布 `db:<table>` 事件（携带表名、操作类型与返回行数），供下游模块订阅响应。
