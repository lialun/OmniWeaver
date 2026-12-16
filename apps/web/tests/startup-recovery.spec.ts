import http from 'node:http';
import { expect, test } from '@playwright/test';
import {
  zoomTest,
  expectZoomControl,
  nativeZoomScreenshot,
} from './browser-zoom';
import { auditAcrossThemes } from './accessibility-check';

for (const language of ['zh', 'en']) {
  test(`${language} a failed application module has a readable retry that preserves the requested address`, async ({
    page,
    baseURL,
  }, info) => {
    await page.addInitScript(
      (lang) => localStorage.setItem('ui_language', lang),
      language,
    );
    let fail = true;
    const server = http.createServer((req, res) => {
      res.setHeader('cache-control', 'no-store');
      const path = new URL(req.url!, 'http://localhost').pathname;
      if (path.startsWith('/api/')) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify(
            path === '/api/settings'
              ? { language }
              : { items: [], sources: [] },
          ),
        );
      } else if (/\/assets\/main-[^/]+\.js$/.test(path) && fail) {
        res.writeHead(503, { 'content-type': 'text/javascript' });
        res.end();
      } else {
        void fetch(new URL(req.url!, baseURL))
          .then(async (response) => {
            res.writeHead(response.status, {
              'content-type':
                response.headers.get('content-type') ??
                'application/octet-stream',
            });
            res.end(Buffer.from(await response.arrayBuffer()));
          })
          .catch(() => {
            res.writeHead(502);
            res.end();
          });
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address() as { port: number };
    try {
      const target = '/?startup-check=1#settings/storage';
      await page.goto(`http://127.0.0.1:${address.port}${target}`);
      const retry = page.getByRole('button', {
        name: language === 'zh' ? '重新加载' : 'Reload',
      });
      await expect(retry).toBeVisible();
      await expect(page.locator('[data-startup-message]')).toHaveAttribute(
        'role',
        'alert',
      );
      await expect(page.locator('[data-startup]')).not.toContainText(
        'TypeError',
      );
      await expect(page).toHaveURL(
        new RegExp('startup-check=1#settings/storage$'),
      );
      await page.screenshot({
        path: info.outputPath(`startup-error-${language}.png`),
      });
      await auditAcrossThemes(page, info, 'startup-error');
      fail = false;
      await retry.click();
      await expect(page.locator('#settings-storage')).toBeVisible();
      await expect(page.locator('#storage-refresh')).toBeEnabled();
      await expect(page.locator('[data-startup]')).toHaveCount(0);
      await expect(page).toHaveURL(
        new RegExp('startup-check=1#settings/storage$'),
      );
    } finally {
      await page.goto('about:blank').catch(() => {});
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      server.closeAllConnections();
      await closed;
    }
  });
}

test('the initial document remains understandable when application scripts cannot run', async ({
  browser,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  try {
    await page.goto('/#tasks');
    await expect(page.locator('#app')).toContainText('OmniWeaver');
    await expect(page.locator('noscript p')).toContainText('JavaScript');
  } finally {
    await context.close();
  }
});

test('pending startup stays distinct from a rejected load and offers recovery after rejection', async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route(/\/assets\/main-[^/]+\.js$/, async (route) => {
    await gate;
    await route.abort('failed');
  });
  try {
    await page.goto('/#tasks', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-startup-message]')).toHaveText(
      '正在打开工作台…',
    );
    await expect(page.locator('[data-startup] button')).toHaveCount(0);
    release();
    await expect(
      page.getByRole('button', { name: '重新加载', exact: true }),
    ).toBeVisible();
  } finally {
    release();
  }
});

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} startup recovery keeps keyboard actions reachable across widths and short heights`, async ({
    page,
    browserName,
  }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.route(/\/assets\/main-[^/]+\.js$/, (route) =>
      route.abort('failed'),
    );
    await page.goto('/#tasks');
    const retry = page.getByRole('button', { name: '重新加载', exact: true });
    await expect(retry).toBeVisible();
    for (const width of [320, 390, 600, 768, 1280, 1920, 3840]) {
      await page.setViewportSize({ width, height: width < 768 ? 180 : 900 });
      await page.locator('[data-startup] h1').focus();
      await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
      await expect(retry).toBeFocused();
      const b = (await retry.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(width + 1);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.y + b.height).toBeLessThanOrEqual(
        page.viewportSize()!.height + 1,
      );
      expect(
        await retry.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
          );
        }),
      ).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      ).toBe(true);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: info.outputPath(`startup-${theme}-390.png`),
    });
  });
}

test('startup failure handling cannot replace a mounted surface or its input', async ({
  page,
}) => {
  await page.route(/\/assets\/main-[^/]+\.js$/, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `document.getElementById('app').innerHTML = '<label>已有草稿<input aria-label="已有草稿" value="保留输入"></label>'; throw new Error('fixture failure after mount');`,
    }),
  );
  await page.goto('/#tasks');
  await expect(page.getByLabel('已有草稿')).toHaveValue('保留输入');
  await expect(page.locator('[data-startup]')).toHaveCount(0);
});

test('startup recovery still works when browser storage is unavailable', async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(Storage.prototype, 'getItem', {
      value() {
        throw new DOMException('unavailable', 'SecurityError');
      },
    }),
  );
  await page.route(/\/assets\/main-[^/]+\.js$/, (route) =>
    route.abort('failed'),
  );
  await page.goto('/#tasks');
  await expect(
    page.getByRole('button', { name: '重新加载', exact: true }),
  ).toBeVisible();
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const) {
    zoomTest.describe(`${language} ${theme} native startup recovery`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'startup retry remains reachable at native200and400percent',
        async ({ page, zoom }, info) => {
          await page.addInitScript(
            (lang) => localStorage.setItem('ui_language', lang),
            language,
          );
          await page.route(/\/assets\/main-[^/]+\.js$/, (route) =>
            route.abort('failed'),
          );
          await page.goto('/#tasks');
          const retry = page.getByRole('button', {
            name: language === 'zh' ? '重新加载' : 'Reload',
            exact: true,
          });
          await expect(retry).toBeVisible();
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await page.locator('[data-startup] h1').focus();
            await page.keyboard.press('Tab');
            await expectZoomControl(retry);
            if (factor === 4)
              await nativeZoomScreenshot(
                page,
                info.outputPath('startup-native-400.png'),
              );
          }
        },
      );
    });
  }
