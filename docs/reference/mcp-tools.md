# MCP 工具参考（26 个）

OmniWeaver 提供两套互补的 MCP 入口：

- **平台底座 IDE-MCP（`/mcp`，26 个正交原子工具）**：面向平台研发、建表、模块编写与调试；
- **业务能力 MCP（`/hooks/agent/mcp`，3 个渐进式入口：`discover`、`read_skill`、`invoke`）**：面向日常使用与外部 AI 客户端，按需发现并调用所有公开模块能力，与内置 AI 对话完全统一。

---

## 底座 IDE-MCP 工具清单（`/mcp`）

### 1. 模块开发与调试（12 个）

| 工具名 | 说明 |
| --- | --- |
| `module_schema` | 获取 `manifest.json` Schema、`@omniweaver/sdk` 类型声明与前端 `window.omni` 说明 |
| `modules_list` | 分页检索已安装模块、启用状态与版本号 |
| `module_create` | 创建新模块（保存前自动 TS 编译与契约校验；需先读 `platform/engineering-principles`） |
| `module_files_list` | 列出模块内所有文件与当前 `revision` |
| `module_file_read` | 按行分页读取模块文件内容 |
| `module_file_write` | 基于乐观锁 `expectedRevision` 预览或保存模块文件（保存需先读 `platform/engineering-principles`） |
| `module_file_delete` | 删除模块内单个文件，或删除 `manifest.json` 以移除整个模块 |
| `module_toggle` | 启用/停用模块及其触发器、前端视图 |
| `module_check` | 对模块所有 TS 入口与跨模块依赖做无副作用静态诊断 |
| `module_run` | 进程内执行模块入口并返回输出与日志 |
| `module_actions_list` | 检索已注册的 Module Actions、公开状态与参数 Schema |
| `module_action_call` | 直接调用任意 `moduleId.actionName`（若声明 `requiresSkills` 会检查前置规范） |

### 2. 规范发现 Skills（2 个）

| 工具名 | 说明 |
| --- | --- |
| `skills_list` | 列出底座与所有已启用模块的 Skill 摘要（标题与 `whenToUse`） |
| `skills_read` | 按需读取指定 Skill 的完整 Markdown 正文（并在当前会话标记已读） |

### 3. 原生 PostgreSQL 数据治理（8 个）

| 工具名 | 说明 |
| --- | --- |
| `db_guide` | 读取 `app_data` 建模规范（建表前必读） |
| `db_tables` | 查看 `app_data` 下所有表结构、业务注释与索引 |
| `db_table_create` | 创建受治理的原生 PG 表（强制 `snake_case`、注释、主键与审计列） |
| `db_table_alter` | 安全加列或更新表/列注释 |
| `db_index_create` | 创建标准化 B-Tree / Unique / GIN 索引 |
| `db_explain` | 对只读查询执行 `EXPLAIN (FORMAT JSON)` 并提示全表扫描风险 |
| `db_query` | 执行参数化只读 `SELECT / WITH` 查询 |
| `db_exec` | 执行参数化 `INSERT / UPDATE / DELETE` 并向事件总线发布 `db:<table>` |

### 4. 事件总线与 Vault 凭据（4 个）

| 工具名 | 说明 |
| --- | --- |
| `events_publish` | 向内存 Pub/Sub 总线发布事件 |
| `events_recent` | 查看近期总线事件与活跃订阅模式 |
| `secrets_list` | 列出 Vault 中已存密钥名称与更新时间（永不返回明文） |
| `secrets_set` | 加密写入 Vault 密钥 |
