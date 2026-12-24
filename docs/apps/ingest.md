# 数据采集（`ingest`）

`ingest` 是零协议、零数据源硬编码的通用数据采集与阅读应用，与配套纯库应用协同工作：
- **`ingest`（系统应用，依赖 `ingest_sdk`、`accounts` 与 `browser`）**：负责协议适配器记录与数据源管理、二维注水法账号调度、常驻实时流监督、去重落库（`ingest/items.ts`）及多态阅读工作台；
- **`ingest_sdk`（`library: true` 纯无状态底层技术库应用）**：提供 HTTP 代理与被动 Cookie 吸收、Readability 金字塔正文提取、白名单富文本/Markdown 清洗、SHA-256 资产归档与 WebSocket 状态机，不直接写入业务表，构建 `ingest -> ingest_sdk <- 动态采集脚本` 的严格单向依赖图（防止动态脚本反向捆绑宿主调度器或引发全库脚本编译缓存雪崩）。

在**唯一一个采集器**内统一承接**定时拉取（Pull）**、**WebSocket / 长连接实时流（Stream）**、浏览器抓取、外部推入（`push_items` / Webhook）、去重存储与多态内容实时展示。

## 设计原则：统一契约，弹性分层

数据采集系统最容易走向两个极端：规则定得过死，遇到特殊站点（加密二进制 WebSocket、多页翻页、站内交互、复杂鉴权、非标数据）就会处处受限；放得过于自由，又会演变成每个源各写一套，导致去重、重试、阅读器与下游触发全面失控。

`ingest` 采用 **「契约收敛，实现留白」** 的折中设计：
- **收敛的是运行契约（骨架统一）**：无论逻辑写在可复用协议适配器配置记录（`app_data.ingest_adapters.code`）还是单源内联脚本（`app_data.ingest_sources.code`）中，也无论是定时轮询还是加密 WebSocket 长连接，都由同一个 `ingest` 采集器统一托管生命周期、完整落库、历史跳过与下游事件广播，保证编排引擎、前端实时 SSE 刷新与后置流水线始终走同一条标准轨道。
- **留白的是实现形态与采集深度（过程弹性）**：定时源导出 `list`，WebSocket / 长连接实时源导出 `stream`（底层原始 `Uint8Array` 字节流与连接钩子完全开放给 TypeScript 处理任意私有握手与加解密），需要正文穿透或站内交互的源再叠加可选 `enrich`；增量游标、过期重放过滤与采集粒度由各源 `config_json` / `cursor_json` 自行控制，不套死板模板。

### 统一原子契约（`list` 轮询 / `stream` 实时流 + 可选 `enrich`）

1. **`list`（定时轮询模式）**：拉取当前窗口的候选条目列表，不直接落库。
2. **`stream`（长连接实时流模式 · WebSocket / SSE / 长轮询）**：
   - 协议适配器记录（如 `ingest_adapters` 中的 `jin10_ws`）导出 `export async function stream(ctx, { source, config, credentials, cursor, signal, emit, updateStatus })`（或单源 `code` 处理 `phase === 'stream'`）；
   - **自动探测与生命周期全托管**：数据源通过 `adapter_id` 绑定该协议适配器记录后，`ingest` 的常驻流守护协程（基于平台底座 `triggers.daemons` 的 `ingest:stream_supervisor`）通过 `ctx.runtime.exports` 自动识别为 `stream` 模式并立即建连，定时轮询调度器自动跳过该源；当用户在界面点暂停/启用、修改源配置、更新关联登录态，或通过 `ingest.adapters_save` 热更新协议适配器代码时，`ingest` 自动通过 `signal.abort()` 优雅断旧连新，零僵尸连接；
   - **通用长连接工具（`ingest_sdk.runWebSocketStream`）**：基于底座内置 `undici.WebSocket` + `ProxyAgent`，统一提供自定义握手 `headers`（如 `Origin` / `Cookie`）、代理穿透、连接内严格串行消息队列、心跳超时看门狗、指数退避重连与连续协议错误熔断，同时把原始 `Uint8Array` 二进制帧完全交给适配器（例如 `jin10_ws` 的 12B 握手动态密钥派生、XOR 字节流加解密、`4002` 增量 `lastFlashId` 游标续传、`action === 1` 新增动作过滤与 `staleMaxAgeSeconds` 过期重放剔除）；
   - **统一推入与前端亚秒级上屏**：收到消息后调用 `await emit(items, nextCursor?)`（外部被动推送亦可调用公开动作 `ingest.push_items`），统一进入同一套幂等去重、可选 `enrich`、落库与 `ingest.item.ready` 广播管线；前端工作台订阅平台 SSE 事件流，新快讯入库后列表亚秒级自动刷新上屏。
