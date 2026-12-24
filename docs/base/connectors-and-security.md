# 对象能力安全、文件隔离网关与上架审核体系

OmniWeaver 在**单一非特权 Docker 容器**内通过 **编译期静态封禁 + 运行期对象能力隔离 + 独立物理文件树 + 应用上架 AI 深度安全双审** 构建完整的纵深防御体系。

## 一、对象能力模型（Object-Capability）与编译期封禁

平台不采用脆弱的自填权限表（已彻底移除 `manifest.permissions`），一切能力由调用主体身份（`app` / `record@app` / `page@app`）与虚拟 `import` 依赖图严格决定：

- **编译期 AST 封禁**：`compiler.ts` 在静态校验阶段直接拦截任何导入 `fs`、`child_process`、`worker_threads`、`net`、`tls`、`vm`、`pg`、读取 `process.env` 或使用非常量动态 `import()` 的应用与配置脚本（内置受保护的 `systemDriver: true` 系统驱动除外），并拦截跨应用硬编码 `window.omni.action('<otherApp>.*')` 与 `window.omni.navigate('app:<otherApp>:...')`。
- **Vault 密钥命名空间物理隔离**：AES-256-GCM 加密的 `public.platform_secrets` 按主体前缀硬性隔离——应用 `<A>` 及其下属配置脚本只能读写 `<A>_*` / `<A>:*`（如 `accounts_*`、`agent_*`、`notify_ch_*`），前端页面无权接触任何密钥。
- **类 `apt` 两步卸载/删除守卫**：删除或卸载任何被外部依赖的应用或配置均被 `platform_edges` 反向可达性守卫直接阻断（受保护内置应用与「自定义应用 `workspace`」不可卸载）；入度归零后必须先调 `*_preview` 获取影响范围（将被物理删除的数据表、配置清单、文件字节数）与一次性 `confirmToken`，确认后方可执行并写入 `platform_audit`。

## 二、应用隔离文件树与 `/files/apps/:appId/*` 流式媒体网关

- **真实可迁移文件目录规范**：
  - 统一目录：`data/files/apps/<appId>/`（例如 `ingest` 归档富媒体按源按日隔离存于 `data/files/apps/ingest/sources/<sourceId>/<YYYY-MM-DD>/`，而专题应用可在自身目录 `data/files/apps/<appId>/<博主>/<YYYY-MM-DD>/` 下自由整理文件，整目录可直接从宿主机复制带走）；
  - **严禁旁挂 `.json` 元数据文件**：文件元数据统一存入所属应用业务表（如 `ingest_items.attachments_json`）或 `datasets` 数据集。
- **跨应用独立物理复制（`grant` + `importFrom`）**：
  - 应用与工作流绝不能直接跨目录读写其他应用的路径；跨目录归档时，由源应用签发 HMAC 签名授权 `FileGrant`（如 `ingest.grant_attachment`），目标应用调用 `ctx.files.importFrom(grant, targetRelPath)` 执行**独立物理文件复制**（不依赖特定文件系统的硬链接特性，确保跨卷与多环境 100% 兼容，两侧空间统计与删除释放互不干扰）。
- **零内存堆积 `/files/apps/:appId/*` 流式网关**：
  - 基于 `createReadStream` 提供 `ETag` 304 缓存与完整 **`HTTP 206 Partial Content` Range 分段流式响应**，原生支撑大视频拖拽播放与高清图库浏览。

## 三、本地自由开发 vs 应用商店上架 AI 安全双审（`platform/security-review`）

- **个人本地自建**：由编译期封禁与运行期对象能力边界兜底，保留最大定制灵活性；
- **打包发布与上架审核**：通过内置 `platform/security-review` Skill 结合 AI 执行两层审查：
  1. **6 项强制基线清单**（逃逸与边界绕过、硬编码或窃取凭据、未声明第三方数据外传、SSRF 内网探测、前端 XSS/恶意远程脚本、死循环与资源耗尽 DoS——命中任一高危项直接 `REJECT`）；
  2. **开放式意图一致性深度审计**（严禁仅做机械清单打勾：审核 AI 必须逐段比对代码真实行为与 `description` 声称意图是否 100% 一致，主动识别编码隐藏 URL、反常心跳等清单外隐患）。
