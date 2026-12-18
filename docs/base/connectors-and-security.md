# 安全连接器与凭据保险箱（Vault）

所有上层模块代码都被视为不可信代码，**严禁接触明文密钥，严禁直接探测内网与宿主机服务**。底座通过加密 Vault 与防 SSRF HTTP Broker 提供受控的外部世界访问能力。

## 一、加密凭据保险箱（`public.platform_secrets`）

实现位置：`apps/server/src/persistence/vault.ts`

- **加密存储**：所有凭据值在写入 PostgreSQL 前使用对称加密（`SecretBox`，密钥来自 `SECRETS_KEY` 或由 `API_TOKEN` 派生）加密为密文存储。
- **零明文暴露**：`secrets_list`（MCP）和 `GET /api/secrets`（HTTP）永远只返回键名和更新时间，绝不返回明文。
- **宿主机代注入（`secretHeader`）**：
  1. 模块必须在 `manifest.json` 的 `permissions.secrets` 中显式声明允许使用的凭据键名（如 `["openai_api_key"]`）；
  2. 模块调用 `ctx.http.request` 时传入 `secretHeader: { secret, header, prefix? }`；
  3. 宿主校验权限通过后，在发包前解密并注入 HTTP 请求头，Guest 代码全程拿不到明文。

## 二、防 SSRF HTTP Broker 与 DoH 解析

实现位置：`packages/collector-sdk/src/host/http.ts`、`apps/server/src/bootstrap.ts`

- **协议限制**：只允许 `http://` 与 `https://` URL。
- **DNS Pinning 与私网拦截**：宿主侧解析域名并固定实际连接的公网 IP，默认拒绝回环地址（`127.0.0.1` / `::1`）、RFC1918 内网地址、Link-Local 与云厂商 Metadata 地址（`169.254.169.254`），防止 DNS Rebinding 与 SSRF 攻击。
- **DoH（DNS-over-HTTPS）支持**：在本地代理 TUN / 虚拟 DNS（如 `198.18.x.x`）环境下，配置 `NETWORK_DNS=doh`、`NETWORK_DOH_URL` 和 `NETWORK_DOH_BOOTSTRAP` 后，宿主绕过系统假 IP 直接通过 DoH 获取真实公网 IP。
- **代理支持**：支持通过 `PROXY_URL` 环境变量或「系统设置 → 常规与网络」配置出站 HTTP / SOCKS5 代理。
