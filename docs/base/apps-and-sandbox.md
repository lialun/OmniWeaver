# 虚拟 `import`、应用契约与配置记录登记

在 OmniWeaver 中，应用与模块合并为单一一等**应用（App）**层级，主动调用与依赖管理彻底收敛为一套极简原语：**虚拟 `import`**。

## 1. 虚拟 `import`：调用 + 依赖建边 + 权限授予三位一体

无论是后端应用 `.ts`、动态配置脚本（采集适配器、工作流节点、推送驱动），还是前端页面 `<script type="module">`，均使用统一的 ES Module 虚拟导入：

1. **导入应用能力（`@omniweaver/apps/<应用ID>`）**：
   ```ts
   import { complete, embed } from '@omniweaver/apps/agent';
   import { withBrowserPage } from '@omniweaver/apps/browser';
   ```
   - 编译器自动校验目标应用存在并生成带完整 TypeScript 类型提示的受控代理；
   - 运行时自动切换为目标应用的 `AppContext`（目标应用可安全访问自己的表、文件与密钥，调用方无权越界）。
2. **导入配置记录受控句柄（`@omniweaver/records/<应用ID>/<配置类型>/<配置ID>`）**：
   ```ts
   import intelDs from '@omniweaver/records/datasets/dataset/ai_intel_items';
   import feishuBot from '@omniweaver/records/notify/channel/feishu_ai_daily';
   ```
   - 直接 `import` 配置即可，无需先冗余 `import` 宿主应用；一对多或多对多依赖直接 `import` 多个配置；
   - 编译器实时向 `public.platform_records` 验真，在内存中注入只读指针句柄 `RecordHandle`（不落磁盘文件、不硬编码配置内容快照，目标配置更新参数时调用方无需重新编译）；
   - 所有跨配置读写方法（如 `datasets.query / upsert`、`notify.send`）均校验 `RecordHandle` 与调用主体的 `platform_edges` 授权边，拒绝手拼裸字符串越权。

## 2. 应用清单（`manifest.json`）核心结构

应用不再声明自授权的 `manifest.permissions`，也不再保留停用（`enabled`）态，能力完全由结构声明与所有权自动派生：

- `version`：语义化版本号（如 `"1.0.0"`），对外公开契约遵循主版本兼容；
- `library`：默认为 `false`；设为 `true` 时代表 **100% 纯函数无状态工具库**（如 `ingest_sdk`），微内核强制校验其零数据表、零配置类型、零 UI 视图、零触发器、零文件/密钥/事件写操作；
- `tables`：声明式原生 PostgreSQL 表定义数组（保存应用时自动幂等同步并登记表所有权）；
- `recordTypes`：声明本应用托管的配置记录类型（指定 `table`、`keyColumn`、`codeColumns`、`refFields`、`subscriptionColumn` 与关联子表 `childTables`，如 `pipelines` + `pipeline_nodes`）；
- `extensionPoints` & `contributes`：声明扩展点与向侧边栏、系统设置或其他应用扩展点贡献的积木/区块；
- `actions` & `skills`：应用方法契约（默认 `public: false` 供内部前端/扩展点回调；`public: true` 标记为语义化领域方法供内置 AI 助手发现与外部 `/mcp` `app_actions_list({ publicOnly: true })` 检索）及配套 Markdown 规范文档（纯 Skill 应用可以只包含 `manifest.json` 和 `skills/*.md`）。

## 3. 配置指针登记、修订快照回滚与出边原子替换

- **纯指针不双写**：`public.platform_records` 仅记录 `(id, host_app, record_type, table_name, record_key)` 指针，真实配置数据只存宿主表一处；
- **整行（含关联子表）修订历史**：每次调用 `ctx.records.save` 保存配置时，微内核自动将整行配置（及声明的 `childTables`）拍入 `public.platform_record_revisions`，AI 改坏配置后可通过 `record_rollback` 一键原子回滚；
- **保存时依赖出边全量原子替换（Diff & Replace）**：保存应用或配置时，在同一数据库事务内重扫最新的虚拟 `import`、表单 `ref` 与 Pub/Sub 外层订阅头；归属边（`uses` / `contains`）与自指边不视为依赖环，自动检测真实跨节点依赖无环后替换旧出边——新增引用立即受保护，移除引用立即解除锁定。
