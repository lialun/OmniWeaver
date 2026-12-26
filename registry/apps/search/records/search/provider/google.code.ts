import type { AppContext } from '@omniweaver/sdk';
import { isBrowserProvider, withBrowserPage } from '@omniweaver/apps/browser';

const GOOGLE_PACE_KEY = '__omniweaver_google_search_last_run_at__';

function getLastGoogleRunAt(): number {
  const v = (globalThis as Record<string, unknown>)[GOOGLE_PACE_KEY];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function setLastGoogleRunAt(ts: number): void {
  (globalThis as Record<string, unknown>)[GOOGLE_PACE_KEY] = ts;
}

export function describe() {
  return {
    badge: { en: 'Built-in · Browser', 'zh-CN': '内置引擎 · 浏览器渲染' },
    quotaHint: {
      en: 'Broadest global coverage for technical docs, academic papers, and primary sources; runs locally via browser rendering without an API key.',
      'zh-CN': '全球综合检索覆盖面最广，适合技术文档、论文与海外一手信源；通过本地浏览器渲染访问，无需配置 API Key。',
    },
    requiresApiKey: false,
    supportsNativeContent: false,
    capabilities: { browser: 'required' },
    settingsSchema: [
      {
        key: 'hl',
        kind: 'text',
        label: { en: 'Interface Language (hl)', 'zh-CN': '界面语言参数 (hl)' },
        placeholder: 'en or zh-CN',
        defaultValue: 'en',
      },
    ],
  };
}

export async function search(
  ctx: AppContext,
  input: {
    query: string;
    topic: 'general' | 'news';
    timeRange: 'any' | 'day' | 'week' | 'month' | 'year';
    limit: number;
    useProxy: boolean;
    browserProvider: string | null;
    config: Record<string, unknown>;
  },
) {
  const minGap = Math.max(0, Number(input.config?.minIntervalMs ?? 1400));
  const waitMs = getLastGoogleRunAt() + minGap - Date.now();
  if (waitMs > 0 && waitMs <= 5000) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  setLastGoogleRunAt(Date.now());

  const provider = isBrowserProvider(input.browserProvider) ? input.browserProvider : 'chrome';
  const hl = typeof input.config?.hl === 'string' && input.config.hl.trim() ? input.config.hl.trim() : 'en';

  return await withBrowserPage(
    ctx,
    {
      provider,
      useProxy: Boolean(input.useProxy && ctx.proxyUrl),
      timeoutMs: 28000,
      cookies: [
        {
          name: 'SOCS',
          value: 'CAESHAgBEhJnd3NfMjAyNDA1MTUtMF9SQzIaAmVuIAEaBgiAo_CmBg',
          domain: '.google.com',
          path: '/',
        },
      ],
    },
    async (page) => {
      await page.goto('https://www.google.com/?hl=' + encodeURIComponent(hl), { waitUntil: 'domcontentloaded' });
      if (page.url().includes('/sorry/')) {
        throw new Error('SEARCH_CHALLENGE: Google served /sorry/ verification challenge on current IP.');
      }

      const box = page.locator('textarea[name="q"], input[name="q"]').first();
      await box.click({ timeout: 6000 });
      await box.fill(input.query);
      await box.press('Enter');
      await page
        .waitForURL((u) => u.pathname.includes('/search') || u.pathname.includes('/sorry'), { timeout: 12000 })
        .catch(() => {});
      await page.waitForSelector('#rso h3, #search h3, form[action*="/sorry"]', { timeout: 8000 }).catch(() => {});

      if (page.url().includes('/sorry/')) {
        throw new Error('SEARCH_CHALLENGE: Google served /sorry/ verification challenge on current IP.');
      }

      const tbsMap: Record<string, string> = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };
      const curUrl = new URL(page.url());
      let needNav = false;
      if (input.topic === 'news') {
        curUrl.searchParams.set('tbm', 'nws');
        needNav = true;
      } else if (curUrl.searchParams.get('udm') !== '14') {
        // Switch from AI Mode / Finance composite view to pure Web SERP (udm=14)
        curUrl.searchParams.set('udm', '14');
        needNav = true;
      }
      if (tbsMap[input.timeRange]) {
        curUrl.searchParams.set('tbs', tbsMap[input.timeRange]);
        needNav = true;
      }
      if (needNav) {
        await page.goto(curUrl.toString(), { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#rso h3, #search h3, a[href] div[role="heading"]', { timeout: 8000 }).catch(() => {});
        if (page.url().includes('/sorry/')) {
          throw new Error('SEARCH_CHALLENGE: Google served /sorry/ verification challenge on filtered SERP.');
        }
      }

      const extracted = await page.evaluate((maxItems: number) => {
        const bodyText = (document.body?.innerText || '').slice(0, 1200);
        if (/unusual traffic from your computer network/i.test(bodyText) || document.querySelector('#recaptcha, .g-recaptcha')) {
          return { challenge: true, items: [] };
        }
        const root = document.querySelector('#rso') || document.querySelector('#search') || document.body;
        const headings = Array.from(root.querySelectorAll('h3, div[role="heading"][aria-level="3"]'));
        const seen = new Set<string>();
        const items: Array<{ title: string; url: string; gotoUrl?: string; snippet: string }> = [];

        for (const h of headings) {
          if (h.closest('#tads, #bottomads, [data-text-ad]')) continue;
          const anchor = (h.closest('a[href]') || h.parentElement?.closest('a[href]')) as HTMLAnchorElement | null;
          if (!anchor) continue;
          const rawAttr = anchor.getAttribute('href') || '';
          const fullHref = anchor.href || '';
          const card =
            h.closest('div.Ww4FFb, div.tF2Cxc, div.MjjYud, div.g, div.SoaBEf, div.A6K0A') ||
            anchor.parentElement?.parentElement?.parentElement;

          let directUrl = '';
          let gotoUrl = '';

          if (rawAttr.startsWith('/goto?') || fullHref.includes('google.com/goto?')) {
            const inlineEl = card?.querySelector('[data-curl^="http"], [data-surl^="http"]');
            const inlineUrl = inlineEl?.getAttribute('data-curl') || inlineEl?.getAttribute('data-surl') || '';
            if (inlineUrl.startsWith('http')) {
              directUrl = inlineUrl;
            } else {
              gotoUrl = fullHref || new URL(rawAttr, 'https://www.google.com').toString();
            }
          } else if (rawAttr.startsWith('/url?')) {
            try {
              const u = new URL(rawAttr, 'https://www.google.com');
              directUrl = u.searchParams.get('q') || u.searchParams.get('url') || '';
            } catch {}
          } else if (fullHref.startsWith('http://') || fullHref.startsWith('https://')) {
            try {
              const parsed = new URL(fullHref);
              if (!/(^|\.)google\./i.test(parsed.hostname) && !parsed.hostname.endsWith('googleusercontent.com')) {
                directUrl = fullHref;
              }
            } catch {}
          }

          if (!directUrl && !gotoUrl) continue;
          const dedupeKey = directUrl || gotoUrl;
          const title = (h.textContent || '').replace(/\s+/g, ' ').trim();
          if (!title || seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          let snippet = '';
          if (card) {
            const snEl = card.querySelector('div.VwiC3b, div.GI74Re, div[data-sncf], span.aCOpRe');
            if (snEl && snEl.textContent) {
              snippet = snEl.textContent.replace(/\s+/g, ' ').trim();
            } else {
              const cloneText = (card.textContent || '').replace(/\s+/g, ' ').trim();
              snippet = cloneText.replace(title, '').replace(/^.*?https?:\/\/[^\s]+\s*/i, '').trim().slice(0, 320);
            }
          }
          items.push({ title, url: directUrl, ...(gotoUrl ? { gotoUrl } : {}), snippet });
          if (items.length >= maxItems + 3) break;
        }
        return { challenge: false, items };
      }, input.limit);

      if (extracted.challenge) {
        throw new Error('SEARCH_CHALLENGE: Google anti-bot CAPTCHA detected.');
      }

      const refererUrl = page.url();
      const cleanResults: Array<{ title: string; url: string; snippet: string }> = [];
      let gotoAttempts = 0;
      for (const it of extracted.items) {
        if (cleanResults.length >= input.limit) break;
        if (it.url) {
          cleanResults.push({ title: it.title, url: it.url, snippet: it.snippet });
          continue;
        }
        if (!it.gotoUrl) continue;
        if (gotoAttempts > 0) {
          await new Promise((r) => setTimeout(r, 150));
        }
        gotoAttempts += 1;
        try {
          const r = await page.context().request.get(it.gotoUrl, {
            maxRedirects: 0,
            timeout: 5000,
            headers: { referer: refererUrl },
          });
          const loc = r.headers()['location'] || '';
          if (/^https?:\/\//i.test(loc) && !loc.includes('google.com/')) {
            cleanResults.push({ title: it.title, url: loc, snippet: it.snippet });
          } else if (r.status() === 200) {
            // Google hit per-SERP anonymous /goto redirect quota and served an interstitial gate; stop further /goto calls cleanly.
            break;
          }
        } catch {}
      }

      return { results: cleanResults.slice(0, input.limit) };
    },
  );
}
