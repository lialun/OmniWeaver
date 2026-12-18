# 数据采集（`ingest`）

`ingest` 是零协议、零数据源硬编码的通用数据采集与阅读工作台，统一承接定时拉取、浏览器抓取、外部 Webhook 上报、去重存储与多态内容展示。

## 数据源 `code` 与共享适配器（`adapter_*`）

1. **数据源原生 `code`**
   - 每个数据源在 `app_data.ingest_sources.code` 中可维护自己的 TypeScript 采集脚本（导出 `export default async function collect(ctx, { source, credentials })`）。
   - 保存时由底座 `ctx.runtime.check(code)` 静态校验，运行时由 `ctx.runtime.run(code, input)` 热编译执行。
2. **何时抽取共享适配器（`adapter_*` 模块）？**（满足任一条件才抽）：
   - 已有 ≥2 个数据源复用（如 `adapter_cls`、`adapter_x_public_profiles`、`adapter_github`）；
   - 跨站通用协议（如 `adapter_rss_articles`、`adapter_web_articles`）；
   - **平台通用内容协议**（如 `adapter_reddit`、`adapter_wechat_public_articles`、`adapter_telegram`）：即使当前只有 0–1 个源，但属于内容平台的通用频道/论坛/公众号体系，未来天然会有多个源复用。
   - 单站专属榜单/接口（如 Hacker News、OpenRouter、Hugging Face）直接写在 `ingest_sources.code` 中，绝不为单源建孤立模块。
3. **内置定时调度与分组串行**
   - `ingest/scheduler.ts` 通过底座 `triggers.cron` 周期扫描到期源，同一 `schedule_group` 内串行执行避免触发目标站点限流。

## 多态内容展示（`content_kind`）

右侧工作台提供 **「采集内容 / 运行记录 / 配置与代理（含 TypeScript 代码编辑）」** 三个 Tab，并按 `content_kind` 自动切换阅读视图：
- `document`：文章、RSS、网页与公告卡片；
- `message`：飞书群聊、QQ 群、X 动态、Telegram 频道的时间线聊天气泡（含回复引用、发送者与撤回标记）；
- `record`：股票行情、模型目录等结构化指标表格。

## 随模块附带的 Skill 与写保护

- `ingest/source-authoring`（`skills/source-authoring.md`）：完整沉淀数据源 `code` 写法与适配器抽取三原则；
- `ingest.sources_save` 已声明 `requiresSkills: ["ingest/source-authoring"]`，确保 AI 创建或修改数据源前必读规范。

## 数据表（`app_data`）

- `ingest_sources`：数据源配置、原生 `code`、适配器绑定、游标、代理/浏览器/账号引用与健康状态
- `ingest_runs`：每次采集的触发来源、抓取/新增/更新数、耗时与错误信息
- `ingest_items`：按 `source_id + external_id` 去重的内容正文、多态元数据与软删除标记
