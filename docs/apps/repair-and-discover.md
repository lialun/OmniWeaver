# 自动自愈（`repair`）与持续信源发现（`discover`）

`repair` 与 `discover` 分别是平台内置的采集故障自愈能力与专题一手信源持续挖掘引擎：
- **`repair`（零独立侧边栏页面）**：遵循类 Linux 工具哲学，后台静默监听采集故障并按五步渐进策略自动修复，通过 `agent.channel` 与 `agent.tool_ui` 扩展点将全流程证据与一键回滚卡片透明呈现在 `AI 助手 → 🛠️ 自动修复` 频道中；
- **`discover`（工作台 `🔭 信源发现` + 对话频道双入口）**：托管完整的周期性信源挖掘任务（`discover_missions`）与沙箱核验候选池（`discover_candidates`），既可在左侧工作台 **`🔭 信源发现`** 页面集中管理挖掘任务、启停定时调度与一键审核接入候选源，也将每次挖掘的完整四步轨迹同步呈现在 `AI 助手 → 🔭 信源发现` 频道中。

---

## 一、数据源 AI 自动自愈（`repair`）

`repair` 订阅 `ingest.source.failed` 事件（同时提供 `repair.heal_source` 与 `repair.scan_and_heal` 公开方法），在单飞锁、24h 单源配额与冷却保护下执行**五步低成本渐进式自愈**：

1. **Step 1 · 零 Token 故障分诊与账号无感续签**：
   - 自动忽略限流退避与未达阈值的单次瞬态网络抖动；
   - 对绑定了站点账号（`pinned` / `pool`）的采集源，先调用 `accounts.refresh / verify` 尝试静默续期；若确认会话彻底过期，直接生成 `needs_reauth` 工单并在卡片渲染 **「🔑 一键重新登录站点账号」** 弹窗按钮，**0 LLM Token 保护原本正常的采集代码不被误改**。
2. **Step 2 · 代理与直连双向切换实测（`useProxy: false ↔ true`，0 LLM Token）**：
   - 针对外网源漏开代理或国内/内网源误开故障代理的高频场景，直接调用 `ingest.preview_candidate` 在内存沙箱中反向实测 `!source.use_proxy`；一旦抓出有效内容立即保存新版本并触发正式采集。
3. **Step 3 · 浏览器渲染引擎切换实测（`HTTP / obscura / chrome`，0 LLM Token）**：
   - 遭遇 `403`、前端渲染空壳或反爬挑战时，自动通过 `ingest.preview_candidate` 对比切换 `obscura` 与真实 `chrome` 内核。
4. **Step 4 · AI 最小补丁与兄弟源防回归沙箱硬门禁**：
   - 仅当前三步零 Token 探测均未恢复时，抓取目标 URL 最新实时响应特征并调用 `agent.complete` 生成最小 URL、参数或 TypeScript 采集补丁；
   - **硬门禁**：候选方案必须在 `ingest.preview_candidate` 真实抓回非空有效条目；若修改的是共享 `ingest_adapters`，**自动抽检最多 2 个同适配器正常兄弟源同步试跑通过**，确保零回归误伤。
5. **Step 5 · 快照提交与一键无损回滚（`repair.rollback`）**：
   - 修复前完整记录 `pre_snapshot_json`，卡片附带 **「↩️ 一键回滚至修复前配置」** 按钮，随时可一键恢复。

### 数据表（`app_data`）
- `repair_config`：后台自动自愈总开关、连续失败触发阈值、单源 24h 最大尝试次数与冷却分钟数
- `repair_tickets`：自愈工单、五步执行轨迹 `steps_json`、变更对比、修复前快照与关联会话 ID

---

## 二、专题信源持续挖掘与核验（`discover`）

为解决专题（如股票投研、AI 前沿追踪）初期信源不全及需要持续发掘最新一手渠道的需求，`discover` 提供即时挖掘（`discover.explore`）与挂载在专题应用下的周期性挖掘任务配置记录（`discover:mission:<id>`），将传统易超时的巨型单轮调用拆解为**四步短流水线**：

1. **Step 1 · 存量一手外链顺藤摸瓜 + 统一搜索基建（`search`）扩源**：
   - 自动比对全平台已有 `ingest_sources` 与历史已排除域名（`rejected`）去重；
   - 从平台已采集高价值文章中提取未接入的一手外部机构/专栏域名（零搜索成本、高信噪比），并通过虚拟导入 `import { query } from '@omniweaver/apps/search'` 统一调用搜索引擎基建（自动按优先级在内置引擎与外部搜索 API 间降级）收集全新一手候选站点。
2. **Step 2 · 原生 RSS / Atom 协议优先嗅探与代理自适应**：
   - 自动兼容直连与平台代理访问候选站点，优先探测 `<link rel="alternate">` 与 `/feed`、`/rss.xml`、`/atom.xml` 等原生结构化订阅流（优先绑定轻量稳定的 `rss_articles`，无原生订阅流时回退绑定站点限定 `site:` 的 `web_search` 适配器）。
3. **Step 3 · `ingest.preview_candidate` 内存沙箱真抓样硬门禁**：
   - 每个候选源必须在内存沙箱中**真实抓回 `>= 2` 条带有效标题与正文的样本**，任何空壳页、登录墙或幻觉链接在此步直接淘汰。
4. **Step 4 · 真实样本一手性与相关性评分 + 一键/自动接入**：
   - 基于实测抓回的真实文章样本按专题目标打 `0–100` 分，在 `AI 助手 → 🔭 信源发现` 渲染样本预览及 **「✅ 一键接入并启用采集」「🚫 排除此域名」** 按钮（排除原因会自动沉淀并指导下一轮挖掘；任务开启 `auto_approve` 时高分源可自动完成接入）。

### 数据表（`app_data`）
- `discover_missions` / `discover_mission_states`：定义与运行游标分离的周期挖掘任务表
- `discover_candidates`：经沙箱真抓样核验的候选信源、真实样本、评分与排除反馈记录
