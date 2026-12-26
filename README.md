# OmniWeaver

**AI 时代，数据驱动的个人定制应用工作台。**

OmniWeaver 提供一个**零业务逻辑的微内核（Microkernel）底座**，上层全部功能均由简洁统一的两层模型（**应用 `Application` → 配置记录 `Configuration Record`**）动态构建。无论是底层能力引擎、纯无状态公共库、纯 Skill 扩展包、专题聚合应用还是默认用户自建容器「自定义应用」，在平台中都是平权的一等**应用（App）**。**基于平台单端口统一提供的双通道 MCP（`/mcp` 研发网关 + `/api/mcp` 业务网关），AI 即可完成上层所有应用、流水线、数据仓库、推送渠道与独立专题站点的开发与持续自迭代**，无需人工修改底座或重新部署服务。

## 核心特性

- **双通道 MCP + `SkillGate` 门禁驱动全栈自演化**：单端口同时提供 `/mcp` 研发端点与 `/api/mcp` 公开业务端点，内置工程与开发规范门禁（`SkillGate`）及配置记录全行历史快照回滚，AI 一站式完成设计、实现、验证与热生效。
- **对象能力虚拟 `import` 与 `apt` 级依赖 DAG**：前后端同构支持 `@omniweaver/apps/<id>` 与 `@omniweaver/records/<app>/<type>/<key>` 虚拟导入——一次 `import` 同时完成函数/句柄绑定、运行时 `platform_edges` 依赖图自动更新与最小能力授权；应用没有停用态，仅保留安装与基于反向依赖校验的两步卸载。
- **声明式单表归属隔离 + 只读表浏览 + `datasets` 动态数据仓库**：应用数据表由 `manifest.tables` 声明式演进并强制 `TABLE_NOT_OWNED` 跨应用读写拦截；应用详情内置表与 Skill 查看，点开任意数据表即可进入 Navicat 风格的只读数据表浏览器；业务与专题动态数据统一由 `datasets`（`ds_<key>` + `extra jsonb`）托管，支持 `EXPLAIN` 索引校验与流式导出。
- **8 字段标准信封事件总线与高并发流水线**：内置 `{ id, time, type, app, record, origin, trace, data }` 标准事件总线，每个订阅者/工作流拥有独立连接池并发通道（默认 `32` 并发 + `4096` FIFO 内存缓冲，零落库排队），衔接单次 LLM 多任务富化（`op_enrich`）与跨语言多向量自动校准聚类（`op_cluster`）。
- **属主物理文件隔离与 `/p/:appId/:pageId` 独立专题站点**：每个应用拥有独立的真实 OS 物理文件目录树 `data/files/apps/<appId>/`（零 `.json` 旁路元数据），支持签名 `FileGrant` 独立物理复制与 `/files/apps/<appId>/*` HTTP 206 流式读取；`pages` 页面既可在语义分组工作台内浏览，也可通过 `/p/:appId/:pageId` 作为零平台外壳的独立站点直接访问。

## 快速开始（单文件零脚本一键部署）

跨平台（Windows / macOS / Linux / NAS）无需任何初始化脚本或 `.env` 文件，只需把 [`compose.yaml`](compose.yaml) 放入任意目录直接启动，默认即包含完整三件套：**`omniweaver`**（前后端一体微内核、Web 工作台与双 MCP 网关）、**`db`**（内置 PostgreSQL 17 + `pgvector`，启动自动幂等建表与版本迁移）以及 **`embedding`**（内置本地 `Qwen3-Embedding-0.6B` 多语种向量服务，海内外多源自动断点下载与 SHA-256 校验）：

```sh
docker compose up -d
```

- 打开浏览器访问 **`http://127.0.0.1:8080`** 即可直接进入工作台；
- 前往 **「系统设置 → AI 与 MCP 接入」** 一键生成专属接入令牌并复制配置，即可将 Claude Code / Cursor / Codex 连入同端口的研发网关 `http://127.0.0.1:8080/mcp` 或业务网关 `http://127.0.0.1:8080/api/mcp`。
- 如已有外部 PostgreSQL 或希望去掉内置 `embedding` 容器改用云端向量 API，见 [快速上手](docs/guide/getting-started.md) 与 [自托管部署与高阶定制](docs/operations/deployment.md)。

## 文档体系（VitePress）

本项目使用 VitePress 维护完整开源文档，支持本地预览与一键发布到 GitHub Pages：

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
- [内置系统应用目录与工程规范](docs/apps/index.md)
- [自动自愈与持续信源发现](docs/apps/repair-and-discover.md)
- [结构化数据仓库、推送与独立页面](docs/apps/datasets-notify-pages.md)
- [MCP 工具参考（研发网关 + 业务网关）](docs/reference/mcp-tools.md)
- [HTTP API、流式文件与独立页](docs/reference/http-api.md)
- [自托管部署与高阶定制](docs/operations/deployment.md)

## 验证与开发命令

```sh
npm run check   # TypeScript 类型检查 + 边界检查
npm test        # 沙箱与底座集成测试
npm run build   # 全量检查 + 前端壳层构建
```

## License

MIT
