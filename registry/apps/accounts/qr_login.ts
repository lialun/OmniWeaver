import type { Json, AppContext } from '@omniweaver/sdk';
import { isBrowserProvider, list_providers, withBrowserPage, type BrowserProvider } from '@omniweaver/apps/browser';
import { satisfiesLoginCookieSpec, selectDomainMatchedCookies } from './cookies.ts';

export interface QrLoginSpec {
  url: string;
  triggerSelectors?: string[];
  qrSelectors: string[];
  cookieDomains: string[];
  requiredCookies?: string[];
  anyOfCookies?: string[];
  browserProvider?: BrowserProvider;
  useProxy?: boolean;
}

export interface CredentialFieldSpec {
  key: string;
  label: string;
  placeholder?: string;
  defaultValue?: string;
  secret?: boolean;
  required?: boolean;
}

const QR_CANCELS_KEY = '__omniweaver_accounts_qr_cancels__';

function getQrCancelMap(): Map<string, () => void> {
  const g = globalThis as Record<string, unknown>;
  if (!g[QR_CANCELS_KEY]) {
    g[QR_CANCELS_KEY] = new Map<string, () => void>();
  }
  return g[QR_CANCELS_KEY] as Map<string, () => void>;
}

export function cancelQrLoginJob(jobId: string): boolean {
  const fn = getQrCancelMap().get(jobId);
  if (!fn) return false;
  fn();
  return true;
}

export async function runDeclarativeQrLogin(
  ctx: AppContext,
  options: {
    jobId: string;
    siteName: string;
    spec: QrLoginSpec;
    verifyCandidate: (
      credentials: Record<string, Json>,
    ) => Promise<{ valid: boolean; identityLabel?: string; credentials?: Record<string, Json>; error?: string }>;
  },
): Promise<{ ok: boolean; cancelled?: boolean; credentials?: Record<string, Json>; identityLabel?: string; error?: string }> {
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

  cancelQrLoginJob(jobId);

  let cancelled = false;
  let wakeWaiter: (() => void) | null = null;
  getQrCancelMap().set(jobId, () => {
    cancelled = true;
    if (wakeWaiter) wakeWaiter();
  });

  try {
    return await withBrowserPage(
      ctx,
      {
        provider,
        useProxy: Boolean(spec.useProxy),
        viewport: { width: 1280, height: 900 },
        timeoutMs: 130_000,
      },
      async (page, context) => {
        if (cancelled) return { ok: false, cancelled: true };

        await page.goto(spec.url, { waitUntil: 'domcontentloaded', timeout: 28_000 }).catch(() => {});
        if (cancelled) return { ok: false, cancelled: true };
        await page.waitForTimeout(1500);
        if (cancelled) return { ok: false, cancelled: true };

        const qrSels = Array.isArray(spec.qrSelectors) ? spec.qrSelectors.filter(Boolean) : [];
        let hasQrAlready = false;
        for (const qs of qrSels) {
          if ((await page.locator(qs).count().catch(() => 0)) > 0) {
            hasQrAlready = true;
            break;
          }
        }

        if (!hasQrAlready && Array.isArray(spec.triggerSelectors)) {
          for (const btnSel of spec.triggerSelectors) {
            const loc = page.locator(btnSel).first();
            if (await loc.isVisible().catch(() => false)) {
              await loc.click({ timeout: 3000 }).catch(() => {});
              break;
            }
          }
        }

        if (qrSels.length > 0) {
          await page.waitForSelector(qrSels.join(', '), { timeout: 16_000 }).catch(() => {});
          await page.waitForTimeout(900);
        }
        if (cancelled) return { ok: false, cancelled: true };

        let shot: Buffer | null = null;
        for (const sel of qrSels) {
          const loc = page.locator(sel).first();
          if (await loc.isVisible().catch(() => false)) {
            const box = await loc.boundingBox().catch(() => null);
            if (box && box.width >= 72 && box.height >= 72) {
              shot = await loc.screenshot({ type: 'png' }).catch(() => null);
              if (shot) break;
            }
          }
        }
        if (!shot) {
          shot = await page.screenshot({ type: 'png' });
        }
        if (cancelled) return { ok: false, cancelled: true };

        await ctx.events.publish(`accounts.qr.${jobId}`, {
          type: 'qr',
          qrBase64: shot.toString('base64'),
        });

        const testedSigs = new Set<string>();
        const deadline = Date.now() + 110_000;

        while (!cancelled && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            wakeWaiter = resolve;
            const t = setTimeout(resolve, 1500);
            t.unref?.();
          });
          wakeWaiter = null;
          if (cancelled) return { ok: false, cancelled: true };

          const all = await context.cookies().catch(() => []);
          const { deduped, headerMap, cookieHeader } = selectDomainMatchedCookies(all, spec.cookieDomains);
          if (!satisfiesLoginCookieSpec(headerMap, spec)) continue;

          const watchKeys = [...new Set([...(spec.requiredCookies ?? []), ...(spec.anyOfCookies ?? [])])];
          const sig = watchKeys.length
            ? watchKeys.map((k) => `${k}=${headerMap.get(k) || ''}`).join('&')
            : `${deduped.length}:${[...headerMap.keys()].sort().join(',')}`;
          if (testedSigs.has(sig)) continue;
          testedSigs.add(sig);

          const candidateCreds: Record<string, Json> = {
            cookie: cookieHeader,
            browser_cookies: deduped as unknown as Json[],
          };
          const v = await options.verifyCandidate(candidateCreds);
          if (v.valid) {
            return {
              ok: true,
              credentials: v.credentials && typeof v.credentials === 'object' ? v.credentials : candidateCreds,
              identityLabel: v.identityLabel || options.siteName,
            };
          }
        }

        if (cancelled) return { ok: false, cancelled: true };
        return { ok: false, error: '扫码等待超时，请点击刷新二维码重试' };
      },
    );
  } finally {
    getQrCancelMap().delete(jobId);
  }
}
