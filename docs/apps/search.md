# 搜索引擎基建（`search`）

`search` 是 OmniWeaver 官方预装的一体化联网搜索应用包（位于 `registry/apps/search/`，`preinstalled: true`、`protected: false`，与其他市场应用完全同构对等：支持按反向依赖图安全卸载，亦可随时从应用市场重新安装）。它内置完整的搜索调度引擎、前端配置工作台、浏览器诊断 AI 自愈能力以及 12 款随包搜索引擎驱动（4 款内置免密浏览器/HTTP 引擎 + 8 款外部商业/开源搜索 API 连接器），对内通过虚拟模块 `@omniweaver/apps/search` 向信源发现（`discover`）、数据采集搜索协议适配器（`ingest:adapter:web_search`）与上层专题应用提供统一检索能力，对外通过统一 `/mcp` 网关暴露标准的 `search.query` 联网检索与正文提取工具。

---

## 一、核心架构与设计边界

1. **「应用 → 配置记录」两层动态驱动模型**：
   - 每个搜索引擎均为一条独立的 `search:provider:<id>` 配置记录（定义表 `search_providers` 与高频运行态表 `search_provider_states` 严格分离，支持版本快照与回滚）；
   - 每个驱动导出声明式的 `describe()`（徽章、套餐与免费额度说明、是否需要密钥、浏览器依赖能力及自定义 `settingsSchema`）与 `search(ctx, input)`，新增第三方搜索 API 无需改动宿主应用与前端代码。
2. **严格顺位自动降级（Priority Failover）与分级熔断**：
   - 按启用引擎的 `priority` 严格依次调用，首个返回有效结果的引擎立即响应；
   - 遇到反爬挑战（`SEARCH_CHALLENGE`）、配额耗尽或连续失败时，自动按错误类型写入冷却窗口（`cooldown_until`）并顺延至下一顺位健康引擎，绝不尝试破解或绕过人机验证。
3. **多 Key 加密密钥池（Multi-Key Vault Pool）与实时额度巡检**：
   - 第三方 API 引擎的密钥全部加密存储于平台 Vault（`search_key_<providerId>`），前端仅返回脱敏掩码与独立指纹 ID；
   - 支持为同一引擎配置多个 API Key，并在 `2+` Key 时自动开启 **`exhaust_first`（用完第一个再切下一个）** 与 **`round_robin`（健康 Key 均衡轮询）** 两种调度策略，单 Key 触发 `429 / 402` 时仅对该 Key 独立冷却并毫秒级无缝切换池内下一把可用 Key；
   - 支持对提供官方用量接口的引擎（Tavily、Firecrawl、SerpApi）主动查询剩余额度（`search.quotas_get`），并对 Brave Search 被动提取响应头月度剩余配额，在多 Key 场景下自动汇总总余量。
4. **按需零 Token 网页正文抽取与 500 条 LRU 结果缓存**：
   - 默认 `includeContent: false` 仅执行毫秒级标题/链接/摘要检索（供 `ingest` 轮询与快速探源使用）；
   - 开启 `includeContent: true` 时，AI 原生搜索接口（Tavily、Exa、Firecrawl、LangSearch）直接返回随路清洗正文，传统 SERP 引擎自动对前 `extractTopN`（默认 3 条）并发调用 `ingest_sdk.fetchFullArticle` 完成本地 Readability 正文抽取，**全程 0 LLM Token 消耗**；
   - 内置 500 条容量、15 分钟 TTL 的内存 LRU 查询缓存（容量满时优先清理过期项），保护内置浏览器引擎免受高频重复请求限流并节约外部 API 免费额度。
5. **内置引擎浏览器诊断与 AI 自动修复**：
   - 当免密内置引擎（`google`、`baidu`、`bing`、`duckduckgo`）因内置浏览器渲染状态异常或目标站点 DOM 改版连续失败且开启 `auto_heal` 时，通过 `agent.channel`（`🔎 搜索引擎修复`）与 `agent.ai_consumer` 拉起 AI 助手会话，自动调用 `browser.list_providers` 检查可用浏览器引擎并在 `search.test_provider` 内存沙箱实测切换 `browserProvider` 或修复 SERP 选择器，确认 `validCount > 0` 后再持久化保存（对 `repair` 模块零耦合）。

