# 浏览器采集异常调查（2026-12-04）

## 结论与范围

23:51（北京时间）的平台快照包含 393 个来源，384 个启用，其中 116 个最新运行未成功。浏览器错误占 74 个：39 个 `BROWSER_TIMEOUT`、35 个 `BROWSER_OPERATION_FAILED`，涉及 61 个 X、12 个 Reddit 和 1 个 Runway 来源。另有 HTTP、服务重启、验证码和内容错误，不能全部归入同一故障。

已确认当前配置的 DoH 对多个目标返回错误地址，并在相同浏览器和代理下通过独立解析器对照恢复了 X 的实际帖子加载。这是当前大批 X 失败的共享基础设施原因；不能据此声称全部来源已恢复。Runway 另有已复现的浏览器兼容问题：默认 Obscura 的正式运行超时，同配置 Chrome 的原代码预览成功。Reddit 的匿名访问限制、验证码及历史运行中断仍须独立验证。

## 真实验证

平台使用 `NETWORK_DNS=doh`，解析入口为 `https://dns.alidns.com/resolve`，固定连接 `223.5.5.5`，TLS 按原始域名验证。系统 DNS 返回 Fake-IP，但当前 HTTP/浏览器实际使用上述 DoH，因此系统 DNS 的结果不是这次判断的依据。

在同一运行容器内调用现有 `createDohResolver`，23:54 左右观察到：

| 域名 | 当前 AliDNS 答案 | 独立 Google DoH 答案 |
| --- | --- | --- |
| `x.com` | `199.59.150.43`；另一 bootstrap 返回 `192.133.77.145` | `172.66.0.227` |
| `www.reddit.com` | `174.132.167.252` | `151.101.193.140`、`151.101.1.140` 等 |
| `www.google.com` | `174.132.167.252`；另一 bootstrap 返回 `185.45.5.35` | `142.251.*.119` 多个地址 |
| `www.wikipedia.org` | `157.240.17.35` | `208.80.154.224` |

这些地址是当时观测，不能作为永久域名映射。独立对照使用 `https://dns.google/resolve` 和 bootstrap `8.8.8.8`；Cloudflare JSON DoH 对照返回 `DNS_FAILED`，未将其列为可用替代。

`network_diagnose` 在当前配置下观察到 X、Google、Wikipedia 的直连及代理 HEAD 超时；example.com 和 Cloudflare 的对照可成功。Chrome 与 Obscura 均通过平台匿名会话加载 example.com，说明浏览器启动及基础出口仍可工作。来源绑定的 Chrome 会话访问 X 仍返回 `BROWSER_TIMEOUT`。

随后在同一容器中使用现有 SDK 的 `createBrowserRuntime`、`createHttpBroker` 和相同代理进行无写入的宿主诊断，只替换解析器：

- X 的 Google 主页约 11,993 ms 完成导航，DOM 标题为 `Google (@Google) / X`，包含 5 个 `article`。
- X、Google、Wikipedia 的代理 HEAD 分别约 2,056、2,636、2,533 ms 返回 200。
- 随后同样使用独立解析器、不启用来源代理的 HEAD 对照中，X claudeai、Google、Wikipedia 也分别约 5,085、3,585、4,194 ms 返回 200，进一步说明来源代理开关本身不能解释全部失败。
- Reddit 约 4,784 ms 返回页面，但当时 DOM 未出现帖子；匿名 HEAD 返回 403。该结果只证明已到达响应阶段，不能代替账号、列表、分页和正文验收。
- 所有诊断会话及独立 runtime 均在 finally 中关闭，没有写入采集条目。

## 为什么表现为浏览器故障

`bootstrap.ts` 将配置的解析器注入浏览器。`browser-egress.ts` 经 `createTcpConnector` 建立出口，后者使用解析并验证的 IP 作为代理 CONNECT 目标。HTTP broker 同样将 IP 固定到实际请求，同时保留原始 Host/TLS servername。代理本身可用也无法纠正错误目标 IP。

工作区的浏览器出口改动将原先的浏览器直接代理改为宿主出口桥接，因此不能再假定浏览器使用代理自己的 DNS。该边界保证目标地址校验；恢复动作应修正解析配置，不能撤销地址固定或放宽网络策略。没有完整部署审计，不能仅凭代码差异断言某次发布是故障首次发生的时间。

