import type { Page } from 'playwright';
import type { Json, AppContext } from '@omniweaver/sdk';
import { isBrowserProvider, list_providers, withBrowserPage, type BrowserProvider } from '@omniweaver/apps/browser';
import { cookieMatchesTargetDomains, satisfiesLoginCookieSpec, selectDomainMatchedCookies } from './cookies.ts';
export { cookieMatchesTargetDomains };

export interface WebLoginSpec {
  loginUrl: string;
  homeUrl?: string;
  cookieDomains: string[];
  requiredCookies?: string[];
  anyOfCookies?: string[];
  /**
   * Encrypted HttpOnly session cookies that already exist in guest state and rotate their value upon login
   * (e.g. Product Hunt `_producthunt_session_production`). Watched via signature diff + Stage-2 `driver.verify()`
   * without prematurely closing the browser login tab on initial guest cookie issuance.
   */
  rotatingSessionCookies?: string[];
  browserProvider?: BrowserProvider;
  useProxy?: boolean;
}

export type WebLoginInteractInput = {
  jobId: string;
  action:
    | 'click'
    | 'scroll'
    | 'type'
    | 'key'
    | 'reload'
    | 'back'
    | 'switch_tab'
    | 'close_tab'
    | 'check_done'
    | 'cancel';
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  submit?: boolean;
  key?: string;
  tabId?: string;
};

type ActiveWebSession = {
  handle: (cmd: WebLoginInteractInput) => Promise<{ ok: boolean; valid?: boolean; error?: string }>;
  cancel: () => void;
};

const WEB_SESSIONS_KEY = '__omniweaver_accounts_web_login_sessions__';

function getSessions(): Map<string, ActiveWebSession> {
  const g = globalThis as Record<string, unknown>;
  if (!g[WEB_SESSIONS_KEY]) {
    g[WEB_SESSIONS_KEY] = new Map<string, ActiveWebSession>();
  }
  return g[WEB_SESSIONS_KEY] as Map<string, ActiveWebSession>;
}

function friendlyTabTitle(url: string, rawTitle: string, fallbackName: string, isRoot: boolean): string {
  const t = rawTitle.trim();
  if (t && t !== 'about:blank') return t.slice(0, 28);
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    if (h.includes('google.com')) return 'Google 账号登录';
    if (h.includes('apple.com')) return 'Apple 账号登录';
    if (h.includes('github.com')) return 'GitHub 授权';
    if (h) return isRoot ? `${fallbackName} 登录` : h;
  } catch {
    // ignore
  }
  return isRoot ? `${fallbackName} 登录` : '快捷授权窗口';
}

export async function dispatchWebLoginInteract(
  input: WebLoginInteractInput,
): Promise<{ ok: boolean; active: boolean; valid?: boolean; error?: string }> {
  const sess = getSessions().get(input.jobId);
  if (!sess) {
    if (input.action === 'cancel') return { ok: true, active: false };
    return { ok: false, active: false, error: '在线登录窗口已关闭或超时，请重新打开' };
  }
  if (input.action === 'cancel') {
    sess.cancel();
    return { ok: true, active: false };
  }
  const res = await sess.handle(input);
  return { ...res, active: true };
}

