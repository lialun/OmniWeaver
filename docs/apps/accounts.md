# 站点账号框架（`accounts`）

`accounts` 是一个**零具体站点硬编码**的通用账号与凭据管理框架，负责站点注册表、加密凭据托管、健康度校验与实时扫码登录流。

## 插件化驱动体系（`auth_driver_*`）

- 每个站点的登录与校验逻辑必须是独立模块（例如 `auth_driver_github`、`auth_driver_feishu`、`auth_driver_douyin_web`、`auth_driver_weread` 等），通过 `accounts.register_site` 绑定到框架。
- 驱动契约：
  - `verify(ctx, { credentials, siteConfig, connectionConfig })`：校验凭据有效性并返回身份标签；
  - `refresh(ctx, ...)`（可选）：刷新 OAuth / 会话 Token；
  - `qr_login(ctx, { jobId })`（可选）：结合 `@omniweaver/modules/browser` 打开登录页截二维码，通过内存事件总线 `accounts.qr.<jobId>` 实时推送给前端页面。
- 所有站点 Cookie / Token 均通过前缀权限 `account_*` 加密存入 Vault，业务模块通过 `accounts.get_credentials` 按需获取。

## 随模块附带的 Skill

- `accounts/driver-authoring`（`skills/driver-authoring.md`）：指导 AI 新增或修复独立 `auth_driver_*` 模块的标准契约与安全红线。

## 数据表（`app_data`）

- `account_sites`：已注册站点目录与绑定的 `driver_module_id`
- `account_connections`：用户账号连接状态、身份标识、最后校验时间与 Vault 键引用
