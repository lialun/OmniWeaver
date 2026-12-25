# 站点账号与会话生命周期框架（`accounts`）

`accounts` 是一个**零具体站点硬编码**的通用会话生命周期托管引擎与凭据工具类库（`@omniweaver/apps/accounts`），统一负责站点注册表、加密凭据托管、四类会话无感续签保活，以及零技术门槛的多通道统一登录工作台。

## 四类会话生命周期模型与通用工具库（`@omniweaver/apps/accounts`）

注册站点（`accounts.register_site`）时，在 `siteConfig` 中声明 `sessionKind` 与 `keepaliveIntervalMinutes`，框架按以下 4 类模型统一托管：

1. **`static_token`（静态长效密钥，如 GitHub PAT、OpenBB）**：`keepaliveIntervalMinutes: 0`，无需续签，仅在明确鉴权被拒时提示更换。
2. **`refresh_token`（双令牌轮转，如微信读书 `wr_skey`+`wr_rt`、飞书自建应用 `app_id`+`app_secret` / OAuth）**：短周期访问令牌配合长效刷新令牌或应用密钥静默换新（如 45~60 分钟巡检一次）。
3. **`sliding_cookie`（滑动窗口 Cookie，如 X / Twitter、雪球、微博、Reddit、Product Hunt）**：通过 `slidingCookieRefresh` / `accounts.absorb_cookies` 安全吸收响应 `Set-Cookie` 顺延会话有效期。
4. **`browser_session`（浏览器环境绑定会话，如抖音网页版）**：结合 HTTP Cookie 归并与显式指定浏览器引擎（如 `withBrowserPage(ctx, { provider: 'chrome', ... })`，严禁省略 `provider`）挂载 `browser_cookies` 刷新站内动态令牌。

同一站点下支持添加**多个有效账号连接**构成**站点账号池**：在 `ingest` 中将公共作者/频道数据源设为 `auth_mode: 'pool'`（绑定 `auth_site_key`）、将个人收藏/私群设为 `auth_mode: 'pinned'`（绑定 `auth_connection_id`），调度器通过二维注水法（Water-Filling）自动在多账号间均衡分摊请求并保证单账号内部访问间隔均匀。

驱动脚本直接 `import` `@omniweaver/apps/accounts` 导出的标准工具函数（`extractCookieHeader`、`extractBrowserCookies`、`extractBearerToken`、`mergeCookieCredentials`、`slidingCookieRefresh`、`runDeclarativeQrLogin`、`isTransientStatus`、`isTransientError`）：
- **防空值污染保护**：`mergeCookieCredentials` 自动忽略报错页/风控页下发的空值、`deleted` 与 `Max-Age<=0` 清空指令，严防冲掉 Vault 中的长效令牌（如 `wr_rt`、`sessionid`）；
- **瞬态故障防误杀**：遇到网络超时、`429` 或 `5xx` 时返回 `transient: true`，框架**绝不将有效账号误标为 `expired`**；
- **并发单飞锁（Single-Flight）+ 定时保活（`keepalive.ts`）**：`accounts.refresh` 内置按 `connectionId` 的单飞互斥锁与 15 秒去重缓存，防止多数据源并发触发 Refresh Token Rotation 踩踏；内置每 30 分钟巡检触发器提前为即将过期的会话静默续期。

## 全平台唯一四通道登录工作台（`accounts/ui/connect.html` · 声明式配置驱动）

全平台所有涉及账号连接的入口（包括「系统设置 → 站点账号」与「数据采集」工作台）均通过底座 `window.omni.openModal({ appId: 'accounts', entry: 'ui/connect.html', params })` 打开**唯一一套统一登录工作台**，彻底杜绝多套登录弹窗与跨应用状态割裂。

