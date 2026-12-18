# 系统应用文档模板

> 开发完成一个新的系统应用后，复制本模板至 `docs/apps/<app-id>.md`，并在 `docs/.vitepress/config.mts` 与 `docs/apps/index.md` 中登记。

## 1. 定位与职责边界

- **目标**：一句话描述该系统应用提供的核心领域能力。
- **适用场景**：列举典型上层业务如何复用它。
- **非目标**：明确哪些事情不在本应用范围内。

## 2. 依赖的底座能力

- `permissions.db`: `read` / `write`
- `permissions.http`: `true` / `false`
- `permissions.events`: `true` / `false`
- `permissions.secrets`: 需要用户在 Vault 中配置的凭据名（如有）

## 3. 原生 PostgreSQL 表设计（`app_data`）

列出本应用在 `app_data` 下管理的每张表：

| 表名 | 用途注释 | 主键 | 核心索引 |
| --- | --- | --- | --- |
| `app_data.<table_name>` | ... | `(...)` | `idx_...` |

*(附上 `db_explain` 对高频查询的验证结论，确认无非预期 `Seq Scan`。)*

## 4. 模块结构与导出契约

```text
<module_id>/
  manifest.json
  index.ts
  ui/index.html
```

- **可复用库导出**（供其他模块通过 `@omniweaver/modules/<module_id>` 导入）：列出导出的函数签名与类型。
- **触发器**：列出 Cron、Event 订阅与 Webhook 路径。

## 5. 事件契约与前端插槽

- **发布的事件**：`<domain>:<event>` 及其 payload 结构。
- **挂载的前端视图**：`sidebar` / `settings` 插槽入口及交互说明。

## 6. 端到端验收案例

记录至少 1 个真实可复现的验证用例（通过 MCP 创建/运行并验证数据库与前端展示结果）。
