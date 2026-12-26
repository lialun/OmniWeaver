# 自托管部署、高阶裁剪与安全模型

OmniWeaver 遵循 **「默认满血开箱即用，高阶按需无损裁剪」** 的部署设计：默认仅需一个独立的 `compose.yaml` 文件即可在 Windows、macOS、Linux 或 NAS 上全自动完成所有初始化；进阶用户与运维 AI 可通过标准 `compose.override.yaml` 将内置数据库与向量服务按需替换为外部基础设施。

## 1. 默认满血部署架构（3 容器 · 单端口 · 零脚本）

直接下载 [`compose.yaml`](https://github.com/lialun/OmniWeaver/blob/main/compose.yaml) 到任意空目录并运行：

```sh
docker compose up -d
```

首次启动时平台在容器内部自动完成以下初始化闭环，无需任何外部 `.sh` 脚本或前置 `.env`：

1. **前后端一体微内核（`omniweaver`，监听 `:8080`）**：
   - 自动在 `./data/files/.secret_key` 生成并持久化 256 位随机主加密密钥（`0600` 权限，用于 `platform_secrets` 保险箱与文件/独立站签名，与外部 MCP 令牌彻底解耦——**备份或迁移服务器时请务必将 `./data/files/.secret_key` 与 `./data/postgres` 一并备份**）；
   - 通过 PostgreSQL 事务级咨询锁（`pg_advisory_xact_lock`）自动按序执行内置数据库版本迁移，并在首次启动时按依赖拓扑顺序幂等预装 `registry/apps/*` 中标记 `preinstalled: true` 的 14 个官方预装应用包（`accounts` 零商业站点连接器、`ingest` 仅内置标准协议 `rss_articles` 与 `web_search`、`search` 内置通用搜索驱动；用户手动卸载任意预装应用后重启绝不强制重装）；
   - 多架构（`linux/amd64` 与 `linux/arm64`）开箱即用：镜像内置 `Obscura` 轻量隐身引擎，并在 `amd64` 默认预装 `Google Chrome`、在 `arm64` 默认预装 Debian `Chromium`，无需任何兼容垫片即可统一调度；
   - 单一端口统一托管 Web 工作台静态资源、`/api/*` 微内核接口、统一 `/mcp` 网关、`/files/apps/:appId/*` HTTP 206 流媒体及 `/p/:appId/:pageId` 独立公开专题站。
2. **内置数据库（`db`，PostgreSQL 17 + `pgvector`）**：
   - 默认仅在 Docker 内部隔离网络通信（不向宿主机暴露 `5432` 端口），数据持久化于 `./data/postgres`。
3. **内置多语种向量服务（`embedding`，`Qwen3-Embedding-0.6B-Q8_0`）**：
   - 模型体积约 `610 MB`，常驻内存约 `870 MiB`（`1024` 维，`4096` 上下文，原生支持 100+ 语种跨语言语义对齐）；
   - **海内外自适应下载与强校验**：首次未检测到 `./data/embedding/Qwen3-Embedding-0.6B-Q8_0.gguf` 时，容器按快速超时熔断与跨源断点续传（`curl -C -`）依次尝试 **HuggingFace 官方源 → ModelScope 魔搭国内骨干网官方源 → HF-Mirror 国内镜像源**，下载完成后强制核对官方固定 `SHA-256`（`06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439`）再原子落盘，一套配置无缝适配中国大陆与海外网络。

常用运维命令：

```sh
# 升级至最新版本（自动执行增量数据库表结构迁移）
docker compose pull && docker compose up -d

# 从本地源码重新构建并启动
docker compose up -d --build

# 查看主服务或向量下载进度日志
docker compose logs -f omniweaver
docker compose logs -f embedding
```

## 2. 高阶定制方案（通过 `compose.override.yaml` 按需裁剪）

所有定制建议写在同目录的 `compose.override.yaml` 中，保持主 `compose.yaml` 纯净以便随时升级：

### 方案 A：使用外部已有 PostgreSQL（关闭内置 `db`）

1. 确保外部 PostgreSQL（`>= 16`）已安装 `pgvector`（在目标库执行 `CREATE EXTENSION IF NOT EXISTS vector;`）；
2. 创建 `compose.override.yaml`：
   ```yaml
   services:
     db:
       profiles: [disabled]
     omniweaver:
       environment:
         DATABASE_URL: postgresql://<user>:<password>@<pg-host>:5432/<db-name>
       depends_on: !reset {}
   ```
3. 运行 `docker compose up -d --remove-orphans`。`omniweaver` 连接外部库后会自动在 `public` 与 `app_data` Schema 中完成建表与版本演进。

### 方案 B：去掉内置 `embedding` 容器（低配主机 / 改用外部向量 API）

1. 在 `compose.override.yaml` 中停用 `embedding`：
   ```yaml
   services:
     embedding:
       profiles: [disabled]
   ```
2. 运行 `docker compose up -d --remove-orphans`（立省约 `870 MiB` 内存）；
3. `agent` 模块会自动检测到内置向量未部署（不默认勾选），前往工作台 **「系统设置 → AI 模型」** 添加并启用任意外部 OpenAI `/embeddings` 兼容接口即可。

### 方案 C：极致云原生单容器部署（外部 PG + 外部向量 API）

当数据库与向量服务均使用外部托管服务时，全平台仅需运行 **`omniweaver` 单个无状态容器**（非常适合 Kubernetes、Railway、Fly.io、Zeabur 等 PaaS 平台）：

```sh
docker run -d \
  --name omniweaver \
  -p 127.0.0.1:8080:8080 \
  -e DATABASE_URL="postgresql://<user>:<password>@<pg-host>:5432/<db-name>" \
  -v $(pwd)/data/files:/app/data/files \
  ghcr.io/lialun/omniweaver:latest
```

## 3. 可选环境变量参考

默认部署**不需要设置任何环境变量**。按需覆盖时可在环境变量或 `.env` 中指定：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `BIND_ADDRESS` | `127.0.0.1` | 宿主机监听绑定地址（局域网/NAS 直连或前置反代时改为 `0.0.0.0`，并同步配置 `WEB_ALLOWED_HOSTS` 或 `PUBLIC_BASE_URL`） |
| `PORT` | `8080` | 宿主机统一对外端口（同时承载 Web 工作台、`/mcp`、`/files/*` 与 `/p/*`） |
| `PUBLIC_BASE_URL` | 空 | 外部访问根地址（如 `https://omni.example.com`，自动将其域名加入工作台同源白名单） |
| `WEB_ALLOWED_HOSTS` | 空 | 额外允许访问工作台的主机名列表（逗号分隔、不含端口，如 `192.168.1.50,100.64.0.10,nas.local`） |
| `TZ` | `UTC` | 容器时区（如 `Asia/Shanghai`，用于定时调度、24h 作息降频窗口与日志时间） |
| `REGISTRY_BASE_URL` | 官方 GitHub `registry` | 可选自定义线上应用市场镜像目录地址（默认直连官方 GitHub 仓库 `registry/`） |
| `DATABASE_URL` | 内置 `db` 连接串 | 指向外部 PostgreSQL 时覆盖此项 |
| `SECRETS_KEY` | 自动生成落盘 | 32 字节 hex/base64 主密钥；未设置时自动生成并持久化于 `./data/files/.secret_key` |
| `API_TOKEN` | 空 | 可选静态无头自动化 Bearer 令牌；日常 AI 客户端推荐在「系统设置 → MCP 接入」按客户端创建可独立吊销的令牌 |
| `EMBEDDING_MODEL_URL` | 空 | 可选私有内网 GGUF 模型下载地址（优先于内置海内外三源列表） |
| `LOCAL_EMBEDDING_URL` | `http://embedding:8080` | 内置本地向量容器地址 |
| `PROXY_URL` | 空 | 默认全局出站 HTTP / SOCKS5 代理（界面设置项优先级更高） |
| `LOW_MEMORY_MODE` | 空 | 设为 `true` 降低并发编译与内存占用，适合 1~2 GiB 低配主机 |

## 4. 安全边界设计

1. **工作台同源守卫与外部 MCP 分权鉴权分离**：
   - Web 工作台默认仅绑定本地回环 `127.0.0.1`，服务端内置严格的 `Host` 白名单、`Origin` / `Sec-Fetch-Site` 跨站拦截与 `X-OmniWeaver-UI` 校验，阻断跨站请求伪造（CSRF）与 DNS Rebinding 攻击；若需将工作台暴露至公网，请务必置于带身份认证的反向代理或零信任隧道（如 Cloudflare Access / Tailscale）之后。
   - 外部 `/mcp` 网关**不接受任何浏览器环境头放行**，强制要求 `Authorization: Bearer <token>` 鉴权；在「系统设置 → MCP 接入」签发的 `ow_mcp_*` 令牌在数据库中仅存储 SHA-256 哈希并记录最近调用时间，支持随时单设备吊销。
2. **非特权容器与对象能力隔离边界**：
   - 服务端运行在普通非特权容器内（无需 `privileged`、不挂载 `docker.sock`）。
   - 应用、脚本与页面遵循**对象能力模型（Object-Capability）**：编译期封禁底层宿主模块（`fs`、`child_process`、`pg`、`process.env`），运行期按主体所有权与虚拟 `import` 依赖图（`public.platform_edges`）严格隔离数据表（`TABLE_NOT_OWNED`）、专属文件树（`data/files/apps/<appId>/*`）与 Vault 密钥前缀（`<appId>_*` / `<appId>:*`）。
3. **前端沙箱画布与独立站硬白名单**：
   - 工作台内应用界面运行在无 `allow-same-origin` 的 `sandboxed iframe` 中；独立公开专题页 `/p/:appId/:pageId` 由服务端按该页面静态虚拟 `import` 白名单严格鉴权，无需开放工作台权限即可安全对外分享。

## 5. 发布文档站

- **GitHub Pages**：推送到 `main` 分支后，`.github/workflows/docs.yml` 会自动执行 `npm run docs:build` 并发布到 GitHub Pages。
- **私有静态托管**：执行 `npm run docs:build`，将生成的 `docs/.vitepress/dist/` 部署到任意静态网站托管服务即可。