所有 Vault（`accounts_*` 命名空间）凭据严格遵循**零包装纯原生契约**：网页会话统一存 `{ cookie: string, browser_cookies?: NormalizedBrowserCookie[] }`（原生 JSON 数组），令牌/OAuth 会话统一存扁平 `{ token }` 或 `{ app_id, app_secret, access_token, refresh_token }`。每个站点的声明式登录配置（`site_config`）与 TypeScript 校验/续签驱动代码（`driver_code`）统一合并为 **`app_data.account_sites` 表中的一条自包含配置记录**（通过 `accounts.register_site` 自动完成 TS 静态类型检查、同步注册 `public.platform_records`（`accounts:site:<siteKey>`）并生成全行历史快照 `platform_record_revisions`），即可零 UI 代码启用以下四类连接模式：

1. **⚡ 浏览器一键免密连接（`site_config.webLogin` + `extensions/omniweaver-assistant` v1.2.1 + `accounts.sync_browser_cookies`）**：
   - 桌面 Chrome / Edge 安装轻量开源助手（可直接从登录弹窗 `/hooks/accounts/assistant_zip` 一键下载 `.zip`，支持 `onInstalled` 自动注入已打开标签页与切换标签自动唤醒）后，点击「⚡ 浏览器一键连接」：若当前浏览器已登录目标站点，**0.5 秒自动按主域名优先级读取包含 `HttpOnly` 在内的完整会话完成免密连接**；若未登录则自动新开官方登录标签页（支持密码自动填充、Passkey 与 Google 一键登录），同时以前端保活轮询与一键同步按钮双保险自动回传。
2. **🌐 内置类原生在线网页登录（`site_config.webLogin` + `accounts.start_web_login` / `accounts.web_login_interact`）**：
   - 零插件、不限任何客户端浏览器或设备（Mac / iPhone / iPad Safari、Firefox 全兼容），容器底座预装 Google Noto 全球全语种字库栈（`fonts-noto-cjk` + `fonts-noto-core` + `fonts-noto-color-emoji` + `fonts-liberation`），杜绝任何语种网页出现缺字方块。
   - 后端使用显式绑定的真实 Google Chrome + CDP `Page.startScreencast` 投射画面，自动捕获第三方 OAuth 弹窗（如 `Continue with Google / Apple`）并渲染**多标签页切换栏**；点击左上角统一 **「← 返回」** 即可从授权弹窗首页自动关闭弹窗退回主登录页；点击画面任意输入框即可通过浮动输入法代理**直接键盘输入、中文输入法选词或 `Cmd/Ctrl+V` 粘贴**（并附带按需展开的 `📋 粘贴` 按钮），关闭弹窗即刻销毁浏览器上下文。
3. **📷 手机扫码与客户端快捷授权（声明式 `site_config.qrLogin` 或驱动自定义 `qr_login`）**：
   - **声明式通用扫码（`site_config.qrLogin`）**：对常规网页二维码站点（如抖音网页版），只需声明 `{ url, triggerSelectors?, qrSelectors, cookieDomains, requiredCookies/anyOfCookies, browserProvider }`，无需编写驱动扫码代码即可自动提取纯净二维码并轮询落库；
   - **双态自定义扫码（`driver.qr_login`）**：对特殊协议站点（如微信读书 `open.weixin.qq.com`），支持「本机客户端头像二次确认一键登录（`quick_login`）↔ 手机扫码（`qr`）」双态切换；
   - **关窗即刻回收**：关闭弹窗或刷新二维码时自动发送 `command: "cancel"`，立即中断后台等待并释放无头浏览器资源。
4. **🔑 声明式多字段凭据表单（`site_config.credentialFields`）**：
   - 对纯 API / 企业应用站点，不声明时默认展示单框 `Access Token`（如 GitHub PAT、OpenBB）；声明 `credentialFields` 数组后自动渲染结构化多字段加密表单（如飞书自建应用 `App ID + App Secret`，当 `verify()` 返回 `pendingInteractiveAuth: true` 时自动无缝衔接进入一键/扫码设备流授权），保存后自动执行在线校验与定时续签。
   - 开发者调试用的手动导入 Cookie / Token 统一折叠在弹窗底部 `⚙️ 高级选项`，普通用户全程零技术概念负担。

