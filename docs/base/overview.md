# 微内核基建：能力全景与职责边界

OmniWeaver **微内核底座（Microkernel Base）** 遵循 **零业务逻辑、极简正交、对象能力安全** 的设计哲学，仅提供承载一切上层应用与配置记录的基础原语。

## 一、微内核能力全景矩阵

| 底座原语 | 核心职责 | 关键路径 | 对外契约 | 详细文档 |
| --- | --- | --- | --- | --- |
| **1. 主体身份与类 `apt` 依赖图** | 主体能力裁剪（`app / record@app / page@app`）、统一有向无环图（`platform_edges`）、整行配置修订快照与两步删除守卫 | `apps/server/src/kernel/{ids,principal,graph,records,audit}.ts` | `apps_*`、`records_*`、`graph_inspect`、`audit_list` | [对象能力、文件隔离与上架审核](/base/connectors-and-security) |
| **2. 原生 PG 声明式治理与只读浏览** | `app_data` Schema 隔离、声明式 `manifest.tables` 幂等同步、单一所有者 `TABLE_NOT_OWNED` 拦截、只读分页浏览 `browseTable`、`EXPLAIN` 索引验证 | `apps/server/src/db/service.ts` | `manifest.tables`、`ctx.db`、`db_guide / db_tables / db_explain / db_query`、`GET /api/db/tables/:table/rows` | [原生 PG 数据治理](/base/database) |
| **3. 统一应用引擎、虚拟 `import` 与热重载编译** | 单一应用生命周期、前后端统一 `esbuild` + TS 虚拟导入编译（`@omniweaver/apps/*` 与 `@omniweaver/records/*`）、`ctx.runtime` 动态脚本与编译期安全封禁 | `apps/server/src/apps/` | `app_*`、`skills_*`、`@omniweaver/sdk` | [虚拟 import、应用与配置记录](/base/apps-and-sandbox) |
| **4. 8 字段事件总线与并发缓冲池** | 8 字段标准信封校验、`data.*` 条件过滤、按订阅者独立的连接池式高并发槽（`32`）+ 有界内存缓冲池（`4096`）、四类触发器 | `apps/server/src/events/bus.ts` | `events_publish / events_recent`、`ctx.events`、SSE `/api/events/stream` | [8 字段事件总线、并发池与触发器](/base/events-and-triggers) |
| **5. 文件隔离网关、外壳与独立页** | 独立目录树 `data/files/apps/<appId>/*`、`importFrom` 独立物理复制、`/files/apps/:appId/*` HTTP 206 流式媒体网关、URL 路由外壳、应用详情/只读表浏览器、`/p/:appId/:pageId` 独立站与双 MCP 网关 | `apps/server/src/kernel/files.ts`、`apps/server/src/http/server.ts`、`apps/web/src/` | `ctx.files`、`/files/apps/*`、`/p/*`、`/mcp`、`/api/mcp`、`window.omni` | [前端外壳、扩展点与独立站点](/base/ui-shell) |

## 二、平台系统表（`public` Schema）

微内核在 `public` Schema 中维护 8 张轻量平台与登记表（定义于 `apps/server/schema.sql`）：

1. `platform_apps`：统一的应用源码、清单、语义化版本 `version`、来源 `origin`（`builtin / local / store`）、保护标记 `protected` 与乐观锁 `revision`（含内置系统应用、用户专题应用与默认「自定义应用 `workspace`」）；
2. `platform_records`：配置记录**纯指针登记表**（`host_app` + `record_type` + `table_name` + `record_key`，内容留在各宿主应用业务表，绝不双写镜像）；
3. `platform_record_revisions`：配置定义（含 `childTables` 关联子表）整行历史版本快照，支持一键回滚；
4. `platform_edges`：**全平台唯一依赖与归属有向边表**（统一表达应用、配置记录与数据表所有权边）；
5. `platform_audit`：应用与配置变更及删除操作审计日志；
6. `platform_secrets`：AES-256-GCM 对称加密凭据保险箱（Vault）；
7. `app_settings`：平台级语言、全局代理、动作可见性、沙箱存储键值与底座表结构迁移版本号（`_schema_version`）；
8. `mcp_clients`：外部 MCP 客户端分权令牌哈希（`dev` 研发 / `app` 业务作用域、前缀标识与最近调用时间）。

所有应用业务表与配置记录宿主表**全部隔离在 `app_data` Schema** 中，单一所有者严格保护，互不越界。
