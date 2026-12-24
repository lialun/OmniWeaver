# 原生 PostgreSQL 数据治理（`app_data`）

OmniWeaver 让所有上层应用与数据集直接使用受治理的 **PostgreSQL 原生表**（物理隔离在 `app_data` Schema 下），通过**声明式单一事实来源（SSOT）+ 单一表所有者隔离 + `EXPLAIN` 索引验证**彻底消灭 Schema 漂移与跨应用裸 SQL 腐化。

## 一、单一所有者隔离与两类合法建表途径

微内核已移除裸 `db_table_create` / `db_table_alter` 手工改库工具，全平台建表与演进收敛为唯一两类声明式途径：

1. **应用固定领域表（`manifest.tables`）**：
   - 应用在自身的 `manifest.json` `tables` 数组中声明所需表结构、注释、主键与索引；
   - 应用创建或保存时，微内核在同一事务内幂等建表/加列/建索引，并在 `public.platform_edges` 自动登记 `app:<id> -> table:<tableName>` 所有权边。
2. **专题与工作流动态数据表（`datasets` 应用）**：
   - 专题与工作流无需为存业务数据新建独立数据表引擎，直接调用 `datasets.create` / `datasets.alter` 创建受托管的 `app_data.ds_<datasetKey>` 原生表（自动内置 `extra jsonb` 扩展列防表爆炸）。

### 运行时 `TABLE_NOT_OWNED` 硬护栏

- 每个应用的 `ctx.db.query` / `ctx.db.exec` 在运行时**只能访问本应用拥有的表**，访问其他应用的表立即抛出 `TABLE_NOT_OWNED`；
- `library: true` 纯工具库应用与配置记录/前端页面禁止直接执行底层表 SQL，跨应用数据读写一律通过虚拟 `import` 调用表所有者暴露的方法或 `datasets` 受控句柄；
- 在前端应用详情弹窗中点击任意数据表（含应用自有表及关联的 `ds_*` 数据集表），可进入 Navicat 风格的**只读数据表浏览器**（`/apps/:appId/tables/:table`，底层调用 `GET /api/db/tables/:table/rows`）；
- 应用卸载时（经 `app_uninstall_preview` 两步确认无外部依赖后），其拥有的表与数据随应用自动物理清理。

## 二、配置定义表与高频运行状态表物理分离

为了消除定时跑批对配置表的 MVCC 写放大，并让任何配置记录都能直接做**整行快照回滚与整行导出**（无需手写字段挑拣序列化代码）：

- **配置定义表**只存放纯粹的配置定义字段（如 `ingest_sources`、`pipelines`）；
- **高频运行态游标、失败计数与下次调度时间**独立存放在状态表（如 `ingest_source_states`、`pipeline_states`）；
- 配置与配置之间不建跨表数据库外键，1:1、1:N、M:N 引用关系全部统一由上层依赖有向无环图（`public.platform_edges`）实时维护。

## 三、建表质量硬约束与 `db_explain` 索引闭环

| 约束维度 | 硬性规则 |
| --- | --- |
| **标识符命名** | 表名与列名必须匹配 `/^[a-z][a-z0-9_]{0,62}$/`（小写 `snake_case`），禁用 SQL 保留字 |
| **表与字段注释** | 表注释（`>= 4` 字符）与每一列注释（`>= 2` 字符）均必填，自动写入 PostgreSQL 原生 `COMMENT` |
| **显式主键与审计列** | 必须显式指定 `primaryKey`；底座自动注入 `created_at` 与 `updated_at` |
| **类型与索引支持** | 支持标量类型、`jsonb`、数组（`GIN` 索引）与 `pgvector` `vector(n)`（`HNSW` 索引） |
| **EXPLAIN 验证** | 所有高频查询均须通过 `db_explain`（或 `datasets.query({ explain: true })`）验证命中索引、消除大表 `Seq Scan` |
