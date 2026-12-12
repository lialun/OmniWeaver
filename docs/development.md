# 采集服务开发与运行

当前实现为一个模块化后端：所有数据源保存相同字段，执行各自的当前 TS 代码；HTTP、RSS、HTML 解析、媒体下载等公共能力由 SDK 复用。数据源不记录工作流、评分或推送。`contentKind` 声明默认内容形态（document/message/record），单条内容可覆盖；通用视图由平台提供。

持续发现来源由独立的 `research_tasks/research_candidates/research_runs` 和 `research/service.ts` 承担，复用共享来源服务，不改变普通采集的确定性。通过七个 `research_*` MCP/内部工具保存目标、checkpoint、运行、查询、取消；触发、预算、接入验证与恢复边界见 [持续发现数据源](research-discovery.md)。

## 本地验证（无需 Docker 或联网）

Node.js 24.12+：

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run demo
npm run build
```

`check` 对服务端、包和 Web 启用 `noUnusedLocals`、`noUnusedParameters`，防止未使用的局部代码、导入与参数重新堆积。删除文件或导出前仍需核对动态加载、公开契约和文档引用。

`demo` 使用明确标记的 RSS 测试数据和临时 PGlite 数据库，依次运行两个数据源两次。两个源使用相同的 `ctx.rss.read`，各保留两条记录；结束后清理临时数据库。它不证明真实网络采集成功。

测试使用 PGlite 的 PostgreSQL 引擎执行与服务相同的 SQL 和 schema；不替代真实 PostgreSQL 驱动、网络连接及 Docker 部署验证。当前已覆盖身份认证、RSS/Atom、HTTP GET/POST、Cookie、HTML 提取、编码、媒体资产、API 采集代码、按信源幂等更新、运行日志、进程内互斥与重启中断标记、重启恢复、调度、文章正文提取、平台 SDK、代理路由、凭据加密与同源注入、浏览器会话与 Cookie 注入、沙箱越权和资源限制；另覆盖动态 auth driver 编译、组合 interaction、AuthRef、秘密 compute、OAuth 授权码兑换/重复回调、MCP 工具发现和 v2 协议调用。

## 启动 PostgreSQL 和 API

1. 使用已运行的本地 PostgreSQL。已有连接沿用被 Git 忽略的 `.env`，数据库无需搬进容器。
2. 新环境将 `.env.example` 复制为 `.env`，设置本地数据库连接和 `API_TOKEN`（至少 24 字符）。已配置的环境直接沿用 `.env`。例如运行以下命令生成随机值，然后填入文件：

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. 初始化数据库 schema（仅开发期；项目没有迁移版本链，表结构变化直接改数据库）：

   ```sh
   npm run db:schema
   ```

4. 运行：

   ```sh
   npm run dev:server
   ```

API 默认监听 `127.0.0.1:3000`。服务启动时不再自动建表或迁移；数据库缺少表会明确报错。

`npm run dev:server` 通过 `compose.dev.yaml` 启动带热更新的 Linux 后端。它沿用 `.env` 中的数据库与密钥，不自动创建或搬迁现有数据库，且将数据库的本机回环地址转换为 `host.docker.internal`。更新运行实例前，应核对实际启动所用的 Compose 文件与覆盖配置、挂载、端口和数据库连接方式（不输出密钥），沿用现有启动模式；不能直接用默认生产 Compose 替换本地开发实例。只更新前端时仅重建并更新 Web 服务，不重建后端。后端源码、packages、Skills 和文档以只读方式挂载，Node watch 重载依赖文件；首次缺少镜像时自动构建，日常启动复用现有镜像。新增宿主 npm 依赖、修改 Dockerfile 或构建参数后运行 `npm run dev:server -- --build`。前端仍运行 `npm run dev`。不要同时运行占用同一 API 端口的旧原生后端。

Compose 使用当前 Docker context。首次启动准备好 gVisor 执行器后，可用 `curl -fsS http://127.0.0.1:3000/health` 确认 API 就绪。

本机 PostgreSQL 更新后，如果读取正常、写入报动态库加载错误，应先比较 `SELECT version()` 返回的运行版本与本机 `postgres --version`。旧进程与新安装文件不一致时，核对正在运行的工作和数据库事务后再重启数据库服务；不通过重建表或修改业务流程绕过。恢复后要通过公共工具验证一条实际写入并清理临时记录，仅 `/health` 成功不足以证明存储可用。

Docker 内的回环地址属于容器；本机代理/CDP 地址请使用 `host.docker.internal`。已有正确配置的 Linux/root/runsc 原生环境可用 `npm run dev --workspace @omniweaver/server` 直接运行。

开发前端支持用 `.env` 配置监听地址。`WEB_HOST` 默认是 `127.0.0.1`。需要从 Tailscale 或局域网访问时，设置 `WEB_HOST=0.0.0.0`，并在 `WEB_ALLOWED_HOSTS` 中列出访问 URL 使用的 IP 和主机名，以逗号分隔。重启前端后访问相应主机的 5173 端口。预览服务器沿用此配置，端口为 4173。API 代理按实际监听端口校验 Host、同源 Origin 和 UI 请求头。服务器端代理注入 API Token。

草稿、消息、任务请求、画布和无障碍提示的客户端 ID 统一通过 `client-id.ts` 生成。普通 HTTP 环境使用 `crypto.getRandomValues` 生成随机 UUID v4，因此局域网和 Tailscale 访问无需依赖 `crypto.randomUUID`。

### 镜像构建与限流