普通浏览器异常会被 `genericBrowserError` 归为 `BROWSER_OPERATION_FAILED`，超时归为 `BROWSER_TIMEOUT`；失败运行通常只保留这些代码。因此错误标签不能直接证明浏览器进程损坏、选择器失效或上游限流。诊断应保留宿主解析及路由对照。

## 其他发现与验证边界

- 抽查 X Google 与 Reddit javascript 历史：相同采集代码曾成功，之后经历沙箱超时，再持续出现浏览器错误。先前 Chrome 对照成功有真实记录，但不保证后来解析链路健康。
- Reddit 原绑定的临时阶段诊断预览确认：`ctx.browser.open()` 成功，`page.goto` 社区列表时出现 `BROWSER_OPERATION_FAILED`，还未执行列表选择器。诊断稿只返回观察日志，没有保存代码或采集内容；空输出不代表恢复。
- Runway 入口在当前 DNS 下直连、代理 HEAD 都为 200；平台 Chrome、Obscura 会话都能显示 `News | Runway AI`。默认 Obscura 的一次 DOM 观察为 `main=1`、`main a[href*="/news/"]=0`，全页仅有 3 个新闻导航链接。原代码正式复跑 `a599889d-0203-4e95-9d47-441cb83b32e8` 仍以 `BROWSER_TIMEOUT` 失败（33.1 秒、0 条）。独立解析器配合 Obscura 仍无法在 20 秒内等到列表；Chrome 配合独立解析器可加载正文列表。
- 最后通过公开 `sources_preview` 保持 Runway 原代码、账号、来源代理开关及平台当前 DNS，仅覆盖 `browserProvider: chrome`，成功枚举 13 篇文章，13 篇均已在库中，日志为 `listed=13, window=13, existing=13, processed=0, deferred=0`。因此有直接证据支持浏览器兼容差异，无需凭空改选择器；该预览未保存浏览器设置，尚不能声称正式调度恢复。
- 当前容器健康、约 741 MiB / 2 GiB，Chrome/Obscura 对照可运行；这些只描述当前状态，不能排除过去的资源问题或解释历史重启发起者。
- 快照另有 7 个 `SERVICE_RESTARTED`、4 个 `SANDBOX_TIMEOUT`、3 个验证码错误等。保留其原始失败，不以本次 DNS 诊断改写状态。
- 本轮完成定位及独立宿主冒烟，尚未修改部署解析配置、重启服务或验收正式采集恢复。
- 本次只维护诊断指导与调查文档；`npm run check`、`npm run build` 均通过。`npm test`：950 项，945 通过、5 跳过、0 失败。更新后的 Skill 引用检查及文档差异空白检查通过。上述真实网络/浏览器对照与 fixture 测试分别记录。

## 恢复路径

将部署的 DoH 配置改为经本机验证可达且答案正确的解析入口及 bootstrap；本轮已验证的候选是 Google DoH。保留原配置以便回退，按当前 Compose 覆盖文件与启动方式仅更新受影响服务，避免中断其他活动任务。重启后先验证实际配置和目标解析，再通过平台预览及正式采集逐步验收 X、Reddit 与其他受影响来源。维持现有账号、采集逻辑和错峰规则；只有正式运行及持久化内容通过的来源才计为恢复。

Runway 的浏览器设置可单独保存为 Chrome，再按原代码正式运行验收。DNS 切换和浏览器预览是分别验证的两条恢复路径，均不能替代正式运行与内容检查。

## 2026-12-05：解析服务访问路由的补充纠正

用户指出 Google DNS 在国内普通直连通常不可达。前述 Google DoH 成功只证明调查当时这台宿主的网络可达；关闭来源代理并不能排除宿主 TUN/VPN，调查未验证普通国内直连。因此不能把该候选推广为无需网络前提的全局修复配置。

复核代码：`NETWORK_DNS` 默认是 `system`，并非必须额外配置 DoH；选用 DoH 后，受控 HTTP/浏览器的目标解析统一使用它，直连与来源代理模式相同。`createDohResolver` 调用 transport 时未传代理 agent，DNS 查询自身不继承来源代理，而是按宿主实际路由连接 bootstrap IP。默认系统 DNS 返回 Fake-IP 时才需要配置兼容的真实地址解析路径。恢复方案必须同时满足解析服务在实际网络中稳定可达、目标答案正确，并保留宿主的地址校验；若需要应用级代理承载 DoH，当前实现尚无相应配置能力。
