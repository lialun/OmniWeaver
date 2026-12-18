# MCP 工具完整参考（22 个）

OmniWeaver 通过 Streamable HTTP 端点 `/mcp` 对外暴露 **22 个极简、正交的 IDE 风格 MCP 工具**，覆盖模块全生命周期、原生 PG 数据治理、内存事件总线与加密凭据保险箱。

## 接入配置

所有 `/mcp` 请求均需携带 `Authorization: Bearer <API_TOKEN>`（或已配对的 MCP 客户端令牌）：

```json
{
  "mcpServers": {
    "omniweaver": {
      "url": "http://127.0.0.1:3100/mcp",
      "headers": {
        "Authorization": "Bearer <你的 API_TOKEN>"
      }
    }
  }
}
```

---

## 一、模块 IDE 工具（10 个）

| 工具名 | 说明 | 核心参数 |
| --- | --- | --- |
| `module_schema` | 读取 `manifest.json` Schema、`@omniweaver/sdk` `.d.ts` 类型声明、跨模块导入规则与前端 Bridge API | `{}` |
| `modules_list` | 分页列出已安装模块（状态、视图、修订号与文件清单） | `{ query?, enabledOnly?, offset?, limit? }` |
| `module_create` | 从虚拟文件映射创建模块，写入前自动编译校验所有 TS 入口 | `{ files: Record<path, content>, enabled?, mode?: "preview" \| "save" }` |
| `module_files_list` | 列出指定模块下所有文件（路径、字节数、行数、当前 revision） | `{ moduleId }` |
| `module_file_read` | 按行号分页读取模块内文件内容 | `{ moduleId, path, startLine?, maxLines? }` |
| `module_file_write` | 带 `expectedRevision` 并发保护地创建或更新模块文件 | `{ moduleId, path, content, expectedRevision, mode? }` |
| `module_file_delete` | 删除模块内文件；当 `path: "manifest.json"` 时删除整个模块 | `{ moduleId, path, expectedRevision }` |
| `module_toggle` | 启用或停用模块（即时启停 Cron/Event 触发器与前端插槽视图） | `{ moduleId, enabled, expectedRevision? }` |
| `module_check` | 静态检查模块清单与全部 TS 入口编译（含跨模块 `import`） | `{ moduleId }` |
| `module_run` | 在隔离沙箱中试跑模块入口，返回 `output`、`logs` 与耗时 | `{ moduleId, entry?, input?, timeoutMs? }` |

---

## 二、原生 PostgreSQL 治理与查询工具（8 个）

| 工具名 | 说明 | 核心参数 |
| --- | --- | --- |
| `db_guide` | 读取建表规范、类型白名单、自动审计列与索引治理原则 | `{}` |
| `db_tables` | 列出 `app_data` 下所有原生表、表注释、列类型/注释与现有索引 | `{ query? }` |
| `db_table_create` | 受控建表（强制 `snake_case`、表/列注释、主键、自动 `created_at`/`updated_at`、初始索引） | `{ table, comment, columns, primaryKey?, indexes? }` |
| `db_table_alter` | 安全演进表结构（追加带注释的新列、更新表/列注释） | `{ table, comment?, addColumns?, columnComments? }` |
| `db_index_create` | 为已有表补充规范命名的 B-Tree / Unique / GIN 索引 | `{ table, columns, unique?, method?, where? }` |
| `db_explain` | 对只读 `SELECT` 执行 `EXPLAIN (FORMAT JSON)`，自动标注 `Seq Scan` 告警 | `{ sql, params? }` |
| `db_query` | 在 `app_data` 只读事务中执行参数化 `SELECT` / `WITH` | `{ sql, params?, limit? }` |
| `db_exec` | 在 `app_data` 中执行参数化 `INSERT`/`UPDATE`/`DELETE`，并广播 `db:<table>` 事件 | `{ sql, params? }` |

---

## 三、内存事件总线与凭据保险箱工具（4 个）

| 工具名 | 说明 | 核心参数 |
| --- | --- | --- |
| `events_publish` | 向内存 Pub/Sub 总线发布事件，触发已订阅的启用模块 | `{ topic, payload? }` |
| `events_recent` | 读取近期内存事件历史与当前活跃订阅模式（便于调试） | `{ topicPrefix?, limit? }` |
| `secrets_list` | 列出 Vault 中已存凭据名称与更新时间（绝不返回明文） | `{}` |
| `secrets_set` | 加密保存凭据供模块通过 `secretHeader` 在宿主侧安全注入 | `{ key, value }` |

---

## 推荐的 AI 开发闭环

```text
db_guide + module_schema
        ↓
db_tables（查复用） → db_table_create / db_table_alter
        ↓
module_create（下层共享库 + 上层模块与 ui/index.html）
        ↓
module_check → module_run（真实执行验证）
        ↓
db_explain → 必要时 db_index_create 补索引
        ↓
module_toggle(enabled: true)
```
