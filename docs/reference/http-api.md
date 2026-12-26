# HTTP API、`/files` 流式媒体网关与 `/p/:appId/:pageId` 独立站参考

OmniWeaver 在**同一端口**上统一承载 Web 工作台外壳、HTTP 管理 API、双通道 MCP 网关、流式文件网关与独立公开专题站：
- `/mcp`（研发 MCP）与 `/api/mcp`（业务 MCP）强制要求 `Authorization: Bearer <ow_mcp_token>` 鉴权（在工作台「系统设置 → AI 与 MCP 接入」按作用域签发与吊销，或使用可选无头环境变量 `API_TOKEN`）；
- `/api/*` 管理接口允许工作台同源请求（校验 `Host` 白名单、`Origin`/`Sec-Fetch-Site` 与 `X-OmniWeaver-UI: 1`）或 `dev` 作用域 Bearer 令牌访问；
- `/p/:appId/:pageId` 独立公开专题页（及其受静态虚拟 `import` 白名单令牌约束的 `/p/_rpc/*`）、`/api/health` 与声明 `auth: "none"` 的入站 Webhook 免工作台鉴权。

## 一、MCP、流式文件网关与独立专题站

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查与底座版本，返回 `{ "ok": true, "version": "0.1.0" }` |
| `POST` | `/mcp` | 研发态 Streamable HTTP MCP 网关（需 `dev` 作用域令牌） |
| `POST` | `/api/mcp` | 业务态 Streamable HTTP MCP 网关（`discover / read_skill / invoke`，支持 `dev` 或 `app` 作用域令牌） |
| `GET / POST / DELETE` | `/api/mcp-clients` / `/api/mcp-clients/:id` | 列出、创建（仅创建时单次返回明文令牌）与吊销外部 MCP 客户端令牌 |
| `GET / HEAD` | `/files/apps/:appId/*` | 零内存堆积流式文件与富媒体网关（按应用物理隔离，完整支持 `HTTP 206 Range` 视频拖拽与 `ETag` 304 缓存） |
| `GET` | `/p/:appId/:pageId` | 无平台外壳的独立专题/应用全屏页面（`esbuild` 实时编译 `<script type="module">` 虚拟 `import`） |
| `POST` | `/p/_rpc/action/:appId/:action` | 独立专题页受控 RPC 端点（服务端严格校验 `x-omni-page-token` 及该页面静态虚拟 `import` 白名单） |
| `GET / PUT / DELETE` | `/p/_rpc/storage/:key` | 独立专题页按应用隔离的键值存储端点 |

## 二、统一应用、数据表浏览、配置登记、依赖图与扩展 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET / POST` | `/api/apps` | 列出或创建应用 |
| `GET` | `/api/apps/:appId` | 获取应用基础元信息与文件列表 |
| `GET` | `/api/apps/:appId/detail` | 查看应用动态详情（数据表 + 关联数据集表、Skills 列表、关联配置记录、依赖应用） |
| `GET` | `/api/apps/:appId/skills/:skillId` | 读取指定应用的 Skill 正文（用于应用详情弹窗内联展开） |
| `GET` | `/api/apps/:appId/ui/:entry` | 获取并实时编译应用前端 HTML 入口（支持 `<script type="module">` 虚拟 `import`） |
| `POST` | `/api/apps/:appId/check` | 运行静态 TypeScript + 虚拟 `import` 编译与依赖诊断 |
| `POST` | `/api/apps/:appId/attach-record` / `detach-record` | 将配置记录划入应用或移回 `workspace`（自定义应用） |
| `GET` | `/api/registry` | 拉取线上 GitHub 应用市场目录（或自定义镜像源）并返回各应用版本比对状态 |
| `POST` | `/api/packages/stage-zip` | 上传暂存离线 `.zip` 应用包（支持原始二进制流或 Base64 JSON），校验并返回 `stagedPackageId` |
| `GET` | `/api/packages/download/:token` | 流式下载打包导出的 `<appId>-<version>.zip` 离线应用包 |
| `POST` | `/api/packages/assistant-task` | 启动统一 AI 应用管家任务（`install / upgrade / import / pack / publish`，绑定单应用专属会话 `pkg_<appId>`，零冲突时 0 Token 极速提交，有重叠时自动三路智能合并） |
| `GET` / `POST` | `/api/apps/:appId/revisions` / `rollback` | 查看应用历史版本快照或一键无损回退至上一版本（保留全部业务数据表内容） |
| `POST` | `/api/apps/:appId/uninstall-preview` / `uninstall` | 类 `apt` 两步卸载预览与凭 `confirmToken` 卸载（无停用状态，受保护应用不可卸载） |
| `GET` | `/api/db/tables/:table/rows` | 只读分页检索 `app_data` 指定数据表记录（支持跨列搜索、主键与列注释返回） |
| `GET` | `/api/records` | 按宿主应用、类型、所属应用检索配置指针登记表 |
| `POST` | `/api/records/delete-preview` / `delete` | 配置记录两步删除预览与确认执行 |
| `GET` | `/api/graph/inspect?kind=...&id=...` | 查询有向无环图上下游依赖边（`kind` 为 `app / record / table`） |
| `GET` | `/api/audit` | 查询定义变更与删除审计日志 |
| `GET` | `/api/contributions` | 聚合当前语言下的侧边栏分组、合并设置 Tab 与界面扩展点 |
| `POST` | `/api/extensions/:point/blocks` | 拉取挂载在指定 `blocks` 扩展点上的增强数据积木 |
| `POST` | `/api/actions/:appId/:actionName` | 调用后端 `App Action`（请求体为方法入参 JSON） |
| `GET` | `/api/events/stream` | 多路复用 SSE 8 字段标准信封实时事件流 |
| `ANY` | `/hooks/:appId/:hookId` | 入站应用 HTTP Webhook 触发器 |
