# 内存事件总线与触发器

为了保持底座极致简单、零外部队列依赖，OmniWeaver 采用**单进程内存 Pub/Sub 事件总线**搭配 **Cron 定时**与 **HTTP Webhook** 三种标准触发原语，串联起所有“数据写入 → 数据流动 → 下游响应”链路。

## 一、内存 Pub/Sub 事件总线（`apps/server/src/events/bus.ts`）

- **发布（`publish`）**：支持携带任意 JSON `payload` 与来源标识 `source`，生成唯一 `id` 与 ISO `timestamp`，并在内存中保留最近 200 条历史事件供 `events_recent` 调试。
- **订阅（`subscribe`）**：支持精确匹配（如 `stock:updated`）、前缀通配符（如 `db:*`、`stock:*`）与全局通配符（`*`）。
- **异步隔离**：单个订阅方抛出异常会被隔离记录日志，不影响发布方和其他订阅方。

### 底座内置标准事件主题

| 主题格式 | 触发时机 | Payload 结构 |
| --- | --- | --- |
| `db:<table>` | `db_exec` 向 `app_data.<table>` 成功执行写操作后 | `{ table, operation, returned }` |
| `db:schema_changed` | `db_table_create` / `db_table_alter` / `db_index_create` 成功后 | `{ action, table, index? }` |
| `module:changed` | 模块创建、修改、启用/停用或删除后 | `{ moduleId, action, path?, revision? }` |
| `<domain>:<event>` | 上层模块通过 `ctx.events.publish` 或前端通过 `omni.events.publish` 发布 | 自定义 JSON |

::: tip 重启与补跑策略
内存事件总线**不在进程重启时重放历史内存事件**。如果某个下游模块（例如翻译、聚合）需要保证服务重启后不漏处理，推荐在 Cron 定时入口中直接按业务表的 `updated_at` 或状态列扫描补跑——这样既零运维负担，又具备天然幂等性。
:::

## 二、三种模块触发器（`manifest.triggers`）

只有处于**已启用（`enabled: true`）**状态的模块，其触发器才会被激活；停用或删除模块时，底座自动清理所有定时器与事件监听。

### 1. 事件订阅触发器（`triggers.events`）

```json
"triggers": {
  "events": [
    { "id": "on_quote_saved", "topic": "db:stock_quotes", "entry": "on_quote.ts" }
  ]
}
```

触发时，`ctx.input` 自动注入：
```json
{
  "trigger": "event",
  "eventId": "uuid",
  "topic": "db:stock_quotes",
  "payload": { "table": "stock_quotes", "operation": "insert", "returned": 1 },
  "timestamp": "2026-12-18T08:00:00.000Z"
}
```

### 2. 定时调度触发器（`triggers.cron`）

```json
"triggers": {
  "cron": [
    { "id": "sync_quotes", "intervalSeconds": 300, "entry": "index.ts", "input": { "market": "CN" } }
  ]
}
```

- 最小间隔 `10` 秒，最大 `30` 天；
- 内置**单触发器防重入锁**：如果上一次定时执行尚未结束，下一次 tick 会自动跳过，避免并发堆积。

### 3. 入站 HTTP Webhook 触发器（`triggers.webhooks`）

```json
"triggers": {
  "webhooks": [
    { "id": "push", "entry": "webhook.ts", "auth": "token" }
  ]
}
```

- 自动映射为 `POST /hooks/<moduleId>/<hookId>`；
- `auth` 默认 `"token"`（要求 `Authorization: Bearer <API_TOKEN>`），局域网受信任推送可显式设为 `"none"`；
- `ctx.input` 接收 `{ method, query, body }`，入口函数返回值直接作为 HTTP JSON 响应体。
