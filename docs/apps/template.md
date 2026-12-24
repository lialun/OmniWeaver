# 应用文档模板

> 开发完成一个新的系统应用或专题应用后，复制本模板至 `docs/apps/<app-id>.md`，并在 `docs/.vitepress/config.mts` 与 `docs/apps/index.md` 中登记。

## 1. 定位与职责边界

- **目标**：一句话描述该应用提供的核心领域能力或业务场景。
- **适用场景**：列举典型上层应用、工作流或页面如何通过虚拟 `import` 复用它。
- **非目标**：明确哪些职责归属其他应用或配置记录。

## 2. 对象能力与所有权边界

- **虚拟 `import` 依赖**：通过 `@omniweaver/apps/*` 与 `@omniweaver/records/*` 导入的前置能力。
- **专属资源空间**：
  - 声明式专属表：`manifest.tables`
  - 专属文件目录：`data/files/apps/<app_id>/`
  - Vault 密钥前缀：`<app_id>_*` / `<app_id>:*`
  - 事件命名空间：`<app_id>.*`

## 3. 声明式 PostgreSQL 表设计（`manifest.tables`）

| 表名 | 用途注释（定义表与运行状态表分离） | 主键 | 核心索引（经 `db_explain` 验证） |
| --- | --- | --- | --- |
| `app_data.<table_name>` | ... | `(...)` | `idx_...` |

## 4. 配置记录类型、扩展点与导出契约

- **`recordTypes`**：托管的配置记录类型（`type`、`table`、`keyColumn`、`codeColumns`、`childTables`）。
- **`extensionPoints` / `contributes`**：声明或贡献的侧边栏、设置页或卡片积木扩展点。
- **公开与内部 Actions**（及 `@omniweaver/apps/<app_id>` 导出签名）。

## 5. 端到端验收案例

记录至少 1 个真实可复现的 MCP 联调与页面/独立站验证用例。
