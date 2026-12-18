# 系统应用目录与规范

在 OmniWeaver 中，除了极薄的平台底座外，所有业务与公共能力均以**系统应用（System Apps）**形态构建在底座之上，通过底座 MCP 开发、热加载运行，彼此解耦、可独立演进。

## 已内置的系统应用

| 应用 ID | 名称 | 核心职责 | 对外暴露 |
| --- | --- | --- | --- |
| [`agent`](/apps/agent) | AI 智能体 | 两层智能模型路由（`smart` / `fast`）、Token 用量观测、内置 AI 助手工作台、统一业务 MCP 网关（`/hooks/agent/mcp`） | `discover` / `read_skill` / `invoke` + 模型与对话方法 |
| [`browser`](/apps/browser) | 浏览器引擎 | 共享单例浏览器池（默认 `obscura` + `chrome` + `cdp`）、页面级自动释放与空闲回收 | **仅对内**（`public: false`），不对外暴露 MCP |
| [`accounts`](/apps/accounts) | 站点账号框架 | 零站点硬编码的通用账号/凭据/扫码登录框架，具体站点由独立 `auth_driver_*` 模块接入 | 站点目录、连接列表与健康校验 |
| [`ingest`](/apps/ingest) | 数据采集 | 零源硬编码的通用采集与多态阅读工作台：支持数据源自有 `code`、共享 `adapter_*`、定时调度与外部上报 | 数据源管理、内容检索、运行记录与手动触发 |

## 系统应用共同红线

1. **零业务硬编码**：系统应用只提供通用框架与契约；具体站点登录驱动（`auth_driver_*`）、共享协议适配器（`adapter_*`）必须是独立模块。
2. **随模块附带 Skills**：关键写操作在 `manifest.json` 声明 `skills[]` 与 `requiresSkills`，确保内外部 AI 修改前必读规范。
3. **零兼容代码**：重构与迁移一步到位，绝不保留老接口适配层。
