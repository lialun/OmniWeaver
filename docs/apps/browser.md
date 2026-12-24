# 多引擎浏览器池与兼容性测试台（`browser`）

`browser` 为数据采集（`ingest`）、站点账号与登录驱动（`accounts` / `account_sites`）等上层应用与配置记录提供按需启动、上下文强隔离的多引擎浏览器自动化能力，**所有方法默认 `public: false`（仅对内通过 `@omniweaver/apps/browser` 虚拟 `import` 调用，不通过 MCP 对外暴露长驻 Session）**，杜绝外部随意驻留页面导致内存与风控失控。

## 设计原则

1. **无全局默认浏览器 · 强制显式引擎绑定（`BROWSER_PROVIDER_REQUIRED`）**
   - 不同站点的反爬与前端指纹校验差异极大（例如抖音等字节系 `bd_ticket_guard` / `rmc-nocaptcha` 与 X 前端强校验完整官方 Chrome WebGL/音视频栈，而部分常规挑战页适合轻量隐身 CDP）。若依赖“全局默认浏览器”，一旦在设置页切换默认引擎就会静默破坏已有数据源。
   - 因此平台**彻底取消“全局默认浏览器”规则**：每次调用 `withBrowserPage(ctx, { provider, ... }, fn)` 或 `browser.fetch_page` **必须显式指定 `provider: 'obscura' | 'chrome' | 'cdp'`**（缺失立即抛出 `BROWSER_PROVIDER_REQUIRED`）。
   - **先实测、再持久化绑定**：接入新站点时，先通过「系统设置 → 浏览器引擎测试台」（或内部动作 `browser.test_engines`）对目标 URL 进行 `obscura` vs `chrome` 双引擎对比实测（自动检测 HTTP 状态、风控 `blocked` / 验证码挑战特征、正文提取量与截图），再将实测通过的引擎显式保存到数据源的 `browser_provider` 字段或对应采集协议适配器（`ingest_adapters`）/ 站点登录驱动（`account_sites`）配置记录代码中。
2. **多引擎独立实例池 + 上下文即用即毁 + 独立空闲回收**
   - `obscura`、`chrome`、`cdp` 各自拥有独立的进程槽位（`EngineSlot`）、单飞启动锁、活跃上下文计数与独立的空闲自动退出定时器（`idleCloseSeconds`），**支持 `obscura` 与 `chrome` 在同一容器内互不干扰地并行运行**。
   - 每次 `withBrowserPage` 创建全新隔离 `BrowserContext`（自动将 `douyin.com` / `x.com` 等根域名 Cookie 规范化为 `.douyin.com` / `.x.com` 以覆盖 `www.*` 子域），并在 `try / finally` 中强制销毁 Context，杜绝会话串号与内存泄漏。
3. **三种可选引擎**
   - `chrome`：官方 Google Chrome / Chromium 实例（容器镜像通过 `INSTALL_CHROME=true` 内置 `/usr/bin/google-chrome-stable`），适合抖音、X、微信读书扫码等强指纹校验站点；
   - `obscura`：轻量抗指纹 CDP 引擎（使用 `ctx.files` 所属应用隔离临时目录自动分配本地空闲端口启动，TUN / Fake-IP 代理环境下可在 `browser_config.allow_private_network` 开启私网放行）；
   - `cdp`：按需直连外部已运行的远程 CDP 端点（需在参数中配置 `cdpUrl`）。
4. **按需走平台代理**
   - 调用方可显式指定 `useProxy: true`，由 `browser` 读取平台 `ctx.proxyUrl` 注入对应隔离上下文的代理配置。

## 系统设置：浏览器引擎测试台

「系统设置 → 浏览器引擎测试台」专为**引擎健康观测与目标站点兼容性对比测试**设计：
- 展示 `chrome`、`obscura`、`cdp` 三套引擎的二进制探测路径、实时存活状态、活跃上下文数与单引擎一键进程回收；
- 提供 **「目标网站双引擎兼容性对比实测」**，一键并排对比 `Obscura` 与 `Chrome` 的渲染截图、耗时与风控拦截诊断，并给出推荐绑定的 `provider`；
- 管理无头模式（`headless`）、空闲自动退出秒数（`idle_close_seconds`）、默认超时（`default_timeout_ms`）与自定义二进制路径——修改这些共享运行参数**绝不会篡改任何已有数据源绑定的浏览器引擎**。

## 数据表（`app_data`）

- `browser_config`：多引擎共享运行参数表（`obscura_executable_path`、`chrome_executable_path`、`cdp_url`、`headless`、`idle_close_seconds`、`default_timeout_ms`、`allow_private_network`，不含全局默认 `provider` 列）
