# 结构化数据仓库、消息推送与独立专题页面（`datasets` / `notify` / `pages`）

这三大通用系统应用共同构成了 OmniWeaver 上层**专题（Topics）与自定义数据应用**的标准基石：无需每做一个专题就重写底层引擎，只需在对应专题应用下组合 **「`ingest` 数据源 + `pipeline` 工作流 + `datasets` 数据仓库 + `pages` 独立页面 + `notify` 消息推送」** 即可拼装出生产级数据驱动应用。

---

## 一、结构化数据仓库（`datasets`）

`datasets` 将动态业务数据表抽象为受依赖图保护的配置记录（`datasets:dataset:<datasetKey>`），底层直接对应受治理的原生 PostgreSQL 表 `app_data.ds_<datasetKey>`。

### 核心特性

1. **防表爆炸治理（内置 `extra` JSONB + `datasets.alter` 无损演进）**：
   - 同一专题或应用下的同类实体合并于单表，每张数据集表自动内置 `extra jsonb NOT NULL DEFAULT '{}'::jsonb` 列；
   - `datasets.insert` / `datasets.upsert` 写入的任何未声明长尾属性自动归入 `extra`，待某属性演变为高频筛选/排序维度时再调用 `datasets.alter` 在原表追加强类型列与索引。
2. **受控句柄授权与 `EXPLAIN` 索引查询**：
   - 工作流节点与前端页面必须通过虚拟 `import ds from '@omniweaver/records/datasets/dataset/<key>'` 获取 `RecordHandle` 才能调用 `insert / upsert / query / aggregate / remove / export_data`，杜绝跨应用裸 SQL 越权；
   - 支持 `$eq / $ne / $in / $gt / $gte / $lt / $lte / $contains / $ilike / $isNull` 结构化过滤、全文关键词检索、分组聚合（`count / sum / avg / min / max`）及 `explain: true` 执行计划验证。
3. **TTL 自动期限清理与四格式全字段导出**：
   - 支持按 `retentionDays` + `retentionColumn` 每小时定时自动清理过期数据；
   - `datasets.export_data` 支持一键将完整表记录导出为 **`json`、`csv`（UTF-8 BOM）、`xlsx`（标准 Excel OOXML）或 `rss`（RSS 2.0 XML）**，自动写入应用专属文件目录并返回 `/files/apps/datasets/exports/...` 流式下载链接。

---

## 二、轻量消息推送中心（`notify`）

`notify` 采用与 `ingest_adapters` 同构的「轻量配置记录 + TypeScript 发送驱动」架构（`notify:channel:<channelId>`）。

### 核心特性

1. **配置与本地凭据物理分离**：
   - `notify_channels` 表只存放纯粹可打包的渠道定义与 `send(ctx, { message, config, secrets })` 代码；
   - Webhook 地址、HMAC 签名密钥、邮件 API Key 等敏感信息一律加密存储在本地 Vault（`notify_ch_<channelId>`），列表与详情接口永不回显明文。
2. **开箱即用预设 + 无限自定义协议扩展**：
   - 内置 **`feishu_bot`**（飞书自定义机器人交互式 Markdown 卡片 + 详情跳转按钮 + HMAC-SHA256 签名校验）、**`webhook`**（通用 JSON + `x-omniweaver-signature`）、**`email_http`**（HTTP 邮件网关）、**`apprise`**（可选对接外部 Apprise 容器覆盖 90+ 通知终端）及 **`custom`**（任意自定义 TS 协议）。
3. **幂等防重发、指数退避重试与全链路回执**：
   - 传入 `idempotencyKey`（如 `ai_daily:2026-12-23`）时，同一渠道已成功投递过的消息自动去重跳过；
   - 遇到网络抖动、`429` 或 `5xx` 自动执行指数退避重试，并将尝试次数、远端状态码与全链路 `trace_id` 写入 `notify_deliveries`。

---

## 三、专题与应用页面托管（`pages`）

`pages` 托管原生 HTML5 + `<script type="module">` 页面配置记录（`pages:page:<pageId>`），让每个专题既能融入工作台，又能像独立网站一样对外展示。

### 核心特性

1. **工作台内嵌 + `/p/<appId>/<pageId>` 无外壳独立站双模渲染**：
   - 页面按 `sidebarGroup`（优先复用 `topics`「专题」、`content`「内容」、`data`「数据」、`apps`「应用」等标准多语言语义分组）自动挂载在工作台左侧边栏，右侧附带 `↗` 独立站一键直达按钮；
   - 直接访问 `/p/<appId>/<pageId>` 时无任何平台外壳装饰、100% 铺满全屏独立运行（当前版本均为 `public` 模式）。
2. **前端虚拟 `import` 实时编译与服务端最小白名单**：
   - 页面 `<script type="module">` 可直接编写 TypeScript 并通过 `@omniweaver/apps/*` 与 `@omniweaver/records/*` 导入所需能力与数据集句柄；
   - 保存时自动登记 `platform_edges` 依赖边，独立站 `/p/_rpc/*` 在服务端严格按该页面静态导入的白名单放行，未导入的应用或数据集一律返回 `403`。
3. **自由视觉表达与全端响应式适配**：
   - 不绑定死板的共享样式库（仅提供 `--omni-*` CSS 变量与持久化 `window.omni.storage`），完整适配手机（`<768px`）、折叠屏/平板（`768px–1023px`）与桌面端（`>=1024px`）。