3. **`enrich`（可选详情充实）**：对单条未入库的新条目执行深度充实（正文穿透、MP4/图片按源按日隔离归档至 `data/files/apps/ingest/sources/<sourceId>/<YYYY-MM-DD>/`、元数据随行存入 `ingest_items.attachments_json` 零额外索引表且零旁挂 `.json` 文件，并经底座 `/files/apps/ingest/sources/...` 提供 HTTP 206 Range 流式播放、抖音站内 AI 提取原声与摘要等）。下游归档工作流可通过 `ingest.grant_attachment({ relPath })` 获取签名授权并调用 `ctx.files.importFrom` 独立物理复制至目标应用专属目录。列表或实时帧已含完整内容的源无需实现 `enrich`。
4. **完整落库、列表轻量刷新与详情按需重采**：
   - **列表级动态信息（低成本同步）**：每次 `list` 拉取时，若已入库条目在列表接口中的动态指标（如点赞、评论、转发、热度、排名等 `extra.view.metrics`）有变化，`ingest.run_source` 自动低成本增量合并到本地 `extra_json`（不覆盖正文/媒体/总结，不重复派发 `ingest.item.ready`），让本地数据贴近生产状态；
   - **详情级抓取（默认仅一次）**：已入库条目默认不再重复执行 `enrich`；仅当用户显式在源配置中开启 `config_json.alwaysReenrich: true`，或手动点击单条 **「↻ 重新采集」**（`ingest.enrich_item({ itemId, force: true })`）时，才重新抓取详情；
   - 新条目仅当 `enrich` 成功且 `complete !== false` 时才写入 `ingest_items` 并派发 `ingest.item.ready`；充实失败不落库，等待下次 `list` 自动补采；
   - 瞬态网络错误与 429/5xx 由 `ingest_sdk.fetchWithProxy`（最多重试 2 次）与 `run_source` 单条 `enrich` 循环（瞬态重试 1 次）分层自动重试。

### 原站数据纯粹性原则：采集与流水线加工严格分离

- **忠实还原原站**：采集器与适配器写入 `ingest_items` 的每一项字段都必须直接来自原站真实数据。
- **有概述则取，无概述则留空（严禁 `slice` 截断伪造）**：仅当源站提供独立于正文的原生概述（如 API 的 `brief / abstract / content_short`、网页 `<meta description / og:description>` 或独立于 `<content>` 的摘要标签）时原样采集存入 `summary`；若源站没有原生概述，`summary` 必须保持为 `null`，**严禁对正文执行 `.slice(0, N)` 截断充当伪概述**。
- **补全与增强归属流水线**：多语言翻译、缺失概要提炼、领域标签提取（`op_enrich`）以及跨源多语种增量聚类（`op_cluster`）等衍生加工统一在入库后由下游 [`pipeline`](/apps/pipeline) 流水线完成。

### 正文采集策略：默认全文，按需豁免

