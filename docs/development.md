# 采集服务开发与运行

当前实现为一个模块化后端：所有数据源保存相同字段，执行各自的当前 TS 代码；HTTP、RSS、HTML 解析、媒体下载等公共能力由 SDK 复用。数据源不记录工作流、评分或推送。`contentKind` 声明默认内容形态（document/message/record），单条内容可覆盖；通用视图由平台提供。

持续发现来源由独立的 `research_tasks/research_candidates/research_runs` 和 `apps/server/applications/research/host/lifecycle.ts` 承担，复用共享来源服务，不改变普通采集的确定性。通过 `research_*` MCP/内部工具保存目标、checkpoint、运行、查询、取消；触发、预算、接入验证与恢复边界见 [持续发现数据源](research-discovery.md)。前台专题规划与方向指导也登记在同一服务的关闭范围内，包含设置/上下文准备及模型请求；HTTP 与工具转交调用方取消信号，关闭取消并排空已有工作、拒绝新草案。单次取消不影响独立草案，已取消请求不会发起输出纠正调用。

## 依赖审查记录

2026-12-04 使用官方 npm registry 的生产依赖审计，修正 DOMPurify、cross-spawn、Hono 和 Node 适配器的已报告问题；安装后 `npm audit --omit=dev --registry=https://registry.npmjs.org` 返回零项。默认镜像的审计接口曾返回 404，该结果未计作审计通过。修复版本由锁文件固定，DOMPurify 的直接依赖最低版本同步提高；审计结果只针对该时间点已知公告，不替代代码边界检查。

ExcelJS 保留当前版本；其 UUID 依赖使用仍支持 CommonJS `v4` 的 11.1.1 定向覆盖，避免审计工具建议的 ExcelJS 降级。`workbook-dependency.spec.ts` 通过真实 xlsx 导出/读回、中文/Unicode、超链接、冻结首行及扩展条件格式覆盖这个实际消费者。升级 ExcelJS 或 UUID 时重新检查并移除不再需要的覆盖。依赖安装始终使用 `npm ci --ignore-scripts`；不要对宿主执行动态代码的安装脚本。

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

媒体发布/回收的真实数据库验收使用 `npm run test:media-lifecycle`。该命令启动一次性 PostgreSQL 17，用临时数据库重跑实际文件存储、逻辑表、任务、对话和问题的提交竞争，结束后移除自有容器；不连接开发实例的数据或媒体目录。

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

全新服务器安装、同文件开启本地向量、访问控制、持久化、备份恢复和升级统一以 [部署与运维指南](deployment.md) 为准。新环境文件自动选择标准模式，启动 db、server、web 及四个独立执行容器。增强模式显式使用 compose.yaml。两种模式都无需 app profile。

新环境用 `sh scripts/deploy-init.sh` 生成配置。已有开发环境不得重新初始化或轮换密钥；默认 Compose 新建数据库要求显式的 `POSTGRES_PASSWORD`。`npm run dev:server` 沿用现有 `DATABASE_URL`，只启动后端、使用 `--no-deps`，不会新建或轮换数据库。该开发启动命令使用增强模式，内部执行器和来源工作目录分别保存在 `executor-docker`、`runtime` 卷中。

`npm run test:deployment` 解析真实 Compose 服务图并检查新环境生成，无需现有数据库或 Docker daemon。`npm run test:local-server` 使用隔离 Compose 项目、临时 PG、随机端口与独立卷验证实际 API → gVisor、npm、上报和重启；`npm run test:bootstrap` 验证独立 PG 下的启动故障与关闭清理。这些检查不证明默认浏览器安装、目标服务器内核或真实模型/网站可用。

### 本地 embedding 部署与资源验证

