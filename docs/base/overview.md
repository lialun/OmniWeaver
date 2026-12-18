# 平台基建：能力全景与职责边界

本文档定义了 OmniWeaver **平台基建（Platform Base）** 的完整能力边界。基建层的设计承诺是：**极简、正交、安全、极少更新**——只提供业务无关的基础原语，所有上层系统应用（如数据采集、工作流、看板）和业务模块都建立在这套契约之上。

## 一、基建能力全景矩阵

| 原子能力 | 核心职责 | 关键实现路径 | 对外暴露接口 | 详细文档 |
| --- | --- | --- | --- | --- |
| **1. 原生 PG 数据治理** | `app_data` Schema 隔离、强约束建表、表/列注释、自动审计列、`EXPLAIN` 索引调优、参数化读写 | `apps/server/src/db/service.ts` | 8 个 `db_*` MCP 工具、`/api/db/*`、`ctx.db`、`window.omni.db` | [原生 PG 数据治理](/base/database) |
| **2. 统一模块与隔离沙箱** | PostgreSQL 虚拟目录存储（`platform_modules`）、跨模块 TS 编译导入、Node/gVisor 沙箱执行、乐观锁与诊断 | `apps/server/src/modules/`、`packages/runtime/` | 10 个 `module_*` MCP 工具、`/api/modules/*`、`@omniweaver/sdk` | [统一模块与隔离沙箱](/base/modules-and-sandbox) |
| **3. 内存事件总线与触发器** | 单进程内存 Pub/Sub、通配符订阅、定时 Cron 触发、入站 HTTP Webhook 路由 | `apps/server/src/events/bus.ts`、`apps/server/src/modules/service.ts` | `events_publish`、`events_recent`、`/api/events/*`、`/hooks/:moduleId/:hookId` | [内存事件总线与触发器](/base/events-and-triggers) |
| **4. 安全连接器与凭据保险箱** | 加密 Vault 存储、`secretHeader` 宿主机代注入、防 SSRF HTTP Broker、DoH 解析与代理 | `apps/server/src/persistence/vault.ts`、`packages/collector-sdk/src/host/` | `secrets_list`、`secrets_set`、`/api/secrets/*`、`ctx.http.request` | [安全连接器与凭据保险箱](/base/connectors-and-security) |
| **5. 前端极简壳层与自由画布** | 左侧边栏插槽、系统设置插槽、右侧 100% 自由 `sandboxed iframe`、`window.omni` Bridge SDK | `apps/web/src/{main,bridge}.ts`、`shell.css` | `manifest.views`（`sidebar` / `settings`）、`window.omni` | [前端极简壳层与自由画布](/base/ui-shell) |

## 二、底座 vs 系统应用 vs 业务应用的职责红线

为了防止底座随着时间推移再次膨胀，所有后续开发必须严格遵守以下分层红线：

| 层次 | 定位 | 典型内容 | 变更方式 |
| --- | --- | --- | --- |
| **平台基建（Base）** | 与具体业务完全无关的稳定执行与存储内核 | 原生 PG 治理、TS 沙箱、内存 Pub/Sub、Vault、防 SSRF HTTP、前端壳层、22 个 MCP 工具 | 极少变更，随仓库核心版本发布 |
| **系统应用（System Apps）** | 可复用的通用领域平台能力，完全通过 MCP 建在底座之上 | 数据采集（`collection`）、数据处理/工作流、专题阅读、模型对话等 | 存入 `platform_modules` + `app_data`，热更新、可独立启停 |
| **业务应用（User Apps）** | 面向具体场景的数据应用 | 股票行情看板、行业情报监控、竞品价格追踪、个人知识库等 | 复用底座与系统应用，通过 MCP 快速开发 |

::: warning 什么绝对不能写进底座？
- 具体的网站/数据源采集逻辑或第三方协议解析；
- 特定业务表结构（如 `sources`、`collected_items`、`topics`、`processing_tasks`）；
- 私有 JSON 视图 DSL 或写死的业务前端页面；
- 外部消息队列、ORM、DI 容器或向后兼容垫片。
:::

## 三、数据存储边界（`public` vs `app_data`）

底座仅维护 4 张平台系统表（位于 `public` Schema，定义在 `apps/server/schema.sql`）：

1. `public.app_settings`：平台级基础配置（语言、代理、私网白名单）。
2. `public.mcp_clients`：已配对外部 MCP 客户端令牌哈希。
3. `public.platform_secrets`：加密凭据保险箱（Vault）。
4. `public.platform_modules`：所有上层模块的代码、清单与前端文件。

所有系统应用和业务应用创建的表，**全部位于 `app_data` Schema**，物理隔离、互不污染。