export async function runInteractiveWebLogin(
  ctx: AppContext,
  options: {
    jobId: string;
    siteName: string;
    spec: WebLoginSpec;
    verifyCandidate: (credentials: Record<string, Json>) => Promise<{ valid: boolean; identityLabel?: string; credentials?: Record<string, Json>; error?: string }>;
  },
): Promise<{ ok: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string }> {
  const { jobId, spec } = options;
  let provider: BrowserProvider;
  if (isBrowserProvider(spec.browserProvider)) {
    provider = spec.browserProvider;
  } else {
    const provMeta = await list_providers(ctx);
    const firstAvail = (provMeta.providers || []).find((p) => p.available) ?? (provMeta.providers || [])[0];
    if (!firstAvail) throw new Error('NO_BROWSER_PROVIDER_AVAILABLE: 当前无可用浏览器引擎，请在「系统设置 → 浏览器引擎」配置。');
    provider = firstAvail.id as BrowserProvider;
  }
  const viewport = { width: 1280, height: 800 };
  const topic = `accounts.web.${jobId}`;

  const existing = getSessions().get(jobId);
  if (existing) existing.cancel();

  return withBrowserPage(
    ctx,
    {
      provider,
      useProxy: Boolean(spec.useProxy),
      viewport,
      timeoutMs: 210_000,
    },
    async (rootPage, context) => {
      let cancelled = false;
      let resolvedResult: { ok: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string } | null = null;
      let finishWaiter: (() => void) | null = null;
      const signalFinish = () => {
        if (finishWaiter) finishWaiter();
      };

      type TabEntry = { id: string; page: Page; title: string; entryPath: string };
      let tabSeq = 1;
      const tabs: TabEntry[] = [{ id: 'tab_1', page: rootPage, title: `${options.siteName} 登录`, entryPath: '' }];
      let activeTabId = 'tab_1';
      let activePage: Page = rootPage;
      let activeCdp: Awaited<ReturnType<typeof context.newCDPSession>> | null = null;
      let attachEpoch = 0;

      let lastFrameSentAt = 0;
      let trailingFrame: string | null = null;
      let trailingTimer: ReturnType<typeof setTimeout> | null = null;

      const urlPathKey = (rawUrl: string) => {
        try {
          const u = new URL(rawUrl);
          return u.origin + u.pathname;
        } catch {
          return rawUrl;
        }
      };

      const buildTabsPayload = () =>
        tabs
          .filter((t) => !t.page.isClosed())
          .map((t, idx) => ({
            id: t.id,
            title: friendlyTabTitle(t.page.url(), t.title, options.siteName, idx === 0),
            url: t.page.url(),
            active: t.id === activeTabId,
            closable: idx > 0,
          }));

      const isPopupActive = () => tabs.length > 1 && activePage !== rootPage;

      const emitFrame = (base64: string) => {
        lastFrameSentAt = Date.now();
        void ctx.events
          .publish(topic, {
            type: 'frame',
            frameBase64: base64,
            url: activePage.url(),
            isPopup: isPopupActive(),
            tabs: buildTabsPayload(),
            viewport,
          })
          .catch(() => {});
      };

      const emitMetaUpdate = (message?: string) => {
        void ctx.events
          .publish(topic, {
            type: 'status',
            ...(message ? { message } : {}),
            url: activePage.url(),
            isPopup: isPopupActive(),
            tabs: buildTabsPayload(),
            viewport,
          })
          .catch(() => {});
      };

      const refreshTabTitle = async (entry: TabEntry) => {
        if (entry.page.isClosed()) return;
        const t = await entry.page.title().catch(() => '');
        if (t) entry.title = t;
        if (!entry.entryPath && entry.page.url() && entry.page.url() !== 'about:blank') {
          entry.entryPath = urlPathKey(entry.page.url());
        }
      };

      const snapManualFrame = async () => {
        if (cancelled || resolvedResult || activePage.isClosed()) return;
        try {
          const cur = tabs.find((t) => t.page === activePage);
          if (cur) await refreshTabTitle(cur);
          const buf = await activePage.screenshot({ type: 'jpeg', quality: 68 });
          emitFrame(buf.toString('base64'));
        } catch {
          // ignore transient navigation screenshot errors
        }
      };

      const scheduleBurstFrames = (delays = [75, 240, 620]) => {
        for (const d of delays) {
          setTimeout(() => {
            void snapManualFrame();
          }, d);
        }
      };

      const detachCurrentCdp = async () => {
        const prev = activeCdp;
        activeCdp = null;
        if (trailingTimer) {
          clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        trailingFrame = null;
        if (prev) {
          await prev.send('Page.stopScreencast').catch(() => {});
          await prev.detach().catch(() => {});
        }
      };

      const attachToTab = async (entry: TabEntry, statusMsg?: string) => {
        if (cancelled || resolvedResult || entry.page.isClosed()) return;
        const myEpoch = ++attachEpoch;
        await detachCurrentCdp();
        if (myEpoch !== attachEpoch || cancelled || resolvedResult) return;

        activeTabId = entry.id;
        activePage = entry.page;
        await entry.page.setViewportSize(viewport).catch(() => {});
        await entry.page.bringToFront().catch(() => {});
        await refreshTabTitle(entry);

        try {
          const cdp = await context.newCDPSession(entry.page);
          if (myEpoch !== attachEpoch) {
            await cdp.detach().catch(() => {});
            return;
          }
          activeCdp = cdp;
          cdp.on('Page.screencastFrame', (ev: { data: string; sessionId: number }) => {
            void cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
            if (cancelled || resolvedResult || myEpoch !== attachEpoch) return;
            const elapsed = Date.now() - lastFrameSentAt;
            if (elapsed >= 95) {
              if (trailingTimer) {
                clearTimeout(trailingTimer);
                trailingTimer = null;
              }
              trailingFrame = null;
              emitFrame(ev.data);
            } else {
              trailingFrame = ev.data;
              if (!trailingTimer) {
                trailingTimer = setTimeout(() => {
                  trailingTimer = null;
                  if (trailingFrame && !cancelled && !resolvedResult && myEpoch === attachEpoch) {
                    const f = trailingFrame;
                    trailingFrame = null;
                    emitFrame(f);
                  }
                }, 100 - elapsed);
              }
            }
          });

          await cdp
            .send('Page.startScreencast', {
              format: 'jpeg',
              quality: 70,
              maxWidth: viewport.width,
              maxHeight: viewport.height,
              everyNthFrame: 1,
            })
            .catch(() => {});
        } catch {
          // fallback to manual snapshots
        }

        emitMetaUpdate(statusMsg);
        await snapManualFrame();
      };

      rootPage.on('framenavigated', (fr) => {
        if (fr === rootPage.mainFrame()) {
          void refreshTabTitle(tabs[0]).then(() => {
            if (activePage === rootPage) scheduleBurstFrames([120, 450]);
          });
        }
      });

      context.on('page', (popupPage) => {
        if (cancelled || resolvedResult) return;
        const newEntry: TabEntry = {
          id: `tab_${++tabSeq}`,
          page: popupPage,
          title: '快捷登录授权',
          entryPath: '',
        };
        tabs.push(newEntry);

        popupPage.on('close', () => {
          const idx = tabs.findIndex((t) => t.id === newEntry.id);
          if (idx >= 0) tabs.splice(idx, 1);
          if (!cancelled && !resolvedResult && activePage === popupPage) {
            const fallback = tabs[tabs.length - 1] || tabs[0];
            if (fallback) {
              void attachToTab(fallback, `已返回 ${options.siteName} 登录页`);
            }
          } else {
            emitMetaUpdate();
          }
        });

        popupPage.on('framenavigated', (frame) => {
          if (frame === popupPage.mainFrame()) {
            void refreshTabTitle(newEntry).then(() => {
              if (activePage === popupPage) scheduleBurstFrames([120, 450]);
              else emitMetaUpdate();
            });
          }
        });

        void (async () => {
          await popupPage.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
          await refreshTabTitle(newEntry);
          await attachToTab(newEntry, '已打开第三方登录页（点左上角「← 返回」或上方标签即可随时切回原页面）');
        })();
      });

      const testedSignatures = new Set<string>();
      let checkingNow = false;

      const tryEvaluateCookies = async (forceVerify: boolean): Promise<{ valid: boolean; error?: string }> => {
        if (checkingNow || cancelled || resolvedResult) return { valid: Boolean(resolvedResult?.ok) };
        checkingNow = true;
        try {
          const allCookies = await context.cookies();
          const { deduped, headerMap, cookieHeader } = selectDomainMatchedCookies(allCookies, spec.cookieDomains);

          if (!forceVerify && !satisfiesLoginCookieSpec(headerMap, spec)) {
            return { valid: false, error: '尚未检测到登录完成状态' };
          }
          if (deduped.length === 0) {
            return { valid: false, error: '当前页面尚未写入站点登录态，请先在画面中完成登录' };
          }

          const watchNames = [...new Set([...(spec.requiredCookies ?? []), ...(spec.anyOfCookies ?? []), ...(spec.rotatingSessionCookies ?? [])])];
          const sig = watchNames.length
            ? watchNames.map((n) => `${n}=${headerMap.get(n) || ''}`).join('&')
            : `${deduped.length}:${[...headerMap.keys()].sort().join(',')}`;

          if (!forceVerify && testedSignatures.has(sig)) {
            return { valid: false };
          }
          testedSignatures.add(sig);

          const candidateCreds: Record<string, Json> = {
            cookie: cookieHeader,
            browser_cookies: deduped as unknown as Json[],
          };
          const v = await options.verifyCandidate(candidateCreds);
          if (v.valid) {
            resolvedResult = {
              ok: true,
              credentials: (v.credentials && typeof v.credentials === 'object') ? v.credentials : candidateCreds,
              identityLabel: v.identityLabel,
            };
            signalFinish();
            return { valid: true };
          }
          return { valid: false, error: v.error || '尚未完成登录，请继续在页面中完成验证' };
        } finally {
          checkingNow = false;
        }
      };

      getSessions().set(jobId, {
        cancel: () => {
          cancelled = true;
          signalFinish();
        },
        handle: async (cmd) => {
          if (cancelled || resolvedResult) return { ok: true };
          const p = activePage;
          switch (cmd.action) {
            case 'click': {
              const x = Math.max(0, Math.min(viewport.width, Number(cmd.x) || 0));
              const y = Math.max(0, Math.min(viewport.height, Number(cmd.y) || 0));
              await p.mouse.move(x, y, { steps: 6 }).catch(() => {});
              await p.mouse.click(x, y, { delay: 35 });
              scheduleBurstFrames([65, 220, 580]);
              return { ok: true };
            }
            case 'scroll': {
              await p.mouse.wheel(Number(cmd.deltaX) || 0, Number(cmd.deltaY) || 0);
              scheduleBurstFrames([90, 260]);
              return { ok: true };
            }
            case 'type': {
              const text = String(cmd.text ?? '');
              if (text) await p.keyboard.insertText(text);
              if (cmd.submit) await p.keyboard.press('Enter');
              scheduleBurstFrames([70, 250]);
              return { ok: true };
            }
            case 'key': {
              const k = String(cmd.key || '').trim();
              if (k) await p.keyboard.press(k);
              scheduleBurstFrames([70, 250]);
              return { ok: true };
            }
            case 'reload': {
              await p.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
              await snapManualFrame();
              return { ok: true };
            }
            case 'switch_tab': {
              const found = tabs.find((t) => t.id === cmd.tabId && !t.page.isClosed());
              if (found && found.page !== activePage) {
                await attachToTab(found);
              }
              return { ok: true };
            }
            case 'close_tab': {
              const target = cmd.tabId
                ? tabs.find((t) => t.id === cmd.tabId && t.page !== rootPage)
                : tabs.find((t) => t.page === p && t.page !== rootPage);
              if (target && !target.page.isClosed()) {
                await target.page.close().catch(() => {});
              }
              return { ok: true };
            }
            case 'back': {
              const curTab = tabs.find((t) => t.page === p);
              const beforePath = urlPathKey(p.url());
              // If currently on the initial entry page of a popup tab, clicking "← 返回"
              // immediately closes the popup and returns to the parent login page!
              if (p !== rootPage && curTab && (!curTab.entryPath || beforePath === curTab.entryPath)) {
                await p.close().catch(() => {});
                return { ok: true };
              }
              const nav = await p.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null);
              await p.waitForTimeout(200).catch(() => {});
              const afterUrl = p.isClosed() ? '' : p.url();
              const afterPath = urlPathKey(afterUrl);

              if (p !== rootPage) {
                if (!nav || !afterUrl || afterUrl === 'about:blank' || afterPath === beforePath) {
                  await p.close().catch(() => {});
                  return { ok: true };
                }
              } else if (!afterUrl || afterUrl === 'about:blank') {
                await rootPage.goto(spec.loginUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
              }
              await snapManualFrame();
              return { ok: true };
            }
            case 'check_done': {
              const out = await tryEvaluateCookies(true);
              return { ok: true, valid: out.valid, error: out.error };
            }
            default:
              return { ok: true };
          }
        },
      });

      try {
        emitMetaUpdate(`正在打开 ${options.siteName} 官方登录页…`);
        await attachToTab(tabs[0]);
        await rootPage.goto(spec.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await rootPage.waitForTimeout(800);
        await refreshTabTitle(tabs[0]);
        await snapManualFrame();

        await ctx.events.publish(topic, {
          type: 'ready',
          message: `点击下方画面中的输入框即可直接打字或粘贴（支持中文输入法与快捷登录，完成后将自动连接）`,
          url: activePage.url(),
          isPopup: isPopupActive(),
          tabs: buildTabsPayload(),
          viewport,
        });

        const deadline = Date.now() + 180_000;
        while (!cancelled && !resolvedResult && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            finishWaiter = resolve;
            const t = setTimeout(resolve, 1500);
            t.unref?.();
          });
          finishWaiter = null;
          if (cancelled || resolvedResult) break;
          await tryEvaluateCookies(false);
        }

        if (resolvedResult) return resolvedResult;
        if (cancelled) return { ok: false, error: '已取消在线网页登录' };
        return { ok: false, error: '在线网页登录等待超时（3 分钟），请重新打开重试' };
      } finally {
        getSessions().delete(jobId);
        await detachCurrentCdp();
      }
    },
  );
}