当前配置是已运行实例的容量配置，不代表开源平台的最低资源要求。资源已经满足使用时保持现状；后续优先减少重复查询、空闲轮询、常驻对象和执行峰值，再以代表性历史库与持续负载验证更小预算。最低配置、推荐配置以及浏览器/本地模型的附加开销分别记录，不能按开发机余量推高默认要求。后续工作和验收见 [资源压缩方案](research/platform-performance-2026-12-04.md#后续资源压缩方案2026-12-05)。

以下 `compose.embedding.yaml` 是历史开发实例的独立容量配置，不是新平台部署步骤；新部署使用部署指南的 embedding profile 和自动模型准备。

选择该历史配置时，先把 [BGE-small-zh v1.5 Q8_0](https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf/blob/main/bge-small-zh-v1.5-q8_0.gguf) 放在 `data/embedding/bge-small-zh-v1.5-q8-0.gguf`。镜像启动时会校验权重的 SHA-256。启用方式为 `docker compose -f compose.yaml -f compose.embedding.yaml --profile app up -d --build db server embedding`。三个容器的 CPU 上限分别为 PostgreSQL 1、主服务 1、embedding 0.5 核；内存上限分别为 1024、2048、96 MiB，合计 3168 MiB，容器交换空间禁用。PostgreSQL 使用 256 MiB shared_buffers、768 MiB effective_cache_size、每操作 4 MiB work_mem，维护内存 64 MiB、两个 autovacuum worker 各最多 32 MiB。effective_cache_size 是计划器估计，不分配内存；work_mem 可由多个连接和计划节点同时使用，不能按单次请求计算总预算。主服务 JavaScript 老生代上限为 768 MiB，其余外层容器空间还供编译、浏览器和控制进程使用。当前观察到的guest不在该server cgroup子树，必须另计，不能据此认为沙箱也被这2GiB合计限制覆盖。实际预算还必须包含 Docker 虚拟机、宿主其他服务和文件缓存；4 GiB 虚拟机中应观察峰值和争用，不能把容器上限总和当作足够的容量证明。

2026-12-07 的只读核对确认：一次正在运行的guest具有独立256MiB限额，位于server预算组之外；当时server的PID1与采样exec同组。因此3168MiB只表示上述三个外层容器的配置加总，并非整个执行栈硬上限或容量认证。代表性性能报告必须明确覆盖/缺失，未验证包含关系时整个平台总量保持未知。将guest纳入可信预算父组的方案仍只在独立原型中验证，未据此重配当前业务环境。

原先数据库 192 MiB、0.5 核、16 MiB shared_buffers 的配置在约 8 GiB 历史库与并行后台工作下出现磁盘争用和概览超时；它只能说明某些负载可存活，不能作为交互性能的推荐配置。真实历史库下，主服务的 336、376 和 480 MiB 限额测试均出现过进程终止；576 MiB 容器配合 160 MiB JavaScript 老生代时，也记录到持续负载下的 JavaScript 堆耗尽。PostgreSQL 在 68 MiB 上限下出现过工作进程被 OOM 终止并进入恢复的情况。合成短流程通过不能替代历史库和持续负载验证。PostgreSQL 使用 Docker 命名卷，本机维护端口默认为 15432；模型只接受 Compose 私有网络内的请求。当前配置关闭 LOW_MEMORY_MODE，使用常规采集和工作流执行名额。浏览器采集的内存应按实际负载复验。已有宿主机数据库的部署需要先备份并恢复到 Compose 的 PostgreSQL 数据卷。资源限制可以在线提高；shared_buffers 和启动命令的变化必须在保留实际 Compose overrides、卷和端口的维护重启后核验，不能声称文件修改已经生效。

embedding 的内存核对同时读取 cgroup 的 `memory.current`、`memory.events` 和 Docker 工作集。映射权重与文件页缓存计入容器限额，Docker stats 的工作集不能单独代表完整占用。当前实例在 64 MiB 限额下没有 OOM，但批量请求增加了内存回收事件，因此采用 96 MiB 留出余量；文件缓存仍可接近限额，不代表应用匿名内存持续增长。限额调整不等于已证明整个平台可以在 512 MiB 下承载真实历史库。

用 `EMBEDDING_TEST_URL=http://127.0.0.1:3000/mcp node --env-file=.env scripts/test-local-embedding.ts` 验证本地模型、平台工具、中文同事件候选排名以及直接跨语言的对照。测试数据为合成报道，向量排名用于候选召回，同一事件仍需事实复核。

生产内存使用关闭热重载的服务测量。2026-12-04 在 Linux ARM64 的隔离实例中，给后端、PostgreSQL、Web 和本地 embedding 分别设置 320、56、16 和 120 MiB 的外层容器内存上限，禁用容器交换空间。两次六节点工作流和 111 次合成文本 embedding 请求均完成。当时采集的外层组件各自 cgroup 峰值相加为 507.4 MiB，所监控容器的 OOM 计数和重启次数均为零。该记录没有证明嵌套guest的包含关系，也不是同窗平台合计峰值，因此不能继续附带“后端含gVisor”的总量结论。

测试使用已有执行器镜像。后端采用 `NODE_OPTIONS=--max-semi-space-size=4`、`MALLOC_ARENA_MAX=2`，PostgreSQL 采用 `shared_buffers=16MB`、`max_connections=16`、`work_mem=1MB`、`maintenance_work_mem=8MB`。embedding 使用单线程 CPU 的 llama.cpp 和 [multilingual-e5-small Q4_K](https://huggingface.co/cstr/multilingual-e5-small-GGUF)，单请求并发，设置 384 token 的上下文和批处理参数，并按权重张量尺寸补充了 `tokenizer.ggml.token_type_count=int:2`。这些仅为当次隔离测试参数，不是上文当前部署配置，也不能证明真实历史库的交互性能。首次构建执行器、浏览器采集、真实文章聚类、持续负载和 Linux x86-64 需要单独验证。

Obscura 生命周期：

- 默认 `BROWSER_PROVIDER=obscura`
- `server` 镜像内置 Obscura（构建参数 `INSTALL_OBSCURA=true`，默认开启）
- 第一次 `ctx.browser.open()` 时才 spawn `obscura serve`
- 运行结束、最后一个浏览器 scope 关闭后，按 `BROWSER_IDLE_MS` 停止；Compose 默认 `0`，即立即停止
- 下次需要时再启动，不常驻内存
- 浏览器连接意外断开时会清理失效实例，后续新会话重新启动或连接浏览器。已经中断的会话仍明确失败，不能把旧页面当作恢复成功。

数据目录（已在 Compose 中配置 bind mount）：

| 宿主机路径       | 容器路径                         | 内容                             |
| ---------------- | -------------------------------- | -------------------------------- |
| `data/postgres/` | db 的 `/var/lib/postgresql/data` | PostgreSQL 17 数据文件           |
| `data/assets/`   | server 的 `/app/data/assets`     | 图片、视频、附件及 JSON 元数据   |
| `data/icons/`    | server 的 `/app/data/icons`      | 成功下载的来源图标，长期复用     |
| `data/browser/`  | server 的 `/app/data/browser`    | Obscura 临时隔离目录（关闭清理） |

运行数据已被 Git 和 Docker 构建上下文忽略，仅提交空目录占位文件。数据库目录内不放占位文件，避免 PostgreSQL 拒绝初始化非空目录。应用容器只挂载 assets/icons/browser，不挂载数据库文件。

首次启动前可执行 `mkdir -p data/postgres data/assets data/icons data/browser`。增强模式下，受信后端在 Linux 容器内以 root 管理内部执行器和文件系统，动态任务则以 UID/GID 1000 在 gVisor 内运行；不需要把数据目录改给旧后端的 node 用户。PostgreSQL 数据目录仍由数据库镜像自行管理。macOS Docker Desktop 按其文件共享权限运行。

**已有数据切换**：不会自动搬迁本机 PostgreSQL、旧 `.data` 或已有命名卷。旧卷名称通常带 Compose 项目前缀；先确认实际卷并备份。数据库优先使用 `pg_dump`/恢复；若复制 PostgreSQL 17 原始数据目录，必须停止旧数据库写入并保留所有权/权限。媒体及 JSON 元数据从旧应用卷的 `assets/` 整体复制到 `data/assets/`，浏览器状态复制到 `data/browser/`。确认恢复后再使用新挂载启动；验证来源数量、条目和媒体文件后才处理旧卷。使用旧 `.env` 的开发环境也要检查 `ASSETS_DIR`，显式配置会覆盖新的 `data/assets` 默认值。

说明：

- `server` 镜像同时安装 Obscura 和 Google Chrome。打开数据源的「采集配置 → 采集浏览器」可独立为每个来源选择浏览器，保存后在下次采集时生效。
- 不需要浏览器能力时，可以在构建时关闭：`INSTALL_OBSCURA=false`，并把 `BROWSER_PROVIDER` 从环境里去掉。
- 也可以连接符合下文网络隔离要求的外部 Chromium CDP：设置 `BROWSER_CDP_URL`、可选 `BROWSER_CDP_TOKEN` 和远程所需的 `BROWSER_EGRESS_URL`，此时不启动本地 Obscura。
- `web` 镜像只替换 `API_TOKEN` 和生成的 `OMNIWEAVER_WEB_HOSTS`；Nginx 的 `$host/$uri` 等变量保持原样。入口脚本默认允许 `localhost`、`127.0.0.1`、`::1`，另外允许 `PUBLIC_BASE_URL` 的主机及 `WEB_ALLOWED_HOSTS` 中逗号分隔的确切主机名/IP（不带端口或通配符）。反向代理应保留浏览器访问所用的 Host，或将其明确加入该配置。
- 管理 API 要求工作台请求头并校验来源；托管图片/图标的 GET 保留原生浏览器加载方式。OAuth/custom 回调只允许 GET/POST，依靠登录会话的 state/证据验证，不注入 owner Token；上报继续使用端点自身认证。`npm run test:web-proxy` 用一次性 Nginx 容器和无业务数据的回显后端验证这些路径，不连接现有数据库。
- 当前 Web 端口只绑定 `127.0.0.1`，API Token 由 Nginx 注入，适合单用户本机/内网。**公开部署前必须加真正的用户认证/反向代理鉴权**，不要把 8080 直接暴露到公网。
- 首次启动空数据库目录会自动执行 `schema.sql`；已有数据目录不会重复执行；服务器升级和恢复遵循[部署指南](deployment.md#6-更新回退和密钥轮换)。
- 历史检查只证明当时执行的配置、代理边界和安装失败退出；每次发布仍需记录目标架构冷构建与部署验收，既有镜像不替代它们。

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
| POST                      | `/api/storage/retention/preview`                     | 只读预览拟修改的期限，返回实际生效天数 effectiveDays、影响条数和十分钟有效的确认 token                                                               |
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

采集运行记录的进行中耗时使用最近一次服务器快照时间减去开始时间，随现有刷新更新，避免浏览器时钟偏差造成错误时长；分钟和小时使用紧凑文字，完成后仍显示准确秒数。时间证据不足时不猜测耗时或执行阶段，未记录结束时间的终态不显示“进行中”。刷新保留已展开的完整日志和键盘焦点。

`config` 是普通来源参数，不放 Token、Cookie 或 API Key。来源凭据通过 `GET/PUT /api/sources/:id/secrets` 由平台管理：值用 AES-256-GCM 加密后存入 `source_secrets`，API 只返回名称，前端也只提供写入和删除。动态代码可以按名称引用凭据，但不能读取明文；HTTP 凭据只注入到与来源入口同 origin 的请求，浏览器凭据由宿主加载。代理是项目级配置：服务端 `PROXY_URL` + 每个来源的 `useProxy` 开关。**来源代码不能声明或扩大网络权限**：所有 HTTP/浏览器请求只允许公网 HTTP(S)，私网/回环/元数据地址和非 HTTP 协议会被拒绝。未来应用包由安装者批准权限清单，而不是由包内代码自己写 allowlist。

「删除来源」和 `sources_delete` 清理该来源的条目、译文、采集事件、运行与修复记录、专属凭据、工作目录和媒体归属。共享媒体与登录连接由其余使用方继续使用。已在采集、上报写入或修复的来源受同一来源锁保护，并发删除会返回忙碌状态。工作流保留其定义、已保存的产出及运行历史，并继续消费其他来源。

删除链路的外键列必须有前导索引，包括条目的 `run_id`、采集事件的 `item_id`、优先消费回执的 `sequence` 和上报投递的 `source_id`。否则每条历史运行或级联删除都可能扫描其他来源的数据并触发语句超时。已有数据库也需应用这些索引；仅更新源码不会自动更新数据库结构。

交互聊天的 `turnId` 是可选的稳定 UUID 请求身份；Web 在首次发送时生成，重试复用原身份、文字、用途及工作流／发现反馈上下文。首次会话使用该身份作为会话 UUID，使响应确认丢失后仍能定位同一记录。服务端在读取设置之前取得该会话的现有单机活动锁，并规范化 UUID；尚未保存的该请求可以按原输入进入，已保存请求只允许显式重试当前未完成轮次。已完成、已被后续轮次取代或重复初次投递返回 `CONVERSATION_TURN_RECORDED`，不启动模型；同一身份改变文字或上下文返回 `CONVERSATION_MESSAGE_CONFLICT`。检查性拒绝不修改已保存会话状态。身份查询使用持久化 UI message ID，保留既有存储行 UUID 与 UI 身份分离的记录，无需数据迁移。未提供 `turnId` 的调用仍使用已有“最后一轮”重试语义。

前端网络中断只声明结果尚未确认，较新的输入草稿保留；前端重试先通过现有会话 GET 按原始 UI 请求身份核对保存记录，不依赖当前模型设置或作者上下文。核对按最多200条原始记录逐页扫描，同一次核对共用15秒期限；完整身份、状态和分页记录未确认前不把读取异常当作请求不存在。已完成、已被后续请求取代或仍在运行的请求直接恢复读取，运行记录继续现有轮询。仅确认尚未保存的请求或最后一个确实失败／中止的轮次才走原身份 POST，保留服务端冲突与活动锁校验。核对失败、超时或取消在同一错误区提供“重新核对”，取消不表示已取消服务端执行。失败轮次已有的工具证据保留到替代流被服务端接纳后再替换。迟到核对不能覆盖后来打开的会话及其新草稿；删除同时清理该首次请求的草稿别名和未结束读取。工作流编辑存在新草稿时仍可读取原保存结果，但继续执行仍受编辑范围检查。旧客户端 POST 返回已记录错误时仍使用单独的 GET 历史恢复入口。读取保存记录期间可继续编辑草稿，发送暂时等待；完成后只在旧恢复操作仍拥有焦点时返回输入区。记录超出首个返回片段时先读取最近200条，避免将较早历史误当作当前结果；顶部的“加载更早消息”按最多200条原始记录逐页读取，直达会话开头。分页包含原始 system/工具行，不能用渲染后的消息数量当作偏移。保留连续的已加载范围，轮询补齐新内容，刷新仍在运行的旧检查点，保留已展开证据；分页中的迟到结果只更新原会话，删除后的结果不再采用。读取失败在顶部原位重试，当前内容与较新的草稿保留。一次历史读取共用15秒客户端期限，分页循环不重置该期限；停滞的读取会中止并恢复本地重试入口。加载期间若用户仍在顶部，展示新读取的早期内容；若用户已移到其他段落或输入，保留其阅读位置和焦点。到达开头后隐藏无效按钮，键盘进入第一条可读内容。自动修复的原始过程与 Prompt 使用同一分页缓存，聚合消息通过原始行身份保留展开状态；不从局部后缀推断“从未执行”。较早内容尚未加载时，token 汇总明确标为“已加载消息”。历史插入期间暂时关闭主消息区的 live 播报，另用独立状态区报告读取状态；真实语音辅助技术仍需人工验收。此处保证请求身份和重复投递行为，不承诺失败轮次里的外部业务操作可无条件重放；工具执行证据与业务提交仍由各服务负责。新增行为使用本地模型服务与嵌入数据库/浏览器 fixtures 验证，不代表真实收费模型或外部交付验收。

三个登录启动入口（已有连接、新连接、网站新增账号）可带UUID `requestId`。创建应答未知时，以原参数和原ID加 `retry:true` 只读取该次请求；无法恢复时先核对已保存账号，再明确发起新的登录。换方法、明确重新开始和新增另一个账号使用新ID。四个活动名额包括首个异步准备，客户端撤销会等待其准备、事件和已开始的凭据写入，不把已提交结果说成撤销成功。已有账号重新打开前会等待该窗口先前的创建及取消收尾；不同新账号仍可独立打开。关闭等待窗口不会发起未发送的创建，已经提交的凭据会刷新到账户目录。二维码文本超过公开4096单位预算或Unicode不完整时明确拒绝，不编码截断载荷。

## 存储管理

在「系统设置 → 存储管理」查看媒体目录所在磁盘的总容量与可用空间，以及各来源的估算大小。来源详情可打开单条清理预览。来源条数沿用现存条目，大小在后台读取实际存储列及来源媒体目录，以一分钟为刷新周期。共享文件可计入多个来源的使用量。清理时传回预览的 `contentHash` 和 `mediaBytes` 查询参数，宿主重新校验条目和依赖后沿用单条删除。互动 MCP 对应提供 `sources_storage`、`sources_storage_get` 与 `items_delete_preview`，执行时给 `items_delete` 传入该预览。

服务读取 `ASSETS_DIR` 所在文件系统的实时可用空间。保留线取磁盘总容量的 5% 与 1 GiB 的较小值。达到保留线或文件节点耗尽时，暂停新增受管媒体写入。上传和下载也会在写入期间检查余量，当前进程内并发写入共享预留。恢复足够空间后的下一次写入自动通过，既有条目和媒体继续可读。容量失败以 `MEDIA_STORAGE_LOW` 返回，不触发自动修复。该保护覆盖受管媒体及临时媒体目录，数据库空间仍由 PostgreSQL 和其宿主监控。

新安装和升级均默认「保留全部」。`storage_retention.days=0` 表示系统保留全部，`sources.retention_days=NULL` 继承，来源显式设为 0 可覆盖有限的系统默认，正数表示从首次入库起保留的天数。新建来源可选传 `retentionDays`，省略即可。已有来源在存储管理中预览、确认后修改，普通来源更新不能绕过这一流程。全局变更只影响继承默认的来源。设置工具为 `storage_retention_get`、`storage_retention_preview`、`storage_retention_apply`，启用有限期限前须让用户确认永久删除范围。

存储管理列表展示各来源的当前保留期限，选择来源后，在现有详情页查看组成、大文件并修改期限。默认与来源复用同一套表单，支持继承默认、保留全部和 1 至 36500 天；改动必须先点击「预览变更」再确认保存。确认区使用本次预览的实际生效天数 `effectiveDays`，不能用之前读取的默认值推算。预览中可取消或返回列表；明确拒绝时保留输入，重新预览后再确认。保存响应丢失或无法验证时只自动读取当前范围的设置，不自动重发。读取相同值只确认当前状态；读取不同值保留未确认提示和检查入口，允许重新预览。后续预览的取消不撤销此前提交。读取失败保留并锁定草稿；检查重试只发 GET，更新的输入（含空白和无效天数）不会被检查结果覆盖。来源覆盖值与系统默认分别保存，修改系统默认只影响继承者。

后台每分钟按来源锁分批处理到期条目，每轮最多十个来源、每来源一百条。待消费或可重试的工作流输入、主题仍使用的条目受到保护，加工运行期间暂停自动淘汰。自动到期使用三十天临时排除，手动删除保持永久排除。条目删除与 `media_cleanup` 登记在同一数据库事务提交，媒体在事务外核对引用后回收，每分钟最多处理一百条，重启后继续。其他条目、上报回执和已保存对话持有的媒体继续保留。成功上报的回执沿用七天保留期，回执解除后可继续回收待处理附件。来源和上报写入媒体前先登记同一回收记录；`source_id=NULL` 表示无来源硬链接的上报文件，唯一索引对空值也去重。文件先写有效元数据再发布最终字节。普通条目和规范化收据在同一事务移交有用引用，条目替换旧媒体、收据过期或入口删除则登记旧引用。解析未使用、异常或取消留下的文件、部分认领的来源硬链接仍可回收；其他收据和已发布引用继续保护文件，原本不受管理的同内容文件不会被上报接管。

启动在接收写入前流式清理保留的 `.incoming-*` 和元数据暂存名称，并清理临时命名空间中未完成的文件/元数据对；仍有效的临时资源保留原TTL。该恢复仅在单进程目录的启动阶段执行，不能作为运行中清理接口。`schema.sql` 升级保留原有来源回收记录，支持重复应用；部署新代码前应按原流程同步结构。上述机制不替历史上没有回收登记、也没有可追溯引用的未知文件自动补造归属。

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

HTTP、Chat 和 MCP 的适配器操作共用 `source/adapters.ts`。键为 1–128 位小写字母/数字、下划线或连字符，首位为字母/数字。保存会编译候选及所有已保存的消费者，包括 `import type`；删除也按同一语法检查真实引用。编译与预览不占数据库事务，最终提交再核对适配器及消费者快照；来源保存同时核对编译使用的适配器代码。并发变化返回 `ADAPTER_CHANGED`，需重读后重新验证。普通采集的运行记录在执行前保存实际编译哈希，不再沿用来源上次保存时的旧适配器哈希。`npm run test:adapter-lifecycle` 使用一次性 PostgreSQL 17 验证接口一致性、绑定/删除竞争、取消和运行证据；它不替代真实站点预览与正式采集。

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

“登录与凭据”按网站分组，列表突出账号名、验证状态、凭据类型与有效期、关联来源数量；遮盖后的凭据预览、添加时间和最近验证时间放在现有账号详情中。 同一网站存在显示名相同的账号时，列表保留遮盖预览作为区分线索，避免在选择登录操作前丢失辨识信息。网站采用全宽分组列表：宽屏使用一致的网站、账号、凭据、关联来源和操作列，小屏将账号信息与操作顺序堆叠。多账号在分组内增加行数，保留同一组列线和按钮宽度；透明的目录容器不再叠加外层留白。网站与账号总数集中展示，移除各网站重复的记录数和方式摘要，登录方式与获取指引保留在实际登录流程中。标题和账号名使用正文色。支持按网站、账号、备注和来源搜索，按登录状态筛选。每个网站标题旁统一“新增登录”：只有一种方式时直接进入，存在多种方式时先选择，禁用方式同时说明原因。同一 Cookie 的请求头和浏览器 JSON 表示仅显示一份 Cookie 预览：宿主比较完整 Cookie 名称/值集合、使用范围和有效期，不根据遮盖预览合并；底层两份格式仍保留给不同采集能力使用。账号的“管理”弹窗提供备注编辑、完整关联来源及来源跳转、删除入口；关联来源数量快捷入口直接定位到来源列表，关闭时返回原入口。弹窗头部保留网站／账号上下文和关闭按钮，长内容独立滚动；正在被来源引用的账号需先解除关联后才能删除。删除使用显示账号与遮盖凭据的确认弹窗，默认聚焦取消。来源绑定选择器也显示用户名和凭据预览。

账号、登录和来源绑定使用随内容调整高度的居中弹窗，保留原生模态焦点约束、Escape 取消和关闭后的焦点恢复；同一账号从管理或关联来源入口打开时，分别返回原入口，账号信息重绘后也保留这一选择；手机端保留可操作尺寸和视口内滚动。登录启动失败在原处重试，敏感字段默认遮盖、可主动查看，轮询不会重建同一步骤中的输入或二维码。当前步骤有文本说明时不叠加登录方式描述；没有步骤说明时才回退方式描述。步骤标题与登录方式名称相同时只显示一次，方式切换与标题同行；包含获取链接的适配器说明集中展示在浅色引导区域，保留原始 block 顺序与全部字段说明。弹窗中移除重复打开同一会话的“在其他窗口继续”入口。成功结果保留至用户确认后返回列表。空列表、筛选无结果、加载失败和写入失败分别呈现相应反馈。

`auth_sites` 按 driver 保存一份非秘密的默认安装配置，用于新增登录。已有连接首次读取时可作为配置来源；保存连接、成功的新登录或删除旧账号会保存网站配置。删除最后一个账号不会删除网站或驱动，也不会使后续新增登录依赖已删除的账号。多种授权上下文仍属于各个连接，默认配置不改变现有账号的授权范围。

账号备注与网站用户名分开保存。驱动通过 `credentials.verify` 的 `accountPointer` 提取可信身份，可同时用 `accountNamePointer` 提取用户名；用户名路径必须明确列入当前网络 grant 的 `publicResponsePaths`，且只能来自成功验证的响应，并以身份 evidence 返回 `complete.account`。标准 OIDC 可读取已验证 ID Token 的 `preferred_username` / `name`。无法取得时保持未知，用遮盖后的凭据帮助区分，不从 Token、Cookie 或备注推测用户名。用户名不参与去重；既有账号登录成不同可信身份仍会被拒绝。

凭据验证与账号识别独立：`AuthConnectionView.identity` 和 `LoginResult.identity` 返回 `identified` / `unknown`，不新增数据库状态字段。账号列表分别显示凭据状态和身份状态，数量称为登录记录；身份未知的已保存记录在账号详情显示添加时间，帮助区分历史登录。身份未知不阻止保存、重新登录或凭据使用，也不参与自动去重。驱动可在必需凭据校验后调用 `credentials.identify(request, {status, accountPointer, accountNamePointer?})`；查询超时、传输不可用、响应不匹配或缺少身份时返回 `null`，策略拒绝、错误授权路径、非法规则和计算错误仍报错。返回值仅作为 `complete.account`，不能替代凭据验证 evidence 或必需的 OIDC 检查。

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

修复与对话均以已选择的连接地址和模型判断是否完成配置，不要求 API Key 非空；本地免密服务及仅使用自定义请求头认证的连接同样可用。认证是否成功由实际模型请求验证。

`GET /api/settings/llm` 返回当前连接的公开字段、`profiles` 和 `activeProfileId`。通过 `PUT /api/settings/llm/profiles` 保存（`{ action: 'save', id?, name?, ...connection }`）、切换（`{ action: 'activate', id }`）或删除（`{ action: 'delete', id, replacementId? }`）。保存响应附带 `savedProfileId`。MCP 对应 `settings_get` 和 `settings_llm_profiles`，后者接收 `{ operation }`。删除当前模型时，如果还有可用模型，需要指定接替项。删除最后一个可用模型时清空选择并关闭 AI 启用开关。原 `PUT /api/settings/llm` 更新当前连接或全局开关。

连接列表与当前选择作为一个加密值存放在已有的 `app_settings` 表。旧单模型配置自动显示为当前项，首次写入模型设置时转换存储格式。公开响应只提供密钥存在标记。每个配置的 API Key 和自定义请求头独立保存，端点更换来源时需要重新提供密钥或显式清除。新增连接的测试与模型发现不会继承当前配置的凭据。

模型配置删除还检查来源发现任务的显式选择，暂停的任务也保留引用。先更换或清空任务的 modelProfileId，再删除连接。绑定提交与删除复用模型设置的已有串行写入范围；发现任务配置写入与启动共用平台业务锁，实际执行使用准入时验证的任务快照。

### 日常与高能力模型分配

两个用途可绑定同一连接 ID，并分别设置可选的 `routing.generalModel`、`routing.advancedModel`。模型列表通过已有 `/api/settings/llm/models` 和 `settings_llm_models({profileId})` 获取，也允许手动输入。连接密钥、协议、请求头和代理只保存一份，更新密钥后两种用途一起生效。高能力模型 ID 必须绑定连接；省略模型 ID 使用连接原有模型，高能力未绑定时跟随完整日常分配。不同模型不继承原模型的手动上下文窗口，回到自动估算。显式 profileId 仍固定到配置原有模型。

`activeProfileId` 是日常模型；公开设置新增 `routing:{advancedProfileId,rules:[{usage,selection}]}`，高能力未配置时跟随日常。HTTP 模型管理操作 `action: "routing"` 保存整个规则文档，可同时传 `generalProfileId` 原子更新日常模型；MCP 使用 `settings_llm_profiles({operation})` 的相同操作。读取后保留无关规则，UUID 引用必须存在且已配置，重复用途被拒绝。删除仍被高能力或规则引用的模型会返回 `LLM_PROFILE_IN_USE`。数据仍保存在已有加密设置文档中，无新增表。

调用统一使用 `getPrivate(profileId?, {purpose?,usages?})`；规则按传入 usages 的优先顺序精确匹配，用户的任务／步骤规则优先于代码 profileId；其他显式 profileId 优先于用途规则。Chat 为 general/chat，研究和修复为 advanced/research、advanced/repair。动态任务每次 `ctx.ai.run` 可声明 modelPurpose 和 modelUsage；规则顺序为步骤 task:ID:node:ID、任务 task:ID、声明用途、task。省略声明默认日常，复杂度由调用作者判断，不通过关键词猜测或额外模型请求路由，不按失败自动升级。详见概览架构参考的模型选择规则。保存后对后续解析生效，运行中的一次模型循环保留已解析配置。

### 模型网络代理

新配置的 `useProxy` 默认为 `false`。开启后，该模型通过全局代理发送对话、修复、专题发现和任务请求。`POST /api/settings/llm/test` 可传 `useProxy` 覆盖单次测试的路由。开启代理而缺少代理配置时，模型请求返回 `LLM_PROXY_NOT_CONFIGURED`。代理凭据由服务端使用，模型设置响应仅返回开关状态。

### 可编辑模型接入

连接的 protocol 选择内部消息约定。adapterKey 绑定可编辑的数据库定义。仅有相对路径 paths、公开请求头 headers 或密钥头名称 keyHeader 时无需启动执行进程。headerModels 仅限制公开静态头的适用模型。需要改变消息格式时可增加 TypeScript 转换请求、普通响应、流事件、模型列表或向量请求。省略编辑字段保留原绑定。新连接默认继承，显式 null 直连，@default 恢复继承。连接编辑器可以在模型不可用时解除绑定。读取旧连接时将已适用的渠道头规则转换为可编辑的适配器，保留原有模型适用范围。读取不写库，下次修改模型设置时一起保存。新增连接没有按域名隐式添加的专用头。

`GET /api/settings/llm/adapters` 返回模板、类型约定、引用和默认设置。查询参数 key 获取指定版本。POST 同一路径接受 definition 与可选 sample，运行编译或离线模拟。PUT 接受 save、rollback、delete 或 default 操作。保存前校验定义，有代码时还需编译通过。可用 adapterDraft 在 test 和 models 接口试连，不同时传 adapterKey。对照离线 hash 与试连 adapterHash，保存时传 expectedHash 防止误发其他草稿。保存连接时可传 expectedAdapterRevision，确保绑定时仍为发布所得的版本，传 null 要求直连。绑定后再测试，核对版本和内容。版本冲突重新读取后合并，删除前要先解除默认及连接引用。回滚不会重放已完成的请求。内置对话与 MCP 共享的操作流程见 [模型协议指南](../skills/operator/omniweaver-overview/references/model-adapters.md)。

通过连接的私有解析结果固定单次调用的适配器版本。HTTP 请求在宿主插入密钥，拒绝目标来源变化及自动跳转。适配器无法直接调用模型或平台工具。响应转换沿用每包大小、取消和网络预算。普通响应等待网络时没有适配器进程，流式转换为一次响应保留一个读取器。usage 账本读取转换后的协议字段，转换实现必须保留上游真实用量，不能编造缺失值。

### 模型协议和发现

`protocol` 支持 `chat-completions` 和 `responses`，旧配置默认使用 `chat-completions`。工作台、任务、发现和修复共用客户端，但各自使用分配到的模型配置中的协议和网络设置。Responses 使用 AI SDK 适配器，工具执行仍由平台授权，续接时回传同一模型调用返回的加密状态。

模型目录由 settings_llm_models 或 POST /api/settings/llm/models 请求。目录可手填替代，配置保存与生成验证分开。测试支持 basic、stream、json、vision 和 tools。分别检查文本响应、可见增量、指定 JSON 内容、合成色块和流式工具调用与结果续接。一次能力测试不能证明真实模型的质量。指定 profileId 测试该连接，显式 null 代表新连接。

模型传输在协议适配器缓冲前实施预算：普通 JSON 响应与单个 SSE 事件各为 16 MiB；流式事件按分隔符分别计量，不将整条长流累计成一个响应包。兼容客户端 `LlmClient` 继续执行自身原有的 2 MiB Chat Completions 传输/结果预算，以及 Responses 内容与续传状态的 2 MiB 结果预算。模型枚举 `GET /models` 限制 2 MiB，公共模型元信息目录限制 8 MiB。Token 预算遵从调用方和模型配置。 模型 API 跳转会明确报 `LLM_REDIRECT_DENIED`，请求与凭据不会隐式转到其它地址；请修正连接地址。消费回调异常或取消时，客户端关闭 reader/实际请求并结清该物理请求的用量记录；大小失败不会作为网络错误重发。上游错误保留 HTTP 分类，并屏蔽 API Key、自定义请求头的实际值及通用凭据模式。用量观察器与传输共用包/事件预算，正常长流的累计字节数不会使它丢弃末尾用量。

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

正式采集完成后，宿主只向图标服务提交 URL 和代理选择。采集结果、来源锁和执行名额无需等待图标下载。成功图标直接复用；上次获取失败后未满一天则跳过。Web 数据源卡片的 `GET /api/sources/:id/icon` 只读取已保存的本地图标，不触发外网获取。需要获取时，发现流程为：

1. 读取入口页面的站点 icon 声明，或 RSS/Atom/JSON Feed 的站点级 image/icon/logo；不使用文章缩略图。
2. 检查 feed 声明的网站和入口/重定向后的站点首页，解析 `base`、相对地址、`rel=icon`、Apple touch/precomposed 和 mask icon；优先通用、接近卡片尺寸的 icon。
3. 如果仍未找到，读取页面声明的 Web App Manifest；其图标地址相对最终 manifest URL 解析。
4. 回退各站点根路径 `/favicon.ico`，再尝试 `/favicon.png`、`/favicon.svg`、`/apple-touch-icon.png`。
5. 都失败时保留来源名称首字；不影响保存、采集或调度。

支持 PNG、JPEG、GIF、WebP、ICO、静态 SVG 及有大小限制的内联 image data URL。按文件特征识别，拒绝伪装成图片的 HTML；SVG 拒绝脚本、事件属性、foreignObject 和 DTD，并仅通过图片元素展示，读取响应使用 CSP sandbox、禁用脚本和外部资源。已有来源无需数据库迁移。

图标请求不携带站点登录凭据；所有网络候选（包括 feed、manifest 和重定向）仍遵循来源 `useProxy`、全局代理、DNS 和逐跳公网限制。单图最多 256 KiB、页面/manifest 最多 512 KiB；每个来源开始处理后最多 20 秒、24 次 broker 调用，单次超时 4 秒。最多同时处理 4 个来源。后台按 URL 合并未执行的请求，最多保留 1024 个候选，超出的候选在下次正式采集时仍可再次尝试。停机取消尚未开始的请求，等待已经开始的操作结束。来源图标获取随正式采集运行触发，不在展示、创建或预览来源时抓取；账号网站图标在上述专用图片请求缺失时采集。成功后以来源 URL 的 SHA-256 为文件名，将原始图标字节原子保存为 `data/icons/<hash>.icon`，后续展示、进程重启或代理切换均读取本地文件，不再请求站点、没有过期时间；URL 改变则作为新的图标获取。找不到或下载/保存失败时不写图标文件，继续显示名称首字；失败等待时间为一天（24 小时），仅保存在进程内存。等待期内采集也不重试，切换代理不绕过等待期；到期后下一次正式采集才重试。进程重启会清除失败等待状态；没有专门的 icon 刷新定时任务。icon 失败不会改变数据采集的成功/失败结果。HTTP 失败响应不缓存；成功响应的浏览器缓存过期只会重新读取本地文件。此接口只提供宿主展示资源，无业务写入，不新增 AI 工具。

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

平台研究浏览器的全局六会话、单客户端三会话配额包含创建准备和待结束的会话。闲置五分钟或总寿命三十分钟后主动关闭，无需另一次请求触发。撤销客户端或关闭服务时，停止对应准入，取消并等待创建/命令，释放计时器和浏览器作用域。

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

私网与 Fake-IP 均由平台的网络策略控制。优先配置受控 DoH 解析；确需私网时只在平台 IP 白名单中授权所需地址。旧 `BROWSER_ALLOW_PRIVATE_NETWORK` 已移除，托管 Obscura 不再另设与宿主冲突的总开关。临时 profile 在关闭时删除，账号凭据由平台持有并按会话注入。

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
- 浏览器会话按调用需要打开，完成后关闭以释放资源。单次操作默认 15 秒、最大 60 秒；整个运行仍受 120 秒总时限。
- Cookie 只在本次浏览器 context 内；浏览器每次启动都是新实例，不使用持久 profile。登录态由平台自己管理，后续通过注入平台持有的 Cookie/Token 恢复。
- 浏览器依赖较重，能在 HTTP/HTML 解决时不要用浏览器。
- 数据源字段 `browserProvider` 接受 `"obscura"`、`"chrome"` 或 `null`。已指定的浏览器用于该来源的预览、手动和定时采集，并覆盖采集代码中的浏览器选项。设为 `null` 后，沿用采集代码和实例原有的回退规则。
- 调研可通过 `browser_session_open` 的 `provider` 显式选择对照浏览器。登录驱动可通过 `ctx.sdk.browser.open` 单独选择登录用的浏览器。应用按需启动本地浏览器，Chromium/Chrome 在最后一个 scope 关闭后按 `BROWSER_IDLE_MS` 自动停止（0 为立即）；Obscura 进程随所属 scope 关闭；外部 CDP 由其提供方管理。
- 本机 Obscura 0.2.5 已验证：managed spawn/stop、导航、`evaluate`、`extract`、`click`、`screenshot`、`network`、沙箱桥接。`fill/press/networkidle/元素截图/下载上下文` 仍需逐项冒烟，不能仅凭“CDP 兼容”假设全部可用。
- Obscura 的 Playwright 路由不覆盖全部资源，所以网络隔离在真实出口执行。文档、图片、脚本 fetch 已在本机 0.2.8 及容器 0.2.5 上验证固定地址与两个独立 scope；HTTP/HTTPS/WS/WSS 和 UDP 对照另有真实 Chromium 测试。这些证据不代表所有 Obscura 页面交互或真实网站登录已经验收。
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
| `@omniweaver/runtime`          | 通用构建、独立 Node 进程或 gVisor、能力桥接、限额、取消；没有采集 schema 或数据库依赖     |
| `@omniweaver/collector-sdk`    | `contracts` 公共契约、`guest` 沙箱接口、`host` HTTP/HTML/媒体/浏览器/RSS 实现 |
| `@omniweaver/collector-engine` | 统一数据源、调用 SDK/runtime、校验结果、调度、定义存储接口                    |
| `apps/server`                  | HTTP API、配置、PostgreSQL 实现、模块组装和启动                               |
| `apps/web`                     | 数据源列表、采集内容与详情、运行记录、手动采集与启停                          |

跨包通过 `package.json` 导出的入口引用。`npm run check` 同时验证类型与源码 import 边界；不引入微服务、应用包格式或额外构建编排工具。

## 本轮边界与待办

- 直连默认使用系统 DNS；已启用代理的托管请求自动通过同一代理解析。部署者可用 `NETWORK_DNS=doh`、`NETWORK_DOH_URL` 和 `NETWORK_DOH_BOOTSTRAP` 覆盖全局解析服务。见「全局代理」。
- 生产执行使用标准独立容器或增强 gVisor，安装脚本也受隔离和限额约束。QuickJS 只用于显式测试。配置的执行器不可用时明确失败。真实隔离验证单独运行 runtime smoke；普通 fixture 不能证明隔离安全性。
- 当前提供 HTTP GET/POST/PUT/PATCH/DELETE/HEAD、同源托管凭据头注入、来源级代理开关、宿主 CookieJar、自动字符集、RSS/Atom、HTML CSS 选择器、文章正文提取、媒体资产下载、Playwright/Obscura CDP 浏览器会话与临时 profile、数据库动态共享适配器、加密来源凭据、Web/API 全局代理设置、`ctx.sleep`、`ctx.log`，以及 SHA-256/SHA-1/MD5 摘要；另已实现 MCP、动态认证驱动/组合登录、隔离计算、OAuth/设备码和异步修复。原生 Node/npm 能力已开放，受执行端网络与资源限制。站点专用采集器、应用包和分析工作流仍按实际集成状态判断。SHA-1/MD5 用于兼容来源公开请求协议，不用于密码或安全认证。默认 Docker 镜像安装 Google Chrome 和 Obscura；浏览器能力仍按需使用，可按构建选项跳过不需要的浏览器。
- 数据库保存当前代码和当前条目，不保存代码历史；条目更新覆盖内容，运行记录保留。后续分析可从统一条目存储读取，数据源不引用后续流程。
- 仅支持一个后端实例：当前执行/编辑的互斥集合在内存中，重启后丢弃。启动时将遗留 running 日志标为 interrupted，随后正常接收任务，不等待租约。nextRunAt 继续保存在来源记录，避免频繁重启改变计划；连续失败按指数退避（上限 `max(interval, 1h)`），成功恢复原间隔。定时与手动采集共用每实例 100 个来源名额。满载时到期来源留待下一轮，手动请求可稍后重试。每个来源同时只运行一次，平台采集调度不单独限制来源内部的请求并发和频率。
- 已连接本地 PostgreSQL，真实财联社采集与持久化验证通过。Docker 部署暂不作为当前开发目标。

所有轮询来源默认加入错峰组 `scheduleGroup`，包括暂停的草稿。服务启动时先为缺组的历史来源补齐，再开始调度。同一主机名（忽略开头的 `www.`）已有唯一错峰组时复用该组，否则使用主机名对应的默认组。共享上游请求额度的不同站点可填写相同组名。将组名设为 `null` 会恢复自动分组。每组定时采集一次启动一个来源。最短启用间隔除以启用成员数得出组内启动间距，最少一秒。每个来源仍先满足自己的采集间隔或失败退避。服务重启后继续以已记录的采集启动时间排程。页面显示预计的下次运行时间，运行耗时和容量限制可以让后续来源顺延。手动执行可以立即发起，其启动时间会参与后续定时排程。

## 数据源实现的归属

具体数据源的采集代码、共享适配器、登录驱动、上报解析器和注册参数只保存在实例数据库，通过 Web、MCP 或通用管理 API 创建和维护。仓库不附带具体站点实现、来源包或站点安装脚本，也不将它们转存为示例或测试夹具。新实例由 AI 根据当前上游接口编写并验证，已安装实例直接复用数据库制品。部署、备份和迁移须保留数据库及加密密钥，不依赖仓库中的来源文件。

通用的 `npm run sources:import -- /path/outside/repository/pack.json` 可以导入用户自备的外部定义；仓库没有默认来源包。普通 SDK 示例使用虚构域名或 RSS 等开放标准，测试使用最小虚构协议验证宿主能力，不验证某个真实站点的具体实现。

## 工作流关系可视化

工作流详情的节点协议编辑器读写同一组支持字段，包含可选 `maxCalls`；移除该字段恢复节点默认调用预算。编辑表触发方式时保留已有 `onTable.select` 字段投影，清空近期优先窗口仍明确移除该限制。新增契约字段需要同时核对展示、保存和清除路径，避免普通表单保存丢失未编辑的执行语义。

`workflow-map.ts` 从现有 tasks、tables 和 topics 读接口构建关系图，不新增执行或调度语义。全平台范围直接展示所有工作流，专题范围使用浅色虚线节点标识外部流程；`workflow-projection.ts` 保留专题全部 taskIds，并通过指定发布方与 onTable 补充上游及直接下游。每个实际工作流单独呈现，不根据与内容视图的距离合并或折叠。数据表作为连线和输入输出摘要，多个视图共用内容终点。

关系图默认展示实际触发的执行主线。「显示数据去向」在同一范围内补充表写入和阅读去向。输入范围和触发条件归入口，工作流节点详情集中展示用途、运行情况、保存去向和操作，阅读视图、其他读取关联和技术配置按需展开。`task-trigger.ts` 统一关系图与详情的自动条件描述。产出元数据按需读取，加载失败与空产出分开显示。更换全局图实例会释放旧轮询和画布监听。

`flow-canvas.ts` 共用于全局关系和单任务步骤。React Flow 负责视口和交互，Dagre 按连通分量作从左到右布局，再纵向排列独立分量；不合并实际工作流。画布支持自由平移、节点拖动、缩放、点击和拖动缩略导航；单流程的处理连线直接使用 dependsOn，叶步骤的输出节点直接打开该步骤的输出检查器。动画只对应当前运行中的输入边，遵守 reduced-motion。可见关系图定期刷新运行状态，保留缩放、平移和节点位置；定义改变时提示手动刷新连接，不自动重排画布。历史运行的步骤来自定义快照，发布连接单独注明来自当前配置。

单工作流详情默认展示当前步骤图与输出去向。历史执行通过运行记录进入独立的只读快照。跨运行保存的结果集从输出去向打开，并可回溯到生成记录。任务切换、输入与发布连接、模型设置和 AI 对话按需展开。从专题关系图进入详情时保留专题导航选中状态，返回后复用该专题页签的画布与选中节点。来自其他专题页签的返回继续读取最新状态。全局关系图打开时按需装载任务卡片，避免画布在不可见时初始化。 投影没有节点时不创建画布，隐藏无效的数据去向和图例；空实例隐藏无用范围筛选，筛选后的空范围仍保留切换入口。刷新先释放旧画布及其观察器，再显示加载状态；旧定义读取不能覆盖新一轮的声明，重试仅在仍拥有焦点时返回刷新入口。 采集触发的排序使用单一选择，按模式显示近期窗口或优先来源；未启用的输入保留为本地草稿但不参与保存校验或写入。

画布同时接收拖动和滚动平移：Orca 远程浏览器会将手指滑动转发为 wheel 输入，全局关系图与单工作流步骤图均按横纵滚动平移，不改变缩放比例。画布外仍使用页面原有滚动。

全局关系页和专题管理的关系图都按宿主剩余高度伸展画布，不以固定像素上限截断大屏空间。关系筛选、数据去向、刷新以及专题的关系图／列表切换在画布内显示；绘图层始终覆盖完整画布，操作按钮浮在图上。只有控件本身有背景并接收点击，按钮之间及左右操作组之间的空白透明且保留平移交互；不得用整行留白或缩小绘图层来避让控件。初始取景可避开控件，但平移后的连线必须能穿过空白区域。关系图使用共享的拖动、缩放与适应画布控制，不提供独立链路分组导航排。刷新或重建画布时复用工具栏并释放旧观察器，列表切换保留相机状态。紧凑屏幕保留最低可用高度，窗口大小变化保留手动平移和缩放。任务卡片保持自身宿主布局。工作流编排通过 AI 对话进行，全局和专题工作流页面均不提供添加／新建工作流按钮，专题沿用「让 AI 调整」携带上下文。

浏览器回归 `workflow-map.spec.ts` 验证完整关联范围、大量上游和独立工作流的直接展示、每个卡片的输入产出、真实详情与表记录、全屏导航、键盘操作、部分失败和窄屏宽度，并验证远程滚动输入在两类画布上的双向平移及缩放保持；`tasks.spec.ts` 继续验证编辑、版本冲突、运行、取消与历史证据。关系图不解析动态代码推测跨工作流调用。

## 专题浏览与平台管理

Web 根路径和已有 `#home` 链接直接恢复上次浏览的专题与其视图状态，没有独立的概览首页或第二份专题目录。记忆中的专题已删除时，优先选择当前索引中已配置内容视图的专题；索引为空才显示创建引导。加载失败与空实例分开，失败提供重试。`#sources`、`#research`、`#tasks`、`#chat`、`#settings`、`#topic/<id>` 及设置分类链接继续有效。 详情使用 `#tasks/<id>`、`#sources/<id>` 和 `#research/<id>`；工作流历史快照与采集记录通过 `run` 参数标识，数据源页签及发现任务的候选来源面板通过 `view` 恢复。从专题进入时，`from` 保留经过校验的专题地址和原查询。`workspace-location.ts` 统一解析与生成地址，只接受站内专题父地址；各工作区校验自己的视图值；恢复地址时用 replaceState 整理无效参数，只有用户打开新对象或切换视图才新增历史，防止后退被困在同一详情。刷新、设置跳转和浏览器返回恢复对应对象、视图与已支持的运行记录；返回专题复用原面板和筛选。

数据源详情缺失时显示未知状态和本地重试，不改选无关来源，不展示需要对象的操作。首次总览读取按地址保留指定来源；跨对象及 A→B→A 的异步采集记录读取按访问归属提交，旧响应不能追加到新访问。后台完成回调写地址前还需检查当前页面地址；浏览器后退先改地址、后派发路由事件，旧视图仍可见并不代表它仍有权改写历史。显式删除成功后改为可重载的数据源目录地址，保留有效的专题返回。来源发现从外部切换地址时立即隐藏前一任务的操作，读取完成只在原交互仍拥有焦点时定位新详情；新详情标题定位到阅读区上方并留出手机导航按钮间距，避免只在视口底边露出标题。专题子页恢复时同步导航的可见高亮和 aria-current，避免多个当前位置。
来源发现的页面读取使用 `GET /research/tasks/<id>?history=summary` 获取任务、候选来源和分页运行摘要；该投影通过共享服务 `getPage` 和存储层 `runSummaries` 读取，不扫描或传输历史运行的 details JSON。默认省略该参数的 HTTP 读取及 `research_tasks_get` 继续返回完整记录。已知任务地址的详情与任务目录并行读取，目录变慢或失败不会阻塞已知任务内容。首屏先呈现任务和操作，再通过现有 `GET /research/runs/<id>` 读取实际选中的完整记录；切换历史时才取对应证据，保存的数据、原文和执行明细不截断。完成记录在当前访问中复用，运行中继续刷新；显式刷新和重试会重新读取所选记录。

来源发现加载验收（2026-12-04）：本地已有任务的详情读取从 6,972,839 字节改为 96,566 字节的分页元数据与 430,248 字节的当前记录，合计 526,814 字节，约减少 92%。在已打开工作台中，从专题进入该任务的界面实测：任务内容约 209ms、当前运行证据约 348ms；这是该本地任务的测量，不作为统一时延保证。另选取历史记录验证其完整 1,473,233 字节证据仍可读取。后端测试 883 项通过、5 项环境跳过；浏览器全量运行 1467 项通过，另有 2 项时间相关检查首次失败后单独复验通过；最终发现加载与历史专项 27 项通过，相关补充复验 3 项通过。类型检查、构建和修改范围内的差异检查通过。

发现任务使用同一 `run` 地址参数固定记录，缺省则跟随最新。`research-workspace.ts` 区分固定标识与当前显示记录；分页外记录通过现有 `GET /research/runs/<id>` 读取，并校验返回标识和任务归属。独立历史缓存不并入任务的最新运行数组，避免旧记录影响立即运行、取消和分页位置。历史读取状态单独渲染，失败保留已挂载证据、诊断控件和展开项；后台更新不重建错误详情，显式重试仅更新按钮属性和文字；缺失记录不借用最新记录，也不显示“第一轮”引导。新运行确认后仅在原访问仍拥有页面时切回最新模式。选择、任务访问和读取序号共同隔离晚到响应；重试焦点仅由原交互恢复。运行中的复盘、证据反馈使用实际显示记录；任务级候选反馈不继承历史选择。

工作流卡片首次读取完成前隐藏内容操作、对象模型设置和助手，成功后才初始化对象模型设置；刷新在没有已读对象时也必须发出重试。显式刷新提供待处理状态，并只在原交互仍拥有焦点时恢复焦点。读取恢复仅清除自己产生的错误，不清除保存冲突或草稿提示；轮询失败不得丢弃已挂载编辑器。任务元数据与所需运行证据均读取成功后再采用首次对象。

专题定义支持可选的 `page: { html, css }`，存储在 `topics.page`；`null` 使用默认阅读视图。HTML（最多 200,000 字符）和 CSS（最多 100,000 字符）决定整个内容画布，用户通过 AI 对话及 `topics_get/topics_save` 与模型协作设计页面；管理页不展示 HTML/CSS 或 JSON 编辑表单。页面保存在带版本检查的同一专题定义中，不修改来源、工作流或数据表生命周期。

`topic-page.ts` 在无脚本的 iframe 中展示净化后的 HTML，并用 CSP 禁止外部资源、表单和内嵌页面。页面可使用原生折叠与链接，CSS 不影响平台导航。`data-topic-view="viewId"` 的区块内放置一个 `<template>`，模板用 `data-field="fieldKey"` 读取该视图声明的字段；可选 `data-format="markdown"` 或链接元素上的 `data-format="link"`。区块内可放 `input[data-topic-search]`、`button[data-topic-previous]`、`button[data-topic-next]` 和 `[data-topic-status]`，提供搜索、分页和状态。绑定只使用已保存视图的 where、requiredField 和排序，不提供任意 API、认证信息或脚本执行。未绑定的 HTML 保持静态。管理区的“改变页面样式”将专题 ID 和设计目标带入现有对话入口，不自动发送消息。

`main.ts` 组装页面与路由，`platform-navigation.ts` 负责快速查找，`topic-navigation.ts` 负责侧栏专题切换；`workspace.css` 管理紧凑外壳与各工作区布局。侧栏默认为 168px，可收起到 52px，选择保存在浏览器；主内容不设全局最大宽度，桌面不渲染全局顶栏。设置分类在桌面纵向排列，手机使用横向导航；采集页采用紧凑的列表与详情布局，工作流编辑可收起 AI 助手，聊天占用可用视口高度。

原生复选控件沿用浏览器语义并继承主题强调色，占位提示使用共享的可读辅助文字色。会话历史中同名条目额外显示已有记录数，完整日期和时间可从条目提示查看；不为区分条目读取完整会话，也不展示内部 ID。上报入口为空时直接说明接入步骤，已有入口时将这份重复指引放进“如何接入消息”的原生折叠，创建入口和复制地址仍直接可用。

手机固定导航已命名当前页面时，数据中心、来源发现、工作流和设置页的重复通用标题保留可访问语义而不再占一行空间；当前来源、发现任务和专题的具体标题继续显示。来源发现的切换、搜索与任务操作保持原位，不通过重建工作区来精简页头。

来源发现的任务列表在桌面展开，窄屏默认收起。跨越 1050px 时，桌面的默认展开不覆盖窄屏选择；用户在窄屏主动展开的列表和查询继续保留，正在列表内搜索或键盘浏览时也不隐藏焦点。选择任务后收起列表并按原有归属规则定位任务内容；恢复桌面再缩窄不会重新打开刚完成选择的列表。此状态仅属于已挂载的原生折叠，不增加浏览器存储或用户设置。

上报入口的关联来源从现有轻量目录读取，只使用来源名称、启用状态和入口绑定，不依赖完整来源统计。初始读取失败先说明重试方法，规范错误码保留在按需展开的详情中；重试只重新读取目录，不提交保存或重新处理。

专题内容区只呈现专题内容。侧栏专题行的管理按钮在悬停或键盘聚焦时显示，进入后使用侧栏之外的全部空间，并隐藏、禁用保留挂载的内容区；900px 以下保留手机导航；触屏设备打开导航抽屉后直接显示 44px 管理入口，无需悬停。较长关注目标默认预览，原生折叠可查看全文。专题名称始终打开内容，返回管理时恢复编辑草稿，返回内容时恢复阅读与查询。管理页保留「概览、数据来源、来源发现、工作流、运行记录」五个功能页签。概览以关注内容、关联数量、来源和更新情况解释当前专题；数据来源保留名称搜索、状态筛选、数量和采集时间；发现页保留任务、处理方式、周期、下一次执行和详情；工作流页保留完整关系图及进入工作流；运行记录保留对象、结果、时间及完整历史入口。AI 是补充的调整入口，不替代数据页面或对象详情操作。窄屏页签可横向滚动，来源数量和时间继续可见。

`topic-manager.ts` 负责概览，`topic-operations.ts` 负责各操作页面，`topic-session.ts` 共享一个专题管理访问内的元数据读取：同一路径的在途请求合并，20 秒内复用已读结果，刷新只使读取失效而不销毁已读页面；失败保留上次有效值并明确标记。专题、绑定或视图范围变化时清理旧范围。各页保持独立挂载，保存筛选、分页、滚动位置和工作流画布，返回对象详情后在原页面后台复核状态。数据来源页通过原生折叠保留工作流的采集范围和详情入口；较窄或较矮的容器首次进入时收起，宽且高的容器展开，状态刷新和窗口变化保留用户的展开选择。手机管理页省去重复的通用介绍，为具体任务和来源列表留出空间；短窗口的紧凑页头与页签在触屏设备上仍保留 44px 操作目标。进入管理的冷地址不预先加载隐藏的专题内容；返回内容或只修改名称/目标不会重建未变化的阅读器。基本编辑的取消、冲突重载和保存完成分别保留正确草稿/确认结果。

来源目录使用认证的 `GET /api/sources/catalog`，通过引擎/存储的 `listSourceCatalog` 只读来源状态及浅运行元数据，不扫描 collected_items 总量，也不读取采集代码或完整运行日志。目录不包含 itemCount/recentItemCount；界面不能用零冒充未读数量。来源每页 50 项，搜索与状态筛选覆盖全部已声明订阅范围；`GET /api/sources/metrics?ids=<uuid,...>` 一批最多 100 个 ID，返回精确数量与 24 小时新增数，当前页面只请求可见项。数量独立加载和重试，失败不阻塞目录/工作流/运行页面。默认 `/api/overview` 保留原完整统计，`sourceId` 参数供对象详情按单一来源读取；其他工作区的后台连接状态使用轻量目录，不再加载隐藏来源的内容和历史。来源分组调度仍按全部成员计算，不能因单一来源读取而改变计划。

数据中心也先使用轻量目录就绪，再独立读取完整统计。已有文章、来源切换与全文阅读不等待统计返回；未知数量显示未知状态，后续计数只合并数字，不覆盖较新的目录名称、配置、查询或阅读位置。没有已知总数时，内容分页按返回页是否完整继续，末页不足当前页大小才结束；已知数量恢复后继续显示完整总数。统计失败只影响统计提示，原有刷新可重试，不把有效目录和阅读误报为服务整体断开。

“加载更多”在读取中或确认末页后不可用时，只将它原先持有的焦点交给可见记录范围；较新的用户焦点不受影响。追加页读取失败保留已有记录与同一重试入口。数字迟到时不重建未变化的页脚，也不关闭已打开的条目菜单或删除确认；按住的分页目标同样保持稳定。

采集概览按卡片更新统计；刷新提示变化不替换未变化的异常筛选按钮。仍为同一个动作的卡片保留根节点，异常清除或目录为空时才移除原动作，并将其原先持有的焦点交给现有可见入口。

全站快速查找使用同一轻量目录，不要求用户先打开数据中心。初始目录迟到时，正在输入的查询可补出来源结果并保留输入焦点；用户已在选择结果或按住目标时不重建该列表。状态轮询没有改变可检索身份、名称或地址时也不重建结果。

工作流页共用已读取的任务、表、专题、发现和来源元数据，提供关系图/流程说明列表。状态刷新更新已有画布，不重置选择与位置；从详情返回后如流程版本改变，更新图并保留所选工作流。运行页将每个关联对象的最近一次执行按时间排列，支持类型、结果和名称筛选及 50 项分页；完整运行历史仍在原对象详情内。平台模块名不再决定必须依次经过的业务阶段，目录、状态、记录和调整入口各自保持清晰职责。

各功能页提供当前业务的上下文动作：来源页添加来源/调整关联，发现页添加任务，工作流页添加或复用流程，运行页检查更新。动作把真实专题和具体目标带入可编辑 AI 草稿，不隐式发送消息或执行写入；原对象详情及其手动配置/历史入口保留。空工作流状态也提供明确的创建/复用入口。全局 AI 入口作为辅助操作，页面主动作保留清晰层级。

整套管理性能验收按入口、每页首次进入、回切、对象详情/调整和返回、失败恢复及缩放分别记录，不能用某个接口或单个任务的暖缓存结果代表整套体验。真实本地 AI 资讯专题测得来源目录约 104ms 可用、当前页精确数量约 235ms 补齐，工作流节点约 129ms 可用，运行页约 68ms 可用；同一访问内回切的可操作内容约 5–11ms 可用。该次浏览器视口为 2112×1567，属于本地具体数据样本，不构成远程环境的时延保证。来源目录接口已从原全平台统计读取的约 6.1s 关键依赖中分离，单独读取目录约 126ms；完整配置、原始内容和历史执行证据仍通过原详情接口读取。

本轮重设计最终验收（2026-12-04）：`npm run check`、`npm test`（910 通过、5 跳过）、`npm run test:web`（1506 通过）及隔离输出目录的 `npm run build` 均通过。最后补充的专题产品验收 17 项、专题产品与阅读/缩放验收 56 项通过，覆盖数量延迟加载、全范围搜索/分页、五页切换、对象调整后返回复核、失败恢复、上下文创建草稿、双主题与 320–3840px 布局。已检查数量加载完成的手机/桌面截图；真实模型配置写入、远程网络和多用户负载不在这些结果的证明范围内。

普通编辑只提供专题名称和关注目标。保存使用当前版本并完整保留 researchTaskIds、taskIds、views 和 page；响应必须确认相同对象及递增版本。保存失败保留输入，迟到响应不能重开管理或覆盖另一专题。来源、更新和页面设计等调整通过同一个 AI 对话入口传递当前专题及具体要求，保留可编辑草稿，不自动发送或修改定义。基本表单不依赖操作摘要读取，已保存内容也不等待目录或管理状态。离开、重进和刷新按访问与请求代次隔离旧响应。

管理地址使用 `#topic/<id>?panel=overview|inputs|discovery|flows|runs`，基本编辑为 `panel=settings`，展示视图清单为 `panel=publish`。已有功能深链接保留各自页面、阅读参数和历史；不能为简化页面把它们全部归并到概览。`topic-simplicity.spec.ts` 验证简化表单保留完整配置、AI 意图交接、来源范围、状态失败恢复、焦点及 320–3840px 双主题布局；`topic-management.spec.ts` 与 `topic-editing.spec.ts` 验证内容隔离、悬停/键盘入口、草稿、保存和阅读返回；`topic-operations.spec.ts` 保留详情地址、历史、运行证据和过期响应回归。

验收（2026-12-04）：全站浏览器回归 1447 项通过，当前生产包的专题操作与尺寸恢复专项 55 项通过。覆盖五个管理页、来源筛选与完整指标、发现任务和运行详情、工作流图到可编辑步骤的往返、深链接、双主题、手机布局、长来源列表的阅读位置和过期响应。真实工作台另做 1920×958 下五个页面的只读检查，均可进入、无横向溢出且内容区保持隐藏。类型检查与构建通过；后端 837 项通过，5 项因 Linux/gVisor 条件跳过。AI 入口验证上下文与草稿交接，未以真实模型执行配置写入。

快速查找优先列出专题，再提供平台页面与来源，不承担内容检索或生成式问答。手机使用原生模态导航抽屉；手机使用 56px 固定导航栏持续提供入口和当前页面名称；主内容与焦点滚动保留顶部安全区，不再让孤立悬浮按钮压住文字。抽屉关闭仅在仍拥有焦点时返回入口；切回桌面时保留被移动到侧栏中的当前控件焦点。`⌘/Ctrl K` 使用原生模态框约束焦点。

`workspace-reflow.ts` 为数据源、发现详情与专题目录/正文保存尺寸变化前可见的焦点或阅读块，按新布局的滚动容器恢复；已滚出屏幕的焦点不覆盖当前阅读位置。恢复校验地址、节点和可见工作区，不把停在页首的页面拉进详情。原文弹窗继续保存段落；其他弹窗仅保留当前可见控件的焦点位置，读取/保存/关闭仍由各自模块管理。嵌套确认窗以当前焦点所属弹窗为边界，扣除边框及固定栏；栏内按钮不把自己的栏当作遮挡区；控件已在有效范围内时不重复scrollIntoView。上报底栏获得焦点时将底部scroll-padding恢复为16px，避免浏览器为原先的120px表单留白滚动背景。`workspace-reflow.spec.ts` 覆盖单双栏、精确断点、短屏、展开项、搜索输入与历史选择；正文回归包含仍有离屏输入框焦点的手动滚动。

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

概览读取失败只描述当前概览不可用，不把每次服务端错误归因为断网。初次读取失败不声称已经保留过数据；只有成功取得过概览快照后，才显示保留上次数据的提示。重新连接沿用现有只读入口。

采集概览按来源读取最近一次成功完成时间，`successful_runs_by_source` 是仅包含成功运行的 `(source_id, finished_at DESC)` 部分索引，用于避免为每个来源扫描全部运行历史。目录使用 `source_run_head` 覆盖来源、开始时间降序与 ID 降序。最近运行按开始时间与 ID 排序；成功时间仍取非空完成时间的最大值，两者不能混用。现有运行环境可并发建立同一定义的索引；初始化和测试继续只使用 `schema.sql`，不增加迁移版本链。索引不改变历史记录、精确数量或 API 字段。数据库查询的耗时改善须与真实 HTTP／页面验收分开记录。

### 查询、索引与后台维护性能

平台级性能改造以 [长期性能与资源架构设计](performance-architecture.md) 的成本模型、共同迁移路径和固定负载验收为评审入口；当前主目标为 2–4 核、2–4 GiB、约 1000 个来源。该文件明确区分源码基线、已测事实和待实现目标；不能将设计里的门槛或未来表结构当作已发布能力。单次查询修正仍由对应 stores/services 负责，整体收益必须同时核对吞吐、新鲜度、完整结果与资源成本。

`npm run bench:platform` 提供独立数据库、受信任 Linux 宿主和真实 gVisor 的可重复入口；参数、源码快照、清理和报告边界见 [性能基线运行说明](performance-benchmark.md)。当前通过的是完整性 smoke，尚未通过千来源容量矩阵；测量使用自有卷，不读 `.env`，不修改业务实例。

基线现支持 small/representative 历史初始化及数据库/后端合计资源采样，保留各自的原始口径、未上报值和异步统计覆盖；保留的合成运行排除出真实吞吐。small 数据档已验证，representative 全规模与持续压力仍不能宣称通过。根目录代码与并行回归需分别固定，不用边改边跑的结果替代版本证据。

新建专题复用逻辑表与任务数据存储，无须每个专题创建物理索引；新增能力或改变查询时，必须评审其过滤、排序、分页和引用路径。任务最近记录使用 `processing_data_recent(task_id, updated_at DESC, dataset, key)`，指定 dataset 时使用 `processing_data_dataset_recent(task_id, dataset, updated_at DESC, key)`；表记录的行级更新时间降序使用 `data_rows_recent(table_id, updated_at DESC, key)`。这些索引覆盖对应排序，不能据此声称任意 JSON 字段排序、升序混合排序或全文搜索已优化。GIN(value) 支持 JSON 包含条件，不支持 `position(lower(query) in lower(value::text))`；FTS 与字面子串条件以 OR 组合时，也不能仅凭存在 FTS 索引声称查询会命中它。新查询先用代表性数据验证计划，再决定是否需要新的通用搜索契约和索引，不能为具体专题加入宿主分支。

工作流变更清理默认每 30 秒运行一次，与业务调度频率分开。候选批次上限不等于目标表扫描上限：原 `DELETE ... USING batch` 可对百万级历史做全表哈希连接；现在把候选删除主键物化为有界数组，使用主键定位。保持订阅范围、onlyNew、游标和重试证据语义，变更记录的物理回收可以延迟，不延迟业务输入的提交或消费。`persistence-performance.test.ts` 验证代表性数据下的计划、跨批保留和排序分页，以及维护频率。

单列外键还必须有引用侧的有效前导索引，非空部分索引可覆盖可空引用的等值检查。性能回归从实际 PostgreSQL catalog 检查这项约束，避免新功能遗漏删除/引用路径。发现任务历史使用 `(task_id,started_at DESC,id DESC)`，任务结果按 `task_id`、表优先回执按 `sequence`、专题与发现任务关联按 `research_task_id` 建索引；只有 `(task_id,sequence)` 的回执主键不能覆盖按 sequence 的级联删除。

诊断先记录容器/虚拟机资源、统计时间范围、表与索引大小、统计估计和活动等待；只读计划用带超时的 `EXPLAIN (ANALYZE, BUFFERS)`，变更计划用 `EXPLAIN`。恢复/导入后重新核对统计，必要时对受影响表 ANALYZE；pg_stat_user_tables 的 n_live_tup 和累计扫描计数不能替代实测行数及区间负载。检查索引等价和有效状态，在线建删使用 CONCURRENTLY 并复查失败后的有效性。不得以扩大全局超时、删除历史或 VACUUM FULL 代替定位原因。具体调查、在线变更与尚待生效的配置分开记录，见 [2026-12-04 性能调查](research/platform-performance-2026-12-04.md)；维护义务由开发 Skill 的 quality reference 持有。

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

同一宿主的身份提交按上述三元组协调，查重与完成处于同一交接范围，再由目标连接锁保护实际凭据替换；登录、验证、刷新使用同一规则。等待期间取消或到期的结果不开始新写入。提交已确认返回 connectionId 后，后续读取失败不再把保存结果改成失败。封装数据按会话累计最多 16 MiB，SDK 宿主调用跨事件最多 3000 次；单事件输出最多 256 KiB，完整上限由 `platform_contract.authLimits` 返回。引用展开在拼接前检查，终态释放封装内容、Cookie 和协议状态；关闭同时清除会话到期与回执保留计时器。`npm run test:auth-lifecycle` 在一次性 PostgreSQL 17 中复验账号归并、取消/到期、提交结果和资源边界，不连接现有业务账号，也不代替真实站点登录验收。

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
- 基础 Prompt 在 `apps/server/src/ai/prompts/`，业务场景由 `apps/server/applications/` 中的应用包提供。

MCP 的整包资产响应（binary resource 或图片工具内容）最多 16 MiB，读取前根据文件元数据限制分配。`assets_get` 对非图片只返回元数据，不为视频/音频完整读取文件。较大媒体仍使用鉴权 `/api/assets/{id}` 的流式及 Range 读取。这个限制不降低采集归档的 1 GiB 单文件上限，也不替代任务图像输入的总预算。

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
apps/server/src/ai/prompts/  # base + chat 基础指令
apps/server/applications/    # 官方应用清单、策略源码和业务场景指令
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

当完整初始上下文估算超过所选模型窗口的一半时，Chat 保留基础与场景指令、语言偏好和必要手册的读取路径。必需文件仍先校验，按需使用精简工具组。普通窗口的内部 Chat 默认只注入 base/chat Prompt、overview、architecture/source-standard 两份必读规范、Skill 目录和 Chat 语言规则；任务型 Skill 在需要时通过 `skills_read` 读取。外部 Agent bootstrap、Chat、自动修复与自动调研均通过同一加载函数注入这两份规范，文件缺失或为空时明确失败；具体协议实现位置由 architecture 规范统一约束，避免只读取单个任务 Skill 时漏掉动态架构边界。首先只直接暴露常用发现/读取工具；通过 `platform_overview` 找到能力并调用 `platform_tool_describe` 后，后续步骤直接获得该工具的真实参数结构，也可继续通过共享的 `platform_tool_call` 调用。历史中的 reasoning 不再回传，旧工具结果压缩后回放；单次工具结果和上下文都有上限。默认预算为 40 轮 / 120 次工具调用，并设总 token 上限；超出后关闭工具并要求总结，避免多轮工具会话把完整 payload 反复计入输入 token。所有模型请求都携带与渠道无关的会话元数据（`session_id`、`x-client-request-id`、`x-session-affinity`，取自 pi 的 openai-completions 实现），值为 conversation ID，让支持会话亲和的服务端复用同一后端；未识别这些头的服务端会直接忽略。只有已核实的渠道才按 endpoint 主机追加专用头：`*.opencode.ai` 加 `x-opencode-session`（缺失会 400 `MissingSessionID`）、`api.kimi.com` 用 `KimiCLI/1.5` User-Agent（否则 403/429）、`api.x.ai` 及 OpenRouter 的 `x-ai/grok-*`/`xai/grok-*` 模型加 `x-grok-conv-id`、Azure OpenAI/Foundry 主机加 `api-key`。规则集中在 `ai/llm/provider.ts`，chat、压缩、修复和连接测试共用；不自建厂商注册表，新增渠道只加一条已核实的静态规则。System Prompt、工具顺序和 Skill 目录保持稳定，Web 同时显示缓存 token 和命中比例。

Chat 语言规则来自 `app_settings` 的 `ui_language`（缺省 `zh`，可选 `en`；`PUT /api/settings/language` 或运行中调用 `settings_language_set` 工具修改）：

- 显式偏好只由两种动作产生：前端切换器保存、Chat 中用户确认后保存。`ui_language` 一旦有值即视为“用户已指定”——平台与所有 agent 此后**永远不再询问或建议切换语言**。
- 未指定时（缺省中文）**不会在会话开始询问**。模型镜像用户消息语言回复；仅当用户用英文（已支持语言）书写时，在同一条回复里至多一次简短提议保存该语言；拒绝或忽略后本会话不再提。
- 用户输入平台不支持的语言（如日语）时：镜像回复且**不提及任何语言设置**。
- 禁止静默切换；未表达过的偏好不会被想象或保存。

该策略对齐主流 i18n 平台的检测链：显式选择 → 持久化缓存（i18next 的 cookie/localStorage 缓存与 NN/g 建议：“自动检测 + 提供显式切换入口，不要在入口打断式询问”）。开发 Agent 不参与此行为：developer Skill/框架代码始终英语。平台 UI 文案按同一语言设置切换；修复流程的用户可见字段（`diagnosis`、`needs_user` 理由等）同样按平台语言输出（`repairContext` 注入 `## Output language`），JSON 契约字段保持不变。

前端切换语言需要刷新时，先读取各组件已有的草稿状态；仅在会丢弃未保存设置、工作流／专题编辑或未发送内容时确认，取消不提交语言变更。草稿继续由原组件保留，不序列化凭据或草稿到浏览器存储。写入期间再次输入、导航或开始其他操作会推迟刷新，确认后的语言可通过原提交按钮“应用到当前页面”。启动时迟到的默认语言读取同样保留正在编辑的内容，旧读取不能覆盖较新的显式选择。

语言写入只有在响应同时确认目标语言及 `languageExplicit: true` 后才视为确认；显示值与隐式默认值相同仍需写入以记录明确偏好。每次显式保存沿用幂等设置动作，避免缓存快照覆盖用户的最新选择；界面已使用目标语言时保留页面而不刷新。响应丢失／不完整时保留输入和未确认提示，提供只读核对；不同快照或相同但未明确保存的默认值不代表先前写入已确认。后续匹配的明确偏好或新的显式写入确认后清除提示。

内容翻译的自动处理默认关闭。平台语言在系统设置中选择，翻译任务在「应用 → 已安装 → 内容翻译」中绑定。通过 `PUT /api/settings/translation` 或 `settings_translation_set` 绑定已启用、订阅文档采集事件并声明翻译工具的工作流。若设置 `onCollection.onlyNew`，仅处理本次启用后首次入库的文档。支持更新的工作流使用自己的订阅范围，按原文版本处理，关闭翻译后仍可运行其他处理步骤。见[新闻翻译任务配置](tasks.md#新闻翻译任务)。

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

「系统设置 → AI 用量」默认直接显示处理任务排名，顶部统一提供时间、模型和刷新控制，并展示已知 token、模型请求及成功响应计量率。成功响应计量率仅以 succeeded 响应为分母；失败、限流、取消/中断和进行中请求的未返回用量独立统计，不能混同于成功响应漏记。成功响应确实缺少用量时单独告警，保留原始 null，不以估算或零值冒充渠道计量。类型标签可切换交互聊天、专题发现、来源修复和连接测试，全部类型视图保留横向比较。默认排名只展示名称、已知 token、当前范围占比、模型请求和明细入口；「消耗 / 缓存 / 可靠性」切换比较指标。请求异常使用紧凑状态条，支持直接筛选失败请求；计量缺口告警独立于请求失败。沿「具体任务 → 节点 → 请求列表」在父级排名行下原位展开，父级与相邻记录持续可见，同级仅展开一个分支，点击原入口或分支标题的收起按钮关闭明细，完整指标和趋势按需展开。任务/节点层只展示汇总和下一级排名，不再另设「实际模型请求」卡片；展开节点后直接显示请求列表，不再设单次运行中间层或逐条诊断。列表只包含时间/场景、模型、输入/输出、缓存读取/命中率、状态/调用原因五列；请求较多时分页，不附带筛选工具栏、导出或完整指标与趋势。异常状态提示仍可直接打开当前类型的请求筛选。展开与收起保持阅读位置，加载中收起会忽略迟到响应；切换全局模型保留已选任务/节点；展开、收起、分页和请求筛选保持时间窗口，主动刷新或切换快捷时间才更新相对范围。任务和节点名称优先取真实运行快照。宽屏使用可用内容宽度，手机端将占比并入 token 单元格，保持名称、关键数字和操作入口可见。 排名每行仅保留名称旁带展开标记的一个按钮，移除与名称重复的明细操作列；Tab 直接进入下一条记录，收起仍返回原记录，触屏按钮至少44px。零调用类型也保留；有请求但 usage 缺失时显示未知，不能显示为零消耗或零命中。详细诊断字段保留在认证 HTTP/MCP 账本查询中，默认页面不再显示逐条诊断或技术信息展开。部署前执行 `npm run db:schema`，为现有数据库添加 `ai_model_calls`；服务启动会检查该表，并把上次进程遗留的请求标记为中断。统计从接入后开始，不回填旧对话汇总。

模型用量记录的终态写入由同一个 Promise 排空，收完响应与取消不会分别写入不同状态；结束记账失败保留未确认记录并报错，不把成功的上游响应改记成网络失败。Responses 的 JSON 与 SSE 终态分类一致：达到输出上限的合法终态仍记录其实际用量与停止原因，业务流程独立判断内容是否完整；明确的 provider failed 终态记录失败。

`GET /api/ai/usage/summary` 和 `GET /api/ai/usage/calls` 复用 AI 用量服务；MCP 对应 `ai_usage_summary`、`ai_usage_calls`，输入定义在共享工具中。支持 `from`/`to`（结束时间不含）、`module`、`phase`、`model`、`profileId`、`operationId`、`taskId`、`runId`、`nodeId`、`sourceId`、`status`；请求还可按 usage=complete/partial/missing、cache=hit/miss/unreported、extra=only 筛选，确认未命中不包含未知缓存。汇总分组为 module/phase/model/operation/task/node/source，其中 node 必须指定 taskId，趋势支持 hour/day 和 IANA 时区。默认近 7 天，单次范围至多 366 天；明细分页至多 100 条，支持时间、总量、非缓存输入或输出排序。页面仅保留请求列表与必要分页；完整字段和筛选仍可通过认证 HTTP/MCP 查询。

每次实际模型 HTTP 请求发出前创建记录，响应结束、失败或取消后完成记录。SDK 和原生客户端在同一网络边界观测，Responses 不重复记账；网络重试和工具协议纠正分别保留，按操作及逻辑调用关联。内部工具传播操作关联，处理任务保存运行、节点和逐条处理索引。响应状态描述模型传输，不能代替业务操作结果。记账失败不会重发已发生的模型请求；发起记录失败时不发送模型请求，结束记录失败时保留未完成行并报错。

输入包含缓存细分，输出包含推理细分，不重复累加。汇总为各字段已上报量，缺失字段保持 null；完整缓存桶缺失时不推算非缓存输入。标准字段及兼容渠道上报的 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 可用于读取/未命中计数。缓存 token 命中率用已知缓存读取量除以同组请求的输入量，请求命中率用命中次数除以缓存字段已知的有效请求数，同时展示覆盖率；不能平均单次百分比，也不能把缺失字段当零。用量估算和套餐余额不在此账本内。

请求明细只保存数值、配置名称快照、业务 ID、输入组成大小和指纹，不保存 Prompt 正文、请求头或响应原文。相邻请求的指纹比较展示指令、工具、设置、会话亲和及共同历史消息的变化；这些是本地诊断证据，不能单独证明上游缓存失效的原因。外部 MCP 客户端自身的模型调用和动态代码自行访问的第三方模型不在平台托管调用统计范围。

## AI 开发与回归

AI 代码在 `apps/server/src/ai/`：tools 提供统一注册和调用，官方包通过 [operations](modules/operations.md) 声明公开工具，mcp 是协议适配，context 读取同源 Skills/Prompts，agent 使用 AI SDK `ToolLoopAgent` 执行内部 Chat，repair 继续使用有界模型循环。业务提交仍由 source/auth/repair service 负责。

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

默认修复规则要求至少连续失败 2 次且持续 ≥4 小时。实例可修改此时间和次数判断。宿主保留其它准入检查（`interrupted` 不计入），最新失败码不属于已知不可修复类型（登录/凭据、验证码、限流、上游 5xx、访问拒绝、网络与代理、浏览器基础设施、平台中断），来源已登录；未知失败码按可能的代码缺陷尝试修复，不再要求历史成功。自动修复失败后退避 12h → 3d → 7d → 30d，最多 5 次；成功、用户修改代码/配置或失败码变化会重置（新失败码至少间隔 6h）。`unfixable`/`needs_user` 暂停自动修复，直到状态变化；模型/网络错误 1 小时后重试。

手动修复可以诊断任意失败（包括网络、风控和未知错误），不受上述门槛和退避限制。

修复选用的模型连接、模型名或凭据缺失时，等候 AI 诊断的自动任务不会逐个建立修复记录。来源或共享适配器更新后可先正式复跑当前版本，平台执行层故障也可复跑原配置。若复跑后仍需模型，则保留采集证据并标为「AI 诊断未执行 · 模型配置缺失」，这条记录不占用 AI 修复尝试次数。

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

Task definitions declare all node IDs, dependencies, code and tool grants. Nodes execute serially in topological order, with declared conditions and all/any joins; there is no parallel scheduling. Independent nodes may run in a deterministic order but have no implied data dependency. `ctx.steps` includes only direct dependencies. Task code has no native egress or host database access. The model can choose tools within one node; the actual calls are recorded as trace events. Maximums: 32 nodes, 4 active runs, 64 capability/tool events per node, 16 model rounds per AI invocation, 512 KiB per JSON input/output/result, 600 seconds per node and 3600 seconds per task. Each model request uses the configured request timeout; task/node cancellation also aborts it. Internal Chat has a separate ten-minute turn deadline, 40-round/120-call limits and a token budget, so a multi-step operation is not cut off by a single-request timeout. Automatic failed/interrupted runs follow the bounded retry policy with retained input and the current workflow definition; arbitrary checkpoint continuation is not supported. Completed writes and external effects must remain safe to repeat.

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

专题信息流的摘要与补充说明分别最多展示300和180个字素，并在实际截取时标记省略。标题、摘要、补充说明按完整文本判重后再截取；不删除可能改变含义的符号。默认推断的摘要字段在详情正文按其格式展示完整值，不再另加一份导语；显式配置的摘要仍位于导语，并按声明的Markdown或普通文字格式展示完整值；与标题相同的导语不再重复。信息流、普通目录与媒体目录通过`reading-fields.ts`仅合并格式和完整文字均相同的prose/Markdown区块，优先保留配置的摘要；只统一换行符与首尾空白，保留内部空白、大小写、标点和跨格式差异。相同值的普通事实字段仍分别回答各自问题，不按正文判重规则隐藏。正文中的链接保留下划线，不让嵌入阅读器的全局链接重置覆盖。被安全策略拒绝的链接仅保留内部文字与格式，不残留看似可点击的空链接。没有元数据、原页面或可用操作时不生成空的说明/操作栏与无主状态区，避免在正文前留下空白。操作执行后即使按钮因新状态消失，仍在当前记录显示完成结果；异步刷新不得把旧结果写到新记录。`reading-format.spec.ts`覆盖三类阅读器、中英文、320–3840宽度、主题扫描及不安全链接过滤。媒体卡片使用72字素标题和112字素的首句预览，详情标题与正文不使用列表截取；完整标题已表达的相同正文不再重复生成章节，也不把这种判重误报为没有文字内容。卡片文字区以一个原生阅读按钮覆盖点击范围，名称引用可见操作文字和标题，空媒体占位不再生成额外阅读按钮；图片切换与视频控件处于独立区域，图片切换按钮在粗指针设备上至少44×44像素。媒体卡片的空状态使用与固定深色舞台匹配的文字色。 每次打开目录弹窗先取消旧读取和媒体，再采用自己的布局；旧关闭事件若在新弹窗打开后才到达，不得清空新内容、取消新读取或恢复旧滚动位置。`card-reading.spec.ts` 验证组合字符、判重、完整阅读、原生焦点/名称、指针命中、独立图片控件、320–3840宽度与主题扫描。

普通目录详情的媒体区使用主题表面，其加载/错误文字保留对应主题颜色，不能照搬卡片舞台的固定前景色。只有格式有效的托管条目引用才创建媒体栏；确认没有可展示资源时，复用空状态类，将提示收为正文上方的一行，并让正文恢复可用宽度。失败仍提供独立重试。状态更新不重建正文、切换文本字段或强制返回离屏旧焦点；异步收栏按当前可见段落保留阅读位置，显式重试仍拥有焦点时揭示本地结果。恢复检查记录信号、地址、可见节点、当前焦点与视口，不干预其他模态框。Grid切换为纵向Flex时需显式恢复横向拉伸，不能沿用旧的对齐轴。目录的按钮、披露摘要与选择器在粗指针上下文中至少44×44像素；短屏原生媒体弹窗及其关闭/相邻记录控件仍需检查实际边界。`media-recovery.spec.ts` 与 `card-reading.spec.ts` 覆盖这些状态、阅读锚点、受控延迟响应和触摸模式。

图标按钮另由`icon-contrast.ts`补充检查：仅测量中心仍在视口中且可命中的启用图标操作，读取实际CSS单色前景与不透明背景，要求至少3:1。透明叠层、背景图片/渐变或其他无法确认的颜色单独记录为未解决，不推定通过。它不替代焦点、边界、hover状态和人工视觉检查，也不将axe的incomplete结果删去；每个已扫描状态输出独立的icon-contrast报告。跨主题检查结束后，先恢复主题与视口并等待有限动画稳定，再交给截图或下一段交互，避免将背景过渡帧误判为对比度缺陷。

长文排版由`reading.css`共享维护：信息流导语/正文、目录正文及来源富文本采用`min(70ch,40em)`的字体相对行宽，而不限制工作台导航、媒体舞台和关系图的宽度。无可展示媒体的普通详情与信息流详情围绕阅读列居中；真实媒体栏仍可并列展示。普通目录仅有一份正文时直接使用具名阅读区域，不生成单项标签栏；多份正文继续采用原生Tab语义与键盘切换。章节标签与正文首个真实标题相同时，复用该标题作为定位/焦点目标，不重复生成标题，也不删除作者正文。宽度只是默认排版选择，不等同于WCAG完整符合性。`contentBody`保留原生表格，将其放入带名称与Tab入口的局部滚动区域，优先用caption作为名称；预格式化文本有独立聚焦、横向滚动与完整代码内容，图片/视频保持内在比例。采集HTML的tabindex先剥离，再由宿主为这些阅读区域赋予0，不能借正文更改页面Tab顺序。手机目录由Grid切为Flex时恢复stretch，防止超宽子内容被外层裁掉。来源原文弹窗的关闭栏在滚动时固定，滚动定位预留顶部空间。`reading-layout.spec.ts`验证四类阅读器、320–3840宽度、原生表格语义、代码到表格的Tab/方向键、完整内容、图片比例、主题扫描及关闭后焦点；30px字体覆盖只证明局部文字放大，不能冒充浏览器UI缩放或真实辅助技术验收。`workspace-reflow.ts`还覆盖原文弹窗的富文本与普通文字：从当前滚动容器捕获可见段落/段内进度，排除固定关闭栏的旧焦点，按真实顶部边界恢复短屏控件。比视口更高的聚焦代码区按阅读进度处理；新焦点、替换后的记录或其他模态框优先，不能把弹窗恢复写到背景页面。`browser-zoom.ts`只在独立临时Chromium测试档案中加载无站点权限的本地缩放扩展，通过原生tabs.setZoom核验200%/400%视口、像素比例、来源/发现控件与原文阅读连续性，以及中英文、深浅主题下的专题搜索/编辑、模型候选选择、聊天草稿/发送与工作流代码保存；原生浏览器截图不使用CSS尺寸裁剪。它不安装到用户浏览器，且仍不能代表所有页面、其他引擎、真实辅助技术与字体偏好的完整验收。

来源阅读将首次/最近采集时间、来源条目标识和完整记录合并到一个原生details，默认收起；阅读原文仍是独立直接入口。摘要入口保留至少44px高度，长标识允许任意字符换行，记录值列采用minmax(0,1fr)，手机标签和值上下排列，避免320px下溢出或被挤成狭窄长列；不删除存储记录。`content.spec.ts`覆盖中英文、双主题、320/1440宽度、键盘展开/收起、完整值和关闭后焦点。来源详情仅在摘要不同于标题和完整渲染正文时另设摘要区；比较排除宿主附件说明，统一空白但保留大小写和符号。仅摘要的记录展示一份完整文字并保留状态说明，不能误删内联图片、附件或独立导语。`content.spec.ts`覆盖这六类内容在390/1440宽度下的阅读与主题扫描。尺寸恢复还覆盖设置、对话与专题编辑输入；短于420px的专题操作栏回到文档流。工作流详情在focusin时同步记录缩放前的锚点，再按实际滚动容器与顶部边界揭示可容纳的控件，并在下一帧再次确认焦点归属，避免保存后代码框部分裁切或旧焦点抢滚动。

普通聊天与工作流内嵌助手复用同一输入区样式：单层边框，输入与有效操作同排，文本区随视口限制高度；等待期间隐藏无效发送按钮，粗指针操作保留至少44px边界。展开助手时将其阅读区带入视野；首次显示且仍跟随最新内容时恢复到底部，收起前已开始阅读旧内容则保留位置。消息轮询检查实际聊天区域是否可见，不能依赖独立聊天页的显示状态，否则移动到工作流的同一正文无法刷新后台检查点。当前工作流编辑与输入草稿仍分别保留。聊天正文使用具名可聚焦区域，支持原生PageUp/PageDown阅读，空对话不提供无效Tab入口；工作流助手复用同一区域，从展开控件继续Tab进入。普通与内嵌聊天按实际可见段落保留缩放前的阅读进度；正文区域本身获得焦点时仍按段落恢复，不能只保存容器几何位置。离屏旧控件的延迟校正不能覆盖后来的阅读滚动；仍可见的控件继续按实际边界揭示。只有确实离开消息底部时才显示“回到底部”，恢复短对话或容器尺寸变化时同步核对。`chat-reading.spec.ts`覆盖普通／内嵌阅读、320与1600互换、原生200%／400%缩放、具名键盘入口、草稿与只读请求。聊天视图初始停在最新消息，加载较早消息时保留阅读位置；数据没有变化的后台刷新复用现有消息节点。富文本中的交互属性和外部嵌入资源在展示前移除，图片、文件及音视频只使用托管资源 ID。浏览器回归由 `npm run test:web` 构建并启动独立的 `4173` 预览服务，输出使用 `node_modules/.cache/omniweaver-web-<port>`，不与普通构建共享 `dist`，也不复用 `5173` 开发热更新服务。Playwright 截图和失败证据也按预览端口写入独立的 `node_modules/.cache/omniweaver-web-results-<port>`，不同端口的审查不会删除彼此产物；共享系统剪贴板的用例在其测试文件内顺序执行。

应用配置复用compact-dialog的居中自然高度，不继承文章侧栏的全高尺寸。上报表单在短于420px的视口中将操作栏放回文档流，并限制文本区的外部高度，完整代码仍可在输入区内编辑。`auth.spec.ts`和`report.spec.ts`的原生200/400%缩放用例覆盖中英文与双主题、草稿、顺序Tab、底栏按钮、保存失败恢复和嵌套放弃确认；320×180另验证确认按钮的完整命中范围。没有可复用应用时，标题、对话框名称与当前步骤使用简短的“配置应用”，提示填写凭证后继续授权，不展示不存在的选择；有应用时保留选择/复用引导与已有草稿行为。应用选择属于“新增登录”流程，不再与它并列。可复用默认应用或现有账号关联的应用，也可新增应用。账号详情可查看关联的 App ID；使用其他应用通过新增登录重新授权，已有账号和数据源绑定保留。应用秘密只提交后台加密存储。

契约/存储回归：`apps/server/tests/content-contract.test.ts`；浏览器消息、资源预览、安全及移动布局回归：`apps/web/tests/content.spec.ts`；多应用选择及隔离：`auth-setup.test.ts`、Web `auth.spec.ts`。

### Task trigger and inspector UI

TaskCard renders the saved trigger before the executable nodes, with edges to all roots. Editing it saves the shared definition with a revision check. Node descriptions/outputFields and datasets/columns/valueLabels are optional public definition metadata. The generic inspector renders real run data, keeps raw payloads separately and preserves dirty code/trigger forms while polling or switching result views. Historical trigger/code/settings remain read only. Known dynamic errors call ctx.fail(code,message); the host retains the safe message in TaskStep.errorMessage and fails the step without executing successors.

### Structured tables and workflow contracts

Table services live in tables/service.ts, bounded schema validation in tasks/json-schema.ts, and shared AI/MCP tools in ai/tools/{tables,network,components}. The same table service backs authenticated /api/tables and task tool calls. Tables use logical JSONB rows with host schema validation, not dynamically interpolated SQL identifiers. Schema edits and row writes share a per-table transaction advisory lock. The AFTER row trigger emits one committed change for a changed upsert/delete and updates its version; its internal version update emits nothing. Unchanged values emit nothing. data_changes snapshots survive row deletion until every subscriber claims them; disabled subscriptions retain their unclaimed inputs.

Processing contracts add input/output schemas, bindings, conditions, all/any joins, bounded per-item execution and table grants. The executor retains legacy collection context, adds tableEvent/runInput/item/index, records per-item failures and scopes per-iteration result keys. There is no automatic checkpoint replay. Anonymous task browser sessions are run-owned and cleaned up even on persistence failure. HTTP tasks use the existing broker, never a guest connector or secret-bearing source context.

Collection subscriptions can set `onCollection.prioritySourceIds` without changing the ordinary cursor or source membership. Priority receipts are written atomically with the run snapshot and removed with their underlying collection changes. enabled is the only automatic-run switch. Failed/interrupted automatic batches schedule at most two retries after 5 and 25 minutes, alternating with new inputs; manual debug runs and explicit cancellations do not retry. retry_at and retry_attempt keep this state in processing_runs across restart. tasks_run.retryRunId explicitly retries an unsuccessful input using current code without moving the subscription cursor; collection scope is rechecked and table inputs retain their immutable snapshots. Retry provenance is stored in processing_runs.retry_of_run_id. ctx.retryOfRunId passes retry intent into dynamic code so a negative cache cannot suppress the new attempt. The Web separates automation on/off from run outcomes and exposes the same action as “重跑这次输入”.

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

Legacy settings panels with their own heading/body spacing do not add a second card gutter. This gives form fields the available panel width while retaining the independent spacing of credential, report and usage layouts. Compact page-heading changes preserve input focus, drafts and text selection through both sides of the navigation breakpoint.

## Verified maintenance experience

The development Skill quality reference owns the workflow for turning verified incidents into maintained code, regression tests and canonical operating guidance. Do this during the correction, rather than leaving the lesson only in chat. Keep instance preferences and dynamic implementations in database artifacts; shared guidance records reusable decision criteria with explicit scope.

Internal Chat and external MCP share `platform_feedback_list`, `platform_feedback_get` and `platform_feedback_save`. The shared service stores bounded observations, recommendations, evidence references and revision-checked dispositions in `platform_feedback`. Summary listing is paginated. A resolved record requires an explicit outcome and verification; an applied outcome also requires maintained targets. These are recorded claims for maintainer review, not a code-change detector. Feedback remains local untrusted data, is not installed as instructions, and is not uploaded upstream. Developers review relevant records while changing a module, verify them independently and publish generalized improvements through ordinary repository review/releases. No additional workflow, agent role or automatic instruction rewriting is involved.

Workflow data-flow rendering uses explicit `dataFlow` business handoffs plus publisher/subscription bindings. Permission grants alone do not establish a dependency; static code matching is not the graph's source of truth. Shared-table writers, scheduled readers, topic content endpoints and source ancestry use the same projection helpers. The summary API returns compact handoff declarations, avoiding eager loading of every workflow's code/history; selected details load on demand. Keep trigger connections distinct from data reads, retain external scoped boundaries, and preserve camera/drag state as observed statuses update. `lastAutomaticRun` preserves the automatic evidence independently of later manual diagnostics.

Calendar processing schedules use a typed daily/weekly/monthly local clock with an IANA zone. The host computes occurrences with cron-parser and atomically claims a due timestamp with its run insertion. It coalesces downtime to the latest missed occurrence, advances the next calendar time before execution, and retains scheduled occurrence evidence in processing_runs.schedule_event and the isolated task context. Manual runs and unrelated calendar metadata edits do not shift the deadline. Calendar failure/restart preserves the planned occurrence and schedules only the remaining bounded delayed retries; retries do not shift the next calendar time. Topic edition windows remain dynamic code; use the recorded planned timestamp for late dispatch. The same contract is available in MCP/Chat and the existing Web trigger editor.

Graph presentation separates real trigger links from storage and presentation data links; read-only workflow associations stay in details rather than being laid out as execution dependencies. Disconnected components have named boundaries and direct navigation; selection traces ancestors and descendants separately so sibling branches are not mistaken for part of the selected path. Chain focus hides unrelated nodes with an explicit count and restores its entry camera. External ownership uses borders/labels rather than reducing text contrast. Mixed trigger/read connections retain separate explanations. Step polling updates node/edge models in place; only definition changes rebuild the canvas. Graph CSS must not apply legacy blanket SVG sizing to React Flow edge containers. Browser regressions verify visible SVG dimensions, restored layouts, directed chain focus and mounted-node/camera preservation during polling; DOM path counts alone cannot prove that an edge is visible.

The relationship map scope stays a native select with the shared dropdown arrow and reserved text padding; its local surface color must not reset the arrow image. Scope/actions float inside the canvas. The drawing layer keeps the full canvas bounds; only actual controls mask it or receive pointer input. Gaps within and between control groups stay transparent and allow canvas panning. Do not inset the drawing layer to reserve an entire toolbar row. Canvases up to520px give scope its own row so zh/en built-in scope text remains readable; actions use the next row. Coarse-pointer toolbar selectors/actions and shared canvas controls are at least44px. Frame captions are noninteractive labels that allow background panning. There is no separate chain-navigation row; zoom and fit use the shared canvas controls, whose bounds stay stable as the canvas zoom changes. Focus traversal and scope changes are fixture-tested; the current headless native-menu key limitation is checked against a minimal unstyled select and is not replaced with custom select key handling. The relationship map defaults to the execution mainline. A topic includes its linked workflows and required trigger ancestors; unrelated readers and external downstream consumers remain in node details. The data-destinations toggle adds storage, write and display links within the same workflow and entry-point scope. In both states, connection captions appear on hover, selection or keyboard focus rather than covering fitted nodes; expanded destinations remain available as nodes and connection details. Canvas camera actions stay disabled until the mounted viewport and its initial framing are ready; first interactions cannot be silently ignored or overwritten by a deferred initialization. Fit checks wait for the actual rendered hit geometry. Opening the global map uses the existing first-chain framing: show that chain when it fits readably, otherwise center a processing node at 85% rather than showing only an offscreen trigger path. Explicit workflow context takes precedence; later declarations and returning from details do not restart this initial camera placement. Whole-map fitting measures the current toolbar, canvas controls and visible minimap, reserves their occupied area, and can fit below 10% for larger graphs. Zoom controls share the 1% lower bound, while chain navigation and selected-node centering retain readable scale within that same clear area. Explicit map and workflow-detail refresh/retry focus the initiating button before disabling or replacing it; completion restores that owned focus only while no newer control has taken it. Background reads do not claim that intent. It does not restore an exhaustive dependency graph. Collection origins with identical source/content-kind scopes share one visual entry in both states without combining filters, acknowledgements or cursors. Regression coverage verifies stable scope and shared origins across the toggle, distinct processing/storage/presentation shapes, saved action captions, manual branches and complete input/output inspection. Use a representative real workflow to assess comprehension as well as fixture correctness; an agreed explanatory sketch is a visual acceptance reference, not executable run evidence.

Collection entries resolve source IDs through the public overview summary and display restricted channel names in the graph and inspector. Empty sourceIds explicitly means all channels, including future channels. Name-load failures and missing IDs retain the saved restriction with an explicit fallback; they never imply an unrestricted subscription. Shared event origins retain the full identical channel scope while subscriber filters and cursors remain independent.

Workflow and step descriptions use the existing saved description fields. Graph cards expose a short readable purpose below the title, with bounded text and access to the full description; missing purpose is explicit. Keep purpose text and node dimensions synchronized; full inputs, outputs and run evidence remain available in details without crowding the overview or disappearing during status polling. Operator authoring semantics live in omniweaver-overview references/tasks.md; presentation acceptance lives in the developer quality reference.

模型来源编辑器保存名称、Endpoint、密钥、协议、适配器选择、代理与请求超时，不选择模型，不执行模型生成验证；保存来源时 model 可省略。具体模型只在日常／高能力分配区选择，路由保存会验证来源与模型均已指定。来源未选模型时不能用于生成。旧配置中的 model 为已有显式绑定保留；新工作流优先使用用途分配。

模型分配区按日常／高能力分别展示来源、模型、列表加载／刷新和显式工具调用验证；验证不保存分配，也不修改来源。来源编辑时保留尚未保存的分配草稿，返回编辑器会清除旧保存状态，移动端模型输入独占一行。 日常、高能力与决策模型共用可搜索选择器：打开时展示完整目录，已保存的模型名不作为初始筛选词；只有新的输入才筛选，重新打开恢复完整目录。支持方向键、Enter 选择、Escape／Tab 关闭及手动模型 ID，目录加载、失败、空列表分别提示；刷新或迟到的目录响应不得覆盖分配草稿或切换后来源的列表。弹层置于浏览器顶层，并按可视区域调整方向与滚动高度。

模型分配布局依据实际表单宽度调整：空间充足时来源、模型和推理强度按列对齐，再扩大时将用途说明放在左侧；窄屏自然堆叠。刷新列表与验证并列于各自用途的操作区，继承日常模型时同时隐藏，未配置来源时不可刷新。模型来源仍可独立编辑，未配置的决策模型默认折叠。回归覆盖中英文、侧栏分列前后、首屏保存位置、触屏目标及原生浏览器缩放。

模型设置的任务例外使用真实任务／步骤名称和模型用途选择，不要求用户输入内部用途标识、UUID 或匹配语法。任务列表按需读取，步骤通过任务详情读取；名称只用于展示，保存仍沿用服务端的稳定作用域。现有 AI 自定义用途保留并可恢复自动分配；列表读取失败不得删除已有设置。

模型例外的选择器区分宿主平台功能、未关联专题的“平台与独立流程”和按专题分组的工作流，并显示保存的流程说明。分组依据任务实际专题关联，不按名称前缀推断共享所有权；未关联专题也不自动等于共享平台能力。实例工作流的名称与说明通过任务服务修改，不能把实例名称或判断逻辑硬编码到宿主。

工作流 scope 是定义 JSON 内的可选展示归属声明（platform/other/example），不增加数据库列、不授予权限或改变调度。列表投影该声明，平台与其他分类不再根据无专题关联推断；专题关联独立保留。任务详情以原子 rule 操作修改单个模型偏好，整个任务与步骤分别设置，保留其他偏好；全局设置仅汇总已有例外，不要求浏览全部任务。近 30 天实际模型记录按 taskId 从 AI 用量账本读取，无法读取或未上报时明确显示未知。

### Assigned reasoning and optional decision model

Model routing supports everyday, advanced and an optional decision assignment. Configure `decisionProfileId` and optional `decisionModel` before selecting `decision` in task/node rules or dynamic AI calls; missing decision configuration fails explicitly. Advanced still follows everyday when unbound. `generalReasoning`, `advancedReasoning` and `decisionReasoning` default to `auto` (no reasoning parameter). Explicit strengths are forwarded as Chat Completions `reasoning_effort` or Responses `reasoning.effort`; model/channel support must be verified rather than silently changing the owner preference.

### Workbench usability acceptance

Legacy technical-only model-error lines use the existing classified outcome and recovery guidance instead of repeating an error code as the default summary. Their complete diagnosis remains in the existing disclosure in both source records and conversation reports; stored history is unchanged. Explicit report summaries/next steps and actionable steps already present in a legacy diagnosis take precedence. Unrelated source errors and committed-change verification failures retain their own meaning rather than being relabelled as missing model configuration. Browser coverage checks hidden/default versus expanded evidence, authored overrides, language, widths and native zoom.

Source repair records and conversation repair results share direct model/proxy settings links derived from the observed repair outcome/report. Model interruption or unavailable configuration exposes the model connection entry; an explicit proxy finding exposes proxy settings. Other failures do not acquire speculative configuration actions or an empty action strip. These are native navigation links, so opening settings retains the original history entry and browser Back returns to the source repair tab or conversation report. Opening recovery settings does not rerun repair, test a model or save configuration. Legacy diagnosis classification still uses the existing shared repair presentation rules; blank API-key fields alone are not readiness evidence.

Historical conversation repair cards update from the lightweight source catalog when it arrives. Their rendering and message cache use the same latest run evidence from catalog and workbench snapshots; a confirmed missing source removes the current-run annotation. The original diagnosis remains historical, and omitted catalog counts are never treated as zero or used to mount the hidden data-center inventory.

The shared shell and collection/discovery workspaces support widths from 320 to 3840 CSS pixels. Discovery keeps its task search and independently scrollable list beside the detail pane on wide screens and above it on narrow screens. Candidate verification failures lead with a readable explanation; mapped diagnostic codes remain available in a native disclosure, including execution timeouts, without implying that the source passed verification. Collection uses a bounded vertical source list on phones so search and selected-source details remain reachable with large inventories. Page changes reset document scroll; intra-page reading navigation retains its existing restoration behavior. Collection tabs support arrow keys, Home and End, and the skip link focuses the main workspace without changing the route. If a focused control reaches an inner scroll limit but still crosses a viewport edge, the shared reflow helper can move the outer document as well. Open dialogs retain their own scroll ownership and must not move the background. A pending resize reveal of a focused control yields to a newer reading scroll that takes that control offscreen. Native scroll clamping and browser zoom retain their focused-control reveal; gated-frame and native zoom regressions cover these distinct cases.

Storage source search filters the current inventory locally without resetting retention drafts. Long source inventories scroll within the existing named table region, with sticky column headers and line-height-based focus insets; short inventories retain their natural height. Empty inventories omit source search, sorting and per-source policy guidance while retaining global retention settings and refresh. An unmatched search in a populated inventory keeps its controls available. A confirmed empty refresh clears the now-inapplicable query, preserves the sort preference and restores owned focus to refresh when the source disappears. Failed reads retain the previous inventory and query. Verify late-row selection, return after refreshed detail, first-row focus below the header, filtering and native zoom. Empty filtered topic views offer a direct reset within the selected view. Embedded catalog views reuse the topic heading. Network rule fields follow the shared theme and settings actions retain their natural width. The usability regression suite exercises populated discovery lists across breakpoint transitions, local filtering, keyboard navigation and document scroll. Existing reader, settings, authentication and workflow browser suites remain required; visual review of populated runtime pages complements fixture coverage.

Source detail keeps collection and schedule controls visible while configuration, credentials, proxy and deletion live in an in-flow maintenance disclosure. Overview shows persistent errors as a direct source filter rather than repeating the enabled-source count. Refresh preserves the current source's expanded maintenance and focused control; selecting a different source closes maintenance. The source list reuses unchanged markup and restores keyboard focus when live status changes. Large source inventories are one single-select listbox with one roving Tab entry. Arrow/Home/End and prefix typing browse without activating; native Enter/Space opens the focused source through the existing selection path. Focus and aria-selected stay distinct, and Tab reaches the opened source's stable focusable heading instead of traversing every row. Re-entry favors the selected visible source; filtering preserves the opened detail and chooses a usable entry when it is absent. Polling retains a surviving focused row; removal returns to search without selecting another source. Loading, unavailable and filtered-empty lists use a named region so recovery buttons are not placed inside an option-only listbox. Concise keyboard help sits directly between the filters and choices on both narrow and wide screens, replacing the redundant polling-interval footer. It is visible before the first choice, rather than below a long list, and hides when there are no choices. Option names retain all visible text, including status/metadata, without an ARIA label that discards visible words. This is verified with large fixtures and requires separate spoken assistive-technology acceptance. Responsive acceptance checks the list's available width as well as document overflow. Collapsing the sticky source browser during deep reading transfers its now-offscreen summary focus to a fully visible content action without scrolling. A still-visible summary retains focus, and a newer focus choice wins over the queued native toggle. Only a successfully read empty inventory auto-expands the source browser: an unavailable initial overview cannot consume compact reading space after recovery. Explicit expansion remains intact through later failures and retries.

Source-item action popovers follow their still-visible trigger through scroll and resize. Delayed native focus-scroll events reposition the menu instead of dismissing it immediately after keyboard opening. Removed, hidden or off-viewport triggers dismiss the menu; native Escape and outside-click dismissal remain. The same geometry owner serves opening, scroll and viewport reflow.

Selected-source document lists show one date: publication time when supplied, otherwise an explicitly labelled collection time. Day-precision publication dates remain dates, including in the native time element. Compact layouts keep that date visible. A missing author no longer repeats the selected source name on every row; explicitly supplied author/publisher fields and summary, archived-video and translation labels remain. Full first/last collection timestamps stay in the existing record disclosure. At 900px and below, the global collection metrics start in a native disclosure with a visible attention summary, leaving more room for reading. The mobile navigation bar supplies the visible page title while the main heading remains accessible; this also applies to the generic Settings and Workflows headings at the 900px navigation breakpoint. Object titles and section headings remain visible. The redundant source-page instruction is removed. Explicit disclosure choice survives refresh and breakpoint changes; a focused metric keeps its visible owner during reflow. Metrics retain their DOM across identical polling results, restore owned filter focus after changed counts and hand off to the overview or add-source entry when the action/inventory disappears.

Source configuration opens with a loading state, aborts dismissed reads and supports retry in the same dialog. All dismissal paths protect unsaved fields; pending-write dismissal explains that closing does not undo the request. Saves capture and lock their submitted form and source. A malformed or wrong-source acknowledgement retains the draft as an unconfirmed outcome, with a native new-tab link to review that exact source without replacing newer input. Known validation/size/busy rejections use readable guidance; an earlier uncertain write remains uncertain. Confirmed responses update configuration metadata before overview refresh and name the saved source even if that refresh fails. Older overview snapshots cannot roll back confirmed fields while independent removals and runtime state still update. This is client reconciliation, not a backend optimistic-concurrency guarantee. Browser/runtime and JSON settings remain under Advanced configuration; invalid JSON syntax or object/dependency shape reveals and focuses the offending field before any request. The dialog measures its sticky footer for scroll padding, cleans that observation on close and retains newly focused feedback/review controls through viewport changes. Delayed close and save completions preserve a newer form or visible focus owner. Collection log refresh preserves expanded evidence, log scroll and summary focus.

Workflow editing distinguishes refresh from discard: refresh retains node and trigger drafts, a visible inspector notice identifies unsaved changes, and only the explicit discard action resets them. Revision conflicts retain drafts and lead with recovery guidance while keeping the diagnostic code expandable. Save/start/cancel buttons show pending state; actions wait for an in-flight read rather than silently ignoring a click. Step and trigger saves lock their submitted controls and editing target, including clean saves and late source-catalog reads. Successful saves adopt the returned task revision before exposing further edits; an unconfirmed response retains the draft. Native and advanced JSON validation reveal and focus the owning field; remote save failures focus visible recovery guidance without dropping edits. Status polling reschedules while an operation is busy, so a long failed save cannot stop updates. Advanced disclosures keep usable pointer targets in the step and trigger inspectors. A failed initial list load offers visible retry without implying an empty inventory; removal from a refreshed list does not evict an edited card. Large dataset inventories fold below the primary destination description, and touch canvas controls retain usable target sizes.

Collection-trigger source scope uses an explicit all/specific selector and searchable checkbox lists; an empty specific selection cannot silently become all future sources. Filtering is view state and preserves hidden selections without dirtying the trigger. Saved choices lead the list for review; checking a choice does not reorder the active list or move keyboard focus. Optional source priority stays in a disclosure and offers only the current collection scope. Existing out-of-scope selections stay checked, visibly annotated and discoverable despite query filtering; saving reveals the owning field and requires explicit deselection or scope expansion. Unchecking a now-ineligible choice returns focus before its row disappears. Specific singleton/empty scopes hide new source-priority setup because it cannot change ordering, while existing selections remain available for review; clearing the last such choice advances focus to the recent-ordering field. Native validity mirrors the existing200-item source/priority limits without changing the host contract. Each checklist has one roving Tab entry, arrow/Home/End navigation, native Space checked state and explicit keyboard help; search updates the eligible entry without dropping hidden selections. Moving focus does not check an item or dirty the trigger. Source inventory reads update only the choice list, preserving editor fields and pending-save locks; failed reads retain saved bindings, offer local retry and never imply an empty inventory. Missing bindings remain visibly unavailable until explicitly replaced. Retry returns focus only while it still owns the interaction. Canvas-owned element/window resize handlers disconnect with their canvas and keep a focused inspector control visible when the pane switches between side and stacked layouts or the window height shrinks, without replacing the editor or changing its text selection. The inspector uses natural page height instead of a half-screen inner scroller; the code field adapts to short viewports, and the side canvas stays sticky while reading long details. Use overflow: clip on the card so it keeps its rounded clipping without becoming a spurious sticky scroll ancestor. Tab switches reveal/focus their actual navigation control, opening a different step reveals its heading, and close/Escape restores focus to the selected canvas node while retaining its draft.

Inspector reading continuity records visible content and relative progress within a partially read block, scoped to the selected node/panel/run. Reflow follows a still-visible input focus or transfers the reading anchor through the actual page/chat scroll owner; it does not return to an offscreen old tab. Ancestor clipping and hidden source rows are excluded from anchor selection. Canvas scroll/resize listeners share cleanup; detached task cards release their canvas on the existing poll lifecycle, late reads cannot remount it, and reattaching a retained card recreates the canvas without discarding its editor draft.

Resource editors keep drafts when catalog retry is needed. Closing during a pending write explicitly explains that dismissal does not undo the request; closing after its confirmed save needs no dirty warning unless another unsaved draft remains. Table selection clears stale rows and edit actions before loading another table; schema/row saves lock their submitted target. Record lists start collapsed and expose full values, including false/null and nested data, on demand. Schema saves adopt the returned definition/revision without another catalog read and retain a separate same-table row draft. Confirmed schema/row saves remain visibly saved when the subsequent record refresh fails; retry only rereads records. Malformed acknowledgements retain drafts and report an unconfirmed outcome. A change to workflow-published output hides stale record edit actions even if rows cannot refresh.

MCP metadata and credential writes report partial success explicitly. New connections allocate a UUID and use the existing PUT upsert; an unconfirmed retry reuses that UUID rather than creating another connection. Confirm the exact connection ID before sending its credential, and require the public hasToken acknowledgement before claiming credential success. A lost credential response leaves its result unconfirmed and retains the input. The optional-token helper describes external-service ownership, retaining an existing credential when blank and clearing it when the URL changes; it is a field description, separate from the accessible label. Closing clears the password DOM; an already submitted compound save can finish using its captured value, which is then cleared. Explicit save reveals the existing status region, while later responses preserve newer focus. Resource dialogs use content height with bounded scrolling; browser coverage includes both themes from 320 to 3840 pixels, short windows, long populated records, native 400 percent zoom and reachable feedback/actions. These fixtures do not establish real external credential acceptance.

Account remarks and report forms freeze the submitted fields while saving. Account management protects an unsaved remark on Close, Escape, backdrop dismissal and linked-source navigation; pending dismissal explains that it does not undo the request. Rename locks the submitted account's actions, validates the returned ID/remark, adopts that confirmed field directly and normalizes the input to the saved value without another catalog read. A late response can update its directory record, but only its still-mounted owning form may update a dialog title, controls or feedback. Rebuilt directory controls preserve newer keyboard focus; close-event focus restoration also respects a newer visible interaction.

Unconfirmed remark saves retain input and expose a read-only check through the existing connection GET. Checking displays the currently saved remark without replacing a newer raw draft or resubmitting the write. A mismatching snapshot or a known rejected replacement cannot erase earlier uncertainty; only the matching submitted value or a confirmed new save resolves it. Closing cancels a pending check. Directory refreshes preserve remarks confirmed since that read started while still adopting independent account deletions/status changes; do not discard a whole directory response to protect one field. Editing a remark again clears stale saved feedback. Account-to-source navigation opens source maintenance before focusing the login control. Browser coverage includes pending/rejected/accepted dismissal, cross-account late replies, concurrent directory reads/deletion, malformed acknowledgements, read retry/cancellation, short windows and independent Chromium native400percent zoom. Fixture coverage does not prove real credential acceptance or external delivery.

Report parser debugging retains each endpoint's mounted sample form, pending state and result across tabs and directory navigation while its code, mode and allowed parser headers stay unchanged. An unrelated endpoint revision, receive-status change or metadata-only save must not reset a sample or its pending request. Inputs lock while testing; editing a sample hides its previous result. When code changes, retain the mounted input form and clear its old result/error with a brief retest notice. Mode/header changes rebuild only the field shape, restoring common inputs and inactive HTTP/header drafts from the endpoint’s in-memory sample. Serialize only current controls; hidden binary/method/header values never leak into another mode. A changed configuration or removed endpoint aborts the old client request and only the current sample/configuration may publish results. This does not claim that client abort stops server computation. Reattaching the unchanged sample after a same-endpoint action preserves newer input focus and selection. Required parser code reveals its advanced section before validation focus, failed saves focus visible feedback, and modal scroll padding/margins keep sequential keyboard focus above the sticky footer. Endpoint and report-source writes share the existing report editor’s save feedback helpers: uncertain save outcomes retain drafts, readable guidance leads, safe code/message evidence stays in a collapsed disclosure, and a native new-tab link opens the exact existing endpoint or source address without dismissing the dirty form; a new endpoint still reviews the directory. Classify revision conflicts by the API error code even when its human message differs. A review link or a failed response must not silently update the expected revision, overwrite saved changes or trigger an automatic retry. Clear old diagnostics on the next submitted save; details render as text, including angle brackets. New-tab fixture reads are scoped to the test browser context; checking the original draft and request counts proves that review did not resubmit it. Parser editor, sample/result and populated receipt states have automated accessibility coverage.

Report endpoint details use the existing settings route with endpoint and tab query parameters. Opening a detail, selecting its tab and returning to the list keep a reloadable address; browser Back/Forward restores the same endpoint/tab, and locally cached parser samples survive that navigation. Initial inventory reads coalesce and resolve the current address after awaiting. An unavailable endpoint retains its requested address, hides dependent operations and offers refresh or an explicit return to the directory. Confirmed deletion replaces the current detail address with the directory. Focus follows the returned endpoint/tab only while the report workspace still owns it. A late endpoint action updates its original catalog record without returning from a newer endpoint or placing its error there. Re-entering the updated endpoint adopts its confirmed revision, and a same-endpoint tab remains selected through a successful action. List names provide one44px opening action; copying the URL stays independent, without a second arrow action. These are read-only navigation changes, not delivery or parser execution.

Report source creation opens immediately while its endpoint catalog loads. The name/filter draft remains editable; binding, copy and save controls wait for known catalog values. Reads retry in place, adopting an initial default does not mark the form dirty, and a missing saved endpoint stays unavailable until explicitly replaced. Source editing owns its original source read and catalog inside the dialog, with loading, cancellation and retry. Closing aborts those reads and restores the trigger; late responses cannot reopen the dialog. Friendly failure guidance leads, with technical details available on demand. Saved source targets and submitted fields stay fixed until completion, and failed writes retain the draft with visible feedback. The dialog returns the committed Source record rather than a boolean and leaves platform refresh to its caller; close handlers retain newer focus. Endpoint details adopt that record into their minimal linked-source list instead of depending on another directory GET. They announce the named saved source and provide one direct source link, even when the subsequent platform overview refresh fails. Browser Back restores the link focus only while that same retained entry and workspace still own it. Record source departure in the route owner before hiding the report view so native, keyboard and browser navigation share the same return intent. A focused title can remain document.activeElement briefly after its owner becomes hidden; treat that hidden focus as released while preserving any newer visible navigation focus. At narrow widths, keep the three endpoint tabs fully visible with wrapped labels in equal columns; native zoom preserves the active tab’s complete hit bounds after pointer/keyboard address changes. Data-center creation/editing announces the same confirmed outcome before refresh. The source address remains exact during an unavailable overview and its existing retry can recover it; no count or full source-summary state is fabricated from a creation response. No later read failure resubmits the source write.

Application setup opens immediately with loading, cancellation and in-place retry. Dismissed reads cannot reopen it, and a deferred close respects focus already moved to another control. Read/save failures lead with plain-language recovery; credential forms disclose only an explicit canonical error code, never arbitrary error messages that may echo credentials. Rejected saves retain typed values and return focus after controls are enabled. Submitted inputs are fixed until the request finishes; successful application writes clear the typed secret and remain visibly saved while the account directory refreshes. A failed directory refresh offers Retry and continue and only rereads that directory, without submitting credentials again. Once saved, Close and Escape remain available during the read; its late completion cannot start a dismissed login. Native400percent tests cover both themes/languages, and delayed-response tests await response completion before checking dismissal/focus ownership. No site-specific login branch or authentication contract is introduced.

宽屏账号目录提供与数据行共用列宽的列标题，窄屏隐藏表头并保留分组阅读顺序。中等容器宽度减少操作列占位，将凭据和关联来源并列放在账号身份下方，避免账号信息被挤成高而窄的一列。登录状态保留文字并使用轻量标记；需要登录的入口比已保存账号的“重新登录”和“新增登录”更突出，管理入口保留文字而不重复展示装饰图标。账号管理中的关联来源使用连续分隔列表，备注输入框跟随主题配色。桌面设置分类使用轻量侧边导航，窄屏保留可横向浏览的分类栏。网站图片使用固定浅色底，避免深色图标在深色主题下失去辨识度；图片失败仍保留原来的首字回退。

Switching between reuse and a new application keeps the new application's in-memory draft after its initial empty state. A new application requires its own secret even when its client ID matches an existing one. Closing the setup resets the form; no new credential storage mechanism is added.

Topic editors retain their mounted draft across platform navigation. Selecting another topic and reloading saved content after a revision conflict explicitly protect unsaved changes; a clean cancel needs no confirmation. Saves snapshot their topic/revision and inputs, expose pending state and ignore UI completion after a different topic replaces the editor. Regression coverage checks cross-page return, rejected and accepted switching, stale responses, transient save failures and conflict recovery.

Topics with multiple result views show named disclosures rather than repeating every configuration form. A single view and newly added views open directly; new/removal actions preserve useful focus and collapsing keeps drafts. Native fieldset legends do not float beside title fields. Invalid required fields and malformed filter/reader JSON reveal their owning disclosures before focus; request failures bring the error into view while preserving edits. A missing saved data table remains an unavailable selection until explicitly replaced. Editor-only document scroll padding keeps sequential keyboard focus above the sticky save bar, including its narrow-screen wrapping height.

Proxy and private-network forms lock their submitted fields and show pending feedback until the write completes, preventing repeated submissions and edits being overwritten by the response. This is a Web lifecycle constraint; server network validation and allowlist policy remain authoritative.

Settings reads preserve network-rule drafts and ignore older snapshots after successful proxy/rule writes. Translation inventories read the latest selected draft after awaiting, retain saved bindings on failed reads and offer local retry; a refresh cannot unlock a pending save. Initial network values stay disabled until their first successful read. The selected settings category remains within its horizontal navigation viewport after resizing and narrow-screen entry. Proxy copy describes custom/default settings without exposing database terminology.

One-off discovery fixes the submitted objective while creating and starting its task. Creation and start feedback name the task and keep the owner's newer page/selection intact. If creation succeeds but start fails, the task remains accessible for inspecting history and retrying the run. A recorded run can resolve an uncertain start response; retry never recreates that accepted task. Closing the input while work is pending hides the form without implying cancellation.

Long discovery names use bounded headings and list previews; the full name remains in the accessible heading and the complete objective remains in the research brief. One-off feedback uses a shortened task name and expandable error details so an unusually long goal cannot consume the phone viewport. Responsive regressions check height and recovery targets as well as overflow.

Search-provider configuration keeps unknown values disabled until its settings and connection catalog load. Closing the disclosure retains edits; tool reads have request identities so revisiting the same connection cannot admit an older response. Missing saved connections/tools stay visibly unavailable until the user chooses a replacement. Saves lock the submitted selection, retain drafts on failure and show local retry/confirmation feedback without closing the form.

Light and dark colors use explicit shared palettes. The development-only `@axe-core/playwright` scan covers WCAG-tagged control names, target size and contrast at phone and desktop widths in both themes. Coverage includes populated source/discovery pages, language/network settings, table/MCP editors, search-provider settings, account management/login, report directory/details/source creation, model assignment/provider forms, usage rankings/requests, repair settings, storage/cleanup, topic feed/reading/editing, workflow map/inspectors and completed conversation evidence. Reports retain violations and incomplete results as test artifacts; no rules or elements are excluded. Static scans wait for finite theme transitions with a bounded deadline while leaving progress indicators active. These scans complement the separate keyboard/responsive tests and do not establish full manual, screen-reader or user-study acceptance.

Reading cards and workflow nodes keep visible purpose/status in their accessible names. Decorative topic icons do not repeat an initial letter before the title. Each mounted canvas owns unique ARIA description IDs; connections use saved object labels instead of internal IDs, and keyboard guidance reflects the enabled actions. Canvas connection labels retain screen-space target sizes during zoom; transparent on-demand labels do not intercept pointer input and remain available to keyboard focus. Closing connection details or pressing Escape inside them returns focus to their trigger. Editor disclosure and secondary-action targets grow on narrow/coarse-pointer layouts. The workflow resource menu sits above canvas tools so every item remains clickable after target-size changes. Resource actions focus its visible summary before closing the menu and opening a native dialog, so Escape/Close returns to a usable entry for tables, components and MCP connections. Graph inspectors and the step-canvas heading keep independent stacking boundaries, so transformed node layers cannot compete with their actions. Cross-width accessibility scans retain target-size checks and verify the actual action surface with native hit testing.

### 工作流问题与原生对话

`tasks/questions.ts` 提供 task_questions_ask/get/list，共享工具在任务运行时校验所属 taskId。task_questions 保存任务内去重键、文字证据、原图引用、业务上下文和对话引用；创建问题及初始助手消息在同一事务中完成，不调用模型。原图只作为阅读链接，后续模型不会自动接收图片字节。原生 Chat 在保存 user UIMessage 后由 captureReply 读取该实际记录，按消息序号幂等更新最新回答；模型/工具输出不能冒充用户。删除对话只断开引用，保留独立问题与回答证据。Web 的 #chat/<conversationId> 可直达对应会话。

宿主不推断人物、不发送问题通知、不挂起任务。消息知识、特征规则、通知回执及按回答继续处理由数据库工作流实现；可沿用已有间隔检查，不增加队列或调度体系。等待属于正常业务状态。上线前执行 npm run db:schema；框架启动检查 task_questions 表。

数据表浏览沿用现有记录读接口返回的 nextOffset，支持按已访问偏移量前后翻页，并显示当前记录范围，不推算总页数。翻页采用已提交的查询，搜索框中新输入只有主动查询才生效；换表清空旧查询。相同表的读取失败保留原页、展开状态与编辑草稿，原位重试沿用失败请求的范围。不同表切换立即清除旧记录，迟到响应不覆盖新表或抢新焦点。记录编辑将键盘焦点移到现有编辑表单；保存刷新当前页与已提交查询，不把未提交搜索应用到刷新。`table-reading.spec.ts` 验证这些交互、真实记录范围、中英文与多尺寸、主题扫描和独立 Chromium 原生缩放。

工作台入口在应用模块载入前保留静态品牌与加载说明，JavaScript 不可用时说明启用要求。主模块加载失败时，entry.ts 在仍拥有启动区域的前提下显示简洁的中英文错误和“重新加载”，按浏览器当前地址重载并保留查询参数、片段和阅读入口；不自动循环请求，不展示原始异常。已挂载的页面与输入不会被启动错误处理替换。`startup-recovery.spec.ts` 通过阻断模块加载、延迟、禁用脚本和存储不可用验证这些状态，并覆盖双主题、多尺寸和原生缩放。

Web 构建关闭 JavaScript modulepreload，继续使用原有动态导入和 Vite 的 CSS 预加载：WebKit 在主模块预加载失败后，即使真实 HTTP 已恢复为成功响应，重新加载也可能继续复用失败结果。真实 HTTP 503→200 的浏览器用例验证恢复；关闭预加载的对照构建恢复正常。该选择让脚本在动态导入时请求，可能增加首次启动的 CSS 等待，不引入刷新参数或自动重试层。

聊天记录面板在断点切换后关闭时，CSS 可能先让原输入失焦，再触发 media-query 回调；面板自己的 focusout 在没有新焦点且面板确已隐藏时，将焦点交还可见的展开按钮。新输入、导航和其他界面的焦点优先，不用延迟强制回焦。`chat-reading.spec.ts` 覆盖返回桌面后的焦点、原段落、草稿与较新的输入焦点。

本地向量服务保留固定端点、单执行槽、四个总在途调用和原始 15 秒截止时间，协议响应在完整 JSON 解析前限制为 64 KiB；异常响应不会占住后续执行槽。此限制只针对向量协议包，不是正文/模型 Token 预算。

### 原生向量与事务专项回归

默认测试使用嵌入式 PostgreSQL 覆盖精确检索、旧匹配超过 500 条、字段投影、原子提交、源版本和表修订守卫。原生 pgvector 生命周期验证运行 `OMNIWEAVER_POSTGRES_SMOKE_IMAGE=pgvector/pgvector:pg17-bookworm node scripts/test-postgres-lifecycle.ts apps/server/tests/vector-native.test.ts`，它使用可销毁的独立数据库，检查极小与混合量级、旧 STORED 投影刷新和重复 schema 应用。投影格式升级仅重算派生列，业务 JSON、行版本、更新时间和变更事件保持对应快照。模型效果通过真实已配置通道另行验证。

## 共享采集器变更

通过 `POST /api/platform-adapters/{key}/validate` 或 `platform_adapters_validate` 提交候选 code。设置 asCollector 为 true 时，还会按采集器入口签名检查命名导出 collect，返回可供来源预览的 collectorCode。验证不会联系站点。分页使用 offset、limit 与 nextOffset，核对各页的 review 相同。保存时用 expectedReview 保护候选代码和调用方集合，用原有版本字段或 HTTP If-Match 保护共享实现本身。未传 expectedReview 的旧客户端仍有提交期间的并发保护。

## 官方应用发布检查

每个官方应用在 `apps/server/applications/<id>/manifest.json` 声明契约和三段版本号。发布脚本会把清单引用的操作指导正文也作为包内容比较。修改正文、默认策略、提示词或清单时同步增加所属包的版本。应用可携带独立的 workflow.json 模板，更新其内容需要同时提高模板版本并同步清单的 workflow.version。发布检查会校验引用、契约和客户代码编译。只修改用户实例、框架或其他包不需要增加该版本。

`npm run check` 检查当前包的结构、归属、依赖环和缺失文件。合并前运行 `npm run applications:check -- HEAD` 对比工作区与本地提交，正式发布时将 HEAD 替换为上次发行提交的完整 ID。CI 对拉取请求使用目标提交，对已有分支的推送使用推送前提交。新分支首次推送没有前一提交时只执行结构检查。首次加入的包没有可比较的旧版本。

## 动态策略的公共接口

策略的类型声明由 [policies/contracts](../apps/server/src/policies/contracts/) 维护。宿主代码不得导入发行目录里的实现。正式实例通过安装目录从 PostgreSQL 加载源码。策略以 `import type { Input, Decision } from '@omniweaver/policy'` 使用当前操作的接口。旧版直接声明类型的策略仍按相同的结构检查。工具 settings_policy_get 返回 declarations，供 AI 核对。

主工程 TypeScript 配置不解析应用包源码。`npm run check` 用执行引擎和对应的宿主声明逐份编译所有发行策略，禁止额外依赖。调整接口时还要同步运行时输入与输出校验、合成样例、发布检查和旧实现回归。

## 真实公开站点与本机模型验收

`npm run test:live-interfaces` 是主动运行的集成测试。下面两条命令独立执行，也可以组合参数。第一条访问公共示例站两次并核对入库记录身份。默认使用系统 DNS，显式选择 `--doh` 使用与本地部署测试相同的公共 DNS 服务，仍执行项目的目标地址和 TLS 校验。第二条使用已经运行的本机 chat-completions 服务，将端口和模型名改为本机测试值。模型服务应仅监听回环地址，关闭外部转发。

```sh
npm run test:live-interfaces -- --site --doh
npm run test:live-interfaces -- --model-port 8080 --model default_model --rounds 4
```

脚本不拉取模型、不读取 .env，也不连接实例数据库。使用一次性内存库和测试用 QuickJS 沙箱。站点响应不会送给模型。本机模型会接收合成文章、平台提示与公开操作说明。工具测试逐次比较随机值，不跳过失败轮次。另用原生 MCP 客户端写入随机名称，让内置对话读取并修改，再经 MCP 读回。此项测试只允许对话执行指定的临时入口改名，其余可执行操作限于白名单中的只读查询。翻译测试核对标题包含中文、正文主题和时间标记，并检查原文仍然存在。它不能替代人工翻译质量评价、生产容器隔离验证或站点登录验收。

[可选 JSON 适配器](../examples/json-model-adapter.ts.txt)只处理明确要求 JSON 对象的非流式 chat-completions 成功响应。整段内容必须恰好是一个 Markdown 代码块且能解析为对象。普通文本、工具调用、截断、拒绝、附带解释的内容及非法 JSON 原样保留。适配后通过只能证明当前组合可用。用原始连接与适配后的连接分别测试，避免误报模型原生能力。

### 独立身份服务联测

这里验证应用代表用户登录外部系统。Dex 充当外部身份提供方。测试从空应用目录安装外部账号与连接，读取 PostgreSQL 中的交换和续期规则，用动态登录驱动完成授权，再安装采集应用并绑定测试来源。动态采集器通过标准凭据接口访问受保护的用户信息，触发令牌轮换。测试核对入库结果和运行记录，停用账号应用后复用旧的凭据读取接口应被拒绝。凭据和已采集记录仍保留。未逐一执行其它官方应用。使用者登录 OmniWeaver、授权外部 MCP 客户端、应用能否调用某个操作需要分别验证。

使用 Node 24、Docker、支持 `-addext` 的 OpenSSL 和支持 bcrypt 的 htpasswd 运行 `npm run test:oidc-provider`。首次运行需要本机有[脚本](../scripts/test-oidc-provider.ts)固定摘要的 Dex 镜像或允许 Docker 拉取它。脚本生成一次性账号、证书和嵌入式数据库，只把容器 HTTPS 端口映射到本机回环地址。证书只在测试进程内受信任。容器使用只读根目录、匿名卷，无宿主目录挂载。结束时清理容器、匿名卷和生成的文件。

检查发现文档、证书主机名不匹配拒绝、授权码与 PKCE、平台回调及重复回调拒绝、身份绑定、续期凭据轮换和受保护资源读取。脚本使用专门的测试驱动和测试执行器，不能验证用户站点、浏览器验证码、生产凭据或增强沙箱。

同一 Dex v2.46.1 本地密码账号在关闭独立会话时，发现接口可用，授权码交换成功，续期请求在 15 秒后超时。改用内存或 SQLite 存储、推迟到登录后 32 秒发起请求仍能复现。联测显式启用 DEX_SESSIONS_ENABLED=true。这个结果只适用于该组合。排查时区分初次授权与续期，不能为通过联测重放可能已消费的令牌或关闭 TLS 校验。

### 应用装配与恢复验收

`node --test apps/server/tests/empty-platform.test.ts apps/server/tests/platform-assembly.test.ts` 使用临时嵌入式 PostgreSQL 和本机回环 HTTP。它验证启动、停用、重启、空库和缺表隔离，无需 Docker。使用 `npm run test:application-page` 验证工作台中的独立应用页面能真实提交和读回记录。

有 Docker 时执行 `npm run test:application-storage` 和 `npm run test:bootstrap`。前者验证组合包和单工作流恢复、原件版本、页面读权限、统计、同名重建保护。后者检查完整后端生命周期。持续集成使用与部署文件一致的 PostgreSQL 镜像，在一次性数据库中执行。

在 macOS 或 Linux 没有 Docker 时，如果已有可信的 PostgreSQL 17 安装，可将 `OMNIWEAVER_POSTGRES_TEST_BIN` 指向同时包含 initdb、postgres 和 pg_ctl 的绝对目录。然后运行 `npm run test:bootstrap` 或 `npm run test:application-storage`。两个脚本各自创建一次性集群，关闭 TCP 监听，使用独立临时目录内的私有 Unix 套接字，结束时停止并清理。无需传入原数据库地址或任何业务账号。默认仍使用 Docker。向量专项需另行提供匹配服务器版本的 pgvector 扩展。
