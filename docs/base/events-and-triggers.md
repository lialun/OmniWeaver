# 8 字段标准事件总线、连接池式并发与触发器

OmniWeaver 采用**单进程内存 8 字段标准信封 Pub/Sub 总线 + 按订阅者独立的连接池式高并发与内存缓冲池**，在零外部消息队列（无需 Kafka/Redis、无需数据库表轮询排队）的前提下实现高吞吐、全链路可追踪与自动依赖推导。

## 一、8 字段标准事件信封（`apps/server/src/events/bus.ts`）

全平台废除 `db:xxx` 等非标主题，所有事件统一采用**外层 7 个框架固定必填头 + 内层唯一自由业务字段 `data`** 的两层 JSON 结构：

```json
{
  "id": "019beb42-7c90-7000-8000-1a2b3c4d5e6f",
  "time": "2026-12-23T08:00:00.000Z",
  "type": "ingest.item.ready",
  "app": "ingest",
  "record": "ingest:source:feishu_group_9",
  "origin": "ingest:source:feishu_group_9",
  "trace": ["trace:019beb42-7c90-7000-8000-1a2b3c4d5e6f", "ingest:source:feishu_group_9"],
  "data": {
    "itemId": "...",
    "title": "...",
    "contentText": "...",
    "attachments": [{ "relPath": "sources/feishu_group_9/2026-12-23/a1b2c3d4_85c652c0a4b7.jpg", "url": "/files/apps/ingest/sources/feishu_group_9/2026-12-23/a1b2c3d4_85c652c0a4b7.jpg", "contentType": "image/jpeg", "bytes": 48210 }]
  }
}
```

- **外层固定头强制防伪**：由微内核按发送主体身份强制注入（应用 `<A>` 只能发布 `<A>.*` 事件）；`id`（UUIDv7）作为贯穿 `ingest_runs → pipeline_runs → agent_usage → notify_deliveries` 的全链路 `trace_id`；跨多级工作流转发时 `origin` 原样保留最初源头，`trace` 自动追加跳数并拦截自重入死循环（上限 16 跳）。
- **内层唯一自由字段 `data`**：由发布方自主定义结构；订阅器直接支持对 `data.*` 任意嵌套路径执行 `$eq / $ne / $in / $any / $all / $exists / $gt / $gte / $lt / $lte` 逐条条件过滤。
- **Pub/Sub 依赖提取规则**：
  - 匹配外层固定身份头（`type / app / record / origin`）→ 自动生成依赖边写入 `public.platform_edges`；
  - 匹配 `data.*` 业务字段（如 `data.category: "AI"`、`data.tags: { "$any": ["Qwen3"] }`）→ 仅作运行态动态过滤，不与具体数据源建死边。

## 二、类连接池的每订阅者高并发与有界内存缓冲池

参考数据库连接池/线程池模型，总线为每个订阅者（每条启用的工作流、每个应用事件触发器）分配独立的内存执行通道（`SubscriberLane`）：

1. **高并发槽位 + 有界 FIFO 内存缓冲池**：默认 `concurrency: 32` + `bufferSize: 4096`（支持按工作流或触发器单独调优）。活跃任务 `< concurrency` 时立即异步并发执行；槽位满时进入该订阅者专属内存 FIFO 缓冲池，槽位一释放立即续接下一条。
2. **不做微批聚合、不落库排队**：保持「1 条事件 → 1 次独立执行」的清晰线性模型，不在 `pipeline_runs` 中写 `queued` 排队状态（消除 3 倍数据库写放大），慢订阅者绝不拖慢前端 SSE 或其他快速工作流。
3. **水位保护与优雅排空**：单通道缓冲池超上限时触发溢出告警保护内存；热重载或停机时拒绝新入队并等待在途槽位收尾（`drain`）。

## 三、四类应用触发器（`manifest.triggers`）

1. **`triggers.events`**：声明 `filter`（`EventSubscriptionFilter`）、`concurrency`（默认 `32`）与 `bufferSize`（默认 `4096`），触发时 `ctx.input` 注入 `{ trigger: "event", event: EventEnvelope }`。
2. **`triggers.cron`**：最小间隔 `10` 秒，内置单触发器防重入锁。
3. **`triggers.webhooks`**：映射为 `/hooks/<appId>/<hookId>`（默认 `auth: "token"`）。
4. **`triggers.daemons`**：注入 `ctx.signal`（`AbortSignal`）常驻监督长连接或动态订阅池（如 `ingest:stream_supervisor` 与 `pipeline:bus_supervisor`），热重载或卸载时自动触发 `abort` 零泄漏回收。
