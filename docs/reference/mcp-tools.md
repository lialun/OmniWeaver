# MCP 工具参考（研发网关 `/mcp` + 业务网关 `/api/mcp`）

OmniWeaver 在底座直接提供两套职责正交的 Streamable HTTP MCP 网关：

- **研发态 IDE-MCP（`/mcp`）**：单一应用层统一工具集，面向应用创建、源码编辑、热重载编译、配置回滚、依赖图审计与只读数据库 `EXPLAIN` 诊断；
- **业务态 App-MCP（`/api/mcp`，3 个渐进式工具：`discover`、`read_skill`、`invoke`）**：自微内核底座直接暴露所有应用的 `public: true` 业务 Action，与内置 AI 助手共享同一套会话级 `SkillGate` 门禁。

---

## 一、研发态 IDE-MCP 工具清单（`/mcp`）

### 1. 应用研发、热重载、生命周期与 Skills

| 工具名 | 说明 |
| --- | --- |
| `app_schema` | 获取 `manifest.json` Schema、`@omniweaver/sdk` 类型声明、虚拟 `import` 规则与 `window.omni` Bridge 说明 |
| `apps_list` | 列出已安装应用（含内置系统应用、自定义应用 `workspace`、纯库/纯 Skill 应用与用户专题应用）、版本、拥有的表、`recordTypes`、UI 贡献与 `revision` |
| `app_detail` | 查看指定应用的动态资产详情（数据表 + 关联数据集表、Skills、关联配置记录、依赖应用） |
| `app_create` | 创建功能应用、纯库应用（`library: true`）、纯 Skill 包或专题应用，自动幂等同步 `manifest.tables` 与依赖图（含代码/表时需先读 `platform/engineering-principles`） |
| `app_files_list` | 列出应用文件清单、行数与当前 `revision` |
| `app_file_read` | 按行分页读取应用文件内容 |
| `app_file_write` | 基于 `expectedRevision` 单文件或多文件原子热更新（支持 `preview` / `save`；保存前需读 `platform/engineering-principles`） |
| `app_file_delete` | 删除应用内非 `manifest.json` 文件 |
| `app_daemons_list` | 查看各应用 `triggers.daemons` 常驻守护协程状态、重启次数与最近报错 |
| `app_check` | 编译全部 `.ts` 与 HTML `<script type="module">`、校验虚拟 `import` 与编译期安全规则并返回提取的依赖边 |
| `app_actions_list` | 检索已注册的 App Actions、公开状态与 JSON Schema |
| `app_action_call` | 直接调用任意 `appId.actionName`（自动执行 `requiresSkills` 会话门禁校验） |
| `app_attach_record` / `app_detach_record` | 将配置记录划入指定应用，或移回「自定义应用 `workspace`」 |
| `app_pack` | **打包 MCP**：`mode: "inspect"` 执行依赖闭包校验、本机凭据/账号连接/游标剥离与安全隐私扫描；`mode: "export"`（需先读 `platform/package-review`）生成离线 `.zip` 下载包 |
| `app_publish` | **发布 MCP**：经 `platform/package-review` 与 `platform/security-review` 双重门禁校验后，使用发布者自己的 GitHub Token（Vault `github:publish_token`）通过 GitHub `Git Trees API` 自动 Fork 主仓库、在 `registry/apps/<appId>/` 提交纯文本展开文件（零 `.zip`）并创建待人工审核的 Pull Request |
| `registry_list` | 查询线上 GitHub 应用市场目录（或自定义镜像源）并对比本机已安装版本与可更新状态 |
| `app_import` | 从应用市场或离线 `.zip` 包执行三路差异规划（`mode: "plan"`）或原子安装/升级写入（`mode: "commit"`，自动保存升级前快照并幂等演进 `datasets` 物理表） |
| `app_rollback` | 一键将应用代码、版本号与随包配置原子回退至上一快照版本，**绝不删除或清空已沉淀的业务数据表记录** |
| `app_uninstall_preview` / `app_uninstall` | 类 `apt` 两步卸载预览（反向依赖阻塞检查、自有表与关联配置、文件空间，签发一次性 `confirmToken`）及确认卸载（受保护应用禁止卸载；无停用状态） |
| `skills_list` / `skills_read` | 渐进式检索并读取微内核内置规范（`engineering-principles`、`package-review`、`security-review`）与各应用配套 Skill |

### 2. 配置登记、版本回滚、依赖图与审计

| 工具名 | 说明 |
| --- | --- |
| `records_list` / `record_get` | 检索配置指针登记表并读取宿主表整行（含关联子表）实时快照 |
| `record_revisions` / `record_rollback` | 查看配置历史版本快照并一键原子回滚至任意历史版本 |
| `record_delete_preview` / `record_delete` | 检查反向依赖阻塞并在入度归零时凭 `confirmToken` 安全删除配置 |
| `graph_inspect` / `audit_list` | 查询任意 `app / record / table` 节点的上下游依赖边（`platform_edges`）与平台变更审计日志（`platform_audit`） |

### 3. 原生 PostgreSQL 只读诊断与 `EXPLAIN`

> 注：裸 `db_table_create` / `db_table_alter` 已彻底移除；应用表统一在 `manifest.tables` 声明，动态专题表统一通过 `datasets.create / alter` 管理。

| 工具名 | 说明 |
| --- | --- |
| `db_guide` | 读取原生 PG 声明式建模、定义/状态分离、单一所有者隔离与索引治理规范 |
| `db_tables` | 查看 `app_data` 下所有物理表、归属应用（`ownerApp`）、注释、列类型与索引 |
| `db_explain` | 执行 `EXPLAIN (FORMAT JSON)` 并检测 `Seq Scan` 全表扫描风险 |
| `db_query` | 执行只读参数化 `SELECT / WITH` 诊断查询 |

### 4. 8 字段标准事件总线与加密凭据 Vault

| 工具名 | 说明 |
| --- | --- |
| `events_publish` | 发布符合 `<app>.<event>` 规范的 8 字段标准信封事件 |
| `events_recent` | 查看近期 8 字段事件历史及各订阅通道的实时并发度、缓冲池水位与丢弃计数 |
| `secrets_list` / `secrets_set` | 查看 Vault 密钥键名（无明文）或按 `<appId>_*` / `<appId>:*` 命名空间加密写入密钥 |

---

## 二、业务态 App-MCP 网关（`/api/mcp`）

外部 AI 客户端（Claude Desktop、Cursor、Cherry Studio 等）接入 `http://<host>:<port>/api/mcp` 后使用以下 3 个渐进式工具操作所有应用的 `public: true` 能力：

1. `discover({ appId?, query? })`：按需浏览应用目录、公开 Action 参数 Schema 与关联 Skills；
2. `read_skill({ appId, skillId })`：阅读指定应用的规范文档并在当前会话解锁 `SkillGate`；
3. `invoke({ actionId, input })`：执行公开业务方法（如 `ingest.sources_save`、`pipeline.save`、`datasets.query`、`pages.save`）。