- **默认策略**：若用户没有特殊指定，默认应采集完整正文（含必要的富文本排版、媒体归档或源站自带 AI 提炼的逐字稿与摘要），避免库内只沉淀残缺标题或外链跳转。
- **合理豁免**：出现以下任一情况时，可降级为仅采列表、摘要或结构化元数据，无需强行拉取全文：
  1. **用户明确指定**：明确只需要热榜排行、标题提醒或精简摘要；
  2. **体量过大**：正文或附件体积过于庞大，下载、解析或存储成本明显不成比例（如超长高清原视频、巨型文件包、整本电子书等）；
  3. **形态不宜存储**：内容强依赖源站动态交互、难以本地静态化沉淀，或存在高成本的技术/加密壁垒。

## 可复用协议适配器记录（`ingest_adapters`）与单源脚本（`ingest_sources.code`）的分层与演进

遵循两层架构本体（**配置扩展是业务表记录，而非新建系统应用**），所有采集逻辑均以经过 `ctx.runtime.check` 静态类型校验的数据库配置记录形态托管在 `ingest` 内部，并以 **「协议复用价值」** 判断两级记录归属：

1. **数据源单源脚本（`app_data.ingest_sources.code`）**
   - 适合单站专属接口、高度定制或初期探索验证的源（如 Hacker News、OpenRouter、Hugging Face）。代码紧贴数据源本身，轻量自治、改一处不影响其他源。
   - 单阶段源默认导出 `list` 逻辑，两阶段源按 `input.phase === 'list' | 'enrich'` 分派；保存时由底座 `ctx.runtime.check(code)` 静态校验，运行时由 `ctx.runtime.run(code, input)` 热编译落盘缓存执行。
2. **可复用协议适配器记录（`app_data.ingest_adapters` · 通过 `ingest.adapters_save` 或界面「🧩 协议适配器」维护）**
   - 唯一正当理由是「多个数据源真正共享同一套协议或同一站点的抓取机制」，合法形态只有两类（**不新建顶层应用，严禁按业务形态创建 `hotlist` / `aggregator` 这类跨站 `switch(site)` 大杂烩适配器**）：
     - **跨站通用标准/泛化协议**：不按站点名分支、可直接适用于任意合规站点，如 `rss_articles`、`web_articles`；
     - **单一站点 / 单一平台的通用协议模型**：同一网站或平台下通过频道/账号/群聊/话题参数复用同一套签名、认证、接口结构或实时流协议，如 `cls`、`wallstreetcn`、`fastbull`、`kr36`、`x_public_profiles`、`github`、`douyin_content`、`weread_public_accounts`、`xueqiu_user`、`reddit`、`wechat_public_articles`、`telegram`、`feishu`、`jin10_ws`。
3. **自然演进原则**
   - 单站只有 1 个数据源且使用该站独有接口/DOM 时（如知乎、IT之家、稀土掘金、格隆汇、MKTNews、Product Hunt 等），直接写成数据源内联 `ingest_sources.code` 保持轻量自治；只有当**同一网站**出现第二个需要复用站点协议的数据源时，再通过 `ingest.adapters_save` 抽离为该站点专属的 `ingest_adapters` 记录并一步更新 `adapter_id`，不留兼容层。