Docker Hub 在拉取 manifest 时返回 `429 Too Many Requests` 表示仓库限流，构建尚未进入应用代码。可按 [Docker 官方说明](https://docs.docker.com/docker-hub/troubleshoot/)登录账号或等待配额恢复；已有后端镜像时，普通 `dev:server` 不强制构建。内部执行器也按 Dockerfile 和基镜像配置复用已构建镜像，普通重启不查询仓库。

若使用其他可信镜像来源，在 `.env` 配置 `NODE_IMAGE`，同时作用于后端和默认执行器的 Node 基镜像，再运行 `npm run dev:server -- --build`。例如 [Google 官方 Docker Hub 缓存](https://docs.cloud.google.com/artifact-registry/docs/pull-cached-dockerhub-images)中的 `mirror.gcr.io/library/node:24.19.0-bookworm-slim`。建议使用 `镜像:版本@sha256:摘要` 固定已验证内容；缓存不保证永久提供所有版本。此配置属于受信部署输入，避免使用来源不明的镜像。它不更改动态代码的隔离策略，也不更改全局 Docker 设置。

## Docker 打包与运行

当前 Compose（`--profile app`）包含三个服务：

| 服务     | 作用                                                                   |
| -------- | ---------------------------------------------------------------------- |
| `db`     | PostgreSQL；首次启动用 `apps/server/schema.sql` 初始化                 |
| `server` | Linux Node API + 调度 + 私有 Docker/runsc 执行环境；Obscura 仍按需启动 |
| `web`    | Nginx 静态前端，`/api` 反向代理到 server 并注入 Bearer Token           |

启动：

```sh
cp .env.example .env
# 必须设置：
# API_TOKEN=<至少 24 字符>
# 建议同时设置 SECRETS_KEY=<32 字节 hex/base64>，用于加密浏览器/API 凭据
# OAuth 回调/登录 fallback 的公开地址；Compose 默认 http://127.0.0.1:8080
# PUBLIC_BASE_URL=https://omniweaver.example.com
# 可选：PROXY_URL=http://127.0.0.1:7890，供启用代理的来源和 AI 模型使用
docker compose --profile app up --build -d
```

访问：

- Web：`http://127.0.0.1:8080`
- API：`http://127.0.0.1:3000`

Compose 为受信后端启用 `privileged` 和宿主 cgroup namespace，以启动内部 Unix-only Docker daemon、runsc 和容量受限文件系统。动态代码并不在这个特权进程中执行，而是进入非 root、无额外 Linux capabilities、无直接网络的 gVisor 容器；不挂载外层 Docker socket。首次启动会准备执行器镜像，健康检查为此预留时间。

`runtime` 命名卷保存来源持久化工作目录，`executor-docker` 卷保存内部镜像缓存；普通停止、重建均保留。备份用户文件时包含 `runtime` 卷，镜像缓存可重建。`docker compose down -v` 会删除这些卷，不应作为常规重启命令。

`npm run test:local-server` 会创建独立的 Compose 项目、临时 PostgreSQL、专属命名卷及随机 API 端口，验证真实 API → 引擎 → gVisor、npm 安装、上报分群及重启持久化，结束后清理该项目。它不读取 `.env`，不使用已有数据库，也不需要停止当前实例。

Obscura 生命周期：

- 默认 `BROWSER_PROVIDER=obscura`
- `server` 镜像内置 Obscura（构建参数 `INSTALL_OBSCURA=true`，默认开启）
- 第一次 `ctx.browser.open()` 时才 spawn `obscura serve`
- 运行结束、最后一个浏览器 scope 关闭后，按 `BROWSER_IDLE_MS` 停止；Compose 默认 `0`，即立即停止
- 下次需要时再启动，不常驻内存
- 浏览器连接意外断开时会清理失效实例，后续新会话重新启动或连接浏览器。已经中断的会话仍明确失败，不能把旧页面当作恢复成功。

数据目录（已在 Compose 中配置 bind mount）：

| 宿主机路径       | 容器路径                         | 内容                           |
| ---------------- | -------------------------------- | ------------------------------ |
| `data/postgres/` | db 的 `/var/lib/postgresql/data` | PostgreSQL 17 数据文件         |
| `data/assets/`   | server 的 `/app/data/assets`     | 图片、视频、附件及 JSON 元数据 |
| `data/icons/`    | server 的 `/app/data/icons`      | 成功下载的来源图标，长期复用   |
| `data/browser/`  | server 的 `/app/data/browser`    | 本地 Obscura 状态              |

运行数据已被 Git 和 Docker 构建上下文忽略，仅提交空目录占位文件。数据库目录内不放占位文件，避免 PostgreSQL 拒绝初始化非空目录。应用容器只挂载 assets/icons/browser，不挂载数据库文件。

首次启动前可执行 `mkdir -p data/postgres data/assets data/icons data/browser`。受信后端在 Linux 容器内以 root 管理内部执行器和文件系统，动态任务则以 UID/GID 1000 在 gVisor 内运行；不需要把数据目录改给旧后端的 node 用户。PostgreSQL 数据目录仍由数据库镜像自行管理。macOS Docker Desktop 按其文件共享权限运行。

**已有数据切换**：本次只创建目录和修改默认挂载，不自动搬迁本机 PostgreSQL、旧 `.data` 或已有命名卷。旧卷名称通常带 Compose 项目前缀；先确认实际卷并备份。数据库优先使用 `pg_dump`/恢复；若复制 PostgreSQL 17 原始数据目录，必须停止旧数据库写入并保留所有权/权限。媒体及 JSON 元数据从旧应用卷的 `assets/` 整体复制到 `data/assets/`，浏览器状态复制到 `data/browser/`。确认恢复后再使用新挂载启动；验证来源数量、条目和媒体文件后才处理旧卷。使用旧 `.env` 的开发环境也要检查 `ASSETS_DIR`，显式配置会覆盖新的 `data/assets` 默认值。

说明：

- `server` 镜像同时安装 Obscura 和 Google Chrome。打开数据源的「采集配置 → 采集浏览器」可独立为每个来源选择浏览器，保存后在下次采集时生效。
- 不需要浏览器能力时，可以在构建时关闭：`INSTALL_OBSCURA=false`，并把 `BROWSER_PROVIDER` 从环境里去掉。
- 也可以连接符合下文网络隔离要求的外部 Chromium CDP：设置 `BROWSER_CDP_URL`、可选 `BROWSER_CDP_TOKEN` 和远程所需的 `BROWSER_EGRESS_URL`，此时不启动本地 Obscura。
- `web` 使用 `NGINX_ENVSUBST_FILTER=API_TOKEN`，只替换 API Token；Nginx 的 `$host/$uri` 等变量保持原样。
- 当前 Web 端口只绑定 `127.0.0.1`，API Token 由 Nginx 注入，适合单用户本机/内网。**公开部署前必须加真正的用户认证/反向代理鉴权**，不要把 8080 直接暴露到公网。
- 首次启动空数据库目录会自动执行 `schema.sql`；已有数据目录不会重复执行，表结构变化仍按开发约定直接改库。
- 当前环境 Docker daemon 未启动，以上 Compose 配置已通过 `docker compose config` 校验；镜像构建尚未实测。

本地开发仍用 `npm run dev:server` + `npm run dev`（Vite，`http://127.0.0.1:5173`）。

## 添加和运行数据源

示例：[examples/rss-source.json](../examples/rss-source.json)。先修改名称和 URL。`enabled: false` 只关闭定时任务，仍允许手动执行。

在 API 启动后，从根目录执行以下脚本。它从 `.env` 读取令牌，不打印令牌：

```sh
node --env-file=.env --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
const input = JSON.parse(await readFile('examples/rss-source.json', 'utf8'));
const headers = {
  authorization: `Bearer ${process.env.API_TOKEN}`,
  'content-type': 'application/json',
};
async function request(path, method = 'GET', body) {
  const response = await fetch(`http://127.0.0.1:3000${path}`, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(result));
  return result;
}
const source = await request('/api/sources', 'POST', input);
console.log('Source:', source.id);
console.log('Run:', await request(`/api/sources/${source.id}/run`, 'POST'));
console.log('Items:', await request(`/api/sources/${source.id}/items`));
JS
```

### API

除 `/health` 外均需要 `Authorization: Bearer <API_TOKEN>`。

| 方法                      | 路径                                                 | 作用                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET                       | `/health`                                            | 进程健康检查                                                                                                                                         |
| GET                       | `/api/overview`                                      | 数据源摘要、条目数量、最近运行与成功时间（不返回代码）                                                                                               |
| GET                       | `/api/storage/overview`                              | 读取媒体磁盘余量、写入保护状态、各来源的现存条数与估算大小                                                                                           |
| GET                       | `/api/storage/status`                                | 读取轻量媒体写入保护状态，供侧栏告警使用                                                                                                             |
| GET                       | `/api/storage/sources/:id`                           | 读取单个来源的条目数据、媒体统计及最多十个大文件                                                                                                     |
| GET                       | `/api/storage/retention?sourceId=...`                | 读取系统或单来源的保留设置，省略 sourceId 表示系统默认                                                                                               |
| POST                      | `/api/storage/retention/preview`                     | 只读预览拟修改的期限，返回影响条数和十分钟有效的确认 token                                                                                           |
| PUT                       | `/api/storage/retention`                             | 使用已确认的 token 保存策略；范围或配置版本变化时需要重新预览                                                                                        |
| GET                       | `/api/items/:id/deletion-preview`                    | 预览该条目的媒体可释放量及已识别的工作流、主题保护                                                                                                   |
| GET                       | `/api/settings`                                      | 读取默认语言、自动翻译开关和代理状态                                                                                                                 |
| PUT                       | `/api/settings/language`                             | 设置工作台、Chat 回复与新闻译文的默认语言，`{ "language": "zh" \| "en" }`，缺省 `zh`                                                                 |
| PUT                       | `/api/settings/translation`                          | 保存新闻翻译开关和任务绑定，字段为 `enabled` 与可选的 `taskId`                                                                                       |
| PUT                       | `/api/settings/proxy`                                | 设置或清除数据库级全局代理；`{ "proxyUrl": "http://..." }` 或 `null`                                                                                 |
| GET                       | `/api/collector/contract`                            | 返回由当前实现生成的 SDK 类型、数据源/输出 schema 和执行限额                                                                                         |
| GET                       | `/api/templates/rss`                                 | 返回可复用的 RSS 调用代码                                                                                                                            |
| POST                      | `/api/sources/preview`                               | 构建、试跑输入，返回 `{ items, logs }`，不保存数据源和结果                                                                                           |
| POST                      | `/api/sources/:id/preview`                           | 使用当前来源的采集历史试跑，返回 `{ items, logs }`，不保存结果                                                                                       |
| GET / POST                | `/api/sources`                                       | 列出或创建数据源                                                                                                                                     |
| GET / PUT                 | `/api/sources/:id`                                   | 查询或 patch 更新数据源                                                                                                                              |
| PUT                       | `/api/sources/:id/config`                            | 更新 SDK 采集配置（例如 Douyin 下载/AI 总结开关），不重新编译代码                                                                                    |
| DELETE                    | `/api/sources/:id`                                   | 删除来源及其条目、运行记录和凭据                                                                                                                     |
| GET / PUT                 | `/api/sources/:id/secrets`                           | 列出凭据名称，或写入/更新加密凭据（`{ "values": { "name": "value" } }`）                                                                             |
| DELETE                    | `/api/sources/:id/secrets/:name`                     | 删除一条来源凭据                                                                                                                                     |
| POST                      | `/api/sources/:id/run`                               | 手动运行，返回运行记录                                                                                                                               |
| GET                       | `/api/sources/:id/runs?limit=50`                     | 最近运行记录，最多 200 条                                                                                                                            |
| GET                       | `/api/sources/:id/items?limit=50&offset=0`           | 已采集数据，单页最多 200 条                                                                                                                          |
| GET                       | `/api/sources/:id/icon`                              | 读取已保存的来源图标（认证、只读本地；缺失返回 404）                                                                                                 |
| GET                       | `/api/auth/sites/:driverKey/icon`                    | 复用来源图标或采集公开网站图标；共享本地缓存，无账号凭据                                                                                             |
| GET                       | `/api/assets/:id`                                    | 读取 `ctx.assets.download` / `ctx.assets.put` 保存的媒体文件                                                                                         |
| POST                      | `/api/mcp/pair-codes`                                | 已认证管理入口生成 8 位、60 秒一次性配对码                                                                                                           |
| POST                      | `/api/mcp/pair`                                      | 匿名兑换配对码；返回一次明文 Token，数据库只存 hash                                                                                                  |
| GET / DELETE              | `/api/mcp/clients`、`/api/mcp/clients/:id`           | 列出/撤销 MCP 客户端；撤销会清理该客户端登录与 Browser 会话                                                                                          |
| ANY                       | `/mcp`                                               | MCP 2026-07-28 Streamable HTTP；Bearer API Token 或配对 Token                                                                                        |
| GET                       | `/api/repairs/:id`                                   | 查询运行中/终态修复；重启后未完成返回不可用                                                                                                          |
| GET                       | `/api/runs/:id`、`/api/items/:id`                    | 单次运行明细、单条采集内容                                                                                                                           |
| POST                      | `/api/agent/chat`                                    | 内部 AI Chat；调用同一 MCP 工具注册表，保存 `internal_chat`                                                                                          |
| POST                      | `/api/agent/chat/stream`                             | 同上，返回 AI SDK `UIMessage` SSE 流（文本、推理、工具参数/结果、usage/cost）；支持客户端取消与失败重试                                              |
| GET                       | `/api/agent/conversations`、`/api/conversations`     | 列出平台内部脱敏对话。可按 `kind`、对话 `status`、`sourceId` 筛选。修复摘要包含 `repairOutcome`，同名参数在分页前筛选。支持 `q` 按标题或来源名查找。 |
| DELETE                    | `/api/agent/conversations/:id`                       | 永久删除已停止的会话及其消息、工具过程和摘要，运行中的会话返回 409。会话历史和自动修复各自使用独立列表。                                             |
| PUT                       | `/api/settings/llm`                                  | `repairRetentionDays` 默认为 30，支持 1 到 36500 天。按修复完成时间清理，缺少完成时间或关联记录时按创建时间计算。运行中的修复受保护。                |
| GET / PUT / DELETE        | `/api/auth/drivers`、`/api/auth/drivers/:key`        | 列出、查询、保存或删除未被连接引用的动态登录驱动                                                                                                     |
| GET / POST / PUT / DELETE | `/api/auth/connections`、`/api/auth/connections/:id` | 列出、查询、保存或删除未被来源引用的登录连接                                                                                                         |
| POST                      | `/api/auth/login`                                    | `{ connection, method }` 启动新账号登录草稿，成功后创建或复用连接                                                                                    |
| POST                      | `/api/auth/connections/:id/login`                    | 重新登录指定连接，可传 `{ method }`                                                                                                                  |
| GET / POST / DELETE       | `/api/auth/sessions/:id`、`/:id/submit`              | 查询/提交/取消组合交互会话                                                                                                                           |
| GET / PUT / DELETE        | `/api/auth/connections/:id/credentials`              | 脱敏状态、未验证导入或清除连接凭据                                                                                                                   |
| POST                      | `/api/auth/connections/:id/verify`、`/:id/refresh`   | 后台验证或自定义刷新；标准 OAuth 刷新由凭据解析自动处理                                                                                              |
| GET/POST                  | `/api/auth/callback/oauth2/:connectionId/:profile`   | 宿主 OAuth 回调，由 state 关联内部会话                                                                                                               |
| GET/POST                  | `/api/auth/callback/custom/:connectionId/:channel`   | 通用跳转回调，必须带宿主 state                                                                                                                       |

创建时校验配置、类型和代码，初始代码是否能实际获取来源由预览或首次执行确认。修改代码、入口 URL 或配置时会先试跑，失败不覆盖当前内容；试跑输出不入库。只有启停或间隔变更不需要联网试跑。运行中的数据源更新返回 `409 SOURCE_BUSY`。

`POST .../run` 返回 200 表示已经获得运行记录；采集结果要查看记录的 `status`（`succeeded`/`failed`）和 `error`。预览失败返回 422，输出格式不符合契约返回 400。没有历史代码列表、切换或回滚功能。

`config` 是普通来源参数，不放 Token、Cookie 或 API Key。来源凭据通过 `GET/PUT /api/sources/:id/secrets` 由平台管理：值用 AES-256-GCM 加密后存入 `source_secrets`，API 只返回名称，前端也只提供写入和删除。动态代码可以按名称引用凭据，但不能读取明文；HTTP 凭据只注入到与来源入口同 origin 的请求，浏览器凭据由宿主加载。代理是项目级配置：服务端 `PROXY_URL` + 每个来源的 `useProxy` 开关。**来源代码不能声明或扩大网络权限**：所有 HTTP/浏览器请求只允许公网 HTTP(S)，私网/回环/元数据地址和非 HTTP 协议会被拒绝。未来应用包由安装者批准权限清单，而不是由包内代码自己写 allowlist。

「删除来源」和 `sources_delete` 清理该来源的条目、译文、采集事件、运行与修复记录、专属凭据、工作目录和媒体归属。共享媒体与登录连接由其余使用方继续使用。已在采集、上报写入或修复的来源受同一来源锁保护，并发删除会返回忙碌状态。工作流保留其定义、已保存的产出及运行历史，并继续消费其他来源。

删除链路的外键列必须有前导索引，包括条目的 `run_id`、采集事件的 `item_id`、优先消费回执的 `sequence` 和上报投递的 `source_id`。否则每条历史运行或级联删除都可能扫描其他来源的数据并触发语句超时。已有数据库也需应用这些索引；仅更新源码不会自动更新数据库结构。

## 存储管理

在「系统设置 → 存储管理」查看媒体目录所在磁盘的总容量与可用空间，以及各来源的估算大小。来源详情可打开单条清理预览。来源条数沿用现存条目，大小在后台读取实际存储列及来源媒体目录，以一分钟为刷新周期。共享文件可计入多个来源的使用量。清理时传回预览的 `contentHash` 和 `mediaBytes` 查询参数，宿主重新校验条目和依赖后沿用单条删除。互动 MCP 对应提供 `sources_storage`、`sources_storage_get` 与 `items_delete_preview`，执行时给 `items_delete` 传入该预览。

服务读取 `ASSETS_DIR` 所在文件系统的实时可用空间。保留线取磁盘总容量的 5% 与 1 GiB 的较小值。达到保留线或文件节点耗尽时，暂停新增受管媒体写入。上传和下载也会在写入期间检查余量，当前进程内并发写入共享预留。恢复足够空间后的下一次写入自动通过，既有条目和媒体继续可读。容量失败以 `MEDIA_STORAGE_LOW` 返回，不触发自动修复。该保护覆盖受管媒体及临时媒体目录，数据库空间仍由 PostgreSQL 和其宿主监控。

新安装和升级均默认「保留全部」。`storage_retention.days=0` 表示系统保留全部，`sources.retention_days=NULL` 继承，来源显式设为 0 可覆盖有限的系统默认，正数表示从首次入库起保留的天数。新建来源可选传 `retentionDays`，省略即可。已有来源在存储管理中预览、确认后修改，普通来源更新不能绕过这一流程。全局变更只影响继承默认的来源。设置工具为 `storage_retention_get`、`storage_retention_preview`、`storage_retention_apply`，启用有限期限前须让用户确认永久删除范围。

存储管理列表每行的「数据保留期限」直接用下拉框选择，选项为继承默认、保留全部、30／90／180／365 天，已有其他天数仍可正常显示。有限期限保存前弹出一次原生确认，取消或失败恢复原值，整个操作留在列表内。继承状态显示系统当前的生效期限，后续修改系统默认只影响继承者；单来源随时可以改回继承。

后台每分钟按来源锁分批处理到期条目，每轮最多十个来源、每来源一百条。待消费或可重试的工作流输入、主题仍使用的条目受到保护，加工运行期间暂停自动淘汰。自动到期使用三十天临时排除，手动删除保持永久排除。条目删除与 `media_cleanup` 登记在同一数据库事务提交，媒体在事务外核对引用后回收，每分钟最多处理一百条，重启后继续。其他条目、上报回执和已保存对话持有的媒体继续保留。成功上报的回执沿用七天保留期，回执解除后可继续回收待处理附件。

侧栏通过 `/api/storage/status` 在页面可见时每十五秒检测。实际保护生效时显示「存储空间不足／已暂停保存新媒体」，点击进入存储管理，恢复后隐藏。磁盘测量优先使用有效 `frsize`，否则使用 `bsize`。具体保存交互、清理批次与恢复规则见 [存储功能设计与执行规格](source-storage-design.md)。

## 契约

类型定义位于 `packages/collector-sdk/src/contracts/definitions.ts`；宿主和动态代码编译使用同一份定义。运行时 schema 位于同目录 `index.ts`。

```ts
interface CollectedItem {
  externalId: string;
  title?: string;
  author?: string;
  url?: string;
  summary?: string; // 来源概述，与正文分别保存
  content?: string; // 正文纯文本；不要把来源 HTML 当可信内容
  contentHtml?: string; // 来源富文本 HTML；渲染前必须 sanitize
  publishedAt?: string; // 带时区的 ISO 8601
  updatedAt?: string;
  extra?: Record<string, JsonValue>;
}
```

条目至少包含标题、概述、正文、URL 或非空结构化数据中的一种；存储唯一键为 `(sourceId, externalId)`。引擎补充平台 ID、信源 ID、运行 ID、首次和最近发现时间、内容哈希。跨信源内容分别保存，不做语义去重。

代码返回条目数组，当前每次运行提交一个有界批次，最多 1000 条；尚未实现流式批次。结果校验通过后，条目、运行状态和日志在同一事务中提交，运行结束时释放内存中的互斥标记。

RSS 优先采用 GUID/Atom ID，其次采用链接，最后使用信源 URL、标题和日期的稳定哈希兜底；兜底身份可能随标题或日期变动而变化。RSS 内容只表示 feed 提供的内容，不承诺已抓取全文。未提供时间则留空；无效 RSS 日期尽量留空，无效 Atom 日期目前会由解析库报错并记为失败。XML DTD 和实体声明被拒绝。

## HTTP / HTML / 媒体能力

当前运行期默认限额：120 秒总时长、256 MiB Node 内存、200 次能力调用、8 MiB 单条桥接消息、1000 条输出。单次 HTTP 文本响应默认最多 8 MiB，二进制资产最多 1 GiB，请求体最多 1 MiB。代码可以传更小的 `maxBytes`/`timeoutMs`，但不能超过宿主上限。普通 HTTP 请求默认超时 15 秒，`assets.download` 默认 120 秒，均受整轮执行截止时间约束；`GET`/`HEAD` 遇到传输层 `HTTP_FAILED`（连接重置、TLS、DNS）会以 300–600 ms 抖动重试一次，`HTTP_TIMEOUT` 不重试，`POST`/`PUT`/`PATCH`/`DELETE` 不自动重试。需要代理的来源必须开启 `useProxy`；采集不会隐式使用代理。

### HTTP

SDK 只暴露一个通用方法 `ctx.http.request`，由代码自己决定如何解析响应：

```ts
const page = await ctx.http.request({
  url: ctx.sourceUrl,
  headers: { referer: 'https://example.com/' },
  encoding: 'gbk',
});
const html = page.text;

const raw = await ctx.http.request({ url });
if (raw.status < 200 || raw.status >= 300)
  throw new Error(`HTTP ${raw.status}`);
const data = JSON.parse(raw.text);

const posted = await ctx.http.request({
  url,
  method: 'POST',
  headers: { 'x-requested-with': 'XMLHttpRequest' },
  json: { page: 1 }, // 或 body: '...' / form: { q: '...' }
});
const postedData = JSON.parse(posted.text);
```

- 支持 `GET/POST/PUT/PATCH/DELETE/HEAD`；返回 `{ status, headers, url, text }`，`text` 已按字符集解码。
- 不替代码判断 2xx：需要时自己检查 `status`，这样可以读取 4xx/5xx 的错误 JSON。
- 重定向最多 5 跳，每一跳都重新检查协议、DNS 和公网地址。
- 允许自定义请求头；`host`、`content-length`、`connection`、`transfer-encoding`、`accept-encoding` 等由宿主控制。
- 动态代码提供的单个请求头值最多 8 KiB；宿主注入的 OAuth 令牌或 Cookie 可以更长。HTTP broker 将规范化后的请求头整体限制为 64 KiB（含默认头、名称和分隔符），最多接收 50 个自定义字段；超限返回 `HTTP_HEADER_LIMIT`，不包含头内容。
- 响应头以 lower-case 返回；`set-cookie` 不回传给代码，而是自动写入当前来源的宿主 CookieJar。该 Jar 只在内存中按来源共享，进程重启后清空；需要跨运行复用的浏览器登录态使用 `browser_cookies` 凭据，由宿主注入新的浏览器上下文。
- 注入托管凭据时，只允许请求与来源入口同 origin；代码不接触明文：

```ts
const response = await ctx.http.request({
  url: ctx.sourceUrl,
  credential: { name: 'api_key', header: 'x-api-key', prefix: 'Key ' },
});
```

`header` 默认 `authorization`，`prefix` 默认 `Bearer `。跨 origin 使用、覆盖宿主控制的头或使用不存在的凭据都会明确失败。

- 文本编码自动检测：BOM → `Content-Type` charset → HTML `<meta charset>` → UTF-8。国内 GBK/GB2312 站点可直接抓取，也可以显式传 `encoding`。
- 支持 gzip/deflate/br/zstd 解压。
- `ctx.sleep(ms)` 用于礼貌间隔，单次 0～10 秒，计入总执行时间和能力调用预算；优先使用有预算的 SDK sleep；不要忙等。
- 不设来源级 allowlist：任何公网 HTTP(S) origin 都可请求；私网/回环/元数据地址和非 HTTP 协议仍被拒绝。非默认端口允许使用。

### 文章正文

需要原文做后续分析时，优先让宿主侧 Readability 提取：

```ts
const article = await ctx.article.read(item.url);
// { url, title?, author?, publishedAt?, content, contentHtml? }
```

- 一次调用会请求文章页；按每轮预算只对需要正文的条目调用。
- `content` 是纯文本，`contentHtml` 是提取后的富文本 HTML。
- `contentHtml` 仍不可信，前端渲染前必须 sanitize。
- Readability 不是万能的：付费墙、登录墙、视频/音频正文、强 JS 页面可能需要专用代码或 `ctx.browser`。

### 平台 SDK（数据库动态代码）

跨来源共享 SDK 是 `platform_adapters` 表中的动态模块，不在宿主源码或 `ctx.platform` 中。可用 key、函数签名和认证要求以当前实例的 `platform_contract`、`platform_adapters_list/get` 为准；空实例不预装任何具体平台。

下面仅演示导入语法，`example` 是虚构 key，并非内置适配器：

```ts
import { listEntries } from '@omniweaver/adapters/example';

const entries = await listEntries(ctx, { limit: 20 });
```

具体实现由 AI 通过 `platform_adapters_*` 工具读取、校验和保存到数据库。下一次编译从数据库内联模块，不读取仓库文件或默认模板，也不需要重新部署服务。来源通过托管凭据调用 SDK，具体认证要求从适配器和登录驱动声明获取，不在框架中按平台名称选择。

字段、正文、分页和媒体归档由动态代码负责，宿主不假定所有适配器只返回列表或都抓全文。返回条目遵循同一 `CollectedItem` 契约，仍受当前运行预算和 SDK 限制。

### 来源凭据

- 写入：`PUT /api/sources/:id/secrets`，body 为 `{ "values": { "github_token": "..." } }`。
- 查询：`GET /api/sources/:id/secrets` 只返回 `{ names: [...] }`，不会返回值。
- 删除：`DELETE /api/sources/:id/secrets/:name`。
- Web 详情页的“凭据”按钮提供同样的写入/删除操作。
- 加密密钥优先读 `SECRETS_KEY`（32 字节 hex/base64）；未设置时从 `API_TOKEN` 派生。更换密钥后旧值无法解密，需要重新录入。
- GitHub 平台方法默认使用 `github_token`。浏览器打开时默认读取 `browser_cookies`（Playwright cookies JSON 数组）并注入新上下文。账号未保存该值时，浏览器以空 Cookie 上下文启动。只接受属于来源入口主机或其父域的 Cookie，`ctx.browser.open({ session: false })` 可跳过注入。浏览器进程仍使用每次启动的临时 profile，不复用磁盘登录态。登录导入或 `auth_credentials_set` 写入 `browser_cookies` 时也接受 `Cookie` 请求头（可带 `Cookie:` 前缀或换行）：宿主按凭据目标的第一个 `useAt` 来源补齐 `url` 并保存为 JSON 数组；无法转换的值直接报 `AUTH_CREDENTIAL_INVALID`，不会写入浏览器无法注入的格式。

### 登录状态

Web「系统设置」默认进入「登录与凭据」。分类支持方向键、Home/End 导航，URL hash 保留当前分类。模型、修复和代理表单保留未保存草稿并标记分类。模型连接和 API Key 的变更一起提交，修复开关单独保存。

“登录与凭据”按网站分组，完整列出各账号的用户名或备注、验证状态、遮盖后的 Token/Cookie/OAuth access token，以及关联来源数量。支持按网站、账号、备注和来源搜索，按登录状态筛选。网站列表底部统一“新增登录”：只有一种方式时直接进入，存在多种方式时先选择，禁用方式同时说明原因。同一 Cookie 的请求头和浏览器 JSON 表示仅显示一份 Cookie 预览：宿主比较完整 Cookie 名称/值集合、使用范围和有效期，不根据遮盖预览合并；底层两份格式仍保留给不同采集能力使用。账号的“管理”弹窗提供备注编辑、完整关联来源及来源跳转、删除入口；正在被来源引用的账号需先解除关联后才能删除。删除使用显示账号与遮盖凭据的确认弹窗，默认聚焦取消。来源绑定选择器也显示用户名和凭据预览。

账号、登录和来源绑定使用随内容调整高度的居中弹窗，保留原生模态焦点约束、Escape 取消和关闭后的焦点恢复；手机端保留可操作尺寸和视口内滚动。登录启动失败在原处重试，敏感字段默认遮盖、可主动查看，轮询不会重建同一步骤中的输入或二维码。当前步骤有文本说明时不叠加登录方式描述；没有步骤说明时才回退方式描述。弹窗中移除重复打开同一会话的“在其他窗口继续”入口。成功结果保留至用户确认后返回列表。空列表、筛选无结果、加载失败和写入失败分别呈现相应反馈。

`auth_sites` 按 driver 保存一份非秘密的默认安装配置，用于新增登录。已有连接首次读取时可作为配置来源；保存连接、成功的新登录或删除旧账号会保存网站配置。删除最后一个账号不会删除网站或驱动，也不会使后续新增登录依赖已删除的账号。多种授权上下文仍属于各个连接，默认配置不改变现有账号的授权范围。

账号备注与网站用户名分开保存。驱动通过 `credentials.verify` 的 `accountPointer` 提取可信身份，可同时用 `accountNamePointer` 提取用户名；用户名路径必须明确列入当前网络 grant 的 `publicResponsePaths`，且只能来自成功验证的响应，并以身份 evidence 返回 `complete.account`。标准 OIDC 可读取已验证 ID Token 的 `preferred_username` / `name`。无法取得时保持未知，用遮盖后的凭据帮助区分，不从 Token、Cookie 或备注推测用户名。用户名不参与去重；既有账号登录成不同可信身份仍会被拒绝。

凭据验证与账号识别独立：`AuthConnectionView.identity` 和 `LoginResult.identity` 返回 `identified` / `unknown`，不新增数据库状态字段。账号列表分别显示凭据状态和身份状态，数量称为登录记录；身份未知的已保存记录显示添加时间，帮助区分历史登录。身份未知不阻止保存、重新登录或凭据使用，也不参与自动去重。驱动可在必需凭据校验后调用 `credentials.identify(request, {status, accountPointer, accountNamePointer?})`；查询超时、传输不可用、响应不匹配或缺少身份时返回 `null`，策略拒绝、错误授权路径、非法规则和计算错误仍报错。返回值仅作为 `complete.account`，不能替代凭据验证 evidence 或必需的 OIDC 检查。

已有身份的连接重新登录却未取得身份时，宿主在落库前提供统一交互：另存独立记录，或明确替换并清除原身份/用户名。替换会保留来源关联并使来源使用新凭据；取消保留原记录。识别到不同账号仍拒绝覆盖。正常后台验证和可信刷新未返回身份时保留既有身份。高级手动导入同样受保护，`auth_credentials_set` / HTTP credentials PUT 需明确 `confirmIdentityReset: true` 才能替换已识别连接。历史未知记录不从 Cookie、掩码或保存时间推断身份，不自动删除或合并。

管理 API：`GET /api/auth/sites` 返回网站及全部账号，`POST /api/auth/sites/:driverKey/login` 使用网站配置新增登录，`PATCH /api/auth/connections/:id` 仅更新 `{label}` 备注，`DELETE /api/auth/connections/:id` 删除未被引用的账号及其凭据。等价工具为 `auth_sites_list`、`auth_sites_login`、`auth_connections_rename`、`auth_connections_delete`；不返回凭据原文。

同一 interaction 的轮询不会重建输入框或二维码，验证中的暂态保留当前交互；请求失败保留输入并显示错误，只有进入新步骤或关闭时清除。关闭按钮、Escape 和点击遮罩都会取消会话，迟到的启动/轮询/提交结果不会覆盖后续会话。登录完成仅刷新账号区，设置中的未保存输入保留；手机宽度通过底部导航进入设置。

凭据的可观察状态只来自真实的检查结果，不来自“提交成功”：

- **已保存（unverified）**：导入或手工写入成功，尚未验证。
- **已登录（verified）**：`auth.verify` / `auth.refresh` 带证据通过。
- **已过期（expired）**：验证或采集失败并携带 `SOURCE_AUTH_REQUIRED`、`AUTH_REQUIRED`、`AUTH_EXPIRED`、`AUTH_REAUTH_REQUIRED`、`LOGIN_INVALID_CREDENTIALS`、`SECRET_NOT_FOUND`、`HTTP_STATUS_401/403` 之一。
- **异常（invalid）**：失败码表示存储值本身不可用，如 `AUTH_CREDENTIAL_INVALID`、`BROWSER_SESSION_INVALID`，或同一登录组的凭据集合不一致。

来源运行只记录采集错误。明确的 `SOURCE_AUTH_REQUIRED` 会更新所选连接的稳定错误码；普通 HTTP 403 不直接判定整个连接失效。登录状态保存在连接上，不复制到来源；一次普通采集成功不会证明或清除登录状态。后台验证/刷新通过证据更新连接状态。错误、日志和界面不保存私有响应体或堆栈。

### 全局代理

服务端 `.env` 可配置一个环境变量代理，也可以在 Web“系统设置”或 API 中写入数据库配置：

```sh
PROXY_URL=http://127.0.0.1:7890
# 也支持 http://user:pass@host:port、https://...、socks5://...
```

- 数据库配置优先于环境变量；清除数据库配置后回退到 `PROXY_URL`。
- API：`PUT /api/settings/proxy`，body `{ "proxyUrl": "..." }`；传 `null` 清除数据库配置。`GET /api/settings` 只返回脱敏后的代理地址、界面语言和 `hasCredentials`，不返回值或密码。
- 代理值使用与来源凭据相同的密钥加密存入 `app_settings`；环境变量本身按部署配置保护。
- 每个来源有独立 `useProxy` 布尔值（数据库列 `use_proxy`，Web 详情页复选框，API/DTO 字段 `useProxy`），默认关闭。只有开启的来源才走代理；同一来源的 HTTP、RSS、文章正文、媒体下载、平台 SDK 和浏览器 context 共用这一代理。
- 修改全局代理后对新运行生效。来源 `useProxy` 的修改在该来源下次运行时生效。
- HTTP、浏览器预检和底层 TCP 连接通过 `resolveDestination` 检查完整的地址集合。空结果、地址族不匹配或任一地址未获授权时，整次请求都会被拒绝。校验通过后优先使用 IPv4，只有 IPv6 时使用 IPv6。浏览器预检缓存不能替代实际连接时的校验。
- 验收单代理部署时，在与生产同版本的隔离容器内仅设置代理地址，不挂载专用解析服务或生产凭据。检查直连对照、代理 HTTP、浏览器导航及其子资源，并通过模拟代理确认私网、Fake-IP、重定向和混合解析结果不会被放行。只看到 CONNECT 成功不能证明目标地址符合策略，也不能证明业务页面可用。验证失败时保持原部署。
- 默认模式下，直连来源使用系统 DNS。开启代理后，HTTP、浏览器预检和实际连接、登录、媒体及原生 TCP 使用同一代理发起加密 DNS 查询。发行包在 `apps/server/src/proxy-resolvers.json` 中提供可替换的 HTTPS JSON 解析上游及公网引导地址。只查询目标域名的 A 记录，校验整组结果后固定地址，保留原请求的 Host 和 TLS 域名校验。解析代理主机自身仍需要宿主网络。
- 解析请求不携带采集 URL 的路径、查询参数、站点 Cookie 或凭据。按代理和域名合并查询，最多缓存 512 项，正结果不超过最短 TTL 或 30 秒。禁止解析私有名称、非公网响应和 Fake-IP。失败可经同一代理换备用上游，拒绝的地址不重试，不回退直连。
- 高级选项 `NETWORK_DNS=doh` 继续支持使用自定义 HTTPS JSON 上游和公网引导 IP 覆盖默认值。直连使用直接 HTTPS，代理线路通过所选代理连接该上游。不要放宽地址限制来适配 Fake-IP。
- `useProxy` 打开但没有任何全局代理配置时，运行会明确失败 `PROXY_NOT_CONFIGURED`。
- 代理服务器及其可访问范围由操作者负责。

### 已保存的模型与当前选择

`GET /api/settings/llm` 返回当前连接的公开字段、`profiles` 和 `activeProfileId`。通过 `PUT /api/settings/llm/profiles` 保存（`{ action: 'save', id?, name?, ...connection }`）、切换（`{ action: 'activate', id }`）或删除（`{ action: 'delete', id, replacementId? }`）。保存响应附带 `savedProfileId`。MCP 对应 `settings_get` 和 `settings_llm_profiles`，后者接收 `{ operation }`。删除当前模型时，如果还有可用模型，需要指定接替项。删除最后一个可用模型时清空选择并关闭 AI 启用开关。原 `PUT /api/settings/llm` 更新当前连接或全局开关。

连接列表与当前选择作为一个加密值存放在已有的 `app_settings` 表。旧单模型配置自动显示为当前项，首次写入模型设置时转换存储格式。公开响应只提供密钥存在标记。每个配置的 API Key 和自定义请求头独立保存，端点更换来源时需要重新提供密钥或显式清除。新增连接的测试与模型发现不会继承当前配置的凭据。

### 日常与高能力模型分配

两个用途可绑定同一连接 ID，并分别设置可选的 `routing.generalModel`、`routing.advancedModel`。模型列表通过已有 `/api/settings/llm/models` 和 `settings_llm_models({profileId})` 获取，也允许手动输入。连接密钥、协议、请求头和代理只保存一份，更新密钥后两种用途一起生效。高能力模型 ID 必须绑定连接；省略模型 ID 使用连接原有模型，高能力未绑定时跟随完整日常分配。不同模型不继承原模型的手动上下文窗口，回到自动估算。显式 profileId 仍固定到配置原有模型。

`activeProfileId` 是日常模型；公开设置新增 `routing:{advancedProfileId,rules:[{usage,selection}]}`，高能力未配置时跟随日常。HTTP 模型管理操作 `action: "routing"` 保存整个规则文档，可同时传 `generalProfileId` 原子更新日常模型；MCP 使用 `settings_llm_profiles({operation})` 的相同操作。读取后保留无关规则，UUID 引用必须存在且已配置，重复用途被拒绝。删除仍被高能力或规则引用的模型会返回 `LLM_PROFILE_IN_USE`。数据仍保存在已有加密设置文档中，无新增表。

调用统一使用 `getPrivate(profileId?, {purpose?,usages?})`；规则按传入 usages 的优先顺序精确匹配，用户的任务／步骤规则优先于代码 profileId；其他显式 profileId 优先于用途规则。Chat 为 general/chat，研究和修复为 advanced/research、advanced/repair。动态任务每次 `ctx.ai.run` 可声明 modelPurpose 和 modelUsage；规则顺序为步骤 task:ID:node:ID、任务 task:ID、声明用途、task。省略声明默认日常，复杂度由调用作者判断，不通过关键词猜测或额外模型请求路由，不按失败自动升级。详见概览架构参考的模型选择规则。保存后对后续解析生效，运行中的一次模型循环保留已解析配置。

### 模型网络代理

新配置的 `useProxy` 默认为 `false`。开启后，该模型通过全局代理发送对话、修复、专题发现和任务请求。`POST /api/settings/llm/test` 可传 `useProxy` 覆盖单次测试的路由。开启代理而缺少代理配置时，模型请求返回 `LLM_PROXY_NOT_CONFIGURED`。代理凭据由服务端使用，模型设置响应仅返回开关状态。

### 模型协议和发现

`protocol` 支持 `chat-completions` 和 `responses`，旧配置默认使用 `chat-completions`。工作台、任务、发现和修复共用客户端，但各自使用分配到的模型配置中的协议和网络设置。Responses 使用 AI SDK 适配器，工具执行仍由平台授权，续接时回传同一模型调用返回的加密状态。

`POST /api/settings/llm/models` 与 MCP `settings_llm_models` 请求上游 `GET /models`，返回可选模型 ID。模型发现和连接测试支持 `profileId`，省略时使用当前模型，传 ID 时使用对应配置，传 `null` 时使用新连接。Web 支持在同一输入框搜索候选和手动录入模型 ID。「验证并保存」先验证流式响应和多步工具调用。「直接保存」跳过测试，高级设置支持仅测试文本和测试工具调用。

### 模型元数据（OpenRouter，弱依赖）

服务端用配置的模型名在进程内存中缓存的 OpenRouter `/api/v1/models` 目录做弱匹配。保存模型时使用当前缓存，目录在后台刷新。

- 匹配规则：`id` 精确 → 末段相等 → 末段以配置名开头（覆盖 `deepseek-v4.1-flash-20260910` 这类日期变体，取 `created` 最新）。目录里有无日期的同名条目时优先返回无日期的规范 id。
- 活跃：匹配上即返回 `ModelInfo`（`contextTokens`、`maxOutputTokens`）；Chat 优先使用运营者配置的 `contextTokens` 覆盖，历史预算按 `min(120k, 窗口×1.2)` 字符缩放（CJK 按 1≈1.2 token 保守估算），避免小窗口模型被历史撑爆。
- 只消费窗口/输出上限，**不做平台价格计算**；平台不显示成本金额，只显示 token 用量。
- 缓存与刷新：24h 内直接用缓存；过期后 stale-while-revalidate（返回旧数据 + 后台单飞刷新）；失败 10 分钟内不再自动重试；`refreshModelInfo: true` 可强制同步刷新。OpenRouter 不可达时等价于"未收录"，功能完全不受影响。
- 设置页的自动模式只展示上下文估算或平台默认预算，保存时写入 `contextTokens: 0`。开启手动设置后，输入值才保存为当前连接和模型的窗口覆盖。

### HTML

不要让模型手写正则抠列表。优先使用宿主侧 Cheerio：

```ts
const rows = await ctx.html.query(html, {
  selector: '.article',
  baseUrl: ctx.sourceUrl,
  limit: 50,
  fields: {
    title: '.title',
    url: { selector: 'a.title', attr: 'href' },
    date: { selector: 'time', attr: 'datetime' },
    summary: '.summary',
  },
});
```

- `html.query` 返回 `Array<Record<string, string>>`；字段简写为 selector 时取文本，`{ attr }` 取属性，`{ html: true }` 取内部 HTML。
- 只暴露 `html.query` 一个方法；单列提取也用 `fields: { value: 'selector' }`，减少 SDK 接口数量。
- HTML 输入最长 8 MiB，默认最多 100 行、最大 1000 行；输出超过 4 MiB 会报 `HTML_RESULT_TOO_LARGE`。
- `href`/`src` 在传了 `baseUrl` 时自动转绝对 URL。

### 网站与数据源图标

图标发现和本地缓存统一在 `apps/server/src/site/icon.ts`，来源卡片和账号网站共用 Web 的 `site-icon.ts` 图片加载与首字回退组件。账号页通过 `GET /api/auth/sites/:driverKey/icon` 读取图标：先复用关联来源已保存的图标，缺失时使用公开站点首页采集。首页取自关联来源或已保存认证配置中的站点 origin；去除来源路径、查询和片段，不携带账号凭据。没有可确定的站点地址时显示首字，不猜测域名。图标发现仍使用下面的统一网络限制、并发、落盘缓存与失败等待规则。此 HTTP 资源属于宿主展示能力，不增加认证业务方法或 AI 工具。

手动或定时采集在同一来源锁内完成采集后，尝试补全尚未保存的来源 icon。成功图标直接复用；上次获取失败后未满一天则跳过。Web 数据源卡片的 `GET /api/sources/:id/icon` 只读取已保存的本地图标，不触发外网获取。需要获取时，发现流程为：

1. 读取入口页面的站点 icon 声明，或 RSS/Atom/JSON Feed 的站点级 image/icon/logo；不使用文章缩略图。
2. 检查 feed 声明的网站和入口/重定向后的站点首页，解析 `base`、相对地址、`rel=icon`、Apple touch/precomposed 和 mask icon；优先通用、接近卡片尺寸的 icon。
3. 如果仍未找到，读取页面声明的 Web App Manifest；其图标地址相对最终 manifest URL 解析。
4. 回退各站点根路径 `/favicon.ico`，再尝试 `/favicon.png`、`/favicon.svg`、`/apple-touch-icon.png`。
5. 都失败时保留来源名称首字；不影响保存、采集或调度。

支持 PNG、JPEG、GIF、WebP、ICO、静态 SVG 及有大小限制的内联 image data URL。按文件特征识别，拒绝伪装成图片的 HTML；SVG 拒绝脚本、事件属性、foreignObject 和 DTD，并仅通过图片元素展示，读取响应使用 CSP sandbox、禁用脚本和外部资源。已有来源无需数据库迁移。

图标请求不携带站点登录凭据；所有网络候选（包括 feed、manifest 和重定向）仍遵循来源 `useProxy`、全局代理、DNS 和逐跳公网限制。单图最多 256 KiB、页面/manifest 最多 512 KiB；每个来源开始处理后最多 20 秒、24 次 broker 调用，单次超时 4 秒。最多同时处理 4 个来源，其余等待。来源图标获取随正式采集运行触发，不在展示、创建或预览来源时抓取；账号网站图标在上述专用图片请求缺失时采集。成功后以来源 URL 的 SHA-256 为文件名，将原始图标字节原子保存为 `data/icons/<hash>.icon`，后续展示、进程重启或代理切换均读取本地文件，不再请求站点、没有过期时间；URL 改变则作为新的图标获取。找不到或下载/保存失败时不写图标文件，继续显示名称首字；失败等待时间为一天（24 小时），仅保存在进程内存。等待期内采集也不重试，切换代理不绕过等待期；到期后下一次正式采集才重试。进程重启会清除失败等待状态；没有专门的 icon 刷新定时任务。icon 失败不会改变数据采集的成功/失败结果。HTTP 失败响应不缓存；成功响应的浏览器缓存过期只会重新读取本地文件。此接口只提供宿主展示资源，无业务写入，不新增 AI 工具。

### 媒体与附件

```ts
const asset = await ctx.assets.download(videoUrl, {
  headers: { referer: 'https://www.example.com/' },
  // 私有资源可选：由宿主注入，遵循 http.request 的凭据目标策略。
  // credential: { name: 'media_account' },
});
// { assetId, contentType, bytes, sha256 }
```

- 文件按 SHA-256 内容寻址保存在 `ASSETS_DIR`（默认工作目录下的 `data/assets`），同一文件不会重复写入；guest 代码只拿到 `assetId`，拿不到宿主路径。
- 通过 `GET /api/assets/:id` 读取，仍需要 API Token。把 `assetId` 放进条目的 `extra`，不要伪造本地文件路径。
- `assets.download` 支持与 `http.request` 相同的 `credential: { name, header?, prefix? }`，复用宿主凭据解析与目标校验；密钥不进入动态代码，跨 origin 重定向仍移除 Authorization。正文 HTML 可用 `<img data-asset-id="SHA256" alt="图片说明">` 引用附件；Web 先消毒 HTML，再把合法的 64 位十六进制 ID 映射到受保护的附件接口，拒绝非法 ID。
- 直接 HTTP 资产下载单文件默认上限 1 GiB，单次运行累计写入上限 1 GiB。正式与预览存储均支持流式落盘，逐块校验大小并计算哈希；校验条目引用时只读元数据，媒体读取支持 Range。普通新闻默认采集完整文字与图片，音视频保留原始引用，按来源明确启用后再下载。挂载、备份及资源生命周期见 [媒体存储建议](media-storage.md)。

### 浏览器

宿主侧 Playwright 使用本地 Chromium/Chrome 或托管 Obscura；`BROWSER_CDP_URL` 可连接满足网络隔离要求的外部 Chromium：

```sh
# 本地 Chromium
npx playwright install chromium

# 或连接已带以下参数启动的外部 Chromium
# --enable-automation --disable-quic
# --force-webrtc-ip-handling-policy=disable_non_proxied_udp
BROWSER_CDP_URL=http://127.0.0.1:9222
# 浏览器在另一台机器/容器时，填写它能访问的 server 地址和非默认端口：
# BROWSER_EGRESS_URL=http://server.internal:9321

# 或让应用按需启动本地 Obscura（推荐，未使用时自动退出）
BROWSER_PROVIDER=obscura
# 确保 obscura 在 PATH 里，或写绝对路径（spawn 不展开 ~）
BROWSER_EXECUTABLE=obscura
BROWSER_STEALTH=true
BROWSER_IDLE_MS=0
```

浏览器通过按来源作用域认证的出口连接，HTTP、HTTPS、WS/WSS 复用 runtime 转发和 SDK 地址连接器：宿主校验后连接固定 IP，上游来源代理也接收固定地址，TLS 仍由浏览器完成。Chromium 禁止非代理 WebRTC UDP 和 QUIC；外部 CDP 必须提供上述参数，并允许 `Browser.getBrowserCommandLine` 验证，否则返回 `BROWSER_EGRESS_UNSUPPORTED`。

默认出口只监听 loopback。设置 `BROWSER_EGRESS_URL` 后在所给端口监听所有 IPv4 接口，公布的地址必须指向 **server** 并可从浏览器访问；入口有随机短期凭据，但使用明文 HTTP，因此仅用于可信内部网络。来源代理选择保持独立。远程 Obscura 0.2.5 忽略上下文代理，不能作为这个外部 CDP 后端；托管 Obscura 为每个来源作用域启动独立进程，在启动时固定代理，避免跨来源复用。

```ts
const page = await ctx.browser.open({ url: ctx.sourceUrl });
try {
  if (await page.evaluate("document.querySelector('.load-more') !== null")) {
    await page.click('.load-more');
    await page.waitFor({ selector: '.article' });
  }
  const rows = await page.extract({
    selector: '.article',
    baseUrl: ctx.sourceUrl,
    fields: {
      title: '.title',
      url: { selector: 'a', attr: 'href' },
    },
  });
  const api = await page.network({ urlIncludes: '/api/list', limit: 10 });
  await ctx.log('browser rows', rows.length, 'api', api.length);
} finally {
  await page.close();
}
```

方法：

- `open(options?)`：创建隔离 context/page；可带初始 URL、viewport、UA、locale、waitUntil。
- `goto(url, options?)` / `click(selector)` / `fill(selector, value)` / `press(key)` / `scroll(options)` / `waitFor(options)`
- `extract(options)`：与 `ctx.html.query` 同一套字段 DSL；默认以当前页面 URL 解析相对链接。
- `evaluate(expression)`：在页面上下文执行字符串表达式，返回 JSON；不传函数。
- `network({ urlIncludes?, method?, status?, limit? })`：读取本次会话捕获的响应元数据；默认不保存响应体。需要 JSON/文本体时在 `open` 时显式开启：
  ```ts
  const page = await ctx.browser.open({
    url: ctx.sourceUrl,
    capture: { urlIncludes: '/api/list', includeBody: true, limit: 10 },
  });
  ```
  捕获缓冲不是 HTTP 缓存，不会复用响应；它只是给 `page.network()` 观察用。单条响应体最多 256 KiB，单会话约 2 MiB。
- `download({ url? | selector?, headers?, maxBytes? })` / `screenshot({ fullPage?, selector? })`：写入 `ctx.assets`，返回 `assetId`。
- `close()`：关闭页面；引擎在运行结束时也会清理未关闭的会话。

边界：

- 导航和子资源请求只允许公网 HTTP(S)；域名必须解析到公网地址。没有来源级 origin 白名单，CDN/静态域名不需要额外授权。
- 最多 3 个会话，单次操作默认 15 秒、最大 60 秒；整个运行仍受 120 秒总时限。
- Cookie 只在本次浏览器 context 内；浏览器每次启动都是新实例，不使用持久 profile。登录态由平台自己管理，后续通过注入平台持有的 Cookie/Token 恢复。
- 浏览器依赖较重，能在 HTTP/HTML 解决时不要用浏览器。
- 数据源字段 `browserProvider` 接受 `"obscura"`、`"chrome"` 或 `null`。已指定的浏览器用于该来源的预览、手动和定时采集，并覆盖采集代码中的浏览器选项。设为 `null` 后，沿用采集代码和实例原有的回退规则。
- 调研可通过 `browser_session_open` 的 `provider` 显式选择对照浏览器。登录驱动可通过 `ctx.sdk.browser.open` 单独选择登录用的浏览器。应用按需启动本地浏览器，每种浏览器在最后一个 scope 关闭后按 `BROWSER_IDLE_MS` 自动停止（0 为立即）；外部 CDP 由其提供方管理。
- 本机 Obscura 0.2.5 已验证：managed spawn/stop、导航、`evaluate`、`extract`、`click`、`screenshot`、`network`、沙箱桥接。`fill/press/networkidle/元素截图/下载上下文` 仍需逐项冒烟，不能仅凭“CDP 兼容”假设全部可用。
- Docker server 镜像默认内置 Obscura（`INSTALL_OBSCURA=true`）；不需要浏览器能力时可在构建时关闭。若不用内置 Obscura，也可通过 `BROWSER_CDP_URL` 连接外部浏览器。
- Compose 默认安装 Google Chrome 及其系统依赖。只使用其他浏览器的部署可在构建时设置 `INSTALL_CHROME=false`。

## 运行日志

每次采集的运行记录都保存 `logs` 文本：

- 引擎自动写入 `开始采集`
- 动态代码通过 `ctx.log(...)` 追加，例如：
  ```ts
  await ctx.log('page', page, 'items', rows.length);
  ```
- 结束时追加 `采集成功，写入 N 条` 或 `采集失败：<错误码>`
- `error` 字段只保存稳定错误码（如 `BROWSER_TIMEOUT`）或「错误码: 来源写的一句话」；不含 JSON、响应体或堆栈，界面据此显示一句中文提示
- 服务重启时追加 `服务重启，运行中断`

单次运行最多保留 200 行、64 KiB；超出部分丢弃。`ctx.log` 会把多个参数用空格连接，对象会转成 JSON；**不要记录 Cookie、Token、完整响应体或个人信息**。

预览接口返回 `{ items, logs }`，方便在保存前看到动态代码的日志。运行记录接口的 `logs` 字段可直接展示或交给 AI 分析异常。

## 查询当前来源的已采集数据

```ts
const known = await ctx.history.lookup([
  'source-article-a',
  'source-article-b',
]);
const recent = await ctx.history.recent({ limit: 100 });
```

- `lookup(externalIds)`：最多 200 个来源条目标识，每个最多 1024 字符；按输入顺序返回命中的当前记录，重复标识只返回一次，未命中的省略，空数组返回空数组。
- `recent({ limit })`：默认 50，允许 1～200；按**平台首次发现时间**倒序，时间相同时使用内部固定排序。不是按来源发布时间，也不会因为反复采集旧条目而把它排到最前。
- 返回 `HistoryItem[]`：采集字段（`externalId/title/author/url/summary/content/publishedAt/updatedAt/extra`）加 `firstSeenAt/lastSeenAt/contentHash`。不返回平台 `id/sourceId/runId`，更不返回数据库连接或任意 SQL 能力。
- 当前来源由引擎通过闭包绑定，不能通过 `config.sourceId` 或查询参数切换到其他来源。查询参数多传字段或越过限额会得到 `INVALID_HISTORY_ARGUMENT`。
- 查询只读取已提交数据，不会自动过滤本次结果、不决定何时停止翻页，也不会写入数据。返回的是条目的当前已保存内容，不是历史内容版本。多次查询不承诺统一快照。
- 返回序列化 JSON 超过 1,048,576 字符会报 `HISTORY_RESULT_TOO_LARGE`，请减小 limit 或拆分 lookup；不会默默截断。两种调用均计入任务的通用 SDK 调用次数预算。
- 新来源的无关联预览（`POST /api/sources/preview`）返回空历史。已有来源应使用 `POST /api/sources/:id/preview`；更新代码的自动试跑和正式执行也使用该来源的历史。预览不修改条目或运行记录。

来源 ID 不稳定时，可读近期记录比较稳定 URL 等字段。见 [examples/history-aware-api.ts](../examples/history-aware-api.ts)：用来源 URL 生成稳定条目标识、复用已有标识、批量查询已见记录，同时保留已见条目的输出以更新标题和内容。该示例假设 URL 稳定，不是对所有来源都适用的自动判重算法。

## 动态代码的本地绑定与业务边界

动态代码可以直接包含来源网站的 URL、栏目编号、名称、请求签名、分页、字段映射和停止条件。平台数据源主键、数据库连接、API Token、本地管理服务地址、文件路径属于安装环境，不进入动态代码。`externalId` 则是外部来源的条目标识，可以从响应获得或按来源规则生成。

栏目编号、站点签名、分页和字段映射等业务规则保存在数据库动态代码中，不在本仓库保存具体实现。可移植性要求的是代码不依赖安装环境的主键，而不是禁止上游业务常量。

运行时的绑定方式：调度器或管理 API 已选中数据源，引擎用它的本地 ID 读取当前代码，并为本次执行构造独立的 SDK 能力闭包。例如，宿主构造 `recent: limit => store.recentHistory(currentSource.id, limit)`。动态代码只调用 `ctx.history.recent({ limit: 100 })`；沙箱桥接会调用本次任务的函数，数据库查询使用宿主绑定的 `WHERE source_id = $1`。换一个安装环境，由该环境在执行时绑定自己的 ID，动态代码无需修改。保存采集结果时同样由引擎补上本地 sourceId。

SDK 提供 HTTP、RSS、HTML、媒体资产、浏览器等公共能力。具体站点协议、页面/栏目的选择与映射保存在数据库动态代码中，不因有重复代码就强制抽象。

来源名称、展示 URL、授权域名和调度等注册元数据通过平台工具或通用管理 API 保存。仓库不保留具体站点安装脚本；通用导入工具使用 API 返回的本地 ID，管理 API 地址由运行环境配置，不进入动态采集代码。

## 模块边界

| 模块                           | 职责                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `@omniweaver/runtime`          | 通用构建、Node/gVisor、能力桥接、限额、取消；没有采集 schema 或数据库依赖     |
| `@omniweaver/collector-sdk`    | `contracts` 公共契约、`guest` 沙箱接口、`host` HTTP/HTML/媒体/浏览器/RSS 实现 |
| `@omniweaver/collector-engine` | 统一数据源、调用 SDK/runtime、校验结果、调度、定义存储接口                    |
| `apps/server`                  | HTTP API、配置、PostgreSQL 实现、模块组装和启动                               |
| `apps/web`                     | 数据源列表、采集内容与详情、运行记录、手动采集与启停                          |

跨包通过 `package.json` 导出的入口引用。`npm run check` 同时验证类型与源码 import 边界；不引入微服务、应用包格式或额外构建编排工具。

## 本轮边界与待办

- 生产动态执行使用 Node/gVisor，安装脚本也受隔离和限额约束；QuickJS 只用于明确注入的单元测试 fixture。需要 Linux/runsc 执行端，环境不支持时明确失败。真实隔离验证单独运行 runtime smoke；普通 fixture 不能证明隔离安全性。
- 当前提供 HTTP GET/POST/PUT/PATCH/DELETE/HEAD、同源托管凭据头注入、来源级代理开关、宿主 CookieJar、自动字符集、RSS/Atom、HTML CSS 选择器、文章正文提取、媒体资产下载、Playwright/Obscura CDP 浏览器会话与临时 profile、GitHub/Reddit/Google News/GDELT/OSS Insight 平台 SDK、加密来源凭据、Web/API 全局代理设置、`ctx.sleep`、`ctx.log`，以及 SHA-256/SHA-1/MD5 摘要；另已实现 MCP、动态认证驱动/组合登录、隔离计算、OAuth/设备码和异步修复。原生 Node/npm 能力已开放，受执行端网络与资源限制。站点专用采集器、应用包和分析工作流仍按实际集成状态判断。SHA-1/MD5 用于兼容来源公开请求协议，不用于密码或安全认证。浏览器在 Docker 中需额外安装 Chromium。
- 数据库保存当前代码和当前条目，不保存代码历史；条目更新覆盖内容，运行记录保留。后续分析可从统一条目存储读取，数据源不引用后续流程。
- 仅支持一个后端实例：当前执行/编辑的互斥集合在内存中，重启后丢弃。启动时将遗留 running 日志标为 interrupted，随后正常接收任务，不等待租约。nextRunAt 继续保存在来源记录，避免频繁重启改变计划；连续失败按指数退避（上限 `max(interval, 1h)`），成功恢复原间隔。定时与手动采集共用每实例 100 个来源名额。满载时到期来源留待下一轮，手动请求可稍后重试。每个来源同时只运行一次，平台采集调度不单独限制来源内部的请求并发和频率。
- 已连接本地 PostgreSQL，真实财联社采集与持久化验证通过。Docker 部署暂不作为当前开发目标。

## 数据源实现的归属

具体数据源的采集代码、共享适配器、登录驱动、上报解析器和注册参数只保存在实例数据库，通过 Web、MCP 或通用管理 API 创建和维护。仓库不附带具体站点实现、来源包或站点安装脚本，也不将它们转存为示例或测试夹具。新实例由 AI 根据当前上游接口编写并验证，已安装实例直接复用数据库制品。部署、备份和迁移须保留数据库及加密密钥，不依赖仓库中的来源文件。

通用的 `npm run sources:import -- /path/outside/repository/pack.json` 可以导入用户自备的外部定义；仓库没有默认来源包。普通 SDK 示例使用虚构域名或 RSS 等开放标准，测试使用最小虚构协议验证宿主能力，不验证某个真实站点的具体实现。

## 工作流关系可视化

`workflow-map.ts` 从现有 tasks、tables 和 topics 读接口构建关系图，不新增执行或调度语义。全平台范围直接展示所有工作流，专题范围使用浅色虚线节点标识外部流程；`workflow-projection.ts` 保留专题全部 taskIds，并通过指定发布方与 onTable 补充上游及直接下游。每个实际工作流单独呈现，不根据与内容视图的距离合并或折叠。数据表作为连线和输入输出摘要，多个视图共用内容终点。

关系图默认展示实际触发的执行主线。「显示数据去向」在同一范围内补充表写入和阅读去向。输入范围和触发条件归入口，工作流节点详情集中展示用途、运行情况、保存去向和操作，阅读视图、其他读取关联和技术配置按需展开。`task-trigger.ts` 统一关系图与详情的自动条件描述。产出元数据按需读取，加载失败与空产出分开显示。更换全局图实例会释放旧轮询和画布监听。

`flow-canvas.ts` 共用于全局关系和单任务步骤。React Flow 负责视口和交互，Dagre 按连通分量作从左到右布局，再纵向排列独立分量；不合并实际工作流。画布支持自由平移、节点拖动、缩放、点击和拖动缩略导航；单流程的处理连线直接使用 dependsOn，叶步骤的输出节点直接打开该步骤的输出检查器。动画只对应当前运行中的输入边，遵守 reduced-motion。可见关系图定期刷新运行状态，保留缩放、平移和节点位置；定义改变时提示手动刷新连接，不自动重排画布。历史运行的步骤来自定义快照，发布连接单独注明来自当前配置。

单工作流详情默认展示当前步骤图与输出去向。历史执行通过运行记录进入独立的只读快照。跨运行保存的结果集从输出去向打开，并可回溯到生成记录。任务切换、输入与发布连接、模型设置和 AI 对话按需展开。从专题关系图进入详情时保留专题导航选中状态，返回后复用该专题页签的画布与选中节点。来自其他专题页签的返回继续读取最新状态。全局关系图打开时按需装载任务卡片，避免画布在不可见时初始化。 投影没有节点时不创建画布，隐藏无效的数据去向和图例；空实例隐藏无用范围筛选，筛选后的空范围仍保留切换入口。刷新先释放旧画布及其观察器，再显示加载状态；旧定义读取不能覆盖新一轮的声明，重试仅在仍拥有焦点时返回刷新入口。 采集触发的排序使用单一选择，按模式显示近期窗口或优先来源；未启用的输入保留为本地草稿但不参与保存校验或写入。

浏览器回归 `workflow-map.spec.ts` 验证完整关联范围、大量上游和独立工作流的直接展示、每个卡片的输入产出、真实详情与表记录、全屏导航、键盘操作、部分失败和窄屏宽度；`tasks.spec.ts` 继续验证编辑、版本冲突、运行、取消与历史证据。关系图不解析动态代码推测跨工作流调用。

## 专题浏览与平台管理

Web 根路径和已有 `#home` 链接直接恢复上次浏览的专题与其视图状态，没有独立的概览首页或第二份专题目录。记忆中的专题已删除时，优先选择当前索引中已配置内容视图的专题；索引为空才显示创建引导。加载失败与空实例分开，失败提供重试。`#sources`、`#research`、`#tasks`、`#chat`、`#settings`、`#topic/<id>` 及设置分类链接继续有效。 详情使用 `#tasks/<id>`、`#sources/<id>` 和 `#research/<id>`；工作流历史快照与采集记录通过 `run` 参数标识，数据源页签及发现任务的候选来源面板通过 `view` 恢复。从专题进入时，`from` 保留经过校验的专题地址和原查询。`workspace-location.ts` 统一解析与生成地址，只接受站内专题父地址；各工作区校验自己的视图值；恢复地址时用 replaceState 整理无效参数，只有用户打开新对象或切换视图才新增历史，防止后退被困在同一详情。刷新、设置跳转和浏览器返回恢复对应对象、视图与已支持的运行记录；返回专题复用原面板和筛选。

数据源详情缺失时显示未知状态和本地重试，不改选无关来源，不展示需要对象的操作。首次总览读取按地址保留指定来源；跨对象及 A→B→A 的异步采集记录读取按访问归属提交，旧响应不能追加到新访问。后台完成回调写地址前还需检查当前页面地址；浏览器后退先改地址、后派发路由事件，旧视图仍可见并不代表它仍有权改写历史。显式删除成功后改为可重载的数据源目录地址，保留有效的专题返回。来源发现从外部切换地址时立即隐藏前一任务的操作，读取完成只在原交互仍拥有焦点时定位新详情；新详情标题定位到阅读区上方并留出手机导航按钮间距，避免只在视口底边露出标题。专题子页恢复时同步导航的可见高亮和 aria-current，避免多个当前位置。
发现任务使用同一 `run` 地址参数固定记录，缺省则跟随最新。`research-workspace.ts` 区分固定标识与当前显示记录；分页外记录通过现有 `GET /research/runs/<id>` 读取，并校验返回标识和任务归属。独立历史缓存不并入任务的最新运行数组，避免旧记录影响立即运行、取消和分页位置。历史读取状态单独渲染，失败保留已挂载证据、诊断控件和展开项；后台更新不重建错误详情，显式重试仅更新按钮属性和文字；缺失记录不借用最新记录，也不显示“第一轮”引导。新运行确认后仅在原访问仍拥有页面时切回最新模式。选择、任务访问和读取序号共同隔离晚到响应；重试焦点仅由原交互恢复。运行中的复盘、证据反馈使用实际显示记录；任务级候选反馈不继承历史选择。

工作流卡片首次读取完成前隐藏内容操作、对象模型设置和助手，成功后才初始化对象模型设置；刷新在没有已读对象时也必须发出重试。显式刷新提供待处理状态，并只在原交互仍拥有焦点时恢复焦点。读取恢复仅清除自己产生的错误，不清除保存冲突或草稿提示；轮询失败不得丢弃已挂载编辑器。任务元数据与所需运行证据均读取成功后再采用首次对象。


`main.ts` 组装页面与路由，`platform-navigation.ts` 负责快速查找，`topic-navigation.ts` 负责侧栏专题切换；`workspace.css` 管理紧凑外壳与各工作区布局。侧栏默认为 168px，可收起到 52px，选择保存在浏览器；主内容不设全局最大宽度，桌面不渲染全局顶栏。设置分类在桌面纵向排列，手机使用横向导航；采集页采用紧凑的列表与详情布局，工作流编辑可收起 AI 助手，聊天占用可用视口高度。

专题顶部一直显示内容、概览、数据来源、来源发现、工作流和运行记录。`topic-operations.ts` 根据已保存的专题与工作流关联，通过公共 HTTP 读取来源、发现任务和数据表摘要，展示声明的输入范围、触发方式和实际运行证据，不解析动态代码推断业务范围。空的 `onCollection.sourceIds` 表示订阅全部来源，页面会说明实际收录仍由工作流决定。来源支持名称/地址搜索与状态筛选；输入数据表优先显示友好名称。来源或发现状态读取失败显示未知及重试，不按零或无记录处理。

明确的专题链接直接读取该专题，已保存的内容不等待专题目录或工作流状态。运行状态后台读取并独立重试，重试不重建阅读内容；依赖它的管理页签在读取成功前显示加载或恢复入口，不把未知配置当成空配置。各管理页签只读取当前展示所需的资源；来源发现不等待无关的来源、数据表和工作流列表。离开、重新进入或编辑后，旧请求不能覆盖新页面或草稿。 顶部运行提醒浮层以页面标题区为边界，短屏限制高度并允许内部滚动，避免靠左的提醒按钮将详情推出屏幕；Escape 关闭并返回摘要焦点，点击内容区域或离开专题也会收起提醒。

专题管理页签保存在 `#topic/<id>?panel=...` 与本地阅读状态中，支持前进、后退、刷新、键盘方向键以及从来源、发现或工作流详情返回。专题展示映射继续由保存的定义控制，视图选择只位于内容区。`topic-entry.spec.ts` 验证默认恢复和阅读入口，`topic-operations.spec.ts` 验证关联隔离、运行入口、错误恢复、折叠导航及 320/390/768/1440px 布局。

快速查找优先列出专题，再提供平台页面与来源，不承担内容检索或生成式问答。手机使用原生模态导航抽屉；手机使用 56px 固定导航栏持续提供入口和当前页面名称；主内容与焦点滚动保留顶部安全区，不再让孤立悬浮按钮压住文字。抽屉关闭仅在仍拥有焦点时返回入口；切回桌面时保留被移动到侧栏中的当前控件焦点。`⌘/Ctrl K` 使用原生模态框约束焦点。

`workspace-reflow.ts` 为数据源、发现详情与专题目录保存尺寸变化前可见的焦点或阅读块，按新布局的滚动容器恢复；已滚出屏幕的焦点不覆盖当前阅读位置。恢复校验地址、节点和可见工作区，不介入打开的弹窗，也不把停在页首的页面拉进详情。`workspace-reflow.spec.ts` 覆盖单双栏、精确断点、短屏、展开项、搜索输入与历史选择；正文回归包含仍有离屏输入框焦点的手动滚动。

本地开发分别运行 `npm run dev:server` 和 `npm run dev`，打开 `http://127.0.0.1:5173`。

数据中心显示所有数据源、累计与近 24 小时新增数量、下次采集时间、最近成功时间，并支持按名称/地址搜索、按采集状态与来源类型筛选、查看文章列表和运行记录。可手动采集、暂停/开启定时任务、筛选已加载内容、分页加载、打开详情与原文。状态每 15 秒自动刷新，网页关闭不影响后端调度；后端进程需要保持运行。

首次使用时，数据中心隐藏尚无对象可用的筛选、计数和内容操作，登录与凭据页提供直接进入网站接入对话的入口。加载、读取失败和成功后的空列表分别呈现，失败可原地重试。创建入口只打开对应的 AI 引导草稿；桌面聚焦输入框，手机聚焦引导标题，让用户先了解下一步再输入。 聊天接口明确返回模型未配置或已删除时，错误旁提供直达 AI 模型设置的入口，返回原对话后可重试同一请求；重试保留输入框中新写的未发送草稿。 模型预检尚未受理当前消息时，恢复后重新提交该消息及其原工作流或来源反馈上下文；已有服务端轮次继续使用原重试机制，不把新意见误当成重跑上一轮。嵌入工作流的助手返回时保留详情和当前对话。其他服务错误不会被误判为需要配置模型，空的来源列表也不作为阻止聊天的依据。`first-use.spec.ts` 覆盖专题、数据源、来源发现、工作流、网站账号和模型来源的空实例入口、失败恢复及深浅主题/手机桌面布局。工作流关系图恢复后首次进入详情仍会读取尚未成功加载的列表。 关系图和具体工作流地址各自恢复对应页面，避免设置跳转打断助手上下文。已加载快照不因返回设置而重建；旧页面读取结束不能解锁新页面仍在加载的助手输入，也不会重新把页面滚到顶部。模型设置恢复入口使用浏览器历史记录保存原对话焦点，返回时校验当前地址、对话和焦点归属；未变化的错误卡片保留 DOM，避免异步历史刷新移除已聚焦的按钮。

没有原标题的条目在列表中直接显示正文预览，打开详情可阅读完整内容。原文有独立标题时，列表和详情会显示该标题。

API Token 仅保存在 Vite 服务端代理配置中，不注入网页或构建产物。开发/预览服务绑定本机，并检查 Host、Origin、Fetch Metadata 和自定义请求头；不应直接将这个本地代理暴露到公网。发布部署需要单独的用户登录方案。

采集窗口、分页停止条件、站点签名及正文映射由数据库动态代码决定；平台只提供通用 HTTP、crypto、history 等 SDK 能力。修改来源时通过当前实例预览、正式采集和检查已入库内容验证，不通过仓库安装脚本覆盖。

前端验收：`npm run test:web`（首次运行需要 `npx playwright install chromium`）。自动测试使用隔离的接口模拟数据，覆盖列表/分页、详情文本安全、过滤、手动运行、启停、异常/空状态、手机布局和本地代理边界。真实页面另外使用本地已采集的数据验收。

## 数据源入口与单点运行状态

`Source.url` 是独立的必填列，存放入口栏目页面、RSS 地址或用户主页；`CollectedItem.url` 是某一条内容的原文地址。前端“查看来源”使用 Source.url。`ctx.sourceUrl` 把入口 URL 提供给代码；RSS 模板直接调用 `ctx.rss.read(ctx.sourceUrl)`，不必在 config 中重复保存。`Source.useProxy` 决定该来源是否使用服务端全局 `PROXY_URL`，与 `config` 分开。

采集进度不再由引擎保存。代码需要增量采集时，用 `ctx.history.lookup/recent` 读取当前来源已有记录，再结合来源响应判断是否翻页、从哪里开始、何时停止；这要求代码理解该来源的排序和 ID 规则，而不是依赖一个引擎游标。财联社采用有限窗口扫描，不声称完整追平。

`running_run_id`、`lease_until` 已移除。引擎在内存里防止同一来源同时采集或编辑；重启会清空这些状态，并把遗留的未完成日志标记为 SERVICE_RESTARTED。这里不提供多实例并发保证。数据库事务用于避免数据写到一半却标记成功，与分布式锁无关。

## 内容字段与数据库列

| API/SDK 字段             | 数据库列                     | 归属与语义                                                                                               |
| ------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| externalId               | external_id                  | 来源条目的稳定标识，代码返回                                                                             |
| title / author           | title / author               | 标题、作者；未知省略，复杂作者资料放 extra                                                               |
| publishedAt              | published_at                 | 来源发布时间，缺失不能用采集时间冒充                                                                     |
| url                      | url                          | 内容原文地址                                                                                             |
| summary                  | summary                      | 来源概述，不能当作完整正文                                                                               |
| content                  | content                      | 实际抓到的正文文本；未抓到就省略                                                                         |
| contentHtml              | content_html                 | 来源富文本 HTML；渲染前必须 sanitize，不能当可信标记                                                     |
| updatedAt                | source_updated_at            | 来源明确提供的更新时间，可选                                                                             |
| extra                    | extra (jsonb)                | 图片/视频地址、标签、热度等来源附加字段                                                                  |
| id / sourceId / runId    | id / source_id / run_id      | 平台生成，代码不能指定                                                                                   |
| firstSeenAt / lastSeenAt | first_seen_at / last_seen_at | 平台首次与最近采集时间                                                                                   |
| contentHash              | content_hash                 | 平台计算的 revision 指纹：固定字段顺序、递归排序 extra；用于判断内容是否变化，不作为条目身份或跨源去重键 |

标准字段现在是 collected_items 的独立列，只有 extra 使用 JSONB；没有新增实体、标签、多媒体等关系表。输出省略可选字段时 SQL 存 NULL，API 省略该字段。extra 默认为空对象。新采集输出仍不能直接提供 sourceId，存储时由当前任务补齐。

条目身份永远是 `(sourceId, externalId)`。`contentHash` 只表示当前内容版本：固定字段顺序、递归排序 extra 后计算；内容未变化时只更新 `last_seen_at/run_id`，不重写标题/正文。没有稳定来源 ID 时，由动态代码用稳定 URL 或业务字段生成 `externalId`，不要把整条记录的 contentHash 当 externalId。

数据库结构只保留一份当前定义 [apps/server/schema.sql](../apps/server/schema.sql)，没有迁移版本链。开发期需要改表时直接改数据库和这份 schema；应用启动不会自动建表。`npm run db:schema` 把当前 schema 应用到空库，测试也用同一文件。来源专属普通秘密保存在 `source_secrets` 并随来源删除；共享登录凭据保存在连接中，删除来源不删除连接。秘密不进入条目、日志或来源 API。

认证表为 `auth_drivers`（动态代码与定义）和 `auth_connections`（账号配置、状态与一份加密凭据）；来源保存 driver/connection 外键引用，adapter 保存 `auth_requirement` 提示。OAuth 应用秘密在 `app_settings` 中加密存储。AI 相关表包括 `mcp_clients`、`mcp_pair_codes`、`agent_conversations`、`agent_messages`、`source_repairs`。所有结构变更同步 `schema.sql`、测试和开发库，不新增迁移链。

## 动态认证

登录流程由数据库动态代码驱动，不在 `apps/server` 增加站点分支：

```text
auth_drivers（定义、代码） → auth_connections（账号、授权配置、一份加密凭据）
                                      ↑
sources.auth = { driverKey, connectionId }
```

一个连接供多个来源/不同采集 SDK 复用。adapter 可声明 `authRequirement: { driverKey }`，保存来源时显式选择连接，采集代码继续使用声明的 credential.name。未选连接的鉴权来源只能保存为停用草稿。管理操作统一经过 AuthService：

- `auth_drivers_list/get/save/delete` 管理可复用登录代码
- `auth_connections_list/get/save/delete` 管理账号配置；`auth_login_new` 先在内存中登录，成功后落库
- `auth_login_start/get/submit/cancel` 重新登录已有连接并处理交互
- `auth_credentials_set/clear`、`auth_verify`、`auth_refresh` 管理连接凭据
- `auth_application_secrets_set/delete` 按 driverKey 和秘密名称管理 OAuth 应用秘密

来源重新关联账号时先用候选账号执行试采，失败保留原关联及独立凭据。成功保存关联与清理该账号管理的同名来源凭据在同一事务中完成，其他独立凭据保留。运行时若独立凭据的名称与实际请求的精确目标 origin 已有对应的托管账号，返回 `AUTH_CONNECTION_REQUIRED` 要求明确关联，不再发送旧副本或猜测账号。已关联来源不能通过 `secrets_set` 或来源凭据 API 再写入账号管理的同名值（`AUTH_CREDENTIAL_MANAGED`）；应通过账号重新登录更新所有关联来源。只有明确关联的来源共享账号凭据，不按凭据名称、网站名称或只有一个账号自动推断归属。排查轮换后的失败须核对完整的相关来源清单，不能仅查询已关联的子集。

重复登录只在可信身份、driver 和授权上下文一致时合并，保留已有 connectionId 和来源引用。驱动可用 `credentials.verify` 的 accountPointer 从验证接口提取稳定账号 ID，并把该身份 evidence 作为 complete.account；宿主哈希身份，或使用验证后的 OIDC issuer/sub。不能通过昵称、邮箱、Token 或用户输入猜测身份。缺少可信身份时不能安全去重；已有连接登录成另一个已识别账号会拒绝，保留旧凭据。

会话和新登录草稿只在内存中，重启后不可用；成功结果返回实际 connectionId。连接凭据及敏感元数据整包加密、原子替换，不复制到来源。删除来源保留连接，删除仍被来源引用的连接会失败。授权范围/profile/useAt 改动清除旧凭据，改显示名称/代理保留凭据。来源普通 secrets 不作为缺失登录凭据的回退。

标准 OAuth 回调为 `PUBLIC_BASE_URL/api/auth/callback/oauth2/<connectionId>/<profileId>`。`PUBLIC_BASE_URL` 部署时必须可外部访问且为 HTTPS（本机回环开发除外）。端点、clientId、scope、资源域属于连接配置；clientSecret 仅引用加密应用秘密名称。同一连接的并发刷新共享结果，只更新一份 bundle。

旧版内嵌 auth 开发库使用 `npm run db:auth-connections` 一次性转换。脚本在事务中锁定并核对旧配置及凭据副本；冲突会回滚，保留旧数据。成功后移除旧 auth/来源登录状态及秘密元数据列。转换后重启服务；它不是通用迁移框架，空库仍用 `npm run db:schema`。

支持范围：

- QR、Cookie、Token、OTP/恢复码、OAuth 授权码、跳转授权、设备码、组合流程
- 人工图片验证码；滑块/点选/拼图和自动破解不支持
- `sdk.compute` 纯计算（允许获准秘密输入、无 IO）与 `sdk.browser.evaluate` 页面执行（独立 origin 授权）

明确不支持：WebAuthn/Passkey/硬件密钥、客户端证书/智能卡、SAML/Kerberos/NTLM、原生 App 专有认证、通用远程浏览器接管。

具体视频平台的参数、解析和下载策略由数据库适配器定义，当前可用签名通过 `platform_contract` 查询。宿主提供通用浏览器、资源下载和 AI 能力，不维护平台专属模板。

共享 SDK 用 `authRequirement` 提示所需 driver；每个来源显式绑定一个符合要求的登录连接。

相关 Skill：

- 操作/编写站点登录：`skills/operator/omniweaver-source-auth/`
- 开发认证内核：`skills/developer/omniweaver-source-auth-development/`
- 场景 Prompt：`apps/server/src/ai/prompts/`；已移除 Role 层

## MCP 与 Token

MCP 入口是 `http://127.0.0.1:3000/mcp`，使用 Bearer Token；API Token 或管理入口通过 `POST /api/mcp/pair-codes` 生成的配对 Token 都可用。`POST /api/mcp/pair` 匿名兑换一次，返回的 Token 只显示一次。

浏览器研究工具与内部 function call 共用 `PlatformBrowserService`。页面信息、快照与文本查找使用显式执行的页面表达式，兼容当前 Obscura CDP；SDK 错误保留为可识别的业务错误码。`browser_wait_for` 支持选择器等待或有界延时。真实 MCP/Obscura 测试及布局、点击和网络记录上限见[浏览器实测](research/browser-mcp-smoke.md)；确定性测试不代表完整站点兼容性。

工具列表从共享定义生成，Token 默认 owner 全权限，不做 scope 或 Role。所有工具 handler 调用共享 `sourceService`、`authService`、`repairService` 和数据库 store，不通过 HTTP 调自己的 REST 路由。

服务端同时注册 MCP Resources 和任务 Prompts：docs、operator Skills 和资产 URI 可直接读取；无 Role 的 `context_bootstrap({})` 与内部 Chat 复用同源上下文。临时资产使用独立存储和 TTL，启动及每分钟清理过期文件；登录二维码/截图不写入永久资产命名空间。

Skills 真实目录（同一个 Skill ID 只存在一份文件）：

```text
skills/operator/    # 运行时 Agent（MCP skills_list / context_bootstrap）
  omniweaver-overview/
  omniweaver-topic-research/ # 从信息方向发现、筛选来源并验证采集
  omniweaver-add-source/
  omniweaver-repair-source/
  omniweaver-source-auth/
  omniweaver-source-sdk/     # 开发与运行时共用（改共享 adapter 内容）
skills/developer/   # 仅框架开发 Agent
  omniweaver-source-development/
  omniweaver-source-auth-development/
  omniweaver-source-sdk-development/
apps/server/src/ai/prompts/  # base + chat/repair 场景指令
```

开发 Agent 看到两个集合的并集，入口由 `npm run skills:sync` 生成到 `.claude/skills` 和 `.agents/skills`（POSIX 用软链，Windows 用 junction，都不能用时退化为复制），`npm install` 时由 `prepare` 自动执行。仓库不放任何客户端专用配置（如 `opencode.json` 的 `skills` 数组），否则只适配一个客户端。这些入口已进 `.gitignore`，仓库不保存链接。技能只在会话启动时扫描，所以首次生成后要重载会话；入口缺失时 `npm run check` 会打印 `SKILL_ENTRIES_MISSING`。

## 让其他模型扩充来源

用户明确要求自动找源、表达关注方向或提出专题采集请求时，用 [专题研究 Skill](../skills/operator/omniweaver-topic-research/SKILL.md) 提取目标并自动保存/复用专题，无需额外保存确认。长期关注或自动持续找源启用周期发现；明确的一次性采集保存方向并完成当次采集，已有专题保留原设置。周期发现独立查询全部到期任务，不受展示列表最近 100 条的限制，详见 [持续发现数据源](research-discovery.md)。交互步骤与后台共享方法分别加载，案例经验按适用条件读取。案例见 [创业方向持续采集](research/startup-directions.md)：该案例以创业命题为主源，行业新闻为辅助证据，不规定其他专题的来源类型。

采集规则以 overview 的 `references/source-standard.md` 为准：搜索类来源可以使用明确的关键词查询；普通列表、频道和 RSS 不添加 Agent 自选的语义过滤，相关性判断在采集后进行并保留记录。页数/条数窗口只依据用户范围或真实执行限制设置，不能为了提高表面相关率或节省存储而裁剪。各次反馈对应的规则、模板和验证证据见 [Skills 沉淀记录](research/collection-skill-evolution.md)。

仓库内技能：[skills/operator/omniweaver-add-source/SKILL.md](../skills/operator/omniweaver-add-source/SKILL.md)。可将整个技能目录交给支持 Skills 的其他模型，或让模型读取 SKILL.md 及引用文件。其他 Agent 需先运行 `npm run skills:sync` 才能自动发现。

建议给其他模型的请求：

> 请阅读 `skills/operator/omniweaver-add-source/SKILL.md`，为这个 URL 新增一个每 20 分钟运行的数据源。先查询现有来源和当前引擎契约，编写采集代码并预览，核对结果后注册；不要修改引擎来绕过限制。如果能力不足，给出具体缺口。

技能按需路由轮询、上报、认证和框架任务；字段、参数与限额以实时契约为准，并提供受控的通用 starter 和只依赖 Python 标准库的 API 工具。RSS starter 面向文本文章：正文失败会明确失败，遇到媒体时要求动态代码完成本地归档；不能把摘要、缺失正文或远程媒体占位当作完成采集。工具会读取环境/项目 .env 的 Token，不将其写入动态代码或输出。

```sh
python3 skills/operator/omniweaver-add-source/scripts/source.py contract --project-root .
python3 skills/operator/omniweaver-add-source/scripts/source.py list --project-root .
python3 skills/operator/omniweaver-add-source/scripts/source.py get --id SOURCE_ID --project-root .
```

契约 API 从实际 TypeScript declarations 和 Zod schema 生成，修改引擎后其他模型应重新读取；技能是指导材料，服务端类型/schema/权限检查才是强制约束。技能工具和模板通过本地替身与隔离数据库验证预览、补丁保存、重复采集和查询；认证 starter 逐个通过真实公共契约编译，并验证失败语义、证据和状态。独立 Agent 已离线演练现有来源修改与 Token 驱动草稿，实际执行客户端请求或 schema/业务校验/编译。上述证据不代替真实站点登录、线上收件或实际 Node/gVisor 隔离验收。

框架开发技能：[skills/developer/omniweaver-source-development/SKILL.md](../skills/developer/omniweaver-source-development/SKILL.md)，说明数据源采集框架的模块边界、开发规范、测试门禁和 KISS/不过度设计要求。数据源新增与修复共用[研究流程](../skills/operator/omniweaver-overview/references/research.md)：允许用浏览器/Network 面板研究数据位置，生产代码优先模拟请求；只有 JS 渲染、复杂交互或高频变化的源才用 `ctx.browser` 采集。

## AI 能力层

MCP、动态认证 SDK、统一登录、对话读取和内部 AI Chat 已实现。内部 Chat 使用同一 owner Token 和同一 MCP 工具注册表，模型可调用来源/修复/登录工具；只保存平台内部 `internal_chat` 记录，不保存外部客户端聊天。工具目录中的后置项（搜索、资产删除、包导入等）仍未注册，不能把设计目录当作全部可用清单。

平台对 AI 的核心接口是 MCP，而不是为每个客户端维护一套插件或安装器。

设计约定：

```text
OmniWeaver MCP Server
  ├── Core 能力组：平台数据与业务动作
  └── Browser 能力组：Playwright MCP + Obscura
Bootstrap   base + operator Skills + 共享 reference + 契约入口
Prompts     MCP Prompts（B）
Resources   MCP Resources（B）
```

内部 Agent 使用 AI SDK `ToolLoopAgent` 执行共享工具，模型仍通过 OpenAI-compatible endpoint 配置；外部 Agent 经 MCP 适配使用同一套定义与校验。Web 直接消费 AI SDK `UIMessage` 流（文本、推理、工具参数/结果、usage），不保存外部客户端聊天。平台只显示 token 用量，不做成本估算。实现集中在 apps/server/src/ai/，Skills 由服务端提供，不依赖跨客户端安装器。

内部 Chat 默认只注入 base/chat Prompt、overview、architecture/source-standard 两份必读规范、Skill 目录和 Chat 语言规则；任务型 Skill 在需要时通过 `skills_read` 读取。外部 Agent bootstrap、Chat、自动修复与自动调研均通过同一加载函数注入这两份规范，文件缺失或为空时明确失败；具体协议实现位置由 architecture 规范统一约束，避免只读取单个任务 Skill 时漏掉动态架构边界。首先只直接暴露常用发现/读取工具；通过 `platform_overview` 找到能力并调用 `platform_tool_describe` 后，后续步骤直接获得该工具的真实参数结构，也可继续通过共享的 `platform_tool_call` 调用。历史中的 reasoning 不再回传，旧工具结果压缩后回放；单次工具结果和上下文都有上限。默认预算为 40 轮 / 120 次工具调用，并设总 token 上限；超出后关闭工具并要求总结，避免多轮工具会话把完整 payload 反复计入输入 token。所有模型请求都携带与渠道无关的会话元数据（`session_id`、`x-client-request-id`、`x-session-affinity`，取自 pi 的 openai-completions 实现），值为 conversation ID，让支持会话亲和的服务端复用同一后端；未识别这些头的服务端会直接忽略。只有已核实的渠道才按 endpoint 主机追加专用头：`*.opencode.ai` 加 `x-opencode-session`（缺失会 400 `MissingSessionID`）、`api.kimi.com` 用 `KimiCLI/1.5` User-Agent（否则 403/429）、`api.x.ai` 及 OpenRouter 的 `x-ai/grok-*`/`xai/grok-*` 模型加 `x-grok-conv-id`、Azure OpenAI/Foundry 主机加 `api-key`。规则集中在 `ai/llm/provider.ts`，chat、压缩、修复和连接测试共用；不自建厂商注册表，新增渠道只加一条已核实的静态规则。System Prompt、工具顺序和 Skill 目录保持稳定，Web 同时显示缓存 token 和命中比例。

Chat 语言规则来自 `app_settings` 的 `ui_language`（缺省 `zh`，可选 `en`；`PUT /api/settings/language` 或运行中调用 `settings_language_set` 工具修改）：

- 显式偏好只由两种动作产生：前端切换器保存、Chat 中用户确认后保存。`ui_language` 一旦有值即视为“用户已指定”——平台与所有 agent 此后**永远不再询问或建议切换语言**。
- 未指定时（缺省中文）**不会在会话开始询问**。模型镜像用户消息语言回复；仅当用户用英文（已支持语言）书写时，在同一条回复里至多一次简短提议保存该语言；拒绝或忽略后本会话不再提。
- 用户输入平台不支持的语言（如日语）时：镜像回复且**不提及任何语言设置**。
- 禁止静默切换；未表达过的偏好不会被想象或保存。

该策略对齐主流 i18n 平台的检测链：显式选择 → 持久化缓存（i18next 的 cookie/localStorage 缓存与 NN/g 建议：“自动检测 + 提供显式切换入口，不要在入口打断式询问”）。开发 Agent 不参与此行为：developer Skill/框架代码始终英语。平台 UI 文案按同一语言设置切换；修复流程的用户可见字段（`diagnosis`、`needs_user` 理由等）同样按平台语言输出（`repairContext` 注入 `## Output language`），JSON 契约字段保持不变。

自动新闻翻译默认关闭。通过 `PUT /api/settings/translation` 或 `settings_translation_set` 绑定已启用、订阅文档采集事件并声明翻译工具的工作流。若设置 `onCollection.onlyNew`，仅处理本次启用后首次入库的文档。支持更新的工作流使用自己的订阅范围，按原文版本处理，关闭翻译后仍可运行其他处理步骤。见[新闻翻译任务配置](tasks.md#新闻翻译任务)。

`item_translations` 以条目和目标语言为主键，保存原文版本、处理状态、原因及任务运行 ID。已有开发库用 `npm run db:schema` 更新新增事件标志及译文表。既有跳过或失败记录保留为 `previous_skip` 或 `previous_failure`。

新增平台能力时，默认要同时检查：

- 是否注册为 MCP 工具或资源
- 是否标注 readOnlyHint / destructiveHint / openWorldHint / idempotentHint
- 是否描述 Effect（是否修改平台业务数据）
- 是否需要更新任务 Skill、公共 reference 或场景 Prompt
- 是否需要新的 Skill 或 references
- 写操作是否有确定性验证（编译、预览、dry-run、schema）
- 修复是否有可查询 repairId 和 committed；内部对话按触发来源关联，外部聊天不采集
- 登录是否由 DB 动态驱动实现（编排 code + computations）；站点算法走通用隔离计算/受控页面执行，新增站点不改 SDK/宿主/前端
- 人工图片验证码是否绑定 challenge、刷新与旧答案防重；硬件/企业专有认证和通用远程浏览器接管不在本轮范围
- 标准 OAuth/device-code/refresh 是否走标准宿主机制，callback 使用稳定 URI，组内刷新是否原子；未知动态输出与客户端回退分开
- Web 可执行操作是否有等价 MCP 入口，包括脱敏内部对话读取
- 是否更新本文件与 AI 能力层设计

不要为每个客户端复制 Skills，也不要用手工 manifest 或版本矩阵维护它们。

完整设计、A/B 方案、更新语义和评审问题见 [AI 能力层设计](./ai-capability-layer.md)；格式与包规范见 [能力规范](./capability-spec.md)。

动态认证的执行、隔离计算、页面执行、标准协议与验证码契约见 [dynamic-auth-spec.md](./dynamic-auth-spec.md)。SDK、schema、MCP 管理工具和内核行为已实现；真实站点/客户端验收仍需按契约补充记录。

内部 Chat 与 MCP 在相同授权下具有相同的平台操作能力。工具定义、输入校验和脱敏错误共用，按需发现后可直接调用真实工具 schema；通用路由继续可用。创建来源可直接传 `auth` 绑定已有连接。图片工具结果向模型传递实际图片，对话只保存托管资源引用。长内容使用 `platform_resources_read` 分段读取，后续段携带首段 `version`，通过 `nextOffset` 读至结束；来源、适配器、认证驱动、Skill、正文和契约均有对应资源入口。

每个交互助手回复在模型步骤结束时保存检查点，最终状态写回同一条记录。失败回放保留已完成的工具调用，排除未完成调用和未经验证的回复；重试在原请求上继续。重试状态在自动压缩前校验，压缩输入包含实际工具结果，不能只保留调用意图。启动时把未结束的内部对话标为中断并保留检查点。自动修复也以一个稳定助手回复保存进度、工具和候选，最终显示宿主确认的结果、是否提交与正式验证 runId。前端对旧修复事件只做显示聚合，不改历史事实；默认折叠执行细节，保留展开状态与阅读位置，提供查看来源及带上下文继续处理的入口。

2026-11-24 验收记录：早期真实多步加源出现 `LLM_TOOL_PROTOCOL_ERROR`。纠正请求改为要求原生工具调用后，同一配置模型通过带代码的真实预览，以及创建临时来源、复用已有授权、正式采集、读取入库结果和删除清理的完整流程；该次实际写入15条群目录并找到目标群。期间还纠正了验收草稿的零秒轮询间隔，确认首次失败未落库后才重新创建。旧失败记录保留，成功结果仅证明本次具体链路。跨入口 fixture 另覆盖图片、完整内容和失败重试，hey.paris 的真实历史记录已在桌面和移动布局核对。

模型连接测试包含自动选工具、使用工具返回的随机值继续调用，以及最终回复，探测工具不写入业务对象或访问外部站点。协议纠正要求原生调用，不解析文本参数执行操作。业务校验错误保留字段和安全边界提示，不暴露原始输入或自定义错误负载。

非流式 `LlmClient.chat` 在统一模型层对连接失败重试一次，共享原请求截止时间、会话 ID 和已有工具结果。证书错误、取消或没有剩余时间时不重试，已输出的流式内容不重放。`onRetry` 是不发送给模型的宿主观察回调，只提供安全错误码；发现和修复复用它保存进度，修复层不再叠加另一套网络重试。失败请求未报告的用量不能当作已知账单用量。

### AI 用量账本

「系统设置 → AI 用量」默认直接显示处理任务排名，顶部统一提供时间、模型和刷新控制，并展示已知 token、模型请求及成功响应计量率。成功响应计量率仅以 succeeded 响应为分母；失败、限流、取消/中断和进行中请求的未返回用量独立统计，不能混同于成功响应漏记。成功响应确实缺少用量时单独告警，保留原始 null，不以估算或零值冒充渠道计量。类型标签可切换交互聊天、专题发现、来源修复和连接测试，全部类型视图保留横向比较。默认排名只展示名称、已知 token、当前范围占比、模型请求和明细入口；「消耗 / 缓存 / 可靠性」切换比较指标。请求异常使用紧凑状态条，支持直接筛选失败请求；计量缺口告警独立于请求失败。沿「具体任务 → 节点 → 请求列表」在父级排名行下原位展开，父级与相邻记录持续可见，同级仅展开一个分支，点击原入口或分支标题的收起按钮关闭明细，完整指标和趋势按需展开。任务/节点层只展示汇总和下一级排名，不再另设「实际模型请求」卡片；展开节点后直接显示请求列表，不再设单次运行中间层或逐条诊断。列表只包含时间/场景、模型、输入/输出、缓存读取/命中率、状态/调用原因五列；请求较多时分页，不附带筛选工具栏、导出或完整指标与趋势。异常状态提示仍可直接打开当前类型的请求筛选。展开与收起保持阅读位置，加载中收起会忽略迟到响应；切换全局模型保留已选任务/节点；展开、收起、分页和请求筛选保持时间窗口，主动刷新或切换快捷时间才更新相对范围。任务和节点名称优先取真实运行快照。宽屏使用可用内容宽度，手机端将占比并入 token 单元格，保持名称、关键数字和操作入口可见。零调用类型也保留；有请求但 usage 缺失时显示未知，不能显示为零消耗或零命中。详细诊断字段保留在认证 HTTP/MCP 账本查询中，默认页面不再显示逐条诊断或技术信息展开。部署前执行 `npm run db:schema`，为现有数据库添加 `ai_model_calls`；服务启动会检查该表，并把上次进程遗留的请求标记为中断。统计从接入后开始，不回填旧对话汇总。

`GET /api/ai/usage/summary` 和 `GET /api/ai/usage/calls` 复用 AI 用量服务；MCP 对应 `ai_usage_summary`、`ai_usage_calls`，输入定义在共享工具中。支持 `from`/`to`（结束时间不含）、`module`、`phase`、`model`、`profileId`、`operationId`、`taskId`、`runId`、`nodeId`、`sourceId`、`status`；请求还可按 usage=complete/partial/missing、cache=hit/miss/unreported、extra=only 筛选，确认未命中不包含未知缓存。汇总分组为 module/phase/model/operation/task/node/source，其中 node 必须指定 taskId，趋势支持 hour/day 和 IANA 时区。默认近 7 天，单次范围至多 366 天；明细分页至多 100 条，支持时间、总量、非缓存输入或输出排序。页面仅保留请求列表与必要分页；完整字段和筛选仍可通过认证 HTTP/MCP 查询。

每次实际模型 HTTP 请求发出前创建记录，响应结束、失败或取消后完成记录。SDK 和原生客户端在同一网络边界观测，Responses 不重复记账；网络重试和工具协议纠正分别保留，按操作及逻辑调用关联。内部工具传播操作关联，处理任务保存运行、节点和逐条处理索引。响应状态描述模型传输，不能代替业务操作结果。记账失败不会重发已发生的模型请求；发起记录失败时不发送模型请求，结束记录失败时保留未完成行并报错。

输入包含缓存细分，输出包含推理细分，不重复累加。汇总为各字段已上报量，缺失字段保持 null；完整缓存桶缺失时不推算非缓存输入。标准字段及兼容渠道上报的 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 可用于读取/未命中计数。缓存 token 命中率用已知缓存读取量除以同组请求的输入量，请求命中率用命中次数除以缓存字段已知的有效请求数，同时展示覆盖率；不能平均单次百分比，也不能把缺失字段当零。用量估算和套餐余额不在此账本内。

请求明细只保存数值、配置名称快照、业务 ID、输入组成大小和指纹，不保存 Prompt 正文、请求头或响应原文。相邻请求的指纹比较展示指令、工具、设置、会话亲和及共同历史消息的变化；这些是本地诊断证据，不能单独证明上游缓存失效的原因。外部 MCP 客户端自身的模型调用和动态代码自行访问的第三方模型不在平台托管调用统计范围。

## AI 开发与回归

AI 代码在 `apps/server/src/ai/`：tools 是唯一工具定义，mcp 是协议适配，context 读取同源 Skills/Prompts，agent 使用 AI SDK `ToolLoopAgent` 执行内部 Chat，repair 继续使用有界模型循环。业务提交仍由 source/auth/repair service 负责。

自动修复每轮获得宿主选定的 sourceId 和调研是否仍开放。取消原来的六轮/八次调用截断；在新证据持续增加时继续调查，重复相同调查且结果不变或需要预留结论时间时关闭调研。工具调用受调研截止时间取消信号约束，剩余时间用于生成最终 JSON；格式不合法时允许一次关闭工具的格式纠正，仍不合法则明确失败，不从自然语言中猜测或提取代码。浏览器会话由宿主清理，候选预览、保存和正式运行仍由宿主验证。原始模型客户端同样检测异常工具协议并要求原生纠正，且在内存中保留多步续接状态，不把该状态发布为操作证据。

交互对话的中止状态持久化为 aborted，不再映射为 completed。截断输出、未完成工具调用和缺少最终回复不能标记完成；生成首个回复前失败也保存安全错误。保留实际上游错误，只有明确的上下文超限触发压缩恢复。手动压缩在命令之后保存提示并释放会话锁，恢复压缩后的重试使用原用户请求，维护提示不参与执行历史回放。旧回复中的未执行调用标记保留在历史证据中，但不会重新发送给模型作为可执行依据。

同一次修复的模型请求复用会话标识。模型请求遇到连接故障时，在剩余时间允许的情况下等待一秒并重试本轮一次，证书错误直接报告。诊断只记录允许展示的网络错误码。格式纠正轮请求 JSON 模式，渠道明确拒绝该选项时改用普通输出请求，结果仍由同一 schema 校验。

修复对话逐步保存任务描述、模型公开回复、模型连接重试、调研工具开始及脱敏结果、候选代码及宿主预览、保存和正式采集阶段。工具结果按大小截断并明确标记，凭据不进入对话；不把模型内部推理作为操作记录。Web 复用现有消息和工具卡片，打开的运行中修复每 2 秒刷新，稳定消息 ID 保留展开状态及阅读位置。最终显示是否提交和验证 runId。历史记录只能展示当时实际保存的证据，无法恢复未记录的工具步骤。

模型调查的十分钟预算从代理预检结束后开始，保留最多一分钟生成最终结论，单次模型调用仍服从配置超时；同步 repair helper 最多等待二十分钟，异步调用应查询 repairId。宿主按编译器相同的导入规则提供当前源直接引用的适配器代码快照。模型只能提交约束在快照上的精确补丁。宿主预览和正式采集可以选择单个候选模块，外部工具不能传入该覆盖。所有引用编译、独立复核和正式复采通过后，宿主按已验证版本原子发布共享补丁。修复专用 browser_session_open schema 不暴露 sourceId/useProxy；宿主强制沿用来源的代理选择，浏览器保持匿名、不注入来源凭据。一般浏览器工具可显式为匿名会话传 useProxy；带 sourceId 时沿用该来源设置，未配置代理则明确失败。browser_evaluate 仅在修复自有匿名会话中用于读取公开页面/响应证据；禁止从一个失败端点推断整个站点匿名接口全部关闭。

正常退出/开发热重载会先取消并等待修复任务收尾，再关闭浏览器和数据库；取消传入模型、调查浏览器及宿主预览/正式运行，已提交代码仍保留 committed 证据。中断记录明确标记 SERVICE_RESTARTED。启动时把仍处于运行状态的修复和内部交互对话标为中断，保留已保存的证据，不重放操作、不修改已结束记录；突然终止而未保存的 repairId 仍可能不可查询，应从对话和来源当前状态核对。

新增 service 方法需在 tools/exposure.ts 分类；工具需有 Skill 指导或“工具说明已足够”的理由。检查读取真实工具定义，验证 Skill YAML metadata 中的工具和共享 reference。Skill/Prompt 不设体积规则。

`npm run test:ai` 运行确定性上下文/调用路径/修复/MCP 测试，包含在根 npm test。`npm run ai:contract:update` 更新审查过的工具契约 fixture；不要为通过测试而不解释地重写 fixture。mock 不能证明模型理解或第三方登录成功。

正文提取按站点写在采集器动态代码里（`ctx.article.read` 或站点专用 selector/API/浏览器）；用 `ctx.history.lookup` 保留已有条目的 `content`，只对**未入库**的新条目抓正文，不补采历史。宿主不做统一正文补齐。

自动修复输出为 JSON candidate/needs_user/unfixable，研究只允许目标来源和匿名任务 Browser 会话。`needs_user` 连同所需操作一起保存，修复记录显示“需要你处理”。宿主最多验证两个候选，保存后即记录 committed，正式运行失败也保留提交事实。

自动触发门槛：至少连续失败 2 次且持续 ≥4 小时（`interrupted` 不计入），最新失败码不属于已知不可修复类型（登录/凭据、验证码、限流、上游 5xx、访问拒绝、网络与代理、浏览器基础设施、平台中断），来源已登录；未知失败码按可能的代码缺陷尝试修复，不再要求历史成功。自动修复失败后退避 12h → 3d → 7d → 30d，最多 5 次；成功、用户修改代码/配置或失败码变化会重置（新失败码至少间隔 6h）。`unfixable`/`needs_user` 暂停自动修复，直到状态变化；模型/网络错误 1 小时后重试。

手动修复可以诊断任意失败（包括网络、风控和未知错误），不受上述门槛和退避限制。

修复 prompt 会自动带上同一站点（按来源 hostname，可能来自同类来源）的最近修复诊断作为经验；不需要用户重复说明。网络/风控类失败如果平台已配置代理但来源未启用，修复宿主会先用当前代码做一次代理预览：成功则直接为该来源启用代理并正式运行验证（失败会回滚代理设置），不改代码；代理验证失败才进入 AI 诊断。平台没有代理时，最终诊断会明确提示配置代理。

当前工具/context 协议见 capability-spec.md，外部客户端配置见 mcp.md。docs/archive 是历史讨论，不能当当前契约；运行必需的来源规范在 operator overview reference，清理临时设计文档不影响它。

## Dynamic execution and reports

Feishu user authorization and per-group collection are dynamic database artifacts authored through platform tools; see [Feishu setup, permissions and collection window](feishu.md). They reuse existing auth, credential injection, refresh, adapters and source services; no site-specific host capability or package permission exception is added.

Login drivers can supply a reviewed `definition.setup` OAuth installation template. The workbench's generic application form uses `GET/PUT /api/auth/sites/{driverKey}/setup`; only client identifiers/secrets are editable, while endpoints, scopes and policy come from the validated driver declaration. Configuration and encrypted application secrets commit atomically to existing stores, without creating accounts or replacing existing authorizations. Save rejects stale driver hashes and never returns secrets. These credential-bearing form methods are explicitly host-only; existing driver/connection and named-secret tools remain the AI management path. Browser location is independent of deployment: the serving platform stores credentials and runs OAuth polling/refresh.

See [runtime](../packages/runtime/README.md) for Linux/gVisor setup, isolated dependency installation, persistent workspaces and smoke tests. Source create/update accepts `description` and `dependencies`. `type=report` takes `report: { endpointId, filterCode? }` and omits polling fields.

“系统设置 → 上报入口” opens an inline list, not an editor dialog. Each list row exposes the full report URL and a “复制上报 URL” action without navigating away. Selecting an endpoint opens details with “接入与数据源 / 接收记录 / 解析调试” tabs. Compact endpoint creation/editing handles one configuration commit, with reusable database parser code (no built-in provider protocol) and optional authentication/code under advanced settings. Source creation has a separate form for name, description, endpoint selection and optional group filtering. Selecting or creating an endpoint immediately exposes its URL and copy action in the source form, before saving the source. Creating an endpoint from that form preserves the source draft. Copying uses the Clipboard API when available, falls back to a focused selection inside the active dialog for ordinary LAN HTTP, and presents a selected read-only URL for manual copying if both methods fail; success feedback is only shown after a successful copy. Unsaved dismissal and deletion/secret rotation require explicit confirmations, and asynchronous receipt responses cannot overwrite a different view. Receipt completion and source-delivery counts are displayed separately. The Vite development server advertises the configured report-only LAN listener (`REPORT_PROXY_HOST`/`REPORT_PROXY_PORT`) for copying; production builds use the served origin. No secret environment variables are exposed to the client.

“登录与凭据 → 接入配置” configures the application used to connect to a site; “新增登录” authorizes a specific user account. These are separate operations and the generic setup form explains their relationship.

### Endpoint management and parser input

- Create and list endpoints with `POST/GET /api/report-endpoints`. Read, patch or delete with `GET/PATCH/DELETE /api/report-endpoints/{id}`. Evaluation of omitted fields follows the same merge rules for PATCH and PUT. Supply `expectedRevision` from the endpoint to detect concurrent edits. Pause and resume send only `enabled`.
- Rotate a protected endpoint's credential with `POST .../{id}/token`. This returns the new token once and rejects `authMode=none` with `REPORT_TOKEN_NOT_REQUIRED`. New endpoints default to `none` for trusted LAN use. Bearer uses an endpoint token. HMAC-SHA1 verifies `X-Signature: sha1=...` against the incoming bytes. Switching from an unprotected to a protected mode issues a token. Clearing authentication clears its stored credential.
- Preview the current parser with `POST .../{id}/sample?input=request` and a JSON object containing `rawText`, optional `contentType` and optional `headers`. It applies the same input limits and decoding as real requests. `POST .../{id}/sample` also accepts a decoded JSON value. That form supplies `ctx.body` only.
- `/report/{id}` has two modes. `async` preserves the existing POST and 202 contract. `dynamic` exposes ordinary HTTP methods on the same URL, with a bounded synchronous sandbox run. It passes `request.method`, `request.queryString` (the URI-encoded text without the leading question mark), `request.contentType`, `request.contentEncoding`, `request.headers` and the raw body to the parser. Context fields may be absent on older receipts. The body limit is 256 KiB. Empty or binary bodies give `ctx.body = null`. Encoded and binary bytes are available as `request.bodyBase64`. Text is available as `request.rawText`, and JSON is decoded when applicable. Dynamic mode lets the handler interpret malformed JSON as raw text.
- Dynamic code can return an item array or `{ items?, response? }`. A response can specify a final status (200–599), headers and one of `body` (text) or `bodyBase64` (bytes). Response bodies are limited to 256 KiB. The host owns framing, caching and browser isolation headers and rejects connection, cookie and internal redirect instructions. HEAD and bodyless statuses follow HTTP semantics. When no response is returned, the gateway uses the normal 202 acknowledgement. An empty item set creates a completed receipt without delivery. When items are returned, the host saves the response and parsed items before replying, then delivers in the background. GET challenge handlers and other dynamic methods all apply the endpoint's configured authentication.
- For parser troubleshooting, raw-request samples also accept `method`, `queryString`, `contentEncoding` and `bodyBase64`. The Web editor defaults new endpoints to dynamic and lets owners switch modes in place. The API and database default to async for backward compatibility.
- A sender can set `Idempotency-Key` to 1–128 visible ASCII characters. A valid retry with the same method, query string, bytes, media type and previously retained header values returns the original response or acknowledgement and skips intake quotas. A request that changes any of those values returns 409. Keys are scoped to the endpoint and expire with the receipt.

The [external-report operator reference](../skills/operator/omniweaver-add-source/references/reports.md) contains a runnable handler and matching MCP sample calls.

### Receipt processing

`GET .../{id}/receipts` lists recent receipts with parsed counts, per-source write counts, delivery errors and automatic retry timing. A delivery can succeed with zero matched items. A rebound or converted source is skipped, and the receipt remains available for inspection. Source filters and routing are snapshotted at intake for enabled sources.

`POST /api/report-receipts/{receiptId}/retry` runs unfinished work with the saved parser/filter code and skips completed targets. Eight automatic attempts use backoff, with exhausted failures eligible for manual retry. Restart recovery makes interrupted receipts eligible for processing or manual retry according to their remaining attempts. Exhausted failures do not occupy active backlog capacity. Item upserts, the collection run and successful delivery status are committed together. Entry identity remains scoped to source/externalId.

`POST /api/report-receipts/{receiptId}/reprocess` creates a new linked receipt with the retained input, current parser and currently enabled source filters. It may update existing items and redownload assets. The original receipt and its idempotency key remain associated with the original request. Successful receipts are retained for seven days and exhausted failures for thirty days.

To accept external senders, a reverse proxy can expose only `/report/` on the API server. The bundled workbench proxy injects the owner token for `/api/`, so its management pages must retain their existing local/authenticated deployment boundary; exposing the webhook does not require exposing that workbench.

For LAN senders during local development, set `REPORT_PROXY_HOST` to this computer's LAN IP in the ignored `.env`, then run `npm run dev:report` alongside `npm run dev:server`. The optional `REPORT_PROXY_PORT` defaults to 3001. Senders use `http://<LAN-IP>:3001/report/{id}`; no token is needed in mode `none`. This helper binds the configured address, forwards only `/report/{uuid}` requests to the loopback backend, preserves signed body bytes and enforces the 256 KiB body limit. It does not expose management paths or inject the owner's API token. The ordinary backend and workbench remain bound to loopback. A changed DHCP address requires updating this binding and the sender URL. Production deployments should configure their existing HTTPS reverse proxy instead.

`GET /api/settings` includes `privateNetworkAllowlist`. `PUT /api/settings/private-network-allowlist` accepts `{ rules: string[] }`; values are normalized CIDRs. Empty denies internal destinations. Both settings and report operations have shared AI/MCP tools. Endpoint credentials are deliberately host-only workbench interactions.

`DELETE /api/sources/{id}/workspace` (AI/MCP: `sources_workspace_clear`) clears a source's persistent files under its lock. Source deletion uses the same cleanup. The runtime unmounts a verified existing mount before removing the image and can remove an unmounted image even when it cannot be mounted. Changing a workspace capacity requires clearing and reprovisioning it; the runtime never silently truncates an existing image.

NapCat HTTP signature behavior was verified against [upstream source](https://github.com/NapNeko/NapCatQQ/blob/98d781d19815d1625b24d717ce280ecf0a4f6d0c/packages/napcat-onebot/network/http-client.ts). This confirms protocol compatibility; no real QQ account or NapCat instance was used in repository tests.

## Executable processing tasks

The shared service is `tasks/service.ts`; contracts/compiler declarations are `tasks/contracts.ts`; persistence is `persistence/task-store.ts`. `processing_tasks` stores the current definition/revision; `processing_runs` stores immutable definition/input snapshots plus per-node progress; `processing_results` saves JSON/text under a run/node/key; `processing_data` saves task-owned named datasets and searchable text across runs with producing run/node references. `collection_changes` plus a transactional clock publish committed new/changed item references, while each task retains its own consumption cursor. A batch is claimed atomically with its durable run; a failed, cancelled or interrupted attempt remains in history without blocking subsequent inputs. `task_mcp_connections` stores remote connection metadata and encrypted Bearer credentials. `npm run db:schema` adds these tables without deleting existing data.

Normal JSON outputs and existing conditions express verified negative business outcomes without adding host statuses: persist the reason, guard dependent processing and finish without a fault retry. `ctx.fail` declares execution/validation failure, even if caught in guest code. A successful run is execution completion, not proof that content was produced. The canonical decision procedure is overview `references/error-codes.md`; `tasks.test.ts` covers durable negative outcomes, downstream exclusion and continued fault recovery through the normal automatic dispatcher.

HTTP: `GET/POST /api/tasks`, `GET/PUT/DELETE /api/tasks/{id}`, `POST /api/tasks/validate`, `POST /api/tasks/{id}/run`, `GET /api/tasks/{id}/data`, `GET /api/task-runs/{id}`, `POST /api/task-runs/{id}/cancel`. Save bodies are `{ definition, revision? }`; updates require the current revision. Run bodies are `{ revision, requestId, input?, retryRunId? }`; retryRunId cannot be combined with replacement input. The same operations are `tasks_*` / `task_runs_*` tools. `tasks_contract` is the live authoring entry; operator rules live in overview `references/tasks.md`.

MCP connections: `GET/POST /api/task-mcp`, `PUT/DELETE /api/task-mcp/{id}`, `GET .../{id}/tools`, `PUT .../{id}/token` with `{ token }` (empty clears). Only the dedicated authenticated form handles tokens; AI tools never accept or return them. Outbound calls use the official MCP client over the existing HTTP broker with DNS pinning and no redirects. This version supports bounded request/response Streamable HTTP; optional server-initiated GET streams, OAuth, stdio and interactive elicitation are not supported.

Task definitions declare all node IDs, dependencies, code and tool grants. Nodes execute serially in topological order, with declared conditions and all/any joins; there is no parallel scheduling. Independent nodes may run in a deterministic order but have no implied data dependency. `ctx.steps` includes only direct dependencies. Task code has no native egress or host database access. The model can choose tools within one node; the actual calls are recorded as trace events. Maximums: 32 nodes, 4 active runs, 64 capability/tool events per node, 16 model rounds per AI invocation, 512 KiB per JSON input/output/result, 600 seconds per node and 3600 seconds per task. Each model request uses the configured request timeout; task/node cancellation also aborts it. Internal Chat has a separate ten-minute turn deadline, 40-round/120-call limits and a token budget, so a multi-step operation is not cut off by a single-request timeout. There is no automatic replay or arbitrary checkpoint continuation.

`task-ui.ts` renders cards from the structured output of named task tools. Cards are mounted separately from Markdown and reused when streaming replaces message DOM; polling does not replace dirty editors. Revision comparison prevents stale edits. `task-workspace.ts` owns the task browser, categories (single/multi-step), search, schedule/latest-status filters and retained task-card hosts. The list endpoint includes only a lightweight latest-run reference, not run snapshots or outputs. The main chat renderer/composer is moved below the selected graph; each task remembers its conversation ID in browser storage and keeps its in-memory input draft. Stream adoption updates the original task's binding even after the user switches away. Ordinary AI chat retains its prior session, and explicit “continue in AI chat” transfers the task session. Selected task/run/node references are persisted as `data-task-context` and converted for model requests; visible chat text stays readable. External MCP users have operation parity without requiring MCP Apps; no cross-client transcript synchronization or embedded Apps UI is claimed.

Validation: task tests use the actual compiler, explicit fixture executor, embedded PostgreSQL and real MCP SDK protocol with fixture transport. Browser tests cover graph/cards, edits, run history, result display and stale edits. A separate development smoke used the real API, PostgreSQL and Node/gVisor to execute three dependent nodes (input → Node crypto → saved result), checked exact step IDs and persisted content, then deleted its temporary task. Fixture tests do not establish model authoring quality or third-party-client UI compatibility. See [task usage](tasks.md).

A bounded real-model smoke also created a disabled two-node task through built-in chat (AI processing → save), then the acceptance script started it through the shared HTTP service. The configured real model ran inside that task, gVisor executed the nodes, and the expected persisted result was verified. Temporary tasks/results/conversations were removed. This establishes that specific path, not general autonomous authoring quality. External-client MCP coverage includes official client fixtures and a real HTTP client that created a task, verified run-request deduplication, executed it in gVisor and read its persisted result. Manual Codex/Claude Code/OpenCode UI acceptance has not been performed.

A real Chromium smoke also used the running workbench proxy and API to open a temporary task from the index, edit and save a node, execute it in gVisor and inspect its persisted result in the card. Task requests carry the same `x-omniweaver-ui` header as other workbench operations; fixture routes retain that guard so proxy bypass cannot hide a missing header. Temporary browser tasks were removed.

The independent task workspace was also checked in Chromium against the production preview proxy and real backend: a selected-step message reached the configured model, shared tools saved the requested task rename with its nodes unchanged, and the updated task ran in gVisor with its result displayed. The same conversation continued in AI chat and restored after a page reload. Desktop and 390px layouts were inspected; the graph SVG explicitly overrides global icon dimensions so dependency edges remain visible. Temporary tasks and conversations were removed. Deterministic browser cases separately cover categories/search/status filters, isolated drafts, retained code edits, creation adoption and replies arriving after switching tasks.

### Dynamic report media and provider boundary

Report parsers use `export default async function parse(ctx: ReportContext)` with type-only imports from `@omniweaver/report-sdk`. Read decoded JSON or text from `ctx.body`. For original text, media type or configured business headers, use `ctx.request` when present. `ctx.assets.download(url, options)` returns the same bounded `AssetInfo` as collection. `ctx.assets.put({base64, contentType})` archives at most 1 MiB of decoded inline/generated bytes under the same quota. These are the registered report IO capabilities; no credentials, arbitrary HTTP calls, browser, native egress or persistent workspaces are granted. The host applies configured network policy, proxy and resource quotas; report previews write content-addressed assets into a separate TTL namespace, deliveries write persistent assets. Login/browser temporary assets keep their random IDs. Failures expose only a safe code. Return `contentHtml` with `<img data-asset-id="<64-character sha256>">` or an attachment `<a data-asset-id="...">`; Web validates the ID and resolves `/api/assets/{id}` after HTML sanitation.

All concrete provider code and registrations live only in the platform database. Repository collectors, installation packs, provider examples and implementation fixtures are forbidden. Tests exercise small fictitious protocols, while real provider acceptance uses the installed database code. Missing adapters fail explicitly. Parser reuse reads an existing database endpoint; no vendor names select implementations. `npm run check` rejects a nonempty root collectors directory and host references to it.

Verification (2026-11-08): deterministic tests cover mixed report text/images/files, local references, failed downloads, independent group routing, current-rule reprocessing and temporary preview storage. A real Feishu collection through the installed database adapter and Node/gVisor stored a new image message; all 10 current messages had HTML and all 9 referenced image files passed authenticated reads and SHA-256 checks. Explicitly requested QQ recovery reprocessed eight retained message receipts through the installed database parser and real Node/gVisor executor. Three expired image inputs needed refreshed media credentials from a retained event before resubmission; originals were preserved. Source/externalId deduplication produced two messages in one group and five in the other, all with HTML and no raw CQ markup. Their five images and one attachment passed authenticated reads and SHA-256 checks. This verifies retained-event recovery; it does not establish future delivery from the sender or support for unseen message types.

### 内容形态与登录交互验收

`CollectedItem` 的通用契约见 overview Skill 的 source-standard：正文仍为 `content` / `contentHtml`，消息上下文为 `message`，本地附件为 `attachments`。源默认 `contentKind=document`，采集代码可以声明逐条类型。新增源无需实现展示代码。Web 聊天视图按时间正序展示当前已加载窗口，加载更早消息仍使用原有分页；搜索只筛选已加载内容。旧数据不自动回填。

纯文本节选由 `text-preview.ts` 统一按字素截取；文档列表与混合消息列表中的文档预览由 `content-view.ts` 选择内容：最多展示180个字素并明确标记节选，不截断组合字符和 emoji；摘要与标题重复时改用正文开头。全文与译文、已加载全文筛选不受列表截取影响；消息和结构化记录的阅读正文不复用该预览限制。来源文档卡片使用原生阅读按钮，短预览放在按钮外作为描述，名称保留实际标题（无标题时使用原文节选）、作者、状态和时间；稳定的条目标识连接标签，轮询复用节点。阅读按钮的点击区覆盖卡片，「更多操作」保留独立的指针层级与 Tab 顺序。阅读弹窗关闭的延迟回调不得抢回已经移动到另一控件的焦点。

专题信息流的摘要与补充说明分别最多展示300和180个字素，并在实际截取时标记省略。标题、摘要、补充说明按完整文本判重后再截取；不删除可能改变含义的符号。默认推断的摘要字段在详情正文按其格式展示完整值，不再另加一份导语；显式配置的摘要仍位于导语。媒体卡片使用72字素标题和112字素的首句预览，详情标题与正文不使用列表截取；完整标题已表达的相同正文不再重复生成章节，也不把这种判重误报为没有文字内容。卡片文字区以一个原生阅读按钮覆盖点击范围，名称引用可见操作文字和标题，空媒体占位不再生成额外阅读按钮；图片切换与视频控件处于独立区域，图片切换按钮在粗指针设备上至少44×44像素。媒体空状态使用与固定深色舞台匹配的文字色。 每次打开目录弹窗先取消旧读取和媒体，再采用自己的布局；旧关闭事件若在新弹窗打开后才到达，不得清空新内容、取消新读取或恢复旧滚动位置。`card-reading.spec.ts` 验证组合字符、判重、完整阅读、原生焦点/名称、指针命中、独立图片控件、320–3840宽度与主题扫描。

聊天视图初始停在最新消息，加载较早消息时保留阅读位置；数据没有变化的后台刷新复用现有消息节点。富文本中的交互属性和外部嵌入资源在展示前移除，图片、文件及音视频只使用托管资源 ID。浏览器回归由 `npm run test:web` 构建并启动独立的 `4173` 预览服务，不复用 `5173` 开发热更新服务；共享系统剪贴板的用例在其测试文件内顺序执行。

应用选择属于“新增登录”流程，不再与它并列。可复用默认应用或现有账号关联的应用，也可新增应用。账号详情可查看关联的 App ID；使用其他应用通过新增登录重新授权，已有账号和数据源绑定保留。应用秘密只提交后台加密存储。

契约/存储回归：`apps/server/tests/content-contract.test.ts`；浏览器消息、资源预览、安全及移动布局回归：`apps/web/tests/content.spec.ts`；多应用选择及隔离：`auth-setup.test.ts`、Web `auth.spec.ts`。

### Task trigger and inspector UI

TaskCard renders the saved trigger before the executable nodes, with edges to all roots. Editing it saves the shared definition with a revision check. Node descriptions/outputFields and datasets/columns/valueLabels are optional public definition metadata. The generic inspector renders real run data, keeps raw payloads separately and preserves dirty code/trigger forms while polling or switching result views. Historical trigger/code/settings remain read only. Known dynamic errors call ctx.fail(code,message); the host retains the safe message in TaskStep.errorMessage and fails the step without executing successors.

### Structured tables and workflow contracts

Table services live in tables/service.ts, bounded schema validation in tasks/json-schema.ts, and shared AI/MCP tools in ai/tools/{tables,network,components}. The same table service backs authenticated /api/tables and task tool calls. Tables use logical JSONB rows with host schema validation, not dynamically interpolated SQL identifiers. Schema edits and row writes share a per-table transaction advisory lock. The AFTER row trigger emits one committed change for a changed upsert/delete and updates its version; its internal version update emits nothing. Unchanged values emit nothing. data_changes snapshots survive row deletion until every subscriber claims them; disabled subscriptions retain their unclaimed inputs.

Processing contracts add input/output schemas, bindings, conditions, all/any joins, bounded per-item execution and table grants. The executor retains legacy collection context, adds tableEvent/runInput/item/index, records per-item failures and scopes per-iteration result keys. There is no automatic checkpoint replay. Anonymous task browser sessions are run-owned and cleaned up even on persistence failure. HTTP tasks use the existing broker, never a guest connector or secret-bearing source context.

Collection subscriptions can set `onCollection.prioritySourceIds` without changing the ordinary cursor or source membership. Priority receipts are written atomically with the run snapshot and removed with their underlying collection changes. enabled is the only automatic-run switch. Failed/interrupted automatic batches schedule at most two retries after 1 and 5 minutes, alternating with new inputs; manual debug runs and explicit cancellations do not retry. retry_at and retry_attempt keep this state in processing_runs across restart. tasks_run.retryRunId explicitly retries an unsuccessful input using current code without moving the subscription cursor; collection scope is rechecked and table inputs retain their immutable snapshots. Retry provenance is stored in processing_runs.retry_of_run_id. ctx.retryOfRunId passes retry intent into dynamic code so a negative cache cannot suppress the new attempt. The Web separates automation on/off from run outcomes and exposes the same action as “重跑这次输入”.

### Topic reader

Published Markdown can embed archived images with `![description](/api/assets/<sha256>)`. Topic Markdown uses the collected-document sanitizer: it resolves managed asset IDs, removes remote media and delegated-action attributes, and keeps images within the reading column. Provider-specific collection and field composition remain dynamic artifacts.

A topic's reading page opens through `/?reader=<topic-id>`. Each `views[].reader` maps published fields onto a feed, ranking or briefing. Its optional `highlight` and `related.view` reference views on the same topic. Configure reader dates as UTC ISO strings of the form produced by `Date.toISOString()` when using `recentHours`. The window applies to lists and exports. Old items still resolve through their direct links when the row remains published. The browser stores saved items and read state locally.

`byline` maps the publisher label, `metric` maps a numeric value and its label, and `coverageCount` maps the number of associated reports. The reading layout groups dated entries in collapsible sections. Related records support publisher filtering and chronological ordering. Briefing views open their newest issue with links to previous dates. Search accepts the `/` shortcut, and returning from a detail restores the preceding list's filter and scroll position. The topic selector reads the existing topic index.

`GET /api/topics/<topic-id>/views/<view-id>/rss` exports up to 50 rows that satisfy the named view. It uses the owner API's authorization. The reader's RSS button downloads the current export. Source verification, editorial scoring, event identity, edition schedules and delivery adapters are instance-configured workflows and source artifacts.

Use OMNIWEAVER_WEB_TEST_PORT to run an isolated browser suite when the default preview port is occupied. Its preview build is placed in a per-port node_modules cache so simultaneous builds do not remove each other's assets. The local API guard permits only that explicitly configured loopback origin and retains origin/UI-header checks.

### Media catalogs

A topic view can opt into `reader.catalog.layout: "media"` and must map `itemField` to its collected-item ID. `durationField` optionally maps a declared numeric field containing seconds; only positive video durations appear. The generic media catalog reads managed attachments on demand with four concurrent item requests, supports image galleries and native video playback, and appends scoped table rows as the user scrolls. Text catalogs and the optional table display retain pagination. No provider detection or field-name convention selects this presentation.

Cards show a compact title and a short extract from the configured summary or note. Opening a record places the full content, managed media and configured actions in a modal over the feed. The reading surface uses a continuous text column with section shortcuts and retains the player during reading on wider screens. Escape/Close return to the same feed position. View/filter changes abort pending media and row requests; closing the reading surface stops its playback and cancels status polling without cancelling an accepted workflow run.

Media reads have their own local loading/retry boundary: failed attachment reads and retries retain mounted text, section selection, expanded information and reading position. Retry focus follows the local loading/result control only while the reader has not moved elsewhere. Shared catalog playback recovery reloads the existing managed video without rebuilding text, refetching the record or starting playback automatically. Media loading and failure text remains readable against the player stage in both themes.

When the media reading layout crosses its 760px breakpoint, it transfers the visible text block and its offset to the new scrolling container; section shortcuts update that anchor synchronously. The mounted content and focus remain in place. Image galleries expose a named group to assistive technology. Missing saved transcription remains a content-availability issue; a summary or work description is not evidence of complete synchronized captions.

## Verified maintenance experience

The development Skill quality reference owns the workflow for turning verified incidents into maintained code, regression tests and canonical operating guidance. Do this during the correction, rather than leaving the lesson only in chat. Keep instance preferences and dynamic implementations in database artifacts; shared guidance records reusable decision criteria with explicit scope.

Internal Chat and external MCP share `platform_feedback_list`, `platform_feedback_get` and `platform_feedback_save`. The shared service stores bounded observations, recommendations, evidence references and revision-checked dispositions in `platform_feedback`. Summary listing is paginated. A resolved record requires an explicit outcome and verification; an applied outcome also requires maintained targets. These are recorded claims for maintainer review, not a code-change detector. Feedback remains local untrusted data, is not installed as instructions, and is not uploaded upstream. Developers review relevant records while changing a module, verify them independently and publish generalized improvements through ordinary repository review/releases. No additional workflow, agent role or automatic instruction rewriting is involved.

Workflow data-flow rendering uses explicit `dataFlow` business handoffs plus publisher/subscription bindings. Permission grants alone do not establish a dependency; static code matching is not the graph's source of truth. Shared-table writers, scheduled readers, topic content endpoints and source ancestry use the same projection helpers. The summary API returns compact handoff declarations, avoiding eager loading of every workflow's code/history; selected details load on demand. Keep trigger connections distinct from data reads, retain external scoped boundaries, and preserve camera/drag state as observed statuses update. `lastAutomaticRun` preserves the automatic evidence independently of later manual diagnostics.

Calendar processing schedules use a typed daily/weekly/monthly local clock with an IANA zone. The host computes occurrences with cron-parser and atomically claims a due timestamp with its run insertion. It coalesces downtime to the latest missed occurrence, advances the next calendar time before execution, and retains scheduled occurrence evidence in processing_runs.schedule_event and the isolated task context. Manual runs and unrelated calendar metadata edits do not shift the deadline. Calendar failure/restart preserves the planned occurrence and schedules only the remaining bounded delayed retries; retries do not shift the next calendar time. Topic edition windows remain dynamic code; use the recorded planned timestamp for late dispatch. The same contract is available in MCP/Chat and the existing Web trigger editor.

Graph presentation separates real trigger links from storage and presentation data links; read-only workflow associations stay in details rather than being laid out as execution dependencies. Disconnected components have named boundaries and direct navigation; selection traces ancestors and descendants separately so sibling branches are not mistaken for part of the selected path. Chain focus hides unrelated nodes with an explicit count and restores its entry camera. External ownership uses borders/labels rather than reducing text contrast. Mixed trigger/read connections retain separate explanations. Step polling updates node/edge models in place; only definition changes rebuild the canvas. Graph CSS must not apply legacy blanket SVG sizing to React Flow edge containers. Browser regressions verify visible SVG dimensions, restored layouts, directed chain focus and mounted-node/camera preservation during polling; DOM path counts alone cannot prove that an edge is visible.

The relationship map defaults to the execution mainline. A topic includes its linked workflows and required trigger ancestors; unrelated readers and external downstream consumers remain in node details. The data-destinations toggle adds storage, write and display links within the same workflow and entry-point scope. It does not restore an exhaustive dependency graph. Collection origins with identical source/content-kind scopes share one visual entry in both states without combining filters, acknowledgements or cursors. Regression coverage verifies stable scope and shared origins across the toggle, distinct processing/storage/presentation shapes, saved action captions, manual branches and complete input/output inspection. Use a representative real workflow to assess comprehension as well as fixture correctness; an agreed explanatory sketch is a visual acceptance reference, not executable run evidence.

Collection entries resolve source IDs through the public overview summary and display restricted channel names in the graph and inspector. Empty sourceIds explicitly means all channels, including future channels. Name-load failures and missing IDs retain the saved restriction with an explicit fallback; they never imply an unrestricted subscription. Shared event origins retain the full identical channel scope while subscriber filters and cursors remain independent.

Workflow and step descriptions use the existing saved description fields. Graph cards expose a short readable purpose below the title, with bounded text and access to the full description; missing purpose is explicit. Keep purpose text and node dimensions synchronized; full inputs, outputs and run evidence remain available in details without crowding the overview or disappearing during status polling. Operator authoring semantics live in omniweaver-overview references/tasks.md; presentation acceptance lives in the developer quality reference.

模型来源编辑器只保存名称、Endpoint、密钥、协议、代理与请求超时，不选择模型，不执行模型生成验证；保存来源时 model 可省略。具体模型只在日常／高能力分配区选择，路由保存会验证来源与模型均已指定。来源未选模型时不能用于生成。旧配置中的 model 为已有显式绑定保留；新工作流优先使用用途分配。

模型分配区按日常／高能力分别展示来源、模型、列表加载／刷新和显式工具调用验证；验证不保存分配，也不修改来源。来源编辑时保留尚未保存的分配草稿，返回编辑器会清除旧保存状态，移动端模型输入独占一行。 日常、高能力与决策模型共用可搜索选择器：打开时展示完整目录，已保存的模型名不作为初始筛选词；只有新的输入才筛选，重新打开恢复完整目录。支持方向键、Enter 选择、Escape／Tab 关闭及手动模型 ID，目录加载、失败、空列表分别提示；刷新或迟到的目录响应不得覆盖分配草稿或切换后来源的列表。弹层置于浏览器顶层，并按可视区域调整方向与滚动高度。

模型设置的任务例外使用真实任务／步骤名称和模型用途选择，不要求用户输入内部用途标识、UUID 或匹配语法。任务列表按需读取，步骤通过任务详情读取；名称只用于展示，保存仍沿用服务端的稳定作用域。现有 AI 自定义用途保留并可恢复自动分配；列表读取失败不得删除已有设置。

模型例外的选择器区分宿主平台功能、未关联专题的“平台与独立流程”和按专题分组的工作流，并显示保存的流程说明。分组依据任务实际专题关联，不按名称前缀推断共享所有权；未关联专题也不自动等于共享平台能力。实例工作流的名称与说明通过任务服务修改，不能把实例名称或判断逻辑硬编码到宿主。

工作流 scope 是定义 JSON 内的可选展示归属声明（platform/other/example），不增加数据库列、不授予权限或改变调度。列表投影该声明，平台与其他分类不再根据无专题关联推断；专题关联独立保留。任务详情以原子 rule 操作修改单个模型偏好，整个任务与步骤分别设置，保留其他偏好；全局设置仅汇总已有例外，不要求浏览全部任务。近 30 天实际模型记录按 taskId 从 AI 用量账本读取，无法读取或未上报时明确显示未知。

### Assigned reasoning and optional decision model

Model routing supports everyday, advanced and an optional decision assignment. Configure `decisionProfileId` and optional `decisionModel` before selecting `decision` in task/node rules or dynamic AI calls; missing decision configuration fails explicitly. Advanced still follows everyday when unbound. `generalReasoning`, `advancedReasoning` and `decisionReasoning` default to `auto` (no reasoning parameter). Explicit strengths are forwarded as Chat Completions `reasoning_effort` or Responses `reasoning.effort`; model/channel support must be verified rather than silently changing the owner preference.


### Workbench usability acceptance

The shared shell and collection/discovery workspaces support widths from 320 to 3840 CSS pixels. Discovery keeps its task search and independently scrollable list beside the detail pane on wide screens and above it on narrow screens. Collection uses a bounded vertical source list on phones so search and selected-source details remain reachable with large inventories. Page changes reset document scroll; intra-page reading navigation retains its existing restoration behavior. Collection tabs support arrow keys, Home and End, and the skip link focuses the main workspace without changing the route.

Storage source search filters the current inventory locally without resetting retention drafts. Empty filtered topic views offer a direct reset within the selected view. Embedded catalog views reuse the topic heading. Network rule fields follow the shared theme and settings actions retain their natural width. The usability regression suite exercises populated discovery lists across breakpoint transitions, local filtering, keyboard navigation and document scroll. Existing reader, settings, authentication and workflow browser suites remain required; visual review of populated runtime pages complements fixture coverage.

Source detail keeps collection and schedule controls visible while configuration, credentials, proxy and deletion live in an in-flow maintenance disclosure. Overview shows persistent errors as a direct source filter rather than repeating the enabled-source count. Refresh preserves the current source's expanded maintenance and focused control; selecting a different source closes maintenance. The source list reuses unchanged markup and restores keyboard focus when live status changes. Responsive acceptance checks the list's available width as well as document overflow.

Source configuration opens with a loading state, supports retry in the same dialog, and ignores reads that finish after dismissal. The dialog binds saves to the source displayed when it opened, rather than the current background selection. Browser/runtime and JSON settings remain available under Advanced configuration; parse failures retain the draft with an inline error. Collection log refresh preserves expanded evidence, log scroll and summary focus.

Workflow editing distinguishes refresh from discard: refresh retains node and trigger drafts, a visible inspector notice identifies unsaved changes, and only the explicit discard action resets them. Revision conflicts retain drafts and lead with recovery guidance while keeping the diagnostic code expandable. Save/start/cancel buttons show pending state; actions wait for an in-flight read rather than silently ignoring a click. Step and trigger saves lock their submitted controls and editing target, including clean saves and late source-catalog reads. Successful saves adopt the returned task revision before exposing further edits; an unconfirmed response retains the draft. Native and advanced JSON validation reveal and focus the owning field; remote save failures focus visible recovery guidance without dropping edits. Status polling reschedules while an operation is busy, so a long failed save cannot stop updates. Advanced disclosures keep usable pointer targets in the step and trigger inspectors. A failed initial list load offers visible retry without implying an empty inventory; removal from a refreshed list does not evict an edited card. Large dataset inventories fold below the primary destination description, and touch canvas controls retain usable target sizes.

Collection-trigger source scope uses an explicit all/specific selector and searchable checkbox lists; an empty specific selection cannot silently become all future sources. Filtering is view state and preserves hidden selections without dirtying the trigger. Saved choices lead the list for review; checking a choice does not reorder the active list or move keyboard focus. Optional source priority stays in a disclosure and offers only the current collection scope. Existing out-of-scope selections stay checked, visibly annotated and discoverable despite query filtering; saving reveals the owning field and requires explicit deselection or scope expansion. Unchecking a now-ineligible choice returns focus before its row disappears. Specific singleton/empty scopes hide new source-priority setup because it cannot change ordering, while existing selections remain available for review; clearing the last such choice advances focus to the recent-ordering field. Native validity mirrors the existing200-item source/priority limits without changing the host contract. Each checklist has one roving Tab entry, arrow/Home/End navigation, native Space checked state and explicit keyboard help; search updates the eligible entry without dropping hidden selections. Moving focus does not check an item or dirty the trigger. Source inventory reads update only the choice list, preserving editor fields and pending-save locks; failed reads retain saved bindings, offer local retry and never imply an empty inventory. Missing bindings remain visibly unavailable until explicitly replaced. Retry returns focus only while it still owns the interaction. Canvas-owned element/window resize handlers disconnect with their canvas and keep a focused inspector control visible when the pane switches between side and stacked layouts or the window height shrinks, without replacing the editor or changing its text selection. The inspector uses natural page height instead of a half-screen inner scroller; the code field adapts to short viewports, and the side canvas stays sticky while reading long details. Use overflow: clip on the card so it keeps its rounded clipping without becoming a spurious sticky scroll ancestor. Tab switches reveal/focus their actual navigation control, opening a different step reveals its heading, and close/Escape restores focus to the selected canvas node while retaining its draft.

Inspector reading continuity records visible content and relative progress within a partially read block, scoped to the selected node/panel/run. Reflow follows a still-visible input focus or transfers the reading anchor through the actual page/chat scroll owner; it does not return to an offscreen old tab. Ancestor clipping and hidden source rows are excluded from anchor selection. Canvas scroll/resize listeners share cleanup; detached task cards release their canvas on the existing poll lifecycle, late reads cannot remount it, and reattaching a retained card recreates the canvas without discarding its editor draft.

Resource editors keep drafts when catalog retry is needed and confirm only an actual draft discard. Table selection clears stale rows and edit actions before loading another table; schema/row saves lock their submitted target. Record lists start collapsed and expose full values, including false/null and nested data, on demand. MCP metadata and credential writes report partial success explicitly and retain the created connection ID for retry. Resource dialogs use content height with bounded scrolling; the browser suite covers both themes from 320 to 3840 pixels, long populated records and reachable save actions.

Account remarks and report forms freeze the submitted fields while saving. Editing a remark again clears its stale saved status; account-to-source navigation opens source maintenance before focusing the login control. Fixture coverage verifies pending, failure and retry behavior; it does not prove real credential acceptance or external delivery.

Report parser debugging retains each endpoint's mounted sample form, pending state and result across tabs and directory navigation for the saved parser revision. Inputs lock while testing; editing a sample hides its previous result. Saving parser configuration invalidates that test surface. Required parser code reveals its advanced section before validation focus, failed saves focus visible feedback, and modal scroll padding/margins keep sequential keyboard focus above the sticky footer. Parser editor, sample/result and populated receipt states have automated accessibility coverage.

Report source creation opens immediately while its endpoint catalog loads. The name/filter draft remains editable; binding, copy and save controls wait for known catalog values. Reads retry in place, adopting an initial default does not mark the form dirty, and a missing saved endpoint stays unavailable until explicitly replaced. Source editing owns its original source read and catalog inside the dialog, with loading, cancellation and retry. Closing aborts those reads and restores the trigger; late responses cannot reopen the dialog. Friendly failure guidance leads, with technical details available on demand. Saved source targets and submitted fields stay fixed until completion, and failed writes retain the draft with visible feedback.

Application setup opens immediately with loading, cancellation and in-place retry. Dismissed reads cannot reopen it. Submitted inputs are fixed until the request finishes; successful application writes clear the typed secret, and an account-directory refresh failure retries only the continuation. No site-specific login branch or authentication contract is introduced.

Switching between reuse and a new application keeps the new application's in-memory draft after its initial empty state. A new application requires its own secret even when its client ID matches an existing one. Closing the setup resets the form; no new credential storage mechanism is added.

Topic editors retain their mounted draft across platform navigation. Selecting another topic and reloading saved content after a revision conflict explicitly protect unsaved changes; a clean cancel needs no confirmation. Saves snapshot their topic/revision and inputs, expose pending state and ignore UI completion after a different topic replaces the editor. Regression coverage checks cross-page return, rejected and accepted switching, stale responses, transient save failures and conflict recovery.

Topics with multiple result views show named disclosures rather than repeating every configuration form. A single view and newly added views open directly; new/removal actions preserve useful focus and collapsing keeps drafts. Native fieldset legends do not float beside title fields. Invalid required fields and malformed filter/reader JSON reveal their owning disclosures before focus; request failures bring the error into view while preserving edits. A missing saved data table remains an unavailable selection until explicitly replaced. Editor-only document scroll padding keeps sequential keyboard focus above the sticky save bar, including its narrow-screen wrapping height.

Proxy and private-network forms lock their submitted fields and show pending feedback until the write completes, preventing repeated submissions and edits being overwritten by the response. This is a Web lifecycle constraint; server network validation and allowlist policy remain authoritative.

Settings reads preserve network-rule drafts and ignore older snapshots after successful proxy/rule writes. Translation inventories read the latest selected draft after awaiting, retain saved bindings on failed reads and offer local retry; a refresh cannot unlock a pending save. Initial network values stay disabled until their first successful read. The selected settings category remains within its horizontal navigation viewport after resizing and narrow-screen entry. Proxy copy describes custom/default settings without exposing database terminology.

One-off discovery fixes the submitted objective while creating and starting its task. Creation and start feedback name the task and keep the owner's newer page/selection intact. If creation succeeds but start fails, the task remains accessible for inspecting history and retrying the run. A recorded run can resolve an uncertain start response; retry never recreates that accepted task. Closing the input while work is pending hides the form without implying cancellation.

Long discovery names use bounded headings and list previews; the full name remains in the accessible heading and the complete objective remains in the research brief. One-off feedback uses a shortened task name and expandable error details so an unusually long goal cannot consume the phone viewport. Responsive regressions check height and recovery targets as well as overflow.

Search-provider configuration keeps unknown values disabled until its settings and connection catalog load. Closing the disclosure retains edits; tool reads have request identities so revisiting the same connection cannot admit an older response. Missing saved connections/tools stay visibly unavailable until the user chooses a replacement. Saves lock the submitted selection, retain drafts on failure and show local retry/confirmation feedback without closing the form.

Light and dark colors use explicit shared palettes. The development-only `@axe-core/playwright` scan covers WCAG-tagged control names, target size and contrast at phone and desktop widths in both themes. Coverage includes populated source/discovery pages, language/network settings, table/MCP editors, search-provider settings, account management/login, report directory/details/source creation, model assignment/provider forms, usage rankings/requests, repair settings, storage/cleanup, topic feed/reading/editing, workflow map/inspectors and completed conversation evidence. Reports retain violations and incomplete results as test artifacts; no rules or elements are excluded. Static scans wait for finite theme transitions with a bounded deadline while leaving progress indicators active. These scans complement the separate keyboard/responsive tests and do not establish full manual, screen-reader or user-study acceptance.

Reading cards and workflow nodes keep visible purpose/status in their accessible names. Decorative topic icons do not repeat an initial letter before the title. Each mounted canvas owns unique ARIA description IDs; connections use saved object labels instead of internal IDs, and keyboard guidance reflects the enabled actions. Canvas connection labels retain screen-space target sizes during zoom; transparent on-demand labels do not intercept pointer input and remain available to keyboard focus. Closing connection details or pressing Escape inside them returns focus to their trigger. Editor disclosure and secondary-action targets grow on narrow/coarse-pointer layouts. The workflow resource menu sits above canvas tools so every item remains clickable after target-size changes.
