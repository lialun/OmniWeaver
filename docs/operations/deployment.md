# 自托管部署与安全模型

OmniWeaver 推荐且默认使用 **Docker Compose** 进行单机自托管部署，单进程即可稳定运行。

## 1. 标准 Docker Compose 部署

```sh
sh scripts/deploy-init.sh
docker compose up -d
```

- 升级服务：`git pull && docker compose up -d --build`
- 查看日志：`docker compose logs -f server`
- 备份数据：备份 `./data/postgres`（或使用 `pg_dump` 导出 `omniweaver` 数据库）

如需自定义持久化数据路径、限制容器内存或接入外部已有 PostgreSQL，均通过 `compose.override.yaml` 覆盖，无需修改主 `compose.yaml`，详见 [快速上手：常见按需调整](/guide/getting-started#四、常见按需调整（仍在-docker-compose-内完成）)。

## 2. 核心环境变量（`.env`）

| 变量名 | 必填 | 说明 |
| --- | :-: | --- |
| `POSTGRES_PASSWORD` | 是（使用内置 PG） | 内置 `db` 容器的数据库密码 |
| `API_TOKEN` | 是 | 平台管理与 MCP Bearer 鉴权令牌（请使用高强度随机值） |
| `SECRETS_KEY` | 否 | 加密凭据保险箱（Vault）的独立主密钥，未设置时由 `API_TOKEN` 派生 |
| `API_PORT` | 否 | 宿主机暴露的后端与 `/mcp` 端口，默认 `3000` |
| `LOW_MEMORY_MODE` | 否 | 设为 `true` 降低并发编译与内存占用，适合 2 GiB 等低配主机 |
| `PROXY_URL` | 否 | 默认出站 HTTP / SOCKS5 代理 |
| `NETWORK_DNS` | 否 | 设为 `doh` 启用 DNS-over-HTTPS（在代理 TUN / 虚拟 DNS 环境下推荐） |
| `NETWORK_DOH_URL` | 否 | DoH 解析地址（如 `https://dns.alidns.com/dns-query`） |
| `NETWORK_DOH_BOOTSTRAP` | 否 | DoH 端点的公网 IP，避免递归依赖系统 DNS |

## 3. 安全边界设计

1. **后端代码沙箱（`@omniweaver/runtime`）**：
   - 所有上层模块代码视为不可信代码，在隔离的 Node 子进程或 gVisor 容器中执行，受 CPU、内存、超时与能力调用次数限制。
   - 沙箱内无宿主机文件系统访问权、无数据库直连权、无环境变量读取权，所有能力均通过注册桥接调用并受 `manifest.permissions` 约束。
2. **数据库物理隔离（`app_data`）**：
   - 平台系统表与加密凭据表位于 `public` Schema；所有业务表和业务 SQL 强制锁定在 `app_data` Schema 内，拒绝跨 Schema 访问、拒绝多语句 SQL 与管理级关键字。
3. **凭据保险箱（Vault）**：
   - 密钥使用对称加密存储于 `platform_secrets`，MCP 和 HTTP 列表接口永远只返回键名不返回明文；模块只能通过 `http.request({ secretHeader })` 请求宿主在发包前代为注入。
4. **网络防 SSRF（HTTP Broker + DoH）**：
   - 宿主侧解析并固定目标真实公网 IP，默认拦截内网、回环和云元数据地址（Link-Local / Metadata）。
5. **前端沙箱隔离（`sandboxed iframe`）**：
   - 上层模块的自定义前端运行在 `sandbox="allow-scripts allow-forms"` 的 `iframe` 中，无法访问主页面 DOM、Cookie 或 `API_TOKEN`，只能通过受控 `postMessage` Bridge 与后端通信。

## 4. 发布文档站

- **GitHub Pages**：推送到 `main` 分支后，`.github/workflows/docs.yml` 会自动执行 `npm run docs:build` 并发布到 `https://<org>.github.io/<repo>/`（在仓库 Settings → Pages 中将 Source 设为 **GitHub Actions**）。
- **私有静态托管**：执行 `npm run docs:build`，将生成的 `docs/.vitepress/dist/` 部署到任意 Nginx、Cloudflare Pages 或对象存储静态网站即可。