4. **两平面调度、EWMA + 作息预热自适应调频与两级可配置阈值**
   - **行业级动态自适应调频（`ingest/adaptive.ts`）**：
     - **EWMA + 中位数混合周期估计（兼顾有/无时间戳源）**：优先统计最近批次（60 秒内同批合并）的 `published_at`，对无发布时间戳的热榜/目录源自动回退统计跨批次 `first_seen_at` 真实到达时间；采用 **60% EWMA（$\alpha=0.35$，快速响应近期提速或放缓）+ 40% 滚动中位数（抗极端断更干扰）** 结合停更时长修正计算最优半周期采样间隔，并在首采阶段自动参考 RSS `<ttl>` / `sy:updatePeriod` 声明；
     - **24 小时作息低谷降频与早高峰自动预热**：当源累积跨天历史记录后，自动构建时区无关的 24 小时活跃直方图——在历史几乎零发文的深夜低谷时段自动放大间隔省流；**当计算的下次运行时间跨入下一个历史活跃窗口时，自动截断长睡眠提前预热唤醒**，确保开盘/早高峰第一波内容绝不因夜间退避而滞后；
     - **HTTP `ETag` / `Last-Modified` 零流量条件轮询**：RSS 等适配器在 `cursor_json` 中自动持久化 `httpEtag` 与 `httpLastModified`，源站未更新时直接命中 `304 Not Modified`（0 字节下载、零解析开销）；
     - **全局默认 + 单源覆盖两级可配置阈值（零代码写死）**：
       - **全局策略（系统设置 → 数据采集调度）**：以声明式即时自动保存设置页统一呈现智能调频、默认保留期、并发保护与实时限流状态，并与 `repair` / `discover` 的声明式设置区块无缝合并；
       - **单源策略（数据采集 → 「设置」Tab）**：随时一键切换「智能调频 / 固定间隔」（即时自动保存），并支持在折叠区内单独覆盖该源的最快/最慢频率上下界。
   - **平面 1（平台本机资源保护）**：HTTP 轻池（默认 `16`）与 Browser 重池（默认 `3`）独立计数、互不拖慢，每小时自动修剪 `ingest_runs` 历史日志防膨胀；
   - **平面 2（`Group Clock × Account Clock` 二维注水法均匀调度与反爬隔离）**：
     - **分组整体均匀（Group Clock，保护出口 IP）**：按 `schedule_group` 内所有启用轮询源的调和速率计算整组均匀发车间隔 $\Delta_{\text{group}} = 1 / \sum_{i \in G}(1/\text{interval}_i)$（叠加 ±10% 抖动与精准 `setTimeout` 唤醒）；
     - **单账号内部均匀（Account Clock + 注水法 Water-Filling，兼容固定绑定与多账号池混合）**：调度器先统计每个账号连接 $A$ 的固定绑定负载 $R_{\text{pinned}}(A)$，再将同站点的账号池共享负载 $R_{\text{pool}}(S)$ 按**注水法**优先注入当前负载最低的健康账号，直至所有参池账号总频率对齐水位线 $L$，生成单账号均匀间隔 $\Delta_{\text{acct}}(A) = 1 / R_{\text{acct}}(A)$；无论是单账号绑定多源、多账号分别固定绑定，还是 `pinned + pool` 混用，均能同时保证整组均匀与同账号内部均匀；
     - **双门控无头部阻塞 + `Pinned-First` 防饥饿**：到期扫描替代单列 `DISTINCT ON`，当同组账号 $A_1$ 冷却时绝不阻塞空闲账号 $A_2$ 或同组匿名源；账号门控刚开启时优先调度到期的 `pinned` 源，防止 `pool` 源抢占导致个人固定源饥饿；
     - **单账号 vs 出口 IP 故障分级隔离**：单账号鉴权失效（`SOURCE_AUTH_REQUIRED`）或偶发风控仅隔离冷却该账号（且 `pool` 模式自动热故障转移到池内其他健康账号），仅当匿名源报错或同组 10 分钟内 $\ge 2$ 个不同账号连续触发反爬/限流时才升级为整组 IP 指数冷却。

## 通用内容提取与规范化管线（`ingest_sdk`）

网页文章、RSS 富文本与 Markdown 源无需各自重复造轮子，统一调用 `ingest_sdk` 公共管线：

