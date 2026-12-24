# 自托管部署与安全模型

OmniWeaver 推荐且默认使用 **Docker Compose** 进行单机自托管部署，单进程即可稳定运行。

## 1. 标准 Docker Compose 部署与内置向量模型选配

### 完整部署（含内置 `Qwen3-Embedding-0.6B` 多语种向量容器）

平台内置向量组件默认采用官方 Apache-2.0 开源权重 **`Qwen/Qwen3-Embedding-0.6B-GGUF`（`Qwen3-Embedding-0.6B-Q8_0.gguf`）**：
- **规格与优势**：`1024` 维语义向量、原生支持 **100+ 语种跨语言语义对齐**（中↔英、中↔日、英↔法等同一事件可直接跨语种聚类）、长上下文窗口（容器默认开启 `4096` Tokens 并使用 `--pooling last` EOS 池化）；
- **资源占用**：模型文件约 `610 MB`，容器常驻物理内存（RSS）约 **`870 MiB`**（`mem_limit: 1280m`，纯 CPU 2 线程毫秒级推理，无需 GPU）。

```sh
sh scripts/deploy-init.sh
mkdir -p data/embedding
curl -fL "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf" \
  -o data/embedding/Qwen3-Embedding-0.6B-Q8_0.gguf
docker compose up -d
```

### 轻量免内置向量部署（节省 ~870 MiB 内存）

若部署主机内存较小或不希望在本地运行向量容器，可直接跳过 `embedding` 服务，仅启动 `db`、`server` 与 `web`：

```sh
sh scripts/deploy-init.sh
docker compose up -d db server web
```

- **自动在位检测与默认勾选联动**：`agent` 应用会实时探测内置向量容器的健康状态（`builtinDeployed`）——**已部署在线**且未指定外部默认向量时，前端「系统设置 → AI 模型与用量」会**默认勾选**内置模型；**未部署**时绝不默认勾选（置灰并提示未检测到内置容器），用户在界面添加并勾选外部 OpenAI `/embeddings` 兼容服务后即可无缝接管，且平台会自动对该外部向量空间做一次 10 句多语种基准刻度探测与阈值校准。
- 升级服务：`git pull && docker compose up -d --build`（轻量模式加 `db server web`）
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

1. **非特权容器与对象能力隔离边界**：
   - 服务端运行在普通非特权 Docker 容器内（无需 `privileged`、不挂载宿主机 `docker.sock`、不引入沉重的 DinD / gVisor 嵌套沙箱）。
   - 应用、配置脚本与专题页面遵循**对象能力模型（Object-Capability）**：无自声明 `manifest.permissions`，编译期封禁底层宿主模块（`fs`、`child_process`、`pg`、`process.env`），运行期严格按主体所有权与虚拟 `import` 依赖图（`public.platform_edges`）隔离数据表（`TABLE_NOT_OWNED`）、专属文件树（`data/files/apps/<appId>/*`）与事件命名空间。
2. **数据库物理隔离（`app_data`）**：
   - 平台登记表与加密凭据表位于 `public` Schema；所有业务表强制锁定在 `app_data` Schema 内，拒绝跨应用表访问、跨 Schema 访问与多语句 SQL。
3. **凭据保险箱（Vault）与上架双审**：
   - 密钥使用 AES-256-GCM 对称加密存储于 `public.platform_secrets`，列表接口永不回显明文；应用 `<A>` 及其配置记录只能访问 `<A>_*` / `<A>:*` 密钥（如 `accounts_*`、`agent_*`、`notify_ch_*`）。
   - 应用打包发布至社区/应用商店时，结合内置 `platform/security-review` Skill 执行「6 项强制基线清单 + 开放式意图一致性深度审计」。
4. **前端沙箱画布与独立站硬白名单**：
   - 工作台内应用界面运行在无 `allow-same-origin` 的 `sandboxed iframe` 中，仅注入 `--omni-*` CSS 变量与 Action-only `window.omni` Bridge；独立专题页 `/p/:appId/:pageId` 由服务端按该页面静态虚拟 `import` 白名单严格鉴权。

## 4. 发布文档站

- **GitHub Pages**：推送到 `main` 分支后，`.github/workflows/docs.yml` 会自动执行 `npm run docs:build` 并发布到 `https://<org>.github.io/<repo>/`（在仓库 Settings → Pages 中将 Source 设为 **GitHub Actions**）。
- **私有静态托管**：执行 `npm run docs:build`，将生成的 `docs/.vitepress/dist/` 部署到任意 Nginx、Cloudflare Pages 或对象存储静态网站即可。
