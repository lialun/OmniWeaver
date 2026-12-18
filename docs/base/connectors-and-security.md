# 凭据保险箱（Vault）与运行安全

OmniWeaver 采用与 n8n 一致的**非特权 Docker 容器边界 + 进程内插件**架构，摒弃沉重的 DinD / gVisor 嵌套沙箱，同时通过分层权限与加密保险箱守住核心安全底线。

## 1. 加密凭据保险箱（Vault）

- 所有大模型 API Key、站点 Cookie、OAuth Token 一律加密存储在 `public.platform_secrets`（AES-256-GCM，密钥由环境变量 `VAULT_KEY` 提供）。
- **最小权限声明**：模块必须在 `manifest.json` 的 `permissions.secrets` 中显式声明允许访问的键名或前缀通配符（例如 `agent_*`、`account_*`），越权读取会被底座直接拒绝。
- 凭据绝不写入代码、日志或 Git 仓库。

## 2. 原生网络请求与全局代理（`ctx.proxyUrl`）

- 底座不封装冗余的 HTTP 连接器层：模块直接使用 Node.js 原生 `fetch()`（或 `undici`）发起网络请求。
- 需要代理时，可在平台设置或环境变量中配置 `PROXY_URL`，模块通过 `ctx.proxyUrl` 按需读取并决定是否走代理。

## 3. 容器与数据边界

- **非特权容器运行**：服务端运行在普通非特权 Docker 容器内，不依赖宿主机 `docker.sock`。
- **数据库 Schema 隔离**：所有模块 SQL 均被强制限定在 `app_data` Schema，无法访问或篡改 `public.platform_secrets` 等底座表。
- **前端 iframe 沙箱**：模块前端页面运行在 `sandboxed iframe` 内，仅通过平台注入的 `window.omni` Bridge 与后端受控交互。
