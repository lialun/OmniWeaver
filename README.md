# OmniWeaver

<p align="center">
  <strong>简体中文</strong> · <a href="README_EN.md">English</a>
</p>

**AI 时代，数据驱动的个人定制应用工作台。**

OmniWeaver 提供一个**零业务逻辑的微内核（Microkernel）底座**，上层全部功能均由统一的对等包模型（**应用 `Application` → 配置记录 `Configuration Record`**）动态构建。无论是官方预装引擎（`accounts`、`browser`、`search`、`ingest`、`repair`、`discover`、`agent`、`pipeline`、`op_enrich`、`op_cluster`、`datasets`、`notify`、`pages`）、无状态公共库（`ingest_sdk`）、专题聚合应用还是默认自建容器「自定义应用」，在平台中都是平权的一等**应用（App）**——**不装就没有，装上就有全部能力**。通过单端口统一的 **`/mcp` 网关**（搭配 `SkillGate` 规范门禁），AI 即可完成上层应用、采集源、流水线、数据仓库、推送渠道与独立专题站点的开发与持续迭代，无需改动底座或重新部署服务。

## 工作台预览（浅色 / 深色主题）

| 浅色主题（Light） | 深色主题（Dark） |
| --- | --- |
| ![OmniWeaver Workbench Light](docs/public/screenshots/workbench-light.png) | ![OmniWeaver Workbench Dark](docs/public/screenshots/workbench-dark.png) |

## 核心特性

- **单层对等应用市场（`registry/apps/*`）**：彻底废除系统/应用双层拆分；14 个官方基础包以 `preinstalled: true` 默认预装（`protected: false`），遵循 `apt` 级反向依赖 DAG 校验，可自由卸载与从市场一键装回（手动卸载后重启绝不强制重装）。
- **统一 `/mcp` 网关 + `SkillGate` 门禁驱动自演化**：外部 AI 客户端（Claude Code / Cursor / Codex 等）只需在 **「系统设置 → MCP 接入」** 生成一枚 Bearer 令牌接入 `http://<host>:8080/mcp`，即可按 `app_actions_list → read_skill → app_action_call` 渐进式调用并开发热更新上层应用与配置记录。
- **对象能力虚拟 `import` 与自动依赖 DAG**：前后端同构支持 `@omniweaver/apps/<id>` 与 `@omniweaver/records/<app>/<type>/<key>` 虚拟导入——一次 `import` 同时完成调用绑定、`platform_edges` 依赖图自动更新与最小能力授权；UI 支持模块化 CSS 内联与相对 ES 模块打包编译。
- **声明式单表归属隔离 + 只读表浏览 + `datasets` 动态仓库**：应用表由 `manifest.tables` 声明式演进并强制 `TABLE_NOT_OWNED` 跨应用拦截；点击任意表即可进入只读数据表浏览器；专题与工作流动态表统一由 `datasets`（`ds_<key>` + `extra jsonb`）托管。
- **8 字段标准信封事件总线与高并发流水线**：内置 `{ id, time, type, app, record, origin, trace, data }` 事件总线，每条订阅/流水线拥有独立内存并发通道（默认 `32` 并发 + `4096` FIFO 内存缓冲，零落库排队），衔接单次 LLM 多任务富化（`op_enrich`）与跨语言多向量自动校准聚类（`op_cluster`）。
- **物理文件隔离与 `/p/:appId/:pageId` 独立专题站点**：每个应用拥有独立的真实 OS 目录树 `data/files/apps/<appId>/`（支持签名 `FileGrant` 独立复制与 HTTP 206 Range 流式读取）；微内核通过 `platform.page_host` 扩展点按需托管零外壳的独立公开专题站（卸载 `pages` 后自动返回 404）。

## 官方预装应用一览（14 个对等包）

| 分类 | 应用 | 职责 |
| --- | --- | --- |
| 基础连接 | `browser` / `accounts` / `search` | 浏览器引擎池、零内置连接器的纯净账号凭证框架、二合一搜索引擎与 12 个官方搜索驱动（含独立轻量化浏览器自愈） |
| 采集与修复 | `ingest_sdk` / `ingest` / `repair` / `discover` | 无状态采集工具库（含 Readability 正文提取）、通用协议采集引擎（内置 `rss_articles` 与 `web_search`）、故障自动自愈与持续信源发现 |
| AI 与工作流 | `agent` / `pipeline` / `op_enrich` / `op_cluster` | 多模型路由与用量中心（统一 `smart` / `fast` / `embedding` 逻辑槽位）、事件驱动 DAG 流水线、多任务富化与跨语言聚类算子 |
| 存储与呈现 | `datasets` / `notify` / `pages` | 动态数据仓库、多渠道推送通知与独立公开专题站宿主 |

## 快速开始（单文件零脚本一键部署）

跨平台（Windows / macOS / Linux / NAS）只需将 [`compose.yaml`](compose.yaml) 放入任意目录直接启动，默认包含完整三件套：**`omniweaver`**（前后端一体微内核、Web 工作台与统一 `/mcp` 网关）、**`db`**（PostgreSQL 17 + `pgvector`，启动自动幂等建表与版本迁移）以及 **`embedding`**（本地 `Qwen3-Embedding-0.6B` 多语种向量服务，多源自动断点下载与 SHA-256 校验）：

```sh
docker compose up -d
```

- 浏览器访问 **`http://127.0.0.1:8080`** 即可直接进入工作台；
- 在 **「系统设置 → AI 模型与用量」** 配置云端或本地模型供应商与逻辑槽位；
- 在 **「系统设置 → MCP 接入」** 一键签发专属 Bearer 令牌并复制客户端配置，接入 `http://127.0.0.1:8080/mcp`。
- 外部 PostgreSQL 或纯云端向量 API 定制方式见 [快速上手](docs/guide/getting-started.md) 与 [自托管部署与高阶定制](docs/operations/deployment.md)。

## 文档体系（VitePress）

```sh
npm run docs:dev     # 本地预览文档站
npm run docs:build   # 构建静态文档站（输出到 docs/.vitepress/dist）
```

- [快速上手](docs/guide/getting-started.md)
- [整体架构与设计哲学](docs/guide/architecture.md)
- [微内核全景与职责边界](docs/base/overview.md)
- [原生 PostgreSQL 数据治理](docs/base/database.md)
- [虚拟 import、应用与配置记录](docs/base/apps-and-sandbox.md)
- [8 字段事件总线、并发池与触发器](docs/base/events-and-triggers.md)
- [对象能力、文件隔离与上架审核](docs/base/connectors-and-security.md)
- [前端外壳、扩展点与独立站点](docs/base/ui-shell.md)
- [官方应用目录与工程规范](docs/apps/index.md)
- [搜索引擎与浏览器自愈（search）](docs/apps/search.md)
- [自动自愈与持续信源发现](docs/apps/repair-and-discover.md)
- [结构化数据仓库、推送与独立页面](docs/apps/datasets-notify-pages.md)
- [统一 MCP 工具参考（/mcp）](docs/reference/mcp-tools.md)
- [HTTP API、流式文件与独立页](docs/reference/http-api.md)
- [自托管部署与高阶定制](docs/operations/deployment.md)

## 验证与开发命令

```sh
npm run check           # TypeScript 类型检查 + 模块边界检查
npm test                # 微内核、沙箱与打包生命周期集成测试
npm run build           # 全量检查 + 前端壳层构建
npm run registry:index  # 刷新 registry/index.json 应用市场索引
npm run docs:build      # 构建 VitePress 文档站
```

## License

MIT
