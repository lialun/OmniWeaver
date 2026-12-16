# 服务器部署与运维

本文面向单机自托管平台。使用初始化脚本时，新安装默认选择标准模式。已有实例继续沿用原来的配置、项目名和卷。升级不得重新运行初始化或自动更换执行模式。

## 首次启动与应用管理

全新数据库首次启动默认启用 AI 模型服务、AI 对话、工作流、外部账号与连接、数据采集、数据上报、AI 修复、内容翻译、调研和专题。启用功能不会自动配置模型、创建数据源或开启付费调用。若需要空平台，在首次启动后端之前将 `APPLICATION_PRESET=empty` 写入部署环境。此设置独立于执行隔离模式和机器资源配置。

从原来内置对话、模型和工作流的版本升级时，系统会给原有目录补齐这三个应用，以延续已有能力。已有的停用、卸载选择不会被重置。新建空平台可从商店安装 AI 对话，安装计划会带上 AI 模型服务。工作流应用可以单独安装，无需模型。

升级前执行本版 schema，确认 application_installation.operation_overrides 存在。此字段保存本机工具定制，初始为空对象。升级不覆盖定制。详见[工具的试算和合并](modules/operations.md#在实例里改工具)。

在「平台 → 应用 → 已安装」核对状态和版本。调研任务新增 research_tasks.revision，旧任务从修订 1 开始，客户端在修改和删除时需要提供已核对的修订号。升级时先按本文步骤应用 schema.sql，包含保存后台任务暂停选择的 paused_automations、保存本机入口名称的 view_titles 和记录内容排列的 view_sections 字段。若显示可更新，选择「检查更新」。有定制时可以打开待发送的 AI 对话草稿核对差异。停用后不再接受该应用的新操作，重新启用会恢复入口。停用采集前先逐个处理依赖它的上报、修复、翻译和调研。卸载保留业务记录、用户改动与单份对照原件。重装先恢复原版，再检查更新。应用的默认策略、场景提示词和操作指导从已安装包读取。模型设置可独立允许工作流、翻译和调研使用模型，修复设置仅影响修复。镜像仍包含其余原有业务实现。

升级前请备份数据库并应用本版 `apps/server/schema.sql`。新增的 `data_table_revision_floors` 保存已删除表名的最后修订和数据时钟，供同名重建时拒绝旧请求。只保留当前已删除表名的两个数字，不保留旧行或旧定义。同名表重建成功即清除该记录。

升级到包含应用管理的版本时，先备份并按第 6 节应用本版 schema，新增 `application_installation` 和 `application_packages`，包含独立入口可见性设置。工作流增加失败订阅时间和 source_failure 触发类型。已有库通过初始化前存在的平台表识别，首次导入延续原有功能。重启或重复应用结构不会重置选择。请核对来源、专题、工作流和停用状态。首次升级前在隔离副本演练，禁止清空真实库验证空安装。

本地开发环境可用 `node --env-file=.env scripts/rehearse-application-upgrade.ts` 只读演练当前结构的定义迁移。仅允许回环地址。脚本在内存库中用占位连接和上报端点维护引用关系，逐行核对来源、专题、调研、工作流、表定义、共享适配器和两类专题关联。业务记录、媒体、登录凭据和外部服务不在此演练范围。

### 单个应用显示存储结构不完整

若部分应用依赖的表或受检查的字段缺失，应用管理会标明受影响的应用。依赖该应用的入口和自动任务暂时不可用。平台保留安装状态和用户数据。先核对连接的数据库、备份和对应框架版本。误删表时优先恢复备份，单独创建空表无法找回业务数据。完成必要的结构升级后重启后端。核心存储结构缺失时启动仍会停止，避免在不完整的核心结构上写入。

## 同步应用商店

普通应用随安装镜像提供，也可以使用[商店同步命令](marketplace.md#从-github-发布和更新)把指定 Git 提交发布到下方的同一个只读发行目录。商店不会自行访问 GitHub、安装包或修改平台配置。

## 单独发布官方应用

可选。默认只检查镜像随附版本。需要独立发布时，管理员在可信的 Git 工作区执行以下命令，先检查全部官方包，再把每个包原子写入忽略目录 `.data/releases/`。正式发布请将 HEAD 换成上一发行提交的完整 ID。

```sh
npm run applications:publish -- HEAD
```

首次接入时，在已有的 COMPOSE_FILE 末尾追加 `:compose.releases.yaml`，保留原来的执行模式和其他配置。确认发布目录已生成，按原部署流程重建一次后端容器。该配置只读挂载发行目录。仅允许可信管理员写入，保护目录与发布环境。服务端不拉取 Git，也不接收对话中指定的文件路径。包校验检查内容和兼容性，无法证明发布者身份。

以后获取可信上游版本并重新执行上述发布命令即可，无需重新构建镜像或重启。打开「平台 → 应用 → 已安装 → 查找新版应用」，选择目标应用的「检查更新」。内置对话和 MCP 可以通过 platform_applications_list 发现同一候选。发布文件本身不会改变已启用的功能。初装仍使用镜像随附版本，用户明确升级后才写入 PostgreSQL。删除候选文件不会撤销已安装的更新。

单个 JSON 包上限 2 MiB。遇到文件损坏、归属错误或版本号复用，先修复对应发行包。其他应用可继续检查。框架新增的接口和原生页面仍需单独升级框架。

## 1. 环境与边界

- 使用 Docker Engine 25+、Docker Compose 2.24.4+、Linux cgroup v2 和支持多阶段镜像的构建器。标准模式需要私有 PID 命名空间、网络隔离、只读根目录、tmpfs 和 Unix 域套接字。
- 标准模式面向同一可信管理者。执行容器不接入 Docker 网络，不挂载宿主目录、数据库或 Docker Socket。四个执行容器分别负责采集、工作流、登录事件和模型转换共用的辅助调用、嵌套认证计算。每个容器同时只运行一份作业。管理器使用最小的文件和子进程管理权限，来宾进程降为 UID 10001 并移除能力。运行敌对代码、共享租户或要求每个任务单独隔离时使用增强模式。
- 默认镜像安装 Google Chrome 的路线面向 Linux amd64。ARM64 部署请先设置 `INSTALL_CHROME=false`，默认 Obscura 仍可按需使用；没有完成目标架构的冷构建和浏览器验收前，不宣称其全部浏览器选项可用。
- 建议先准备 4 vCPU、8 GiB 内存及可扩展 SSD，作为包含浏览器和并行任务的试部署预算，不是已验证最低配置或容量保证。只做轻量 RSS 可从较小配置评估；以实际持续负载、磁盘和 OOM 结果决定。不要把外层后端容器上限当成沙箱总量上限。
- 构建需要访问镜像仓库、系统包、npm 和已选浏览器的下载站点。增强模式还需下载 gVisor。启用本地向量服务需要下载经过校验的模型。
- Docker 之外仅初始化助手需要 `sh`、`awk` 和 `openssl`，不要求服务器安装 Node.js/npm。
- 平台是单 owner、单后端进程。不要通过增加后端副本来扩容调度。

验收用的隔离脚本可组合 `--empty`（空平台安装与独立工作流）、`--history-small`（合成历史数据）、`--soak-smoke`（小规模多轮）和 `--idle`（完成后另测五分钟空闲 CPU 与内存）。`--representative` 会创建百万条历史记录、25 万份运行快照和 10 万表行，仅在独立验收机上预留足够磁盘再运行。所有历史数据只用于提供存量负载，不计入已执行的任务数。

### 小内存试用

只用 HTTP 采集和远程模型时，全新安装可用 `sh scripts/deploy-init.sh --small`、`sh scripts/deploy-init.sh --2g` 或 `sh scripts/deploy-init.sh --4g` 初始化一次。创建后直接执行下一节的检查、构建和启动命令。三档互斥，均不安装本地浏览器，不要叠加本地模型。资源限额只包括业务容器。

4 核、4 GiB 档采用 `compose.4g.yaml`。目前已验证配置合计限制，实际吞吐需在具备相应资源的主机上验证。

2 核、2 GiB 档采用 `compose.2g.yaml`，后端 704 MiB，数据库 448 MiB，Web 64 MiB，采集执行器 256 MiB，工作流、辅助、认证计算执行器各 192 MiB。PostgreSQL 共享缓冲区 48 MiB，每次排序和维护操作工作内存分别设为 2 和 32 MiB。早期分配方案中，1000 个错峰合成来源及 100 个工作流单轮复测的七服务工作集合计最高采样为 820 MiB。没有运行浏览器或本地推理。采样不保证峰值上界。具体结果和适用范围见[性能记录](performance-architecture.md#千来源自动调度)。库扩展、历史数据量、应用依赖和站点响应时间都会影响可用容量。

```dotenv
COMPOSE_FILE=compose.yaml:compose.standard.yaml:compose.2g.yaml
```

1 核、1 GiB 档采用以下配置。

```dotenv
COMPOSE_FILE=compose.yaml:compose.standard.yaml:compose.small.yaml
```

这组配置给七个服务合计分配 1 核与 1 GiB 的上限。后端 480 MiB，数据库 128 MiB，Web 32 MiB，四个执行器各 96 MiB。它禁用浏览器镜像安装，适合小批量任务。不要同时打开本地 embedding。构建镜像、操作系统、文件缓存和 Docker 本身仍需要资源。大型 npm 安装、工作目录、媒体、长消息或复杂类型可能超过单项限额。遇到执行进程退出时，先查看 platform_runtime 里的 busy、limitBytes、workingSetBytes、oomKills，再核对任务错误和实际输入。标准模式每个执行器的限额也覆盖它的临时文件与管理进程。

`npm run test:deployment:standard -- --small` 使用独立项目与模拟上游验证这些限制下的短流程。测试中的数据库镜像为 PostgreSQL 17，不含线上 pgvector 扩展。它验证 Web 代理、来源采集、自定义流式模型协议、真实工具往返、代码和直接模型步骤、停止再启动后的状态。它没有证明 1 GiB 整机、千来源吞吐、浏览器、本地推理或长期容量。需要更多并发或浏览器时使用标准配置并记录实际负载。

使用 `npm run test:deployment:standard -- --thousand` 可以在合计 2 核、2 GiB 的七服务限制下运行一次合成数据检查。该检查分十批逐个创建、启动和核对一千个来源，不会读取或更新业务实例。手动执行一轮与持续的定时采集、真实网站等待、混合浏览器和大历史库负载分开验收。

## 2. 全新安装

取得一个完整的发布版本（包括未忽略的部署脚本和许可证），进入仓库目录：

```sh
sh scripts/deploy-init.sh
# 按需编辑 .env，设置最终访问地址或开启向量服务
# 检查配置，但不要输出包含密钥的完整 config
docker compose config --quiet
docker compose up -d --build --wait --wait-timeout 1200
docker compose ps
curl -fsS http://127.0.0.1:3000/health
```

初始化助手生成独立的 API Token、凭据加密密钥和数据库密码，将 `.env` 权限设为 `0600`，不打印秘密。已有 `.env`（包括符号链接）会被拒绝，绝不通过重新初始化轮换密钥。保管好 `.env` 的加密备份。也可手动复制 `.env.example`，分别填写 `API_TOKEN`、`SECRETS_KEY` 和 `POSTGRES_PASSWORD`；数据库密码只使用 URL 安全的字母、数字、下划线或连字符，助手生成的 hex 符合要求。

标准模式的新环境文件设置 `COMPOSE_FILE=compose.yaml:compose.standard.yaml` 与 `COMPOSE_PATH_SEPARATOR=:`。命令行若显式指定 -f，应依次给出所选配置的全部文件，包括可选的内存限制文件。使用 `docker compose config --services` 检查是否包含 executor、executor-workflow、executor-auxiliary、executor-computation，避免输出带凭据的完整配置。未选择内存档位时，每个执行容器默认限制 256 MiB，可通过 EXECUTOR_MEMORY 统一调整。请给编译器、浏览器、数据库和系统保留额外余量。容器上限不是实际占用。

增强模式仅使用 `compose.yaml`。受信任后端需要 privileged、私有 cgroup v2、loopback/ext4 和内部 Docker/runsc，不使用外部 Docker Socket。运行任务时独立创建 gVisor 容器。两种模式均要求 db、server、web，首次空库使用 schema.sql，已有库不会自动修改结构。缺失执行器时任务明确失败，禁止降级为宿主执行。

标准模式的来源工作目录在任务结束后将普通文件存入 executor-data 卷。支持最多 128 MiB、8192 个条目、目录深度小于 64，拒绝符号链接、硬链接和特殊文件。异常终止容器可能保留上一次完整快照。增强模式使用 runtime 卷中的磁盘镜像。两种卷不可直接互换。已有部署切换前先停止写入、备份、在副本中逐个导出并验证可迁移状态。没有通用的自动卷格式转换，不能只改 COMPOSE_FILE 后直接恢复生产调度。

默认访问 `http://127.0.0.1:8080`。数据库和管理 API 分别绑定 `127.0.0.1:5432`、`127.0.0.1:3000`，仅用于本机维护；数据库固定为服务内部 `db:5432`。宿主端口冲突时可修改 `POSTGRES_PORT`、`API_PORT`、`WEB_PORT`，不要更改容器内部端口；改变 Web 端口后同步设置 `PUBLIC_BASE_URL`。

常用配置：

| 变量 | 用途 |
| --- | --- |
| `API_TOKEN` | 平台 owner 管理凭据，Web 代理在服务端注入；不得进入浏览器构建变量 |
| `SECRETS_KEY` | 独立的 32 字节 hex/base64 加密密钥；丢失后已有加密凭据无法恢复 |
| `POSTGRES_PASSWORD` | Compose 内部数据库密码；原生开发使用的 `DATABASE_URL` 不覆盖此连接 |
| `PUBLIC_BASE_URL` | 最终访问 origin，如 `https://weaver.example.com`；用于 OAuth 回调等地址 |
| `WEB_BIND_ADDRESS` | 默认 `127.0.0.1`；仅在访问控制已经到位时修改 |
| `WEB_ALLOWED_HOSTS` | 额外允许的确切主机名/IP，不带端口；最终 PUBLIC_BASE_URL 的主机自动允许 |
| `INSTALL_CHROME` / `INSTALL_OBSCURA` | 构建时安装开关，修改后重新构建后端；对应浏览器选项不可再使用 |
| `PROXY_URL` | 服务端可达的可选代理，不要填容器无法访问的宿主回环地址 |

`DATABASE_URL`、`HOST`、`PORT`、`WEB_HOST` 中的原生开发配置不用于重定向生产 Compose 的内部服务。不要将 `VITE_*` 变量用于传递秘密。

### 只填写代理地址

在工作台「系统设置 → 网络代理」填写后端能访问的 HTTP、HTTPS 或 SOCKS5 代理地址。给需要代理的来源打开「通过代理」即可。默认无需额外的 DNS 容器、域名列表或路由器改动。使用容器时，`127.0.0.1` 指向容器自身。直连来源保留系统解析。

开启代理后，平台通过该代理向 Google Public DNS 查询目标域名，解析服务不可用时可改用 Cloudflare。解析服务可获知域名，查询不含页面路径、登录凭据或正文。发行包的 [解析上游清单](../apps/server/src/proxy-resolvers.json) 可由部署者替换，容器可将自有同格式清单只读挂载至 `/app/apps/server/src/proxy-resolvers.json` 后重建后端。也可通过已有的 `NETWORK_DNS=doh` 全局覆盖。自定义解析服务必须支持 HTTPS DNS JSON（A 记录）且有可用的公网引导 IP。

代理应允许与解析服务引导地址建立 HTTPS 隧道。解析失败不会改用直连，也不会放行私网或 Fake-IP。用 `network_diagnose` 对比目标和对照站，随后使用正式来源核对浏览器、图片、正文及后续调度。匿名首页的状态码不能单独证明登录采集是否可用。

## 3. 可选本地向量能力：仍使用同一个文件

在 `.env` 中同时启用：

```dotenv
COMPOSE_PROFILES=embedding
LOCAL_EMBEDDING=true
```

然后使用相同命令：

```sh
docker compose up -d --build --wait --wait-timeout 1200
```

启动顺序为 `embedding-model` 下载并校验 BGE-small-zh v1.5 Q8_0 权重 → `embedding` 健康 → 后端 → Web。下载服务成功退出是正常状态。权重保存在 `embedding-models` 命名卷；完整缓存命中时无需重复下载。下载失败或校验失败不发布半成品，修复网络后重试相同启动命令。

向量服务不发布宿主端口，运行于内部网络。镜像和权重 SHA-256 固定；模型更新需要同步检查宿主的 embeddingSpace、维度和调用契约，不应仅替换权重。当前向量容器上限为 256 MiB，其他服务不预设未经负载验证的硬上限。

启用此功能不切换数据库地址或卷，数据库默认已经带 pgvector。它提供向量计算能力，不会自动安装业务工作流或为已有内容生成向量。

关闭时将 `LOCAL_EMBEDDING=false` 并删除 `COMPOSE_PROFILES=embedding`，停止可选服务，再更新基础服务。保留模型卷即可下次复用；不要用 `down -v`。

`compose.embedding.yaml` 是已有开发实例使用的历史容量覆盖文件，保留是为了不破坏其实际启动方式；新部署不使用它，也不叠加 `compose.dev.yaml`。

## 4. 访问控制与公网

### 仅自己访问：优先私有入口

保持默认 loopback 绑定，通过 SSH 隧道访问：

```sh
ssh -N -L 8080:127.0.0.1:8080 your-user@your-server
```

本机打开 `http://127.0.0.1:8080`。也可使用受访问控制的 VPN/反向代理。数据库和 3000 端口不开放公网，防火墙/安全组同样应限制。不要仅依赖 Docker 端口发布后的宿主防火墙假设。

### 域名访问：HTTPS 和用户认证缺一不可

Web Nginx 注入 owner Token。允许访问工作台的人就能管理整个实例；Host/Origin 校验不是用户认证。设置 `PUBLIC_BASE_URL=https://weaver.example.com` 后，在可信的 HTTPS 反向代理中保护整个工作台。以下是已有宿主 Nginx 的单用户示例（证书和 htpasswd 文件由管理员准备，不放进仓库）：

```nginx
server {
    listen 443 ssl;
    server_name weaver.example.com;
    ssl_certificate /etc/letsencrypt/live/weaver.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/weaver.example.com/privkey.pem;
    auth_basic "OmniWeaver";
    auth_basic_user_file /etc/nginx/omniweaver.htpasswd;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_read_timeout 600s;
    }
}
```

开启前校验 Nginx 配置、证书续期和未认证请求返回 401。HTTP 应只做跳转或保持关闭。已有统一认证网关可代替 Basic Auth。此示例保护所有路径，默认不会额外开放外部回调或上报；需要时逐条配置以下路由，不能直接放行整个 `/api/`：

| 入口 | 路由与认证要求 |
| --- | --- |
| 工作台、管理 API、媒体 | 经过用户认证后转到 8080；保留 Host，不向客户端泄露 owner Token |
| `/api/auth/callback/oauth2/...`、`custom/...` | 仅实际使用的回调路径可免网关登录，转到 8080，由平台校验 state/证据；注册最终 HTTPS URL |
| `/report/{id}` | 只有需要公开接收时才单独放行；必须在平台启用入口 Token 或签名，保留发送方 Authorization |
| `/mcp` | Web 不代理 MCP；需要时单独转发到本机 3000，保留客户端 Bearer Token，支持流式响应；不要注入 owner Token，也不要把整个 3000 服务暴露 |

证书、域名和公网身份认证依赖实际部署环境，基础 Compose 不假定某个认证供应商。可以在同一宿主已有网关中实现，无需修改平台代码。

## 5. 持久化与备份

选择性迁移时，先按工作流逐项核对读取的配置行、来源范围和专题视图过滤条件。配置与历史内容可以共用同一张逻辑表，只复制表结构或按表名前缀筛选会漏掉配置。区分必要设置、历史结果、去重状态和外发目标，单独确认通知开关。保留源端备份，直到目标端用新采集的样本验证了筛选接受数、加工结果写入和专题实际显示。任务成功也可能只是跳过了全部输入。验证默认视图和未筛选视图时要分别记录结果。

| 数据 | 位置与处理 |
| --- | --- |
| PostgreSQL 业务数据（来源、任务、专题、模型配置等） | `data/postgres`；使用 PG17 的 `pg_dump`，不在线打包原始目录 |
| 媒体及 JSON 元数据 | `data/assets`；完整备份，须与数据库在停止写入窗口内对应 |
| 图标、浏览器工作数据 | `data/icons`、`data/browser`；随文件备份，浏览器运行中的临时目录不作为可恢复会话保证 |
| 来源持久化工作目录 | 标准模式备份 executor-data 中的 /store，其他三个执行容器的 /store 包含各自依赖锁。增强模式备份 runtime 命名卷，包含来源磁盘镜像及元数据 |
| 有效加密密钥与部署配置 | `.env`、所用源码发布版本、Compose 项目名；备份须加密并限制访问 |
| 可重建缓存 | `executor-docker` 和 `embedding-models` 命名卷；可不备份，但恢复时需能重新下载/构建 |

媒体按内容 SHA-256 保存，来源目录通过硬链接引用同一文件。统计实际占用时对整个资产目录执行一次 `du -sh data/assets`，逐来源相加会重复计算共享文件。迁移时保留硬链接关系（例如同一次 `rsync -aH` 传输），还原后核对主文件与来源文件的设备号和 inode。普通复制可能增加磁盘占用，并影响可释放空间估算。

不要直接在资产目录外添加可写硬链接。对链接的原地修改也会改动原件，额外链接还会阻止最后一个来源释放文件。若提供可浏览的归档目录，应限制读取者为只读，并明确归档保留和解除时如何重新核对引用、回收文件。硬链接不能替代独立备份。

备份前等待重要任务结束。下例在仓库根目录运行，停 Web 与后端阻止新写入，保留数据库用于逻辑导出。将备份目录换成独立磁盘位置；读取 root 所有的文件可能需要管理员权限。

```sh
backup=/srv/omniweaver-backups/$(date -u +%Y%m%dT%H%M%SZ)
umask 077
mkdir -p "$backup"
docker compose stop web server
# 以下任一步失败，保留失败信息，不要将其当成完成的备份。
docker compose exec -T db pg_dump -U omniweaver -Fc omniweaver > "$backup/database.dump"
tar -czf "$backup/files.tar.gz" data/assets data/icons data/browser
docker compose cp -a server:/app/data/runtime "$backup/runtime"
# 标准模式还必须备份工作目录及依赖锁。在无活动作业时停止这些服务。
if docker compose config --services | grep -qx executor; then
  for service in executor executor-workflow executor-auxiliary executor-computation; do
    docker compose stop "$service"
    docker compose cp -a "$service:/store" "$backup/$service"
  done
fi
cp .env "$backup/environment.env"
git rev-parse HEAD > "$backup/release.txt"
# 若工作区还有改动，该提交号不能独自代表部署版本；应先完成正式发布。
docker compose up -d --wait --wait-timeout 1200
```

脚本失败时人工确认后端恢复启动，不要让备份错误悄悄造成长期停机。将本批文件作为一个整体加密复制到另一台机器或独立存储，记录备份时间和校验值。可从每天一次、保留 7 个日备份加 4 个周备份起步，按允许的数据损失与容量调整；没有异机副本不算灾备。

恢复演练只针对独立的空白目标，不在正在使用的业务库执行覆盖命令。准备同一发布版本和原有效密钥，先启动 db；恢复命令会清理目标库中同名对象：

```sh
docker compose up -d --wait db
docker compose exec -T db pg_restore --clean --if-exists --no-owner --exit-on-error \
  -U omniweaver -d omniweaver < /path/to/backup/database.dump
# 在空白目标解包 files.tar.gz 到仓库根目录，保留目录权限。
# 创建但不启动 server，再复制来源工作目录。
docker compose create server
docker compose cp -a /path/to/backup/runtime server:/app/data/
# 标准模式在独立空白目标上，将备份的目录内容还原到各自卷，保留所有者权限。
if docker compose config --services | grep -qx executor; then
  for service in executor executor-workflow executor-auxiliary executor-computation; do
    docker compose cp -a "/path/to/backup/$service/." "$service:/store"
  done
fi
# 跨机器/OS 的归档复制可能重映射所有者，恢复受信工作目录的 root/0700 边界。
# 后端必须仍保持停止；只执行维护命令，不启动应用或任务。
docker compose run --rm --no-deps --entrypoint sh server -ec \
  'chown -R 0:0 /app/data/runtime; chmod 0700 /app/data/runtime'
# 使用实际挂载目录验证执行环境。临时目录的执行测试无法发现挂载目录所有者不匹配。
docker compose run --rm --no-deps --entrypoint sh server -ec \
  'test ! -L "$RUNTIME_DATA_DIR" && test "$(stat -c %u:%a "$RUNTIME_DATA_DIR")" = 0:700'
docker compose up -d --wait --wait-timeout 1200
```

恢复前核对 `runtime` 的目录层级，目标应为 `/app/data/runtime`。不要启动两套后台任务来验证一份真实备份：恢复的自动任务可能产生外部效果，应在隔离网络、受控来源与禁用外部写入的演练环境验收。核对内容、媒体、凭据解密和来源工作目录后再决定是否接管。

## 6. 更新、回退和密钥轮换

1. 固定发布版本，阅读该版本结构变更说明，备份当前数据、有效密钥和部署配置，并保留旧镜像 ID/发布代码。不要直接依赖浮动 latest 标签来回退。
2. 先构建新镜像，安排维护窗口，再停止 Web 与后端。数据库保持运行。
3. 仅在版本明确要求时应用经审核的 schema。当前没有迁移版本链，不能把重复执行 schema 当成任意旧版本的自动升级保证：

   ```sh
   docker compose run --rm --no-deps --entrypoint node server scripts/db-schema.ts
   ```

4. `docker compose up -d --wait --wait-timeout 1200`，完成下节验收后结束维护。
5. 未修改持久化数据且格式兼容时可回到旧代码/镜像；否则在停止写入后恢复对应整批备份和旧版本。仅回退容器不能回退数据库。

标准模式的执行器和 server 分别构建，升级执行协议时一起更新。增强模式的内部执行器在 Dockerfile 或 NODE_IMAGE 变化时重建。仅修改前端时可单独重建 Web。

已有 PG 数据目录不会因为更改 `POSTGRES_PASSWORD` 环境变量而自动轮换数据库密码；必须在维护窗口先修改实际角色密码，再同步环境配置、重建后端并验证。轮换 API Token 时同步重建 Web 与后端，撤销不再使用的客户端凭据。保持 `SECRETS_KEY` 不变；改变加密密钥需要专门的凭据重加密流程，当前不提供自动轮换。使用历史 API Token 派生密钥的实例不能直接替换 Token，需另定升级步骤。

普通维护使用 `stop`、`start`、`restart` 或 `up -d`。不要使用 `docker compose down -v` 或带 volume 的 prune 来重启；它们可能删除来源工作目录和缓存。

## 7. 部署验收与监控

启用本地向量时 Compose 的后端健康检查同时检查模型就绪，避免可选服务启动失败后仍宣称整套部署健康。`/health` 本身只表示 HTTP 进程能回答，不证明当前数据库写入、真实采集、浏览器或模型可用。首次安装与更新至少验证：

- `docker compose ps` 显示基础服务健康；启用向量时 embedding 健康、下载服务成功退出。
- 私有入口可访问；公网入口未认证返回 401/跳登录，登录后可读取内容和保存配置。错误 Host、跨站请求不能借代理使用 owner 权限。
- 配置模型后执行一次有明确结果的真实对话；需要的来源执行一次真实采集，读取新增条目与媒体。
- 用当前部署模式执行已知合法的来源和工作流，并验证结果、取消与重启。浏览器和向量服务分别验证实际请求。
- 普通重启后数据仍在，自动任务继续执行，备份能在独立目标恢复。

配置已经对所有基础服务及向量服务启用日志轮转，每个容器最多约 3 × 10 MiB。查看：

```sh
docker compose logs --tail 100 server
docker compose logs --tail 100 db
docker compose logs --tail 100 embedding-model embedding  # 仅启用向量时
docker stats --no-stream
df -h
docker system df
```

至少监控服务退出/重启、OOM、主机与数据库/媒体/工作目录磁盘余量、最近成功采集时间、任务失败率和备份新鲜度。Docker 的 healthcheck 不会自动重启仍存活但 unhealthy 的进程，`restart: unless-stopped` 主要处理进程退出。告警由你现有的主机监控或定时巡检接收；平台业务日志查看失败原因，不能仅看 HTTP 200。

常见故障：

| 现象 | 处理 |
| --- | --- |
| 配置提示缺少 POSTGRES_PASSWORD/API_TOKEN | 新安装运行初始化助手；已有实例按实际凭据补配置，不重新生成旧密钥 |
| 浏览器组件下载失败、ARM Chrome 404 | 验证网络；ARM 关闭 Chrome 构建，使用经过验收的 Obscura；不吞掉下载失败 |
| 429/镜像下载失败 | 可信仓库认证或等待恢复；可配置已验证的 NODE_IMAGE。不要放宽任务沙箱 |
| 内部执行器准备失败 | 检查特权/cgroup/loopback 支持和 server 日志；不回退成宿主执行代码 |
| schema 缺失 | 核对是否连接正确业务库及发布版本；按已审核变更应用结构，不清空数据库 |
| 页面 403 | 核对 PUBLIC_BASE_URL、WEB_ALLOWED_HOSTS、外层 Host 和 Origin；不取消来源保护 |
| 模型准备失败 | 检查下载服务退出码、网络和固定校验值；不要跳过 checksum |
| 凭据解密失败 | 核对原有效 SECRETS_KEY/API Token 派生关系；生成新密钥不能修复旧密文 |

## 8. 发布前验证

标准执行器回归使用 `npm run test:runtime:standard`，完整标准后端使用 `npm run test:deployment:standard`。后者在独立网络和数据库验证动态采集、模拟模型转换、两种工作流及重启。它经过生产 Web 代理，使用模拟上游，不运行真实模型和浏览器。加上 `-- --scheduled-smoke` 验证 40 个来源的定时执行，`-- --scheduled` 验证一千个来源错峰执行一轮。两种定时测试均使用 2 核、2 GiB 的服务总限额。

仓库开发环境运行 `npm run check`、`npm test`、`npm run build`。部署配置回归使用 `npm run test:deployment`，无需数据库或 Docker daemon，检查新环境生成/拒绝覆盖、loopback 默认、服务依赖和同库启用向量能力。真实生产镜像验收运行 `npm run test:deployment:live`：它创建随机项目、空白 PG 和独立卷，验证生产 Web/API、实际 gVisor 采集、逻辑备份恢复、工作目录备份及重启。设置 `DEPLOYMENT_SMOKE_EMBEDDING=true` 可另行验证真实模型下载和 512 维向量输出，需要外部下载网络；ARM64 的此项验收默认关闭 Chrome 构建。所有自有容器/卷完成后清理，不使用本机 `.env` 或业务数据。

其他隔离验收为 `npm run test:web-proxy`、`npm run test:build-context`、`npm run test:local-server`；后者验证 API → PostgreSQL → gVisor 和重启持久化，不代表默认浏览器镜像全部安装或外部模型质量。

正式发布还必须在目标架构冷构建完整镜像并做上述验收；已有镜像、配置解析成功或 fixture 测试均不能替代。依赖审计、浏览器和模型下载可达性随时间变化，记录实际执行日期及受阻项目，不把历史“零漏洞”记录当作当前保证。

### 已执行的部署验证（2026-12-07）

本批在 Linux ARM64 Docker 虚拟机内验证，Chrome 构建关闭，保留默认 Obscura 安装；构建复用了已有基础层，不作为全架构、完全无缓存或目标服务器的冷构建证明。

- 单文件基础/向量/历史覆盖的配置回归、初始化不覆盖及开发启动助手隔离回归通过。
- 后端与生产 Web 镜像构建、真实 Nginx 代理边界、构建上下文排除秘密/本地数据检查通过。
- 带向量实例实际完成模型自动下载、校验、空库初始化、gVisor 采集、普通重启与 512 维请求。
- 基础实例另验 `pg_restore --clean --if-exists` 恢复预初始化目标库，以及 runtime 备份恢复到新卷后继续采集。
- 实测归档经 macOS 复制后目录所有者变为 UID 501，运行时正确拒绝；文档中的 root/0700 恢复步骤已在同一用例复验，恢复后计数继续，未放宽存储校验。下载镜像 BusyBox 与模型镜像的 checksum 选项不同，现直接比较摘要，并通过两种实际镜像验证。

以上均使用临时项目/卷和合成来源，无现有业务迁移、外部 LLM 或真实站点登录验证。真实服务器内核、amd64 默认 Chrome、域名证书/公网认证及持续负载仍需在对应环境验收。


### 受管执行器预算与旧实例升级

受管启动器在自己的私有 cgroup namespace 中，把可信宿主/daemon 放在 host 叶子，guest 放在同一个容器预算根下的子组。现有外层内存/CPU限额覆盖这些后代，guest 本身的限制继续保留。统计整体执行器预算要读容器 namespace 根或外层 Docker stats，不能只读 PID1/exec 叶子，也不能把 guest 再重复相加。Node 叶子的硬内存上限镜像已有父级上限，保留较低的现有值，避免 Node 将继承限制误判为无限；不增加有效总预算。

旧部署 cgroup: host 的历史外层统计未证明包含 guest，原数值只能作为组件证据。升级前使用实际部署文件/overrides、环境和卷绑定排空并停止旧 server，再按新配置重建 server；普通 restart 不会改变命名空间模式。保留数据库、runtime、executor-docker、媒体及模型卷，不执行 down -v。首次恢复还须遵守上文 runtime 根 UID/0700 规范化。独立测试验证了旧宿主停止后重用同一组卷，原 guest 镜像及已完成 workspace 状态可继续使用；这不替代你的实例恢复核验。当前运行实例不会因源码变更自动改为新层级，本次没有业务重启或资源调整。

### 从 Git 工作区发布普通应用

管理员可以将工作流或组合包 JSON 与框架放在同一 Git 仓库。发布前核对提交和包的来源。发布命令只读取明确指定的文件，服务端不执行 Git 命令。

```sh
npm run applications:publish-dynamic -- examples/estimate.application.json examples/inventory.bundle.json
```

使用上文的 `compose.releases.yaml` 只读挂载。发布脚本按服务名或组合包标识写入 `.data/releases/workflow.biz_estimate.json` 与 `.data/releases/bundle.inventory.json`。单包最多 512 KiB，每个文件独立更新。同一版本重复发布相同字节可重试，改动后需提升版本号，禁止降级覆盖。目录只保留当前候选，历史由 Git 管理。新增包无需在宿主注册或重建后端。

发布不会安装应用。实例管理员在工作台审核后再安装，或者通过 Chat、MCP 完成同一流程。撤掉发行文件不影响已经保存到 PostgreSQL 的实例。目录必须由可信管理员独占写入权限。文件摘要只能核对内容是否变化，不能认证发布者。