- **金字塔分级获取（`fetchFullArticle`）与显式浏览器引擎绑定（`browser_provider`）**：默认走静态 HTTP（`renderMode: 'http'`）；遇到需要浏览器的站点或 SPA 动态渲染页时，**平台不设全局默认浏览器**，必须先通过「系统设置 → 浏览器引擎测试台」（`browser.test_engines`）实测目标站点兼容性，再将胜出引擎（`chrome` / `obscura` / `cdp`）显式持久化到数据源 `browser_provider` 或适配器中并传入 `browserProvider`；内置反爬壳页识别，绝不把验证码页当正文落库。
- **元数据与启发式正文定位**：按 `JSON-LD → OpenGraph → DOM` 补全标题/作者/发布时间，正文通过 `@mozilla/readability` + `linkedom` 评分定位（并优先支持微信 `#js_content` 等已知容器）。
- **白名单语义清洗（`normalizeRichHtml`）**：剥离 `<script>`、`<style>`、原站脏 `class`、冲突内联 `style` 与事件属性，只保留语义标签；自动还原 `data-src` 懒加载图片并按源按日归档至本地 `sources/<sourceId>/<YYYY-MM-DD>/` 直接写回 `<img src="/files/apps/ingest/sources/...">`，同时生成保留段落换行的纯文本 `content_text`（供检索与 AI 读取）。`parseRssOrAtom` 同样经过该白名单清洗。
- **原生 Markdown 规范化（`normalizeMarkdown`）**：针对 GitHub README、模型卡片、长文等原生 Markdown 源，自动将外链图片归档至 `sources/<sourceId>/<YYYY-MM-DD>/` 并替换为本地 `/files` 流式地址，直接存入 `content_text`（`content_html` 留空），由前端内置安全 Markdown 渲染器统一排版。

## 两层展示体系与多分辨率适配

右侧工作台提供 **「内容 / 运行记录 / 设置」** 三个 Tab（支持两步影响预览与反向依赖保护删除数据源）。其中「设置」采用 **Apple / Linear 风格分组卡片 + 即时自动保存 + 声明式逻辑契约**（适配器导出 `describe() => { capabilities, settingsSchema }` 驱动前端渲染与服务端 `settingsPatch` 白名单校验，浏览器引擎清单由 `browser.list_providers()` 动态提供）。为避免把特定平台样式硬编码进 `ingest`，内容展示体系采用两层结构：

1. **Layer 1：标准化声明式积木（`extra_json.view`，覆盖 90% 源）**
   - 适配器/数据源按 `ItemViewSpec` 填充 6 种标准积木：`metrics`（指标徽章）、`reply`（引用上下文）、`tags`（标签）、`media`（视频/音频/画廊）、`sections`（有序折叠区块，支持 `text | markdown | html`）、`fields`（结构化属性表）；
   - **响应式媒体分栏（CSS `@container`）**：当卡片同时包含 `media` 与内容区（如抖音视频 + AI 总结 + 视频正文）时，容器宽度 ≥ 720px 自动启用「左视频（限宽 290px / 限高 460px）+ 右总结与正文」双栏并排，窄屏/手机自动切回上下堆叠。
2. **Layer 2：按需挂载的专属详情视图（`view.detailView`，覆盖 10% 重度交互源）**
   - 仅当标准积木无法表达重度交互（如交互式 K 线图、时间轴字幕联动）时，由对应协议适配器代码（`ingest_adapters.code`）导出 `detail_html` 函数，并在 `view.detailView` 声明 `{ adapterId, title }`；
   - 列表页保持轻快零额外 iframe，点击卡片右上角「详情视图」才在自适应抽屉（桌面端 72% 宽滑出，移动端 100% 全屏）中按需挂载单个 `sandboxed iframe`。

## 显式 `allow_anonymous`、三态账号绑定（`anonymous` / `pool` / `pinned`）与原地一键登录

每个数据源均显式持久化协议匿名能力 `allow_anonymous: boolean`（绝不靠“账号列为空”反推）与三态账号策略 `auth_mode`，并与 `accounts` 双向联动：

- **三态账号绑定模型**：
  1. **`anonymous`（匿名直采）**：仅当 `allow_anonymous = true` 时可选，不携带站点登录态（避免过期凭据触发公开接口 401）；
  2. **`pool`（站点账号池自动均衡）**：绑定站点标识 `auth_site_key`（如 `douyin-web`、`x-web`、`weread`、`xueqiu-user`），在「站点账号」中登录 1 个或多个同站账号即可由注水法自动分摊请求、成倍提升吞吐量；当池内有效账号归零时，若 `allow_anonymous = false` 则严格阻断并标记 `🔑 需登录`，若 `allow_anonymous = true`（如 Product Hunt）则安全降级为匿名采集；
  3. **`pinned`（固定绑定单个账号）**：绑定指定 `auth_connection_id`（适合「我的抖音收藏」、私密飞书群等强个人身份源），仍纳入该账号的全局 `Account Clock` 参与整站注水均衡。
