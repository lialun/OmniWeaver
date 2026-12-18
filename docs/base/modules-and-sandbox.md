# 统一模块与隔离沙箱

OmniWeaver 不再区分“适配器、数据源、工作流、专题”等碎片化实体——一切上层能力都是**统一的 `Module`**。

## 一、存储模型（`public.platform_modules`）

每个模块以一条记录保存在 PostgreSQL 中，使用整数 `revision` 提供乐观锁并发保护：

```sql
CREATE TABLE IF NOT EXISTS platform_modules (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1,
  files jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
```

`files` 是一个虚拟文件映射（`path -> content`），例如：

```text
manifest.json        # 必填：模块元数据、入口、权限、触发器与前端视图声明
index.ts             # 后端 TS 入口或共享库导出
helpers.ts           # 可选：模块内部辅助 TS 文件
ui/index.html        # 可选：前端交互页面（HTML + CSS + JS）
```

## 二、`manifest.json` 完整契约

```json
{
  "id": "stock_collector",
  "name": "股票实时采集与看板",
  "description": "复用 stock_adapter 采集多市场股票行情并展示看板",
  "entry": "index.ts",
  "library": false,
  "permissions": {
    "db": "write",
    "http": true,
    "events": true,
    "secrets": []
  },
  "triggers": {
    "cron": [{ "id": "sync", "intervalSeconds": 3600 }],
    "events": [{ "id": "on_refresh", "topic": "stock:refresh" }],
    "webhooks": [{ "id": "ingest", "auth": "token" }]
  },
  "views": [
    { "id": "dashboard", "slot": "sidebar", "title": "股票行情", "entry": "ui/index.html" }
  ]
}
```

- **共享库模块（`library: true`）**：只导出可复用函数和类型（如通用协议解析器、股票行情适配器），不要求 `export default`。
- **可执行模块（`library: false`，默认）**：入口文件必须导出 `export default async function run(ctx: ModuleContext): Promise<Json> | Json`。

## 三、跨模块 TypeScript 导入与编译

底座复用 `@omniweaver/runtime` 的独立编译进程完成完整 TypeScript 类型检查与打包：

- **导入底座 SDK**：`import type { ModuleContext, Json } from '@omniweaver/sdk';`
- **导入其他模块**：`import { parseTencentQuotes } from '@omniweaver/modules/stock_adapter';`
- **导入其他模块的指定文件**：`import { fmt } from '@omniweaver/modules/stock_adapter/format.ts';`

编译时，底座会自动从 `platform_modules` 递归解析所有 `@omniweaver/modules/*` 依赖，在模块创建（`module_create`）、文件保存（`module_file_write`）和静态检查（`module_check`）时实时返回精确到文件与行号的编译诊断。

## 四、隔离沙箱执行与权限边界

所有模块代码均在 `@omniweaver/runtime` 的隔离沙箱中运行（本地开发支持 Node 隔离进程，Docker 部署支持 gVisor 容器隔离）：

- **资源限额**：默认单次执行超时 `30s`（最长 `60s`）、内存限额 `256 MiB`、单次最多 `200` 次宿主能力调用。
- **最小权限原则**：
  - `permissions.db`：`none`（默认，禁止访问 DB）、`read`（仅允许 `ctx.db.query`）、`write`（允许 `ctx.db.query` 与 `ctx.db.exec`）。
  - `permissions.http`：为 `true` 才允许调用 `ctx.http.request`。
  - `permissions.events`：为 `true` 才允许调用 `ctx.events.publish` / `ctx.events.recent`。
  - `permissions.secrets`：仅列出的 Vault 键名允许通过 `secretHeader` 在宿主侧代注入。
- **错误脱敏**：沙箱能力只向 Guest 代码返回显式标记的 `CapabilityError`，不会泄露宿主机路径、环境变量或数据库连接信息。
