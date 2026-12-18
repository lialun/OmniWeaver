# HTTP API 与 Webhook 参考

除 `/api/health` 与声明 `auth: "none"` 的入站 Webhook 外，所有接口均需提供 `Authorization: Bearer <API_TOKEN>` 鉴权头。

## 系统与健康检查

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查，返回 `{ "ok": true }` |
| `POST` | `/mcp` | Streamable HTTP MCP 协议入口 |

## 模块管理 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/modules` | 列出模块（支持 `enabledOnly=true`、`query=...`） |
| `GET` | `/api/modules/schema` | 读取模块清单 Schema、SDK 类型声明与示例 |
| `POST` | `/api/modules` | 创建新模块 |
| `GET` | `/api/modules/:id` | 读取模块元数据与文件列表 |
| `POST` | `/api/modules/:id/toggle` | 启用或停用模块（`{ enabled: boolean }`） |
| `POST` | `/api/modules/:id/check` | 静态编译与清单检查 |
| `POST` | `/api/modules/:id/run` | 沙箱执行模块入口（`{ input?, entry?, timeoutMs? }`） |
| `GET` | `/api/modules/:id/files/:path` | 读取模块指定文件内容 |
| `PUT` | `/api/modules/:id/files/:path` | 更新模块指定文件（需传 `expectedRevision`） |
| `DELETE` | `/api/modules/:id/files/:path?revision=N` | 删除模块文件或模块本身 |
| `GET` | `/api/modules/:id/ui/:path` | 读取模块前端静态文件 |

## 原生 PostgreSQL (`app_data`) API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/db/tables` | 列出 `app_data` 表结构、注释与索引 |
| `POST` | `/api/db/query` | 执行只读参数化 `SELECT`（`{ sql, params?, limit? }`） |
| `POST` | `/api/db/exec` | 执行参数化 `INSERT`/`UPDATE`/`DELETE`（`{ sql, params? }`） |
| `POST` | `/api/db/explain` | 分析只读 `SELECT` 执行计划与 `Seq Scan` 告警 |
| `POST` | `/api/db/index` | 创建规范命名的表索引 |

## 事件、凭据与基础设置 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/events/recent` | 读取近期内存事件与订阅模式 |
| `POST` | `/api/events/publish` | 向内存事件总线发布事件 |
| `GET` | `/api/secrets` | 列出凭据键名（无明文） |
| `POST` | `/api/secrets` | 加密写入凭据（`{ key, value }`） |
| `DELETE` | `/api/secrets/:key` | 删除凭据 |
| `GET` | `/api/settings` | 读取基础设置（语言、代理、私网白名单） |
| `PUT` | `/api/settings/language` | 设置界面语言（`zh` / `en`） |
| `PUT` | `/api/settings/proxy` | 设置外网 HTTP/SOCKS 代理 |
| `PUT` | `/api/settings/private-network-allowlist` | 设置允许访问的私网规则 |
| `GET` | `/api/mcp/clients` | 列出已配对的外部 MCP 客户端 |

## 入站模块 Webhook

模块在 `manifest.json` 的 `triggers.webhooks` 中声明后，底座自动暴露：

```text
POST /hooks/<moduleId>/<hookId>
```

请求方法、Query 参数与 JSON Body 会作为 `ctx.input` 传入对应入口函数。默认 `auth: "token"` 要求 Bearer 鉴权；局域网受信任推送场景可显式声明 `auth: "none"`。