---

## 二、随包内置的 12 款搜索引擎驱动（4 大免密引擎 + 8 大外部连接器）

`search` 应用包随包预置以下 12 款 `search:provider:*` 驱动记录：

| 引擎 ID | 类别 | 默认渲染 / 接入方式 | 特点与额度概览 |
| --- | --- | --- | --- |
| `google` | 内置免密 | `browser` (`chrome`, `udm=14`) | 全球技术文档、论文与海外一手源覆盖最广；内置 `udm=14` 纯网页视图与节流跳转解析 |
| `baidu` | 内置免密 | HTTP 直连 + `obscura` 自动升级 | 中文资讯、国内公告与百科主力检索源，自动还原 `baidu.com/link` 真实目标 URL |
| `bing` | 内置免密 | `browser` (`chrome`) / HTTP | 中英文网页与新闻覆盖均衡、可用性稳定，适合作为主力顺延备选引擎 |
| `duckduckgo` | 内置免密 | `browser` (`chrome`) | 无追踪国际综合搜索，海外技术社区与开源项目召回稳定 |
| `tavily` | 外部 API | REST JSON（原生全文 + 额度 API） | 面向 AI Agent / RAG 设计；Researcher 免费版 1,000 Credits/月 |
| `exa` | 外部 API | REST JSON（语义检索 + 原生全文） | 擅长一手技术博客、论文与研报；Starter 免费版含 \$10/月额度 |
| `baidu_qianfan` | 外部 API | 百度智能云千帆 `/v2/ai_search` | 官方中文网页与资讯生态 API，含平台周期免费调用配额 |
| `firecrawl` | 外部 API | `/v2/search`（Markdown + 额度 API） | 搜索与反爬 Markdown 正文一体化；Free 免费版 500–1,000 Credits/月 |
| `langsearch` | 外部 API | REST JSON（混合语义 + 长摘要） | 支持时效过滤与长摘要返回，提供按日刷新的免费配额 |
| `serpapi` | 外部 API | 托管 SERP JSON（含额度 API） | 支持稳定获取 Google / Baidu / Bing 结构化结果；Free 免费版 250 次/月 |
| `brave` | 外部 API | 独立网页与新闻索引（响应头配额） | 自建全球索引、低延迟无广告；每月固定享有 \$5 免费抵扣额度（约 1,000 次） |
| `searxng` | 外部 API | 私有化元搜索 JSON（含 SSRF 防护） | AGPLv3 开源聚合元搜索引擎，接入自有实例后无调用额度限制 |

---

## 三、公开接口（MCP & 虚拟 `import`）与随包适配器

- **公开 Actions（`public: true`）**：
  - `search.query`：统一联网/新闻搜索与按需正文提取（`limit` 1–20，`extractTopN` 1–5）；
  - `search.providers_get`：查看全部或指定搜索引擎优先级、脱敏多 Key 状态、额度快照、熔断健康度与驱动源码；
  - `search.test_provider`：单引擎只读内存沙箱实测（支持传入未保存的 `candidateCode` / `candidateApiKey` / `candidateConfig` 预验证）；
  - `search.providers_save`：创建或更新引擎配置、多 Key 密钥池与轮询策略、代理/浏览器绑定或 TS 驱动代码（受 `search/provider-authoring` SkillGate 保护）；
  - `search.quotas_get`：主动刷新已配置外部搜索 API 的剩余额度。
- **搜索订阅采集协议适配器（`ingest:adapter:web_search`）**：
  - `ingest` 应用依赖 `search` 并内置 `web_search` 标准采集协议适配器，让任何关键词或 `site:domain` 表达式都能直接配置为定时轮询、自动去重与正文归档的常规采集数据源。