- **状态穿透、执行账号溯源与筛选**：`ingest.sources_list` 与 `ingest.sources_get` 实时返回账号池有效数（`pool_valid_count / pool_total_count`）、固定账号身份、显式浏览器标签（`🌐 Chrome` / `🕶 Obscura`）与 `needs_auth` 标志；`运行记录` Tab 明确展示每次采集实际选用的账号标识（`auth_identity`）。
- **双路径统一登录体验（复用全平台唯一 `accounts/ui/connect.html`）**：
  - **路径 A（原地弹出统一登录工作台）**：`ingest` 完全不耦合任何站点登录细节（不感知 `login_methods` 或 `site_config`），点击右侧状态条或告警横幅上的 **「🔑 连接账号」** 直接通过底座 `window.omni.openModal({ appId: 'accounts', entry: 'ui/connect.html', params })` 挂载与「站点账号」100% 同一套登录工作台（自动支持账号池切换/新增、⚡ 浏览器一键连接、📷 手机扫码 / OAuth 设备流一键授权、🌐 多标签内置在线网页登录与 🔑 结构化应用密钥表单），登录成功后自动关闭弹窗并触发当前源重采。
  - **路径 B（精准直达账号管理）**：状态胶囊、告警横幅与弹窗底部均提供 **「前往账号管理 →」**，通过底座 `window.omni.navigate('settings', { tab: 'accounts', siteKey })` 直达系统设置 → 站点账号并自动聚焦对应站点。
- **事件驱动双向同步、热故障转移与反应式无感续签**：
  - **正常请求顺带续期**：HTTP 请求（`ingest_sdk.fetchWithProxy`）与浏览器采集（如抖音 / X）在请求成功时自动将最新会话 Cookie 异步交由 `accounts.absorb_cookies` 安全归并到本次实际执行的账号连接；
  - **失败先单飞续签、池模式自动故障转移**：采集遇到未登录/令牌过期时，`ingest.run_source` **先调用 `accounts.refresh`（内置单飞锁）尝试静默续签**；若当前账号确已失效且该源为 `pool` 模式，自动切换到池内其他健康账号原地完成本次采集；
  - **一处登录、全池自愈**：账号通过任意入口恢复有效后，`accounts` 派发 `accounts.connection.updated` 事件，`ingest/on_account_updated.ts` 自动唤醒绑定该账号的 `pinned` 源以及同站点的全部 `pool` 源并立即恢复采集。

## 通用外部主动推送（`type = "push"`）、沙箱试跑与两级超期物理媒体回收

1. **极简通用外部主动推送（`POST /hooks/ingest/push?source=<sourceId>`）**：
   - 无需专门构建独立的 `report` 应用或硬编码特定第三方客户端，直接创建 `type = 'push'` 数据源（调度器自动跳过轮询）；
   - **独立每源推送凭证**：保存时自动在 Vault 生成 `ingest_push_<sourceId>` 独立密钥（绝不向第三方暴露平台管理 `API_TOKEN`），同时兼容 `Authorization: Bearer <token>`、`X-Push-Token`、`?token=` 与 `X-Hub-Signature-256` HMAC 签名（支持通过 `ingest.push_token_info` 轮换）；
   - **极简二选一负载解析**：配置了 `code`（或 `adapter` 导出 `parsePush`）时直接执行 TypeScript 代码解析；未配置 `code` 时零配置自动提取标准 JSON 字段或将纯文本/Markdown 直接作为正文幂等入库，并触发标准 `ingest.item.ready` 事件流转。
2. **只读内存沙箱试跑（`ingest.preview_candidate`）**：
   - 供自动自愈（`repair`）、信源挖掘（`discover`）与采集脚本开发共用：在不写表、不写物理磁盘、不发下游事件的前提下，使用真实网络/代理/浏览器引擎试跑候选参数或代码补丁并返回真实有效样本。
