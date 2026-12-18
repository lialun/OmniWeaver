# OmniWeaver

**AI 时代，数据驱动的个人定制应用工作台。**

OmniWeaver 提供一个极薄、近乎不可变的稳定底座，上层全部功能由可复用模块与应用动态构建。**基于平台提供的 MCP 能力，AI 即可完成上层所有功能的开发与持续自迭代**，无需人工修改底座或重新部署服务——你只需要表达想法，其余交由 AI 与底座协同完成。

## 核心特性

- **基于 MCP 完成上层全部开发**：提供完整的 MCP 开发能力，无论是官方系统应用还是个人专属应用，均由 AI 通过 MCP 一站式完成设计、实现、验证与热生效。
- **AI + 底座兜底的数据存储**：AI 的建模设计能力与底座内置的数据存储能力相结合，自动满足数据持久化与查询需求，用户完全无需操心底层存储细节。
- **统一模块与可复用应用生态**：所有功能均为统一模块并支持打包发布为应用，人人可发布、人人可复用，并在隔离沙箱中安全运行。
- **数据驱动的自动流转**：内置事件总线与定时/回调触发机制，让数据采集、加工与展示自动衔接运转。
- **极简壳层 + 右侧 100% 自由画布**：壳层提供侧边栏与设置页插槽，右侧整片独立沙箱画布交由 AI 按需自由定制任意交互界面。

## 快速开始（Docker Compose）

OmniWeaver 默认包含 3 个容器组件：**`db`**（PostgreSQL 17）、**`server`**（后端 API、`/mcp` 与隔离沙箱）、**`web`**（极简前端工作台）。

```sh
# 1. 初始化 .env（自动生成随机数据库密码与 API_TOKEN）
sh scripts/deploy-init.sh

# 2. 一键启动全部组件
docker compose up -d
```

启动后访问 `http://127.0.0.1:8080` 打开工作台，MCP 端点为 `http://127.0.0.1:3000/mcp`（需修改数据路径、低内存限制或接入外部 PostgreSQL，见 [快速上手](docs/guide/getting-started.md)）。

## 文档体系（VitePress）

本项目使用 VitePress 维护完整开源文档，支持本地预览与一键发布到 GitHub Pages：

```sh
npm run docs:dev     # 本地预览文档站
npm run docs:build   # 构建静态文档站（输出到 docs/.vitepress/dist）
```

- [快速上手](docs/guide/getting-started.md)
- [整体架构与设计哲学](docs/guide/architecture.md)
- [平台基建：能力全景与职责边界](docs/base/overview.md)
- [平台基建：原生 PostgreSQL 数据治理](docs/base/database.md)
- [平台基建：统一模块与隔离沙箱](docs/base/modules-and-sandbox.md)
- [平台基建：内存事件总线与触发器](docs/base/events-and-triggers.md)
- [平台基建：安全连接器与凭据保险箱](docs/base/connectors-and-security.md)
- [平台基建：前端极简壳层与自由画布](docs/base/ui-shell.md)
- [系统应用目录与规范](docs/apps/index.md)
- [MCP 工具参考（22 个）](docs/reference/mcp-tools.md)
- [HTTP API 与 Webhook](docs/reference/http-api.md)
- [自托管部署与安全模型](docs/operations/deployment.md)

## 验证与开发命令

```sh
npm run check   # TypeScript 类型检查 + 模块边界检查
npm test        # 沙箱与底座集成测试
npm run build   # 全量检查 + 前端壳层构建
```

## License

MIT
