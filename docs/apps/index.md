# 官方预装应用目录与架构规范

在 OmniWeaver 微内核底座之上，`registry/apps/*` 统一托管 **14 个职责正交的官方预装应用包**（`preinstalled: true`、`protected: false`，与社区/专题应用完全同构对等，按 `platform_edges` 反向依赖图支持安全卸载与市场重装），严格遵循 **「应用（Application）→ 配置记录（Record）」** 极简两层架构本体与 **对象能力虚拟 `import`** 协作模型。

## 官方预装应用全景

| 应用 | 类型 | 拥有的专属表 (`manifest.tables`) | 托管的配置记录类型 (`recordTypes`) | 核心职责 |
| --- | --- | --- | --- | --- |
| [`agent`](/apps/agent) | 预装应用 | `agent_models`、`agent_usage`、`embedding_calibrations`、`agent_conversations`、`agent_messages` | —（模型配置为本机环境凭据） | `smart / fast / embedding` 逻辑槽位路由、按端点并发舱壁与 `429` 退避重试、向量空间自动校准、AI 助手及 `agent.channel` / `agent.tool_ui` 富交互流程扩展点 |
| [`browser`](/apps/browser) | 系统驱动 | `browser_config` | — | 独立多引擎无头浏览器池（`obscura` / `chrome` / `cdp`）、`ctx.files` 隔离临时目录与引擎兼容性实测台 |
| [`search`](/apps/search) | 预装应用 | `search_providers`、`search_provider_states` | `search:provider`（随包内置 12 款免密/API 搜索引擎驱动） | 一体化联网搜索调度网关：支持按顺位自动降级、多 Key 加密密钥池与额度巡检、15m 结果缓存、按需零 Token 正文抽取与浏览器/SERP AI 自动修复 |
| [`accounts`](/apps/accounts) | 系统应用 | `account_sites`、`account_connections` | `accounts:site`（站点登录驱动） | 通用会话生命周期引擎、Single-Flight 静默续签与全平台唯一四通道登录工作台（`accounts/ui/connect.html`） |
| [`ingest`](/apps/ingest) | 系统应用 | `ingest_adapters`、`ingest_sources`、`ingest_source_states`、`ingest_items`、`ingest_runs`、`ingest_config` | `ingest:adapter`、`ingest:source` | 统一拉取（Pull）、实时流（Stream）与通用主动推送（`type=push`）、按源按日隔离物理媒体目录（`data/files/apps/ingest/sources/<sourceId>/<YYYY-MM-DD>/`）与两级超期 O(1) 直删回收、内存沙箱试跑（`preview_candidate`）及多态阅读台 |
| `ingest_sdk` | 纯无状态库 (`library: true`) | 零数据表（100% 纯无状态） | — | Readability 正文提取、白名单富文本清洗、按源按日媒体归档与 WebSocket 状态机（供 `ingest`、`search` 与动态采集脚本单向复用） |
| [`repair`](/apps/repair-and-discover) | 纯能力应用 | `repair_config`、`repair_tickets` | — | 零独立页面数据源五步自动自愈（账号续签 → 代理开关双向实测 → 浏览器引擎切换 → AI 补丁与兄弟源防回归试跑 → 快照回滚），全流程落座 AI 助手 `🛠️ 自动修复` 频道 |
| [`discover`](/apps/repair-and-discover) | 系统应用 | `discover_missions`、`discover_mission_states`、`discover_candidates` | `discover:mission` | 专题一手信源持续挖掘（存量外链顺藤摸瓜 + `@omniweaver/apps/search` 统一联网检索 + 原生 RSS/Atom 优先嗅探 + 沙箱真抓样评分），提供工作台 `🔭 信源发现` 任务/候选池管理台并同步呈现于 AI 助手 `🔭 信源发现` 频道 |
| [`pipeline`](/apps/pipeline) | 系统应用 | `pipelines`、`pipeline_states`、`pipeline_nodes`、`pipeline_runs` | `pipeline:pipeline`（含 `pipeline_nodes` 子表） | n8n 式内存 `items[]` 流转 + 8 字段标准信封跨工作流连接池并发（默认 32 并发 + 4096 内存缓冲池）+ 全链路 `trace_id` 编织引擎 |
| `op_enrich` | 系统算子 | `translations`、`summaries`、`entity_tags` | — | 单次 `fast` 调用统一完成 20+ 语种翻译、缺失概要补全与分类/标签提取，并向 `ingest.item_card` 贡献译文与标签胶囊积木 |
| `op_cluster` | 系统算子 | `clusters`、`cluster_members` | — | 独立于翻译/概要的 100+ 语种自适应双层增量聚类（`Qwen3-Embedding-0.6B` 1024d `HNSW` + 词级 MinHash LSH），向 `ingest.item_card` 贡献同事件多源对比积木 |
| [`datasets`](/apps/datasets-notify-pages) | 系统应用 | `datasets_meta` + 动态托管 `ds_<key>` | `datasets:dataset` | 结构化数据仓库（内置 `extra jsonb` 防表爆炸、`datasets.alter` 无损演进、`EXPLAIN` 索引查询、TTL 清理及 JSON/CSV/XLSX/RSS 全字段导出） |
| [`notify`](/apps/datasets-notify-pages) | 系统应用 | `notify_channels`、`notify_deliveries` | `notify:channel` | 轻量消息推送中心（本地 Vault 凭据隔离、幂等去重、指数退避重试、飞书机器人/Webhook/HTTP 邮件/Apprise 预设与自定义 TS 驱动） |
| [`pages`](/apps/datasets-notify-pages) | 系统应用 | `pages` | `pages:page` | 专题与应用页面托管（HTML5 + `<script type="module">` 前端虚拟 `import`，同时支持侧边栏语义分组与 `/p/:appId/:pageId` 无外壳独立站） |
