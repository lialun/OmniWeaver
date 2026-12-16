import {
  test as base,
  chromium,
  expect,
  type Page,
  type Locator,
} from '@playwright/test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type ZoomTabs = {
  query(query: {
    active: boolean;
    currentWindow: boolean;
  }): Promise<{ id: number }[]>;
  setZoom(tab: number, factor: number): Promise<void>;
  getZoom(tab: number): Promise<number>;
};

export async function expectZoomControl(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((el) =>
        document.activeElement === el
          ? null
          : {
              activeTag: document.activeElement?.tagName,
              activeId: document.activeElement?.id,
              activeAction: document.activeElement?.getAttribute('data-action'),
              disabled: el.hasAttribute('disabled'),
            },
      ),
    )
    .toBeNull();
  await expect
    .poll(() =>
      control.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const modal = el.closest('dialog');
        const bounds = modal?.getBoundingClientRect();
        const header = modal
          ? modal.querySelector(
              '.drawer-top, .tc-dialog-header, .report-modal-header',
            )
          : document.querySelector('.platform-mobile-navigation');
        const fixedHeader =
          header &&
          !header.contains(el) &&
          ['sticky', 'fixed'].includes(getComputedStyle(header).position);
        const footer = modal?.querySelector(
          '.report-modal-footer, .config-form .settings-actions',
        );
        const fixedFooter =
          footer &&
          !footer.contains(el) &&
          ['sticky', 'fixed'].includes(getComputedStyle(footer).position);
        const top = Math.max(
          0,
          bounds ? bounds.top + modal!.clientTop : 0,
          fixedHeader ? header.getBoundingClientRect().bottom : 0,
        );
        const bottom = Math.min(
          innerHeight,
          bounds
            ? bounds.top + modal!.clientTop + modal!.clientHeight
            : innerHeight,
          fixedFooter ? footer.getBoundingClientRect().top : innerHeight,
        );
        const visible =
          // Native scroll positions can round to a CSS pixel; hit points below
          // still have to reach the actual control throughout its height.
          r.top >= top - 1 &&
          r.bottom <= bottom + 1 &&
          r.left >= 0 &&
          r.right <= innerWidth &&
          [4, r.height / 2, r.height - 4].every((y) =>
            el.contains(
              document.elementFromPoint(r.left + r.width / 2, r.top + y),
            ),
          );
        return visible
          ? null
          : {
              x: r.x,
              y: r.y,
              width: r.width,
              height: r.height,
              top,
              bottom,
              viewport: [innerWidth, innerHeight],
              hit: document.elementFromPoint(
                r.left + r.width / 2,
                r.top + r.height / 2,
              )?.tagName,
            };
      }),
    )
    .toBeNull();
}

export async function nativeZoomScreenshot(page: Page, path: string) {
  const capture = await page.context().newCDPSession(page);
  try {
    // No CSS-sized clip: native zoom otherwise crops Playwright's screenshot.
    const { data } = await capture.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    await writeFile(path, Buffer.from(data, 'base64'));
  } finally {
    await capture.detach();
  }
}

// Real browser zoom in an isolated Chromium profile, with no user/host permissions.
export const zoomTest = base.extend<{
  zoom: (factor: number) => Promise<number>;
}>({
  context: [
    async ({ baseURL, colorScheme }, use) => {
      const extension = await mkdtemp(join(tmpdir(), 'omniweaver-zoom-'));
      try {
        await writeFile(
          join(extension, 'manifest.json'),
          JSON.stringify({
            manifest_version: 3,
            name: 'OmniWeaver browser zoom fixture',
            version: '1.0',
            background: { service_worker: 'worker.js' },
          }),
        );
        await writeFile(
          join(extension, 'worker.js'),
          'chrome.runtime.onInstalled.addListener(() => {});',
        );
        const context = await chromium.launchPersistentContext('', {
          channel: 'chromium',
          headless: true,
          viewport: null,
          baseURL,
          colorScheme,
          args: [
            '--window-size=1280,1000',
            `--disable-extensions-except=${extension}`,
            `--load-extension=${extension}`,
          ],
        });
        try {
          await use(context);
        } finally {
          await context.close();
        }
      } finally {
        await rm(extension, { recursive: true, force: true });
      }
    },
    { timeout: 60_000 },
  ],
  zoom: async ({ context, page }, use) => {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    await use(async (factor) => {
      await page.bringToFront();
      return worker.evaluate(async (factor) => {
        const api = (globalThis as unknown as { chrome: { tabs: ZoomTabs } })
          .chrome.tabs;
        const [tab] = await api.query({ active: true, currentWindow: true });
        await api.setZoom(tab!.id, factor);
        return api.getZoom(tab!.id);
      }, factor);
    });
  },
});
