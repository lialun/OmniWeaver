# HTTP API、`/files` 流式媒体网关与 `/p/:appId/:pageId` 独立站参考

除 `/api/health`、`/p/:appId/:pageId` 独立公开专题页（及其受白名单令牌约束的 `/p/_rpc/*`）与声明 `auth: "none"` 的入站 Webhook 外，所有管理接口均要求 `Authorization: Bearer <API_TOKEN>` 鉴权。

## 一、MCP、流式文件网关与独立专题站

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查，返回 `{ "ok": true }` |
| `POST` | `/mcp` | 研发态 Streamable HTTP MCP 网关 |
| `POST` | `/api/mcp` | 业务态 Streamable HTTP MCP 网关（`discover / read_skill / invoke`） |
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