3. **两级超期条目与物理富媒体自动回收（`retention.ts`）**：
   - 支持全局默认（`ingest_config.default_retention_days`）与单源覆盖（`ingest_sources.retention_days`），内置 **1 小时在途缓冲保护**确保下游工作流已完成 `importFrom` 独立物理归档；
   - **零新增表防回采死循环**：入库边界直接拦截 `published_at` 早于保留窗口的历史旧文，并在 `ingest_source_states` 维护定长已清理摘要环，彻底杜绝旧 RSS 文章被清理后重复抓回消耗大模型 Token；
   - **按源按日隔离与 O(1) 物理文件直删**：每个条目的归档附件独立存放于 `sources/<sourceId>/<YYYY-MM-DD>/`，无需跨源引用计数表——超期条目清理或单条删除直接 `ctx.files.delete(relPath)` 释放物理文件，删除数据源（`sources_delete`）直接 O(1) 删除整个 `sources/<sourceId>/` 目录，并提供 `retention_preview` + `retention_run(confirmToken)` 两步预览手动清理。

## 随应用附带的 Skill 与写保护

- `ingest/source-authoring`（`skills/source-authoring.md`）：完整沉淀两层架构边界、两阶段与实时流契约、`ingest_sdk` 通用提取管线、`ingest_adapters` 协议记录分层演进、Layer 1 积木写法与 Layer 2 响应式规范；
- `ingest.adapters_save` 与 `ingest.sources_save` 均声明 `requiresSkills: ["ingest/source-authoring"]`，确保 AI 创建或修改协议适配器记录与数据源前必读规范。

## 数据表（`app_data`）

- `ingest_adapters`：可复用的采集协议适配器配置记录（登记为 `ingest:adapter:<id>`，经 TS 静态校验与虚拟 `import` 依赖追踪）
- `ingest_sources`：纯粹的数据源配置定义表（登记为 `ingest:source:<id>`，支持整行修订快照回滚）
- `ingest_source_states`：物理分离的高频运行态游标（`cursor_json`）、下次执行时间、连续失败与自适应调频状态表
- `ingest_items`：通用采集条目表（按 `source_id + external_id` 唯一去重，附件元数据随行存于 `attachments_json`，物理文件位于 `data/files/apps/ingest/sources/<sourceId>/<YYYY-MM-DD>/`）
- `ingest_runs` & `ingest_config`：采集运行观测表与全局调度反爬策略配置表

## 与其他应用的 100% 声明式扩展解耦（零硬编码）

`ingest` 不直接查询或硬编码任何上游/下游业务应用，而是通过 **8 字段标准信封事件 `ingest.item.ready`**（携带 `record / origin: "ingest:source:<sourceId>"` 与完整条目 `data`）触发下游流水线，并开放 **3 个声明式 `blocks` 扩展点**让外部应用按需热插拔（卸载后自动消失、零报错）：

- **`ingest.item_card`（阅读卡片增强与条目动作）**：`op_enrich` 贡献译文、AI 概要、领域分类/标签与外文条目单篇一键「🌐 翻译」动作；`op_cluster` 贡献跨源同事件折叠与「🔗 同事件共 N 篇报道」多源对比抽屉（携带声明式 `detailAction`）；
- **`ingest.source_settings`（单源设置页语义插槽）**：`pipeline`（`slot: 'processing'`）贡献「内容智能处理（全局）」开关（智能翻译、增量聚类，同时向全局「系统设置 → 数据采集调度」贡献同源声明式设置）、`repair`（`slot: 'reliability'`）贡献「AI 自动修复」状态与一键诊断、`agent`（`slot: 'assistant'`）贡献「AI 助手协助」入口，与宿主设置共享同一套即时自动保存与条件联动渲染器；
- **`ingest.source_actions`（异常排查快捷动作）**：`agent` 向失败横幅与最新失败运行记录动态注入带上下文提示词的「✨ 请 AI 排查」按钮。