## 统一两阶段「登录成功」判定规范

「⚡ 浏览器一键连接」、「🌐 在线网页登录」与「📷 声明式扫码」共用同一套两阶段判定机制（数据源与采集适配器完全不感知登录细节）：

1. **第一阶段（前置特征 Cookie 触发与旋转会话分离）**：
   - `requiredCookies` / `anyOfCookies` **严禁填写未登录访客态就会下发的匿名 Cookie**（如 `_producthunt_session_production`、未带 `xq_is_login` 的访客 `xq_a_token`、设备标识 `ttwid`），必须通过无痕基线差分提取**仅登录成功后才会写入**的专属字段；对于登录后不新增独立 Cookie 名、仅在加密 `HttpOnly` 会话 Cookie 内轮换写入用户身份的站点（如现代 Product Hunt 的 `_producthunt_session_production`），必须声明在 `webLogin.rotatingSessionCookies` 中，由工作台按签名去重后触发第二阶段 `driver.verify()` 终审，避免未登录打开登录页时被浏览器插件误判提前关窗；
   - 多域名站点的 `cookieDomains` **必须将当前登录主域名置顶**（如 `.x.com` 排在 `.twitter.com` 前、`.weibo.com` 排在 `.weibo.cn` 前），框架自动按主域名优先级与会话令牌长度去重，防止浏览器底层按域名首字母排序的历史旧 Cookie 覆盖新会话。
2. **第二阶段（`driver_code.verify()` 真实身份终审 · Who-Am-I 黄金标准）**：
   - 捕获候选凭据后统一由 `accounts` 通过 `ctx.runtime.run` 调用该站点 `account_sites.driver_code` 导出的 `verify` 函数；**严禁在 `verify()` 中仅凭 `Boolean(cookie)` 非空判成功**，必须请求目标站点的真实身份接口（`/me`、`viewer`、`verify_credentials`、`api/config`，注意避开低配额限流桶并做多独立限流桶 `429` 容灾）或受保护业务 JSON 接口，确认当前会话关联到非空用户身份（`@username` / `uid`）才返回 `valid: true`（若握手过程中旋转了 CSRF 令牌如 X 的 160 位 `ct0`，一并通过 `credentials` 返回持久化）。

## 双向状态同步、Skill 门禁与数据表

- **状态事件广播（严格边沿触发 · 保活零外部打扰）**：例行定时续签保活、复核仍有效、被动吸收 Cookie 与修改备注均在 `accounts` 内部静默完成；仅在可用性发生真实状态跃迁时派发 `accounts.connection.available`（不可用/新登录 → `valid`）、`accounts.connection.expired`（`valid` → `expired`）、`accounts.connection.deleted`（删除连接）及纯展示变更 `accounts.connection.profile_updated`，驱动上层应用精准恢复阻塞任务而不扰动健康排期与限流冷却。
- **通用会话租借池与单号风控托管（`acquire_session` / `report_session_outcome`）**：面向全平台任意上层应用统一提供三态账号租借（`anonymous / pool / pinned`）、LRU 均衡分配、过期单飞静默续签、多号故障转移以及跨应用共享的单账号 `429` 退避冷却与站点级 `site_config.pacing` 频率保护。
- **强制门禁**：`accounts/driver-authoring`（`skills/driver-authoring.md`）沉淀完整规范，`accounts.register_site` 声明 `requiresSkills: ["accounts/driver-authoring"]` 强制门禁。
- **数据表（`app_data`）**：`account_sites`（站点目录、声明式 `site_config` 策略与经 TS 静态校验的 `driver_code` 动态驱动代码）、`account_connections`（账号连接状态、身份标识与 Vault 键引用）。
