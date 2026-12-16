import { expect, test, type Page } from '@playwright/test';
import { openNavigation } from './navigation';
import { nativeZoomScreenshot, zoomTest } from './browser-zoom';

const sourceId = '11111111-1111-4111-8111-111111111111';
const taskId = '33333333-3333-4333-8333-333333333333';
const task = {
  id: taskId,
  name: '跨屏阅读调查',
  objective: '核对原始来源',
  guidance: '',
  mode: 'find',
  enabled: false,
  intervalSeconds: 86400,
  nextRunAt: '2026-12-03T00:00:00Z',
  summary: '',
  nextActions: [],
};
const at = '2026-12-03T00:00:00Z';
async function fixture(
  page: Page,
  articleBody = '<p>完整保存的原文。</p>',
  articleText?: string,
) {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [] };
    if (path === '/api/settings') data = { language: 'zh' };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      data = {
        sources: Array.from({ length: 20 }, (_, i) => ({
          id: i
            ? `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`
            : sourceId,
          name: `阅读来源 ${i + 1}`,
          type: 'rss',
          enabled: true,
          url: 'https://example.com/feed',
          intervalSeconds: 1200,
          itemCount: 40,
          recentItemCount: 40,
          createdAt: at,
          updatedAt: at,
          running: false,
          lastRun: null,
          consecutiveFailures: 0,
        })),
        serverTime: at,
      };
    if (path.endsWith('/items'))
      data = Array.from({ length: 40 }, (_, i) => ({
        id: `article-${i}`,
        externalId: `article-${i}`,
        sourceId,
        title: `阅读条目 ${i + 1}`,
        summary: '用于核对来源内容与当前阅读位置。'.repeat(8),
        content: i === 0 ? articleText : undefined,
        contentHtml:
          i === 0
            ? articleText
              ? undefined
              : articleBody
            : '<p>完整保存的原文。</p>',
        publishedAt: at,
        firstSeenAt: at,
        lastSeenAt: at,
      }));
    if (path.endsWith('/runs') || path.endsWith('/repairs')) data = [];
    if (path === '/api/research/tasks')
      data = {
        items: Array.from({ length: 20 }, (_, i) => ({
          ...task,
          id: i
            ? `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`
            : taskId,
          name: `跨屏阅读调查 ${i + 1}`,
        })),
      };
    if (path === '/api/research/tasks/' + taskId)
      data = {
        task,
        candidates: [],
        moreRuns: false,
        runs: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            taskId,
            status: 'partial',
            startedAt: at,
            finishedAt: at,
            trigger: 'manual',
            summary: '逐条核对的频道',
            sourceIds: [],
            toolCalls: 1,
            tokens: 10,
            usageEstimated: false,
            errorCode: null,
            details: {
              mode: 'find',
              steps: [],
              findings: Array.from({ length: 30 }, (_, i) => ({
                id: `finding-${i}`,
                name: `核对频道 ${i + 1}`,
                url: 'https://example.com/articles',
                discoveredFrom: 'https://example.com',
                reason: '已核对发布者身份、原始材料和更新记录。'.repeat(8),
                status: 'pending',
                evidence: [],
              })),
            },
          },
        ],
      };

    return route.fulfill({ json: data });
  });
}
async function openSource(page: Page, width: number) {
  await page.setViewportSize({ width, height: 720 });
  await fixture(page);
  await page.goto('/#sources/' + sourceId);
  await expect(page.locator('.article-entry')).toHaveCount(40);
}
async function visible(page: Page, selector: string) {
  return page.locator(selector).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top =
      document
        .querySelector('.platform-mobile-navigation')
        ?.getBoundingClientRect().bottom ?? 0;
    return r.top >= top - 1 && r.bottom <= innerHeight + 1 &&
      [2, r.height / 2, r.height - 2].every((offset) =>
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + offset)),
      );
  });
}
// Hold the application's resize restoration without delaying native scroll events.
async function holdReadingFrames(page: Page) {
  return page.evaluateHandle(() => {
    const request = window.requestAnimationFrame;
    const cancel = window.cancelAnimationFrame;
    const pending = new Map<number, FrameRequestCallback>();
    window.requestAnimationFrame = (callback) => {
      const id = request(() => {});
      pending.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      pending.delete(id);
      cancel(id);
    };
    return {
      count: () => pending.size,
      release: () => {
        window.requestAnimationFrame = request;
        window.cancelAnimationFrame = cancel;
        for (const callback of pending.values()) callback(performance.now());
        pending.clear();
      },
    };
  });
}
for (const workspace of ['source', 'discovery']) {
  test(`${workspace} reading scroll wins over a pending focused-control resize`, async ({
    page,
  }) => {
    if (workspace === 'source') await openSource(page, 650);
    else {
      await page.setViewportSize({ width: 650, height: 720 });
      await fixture(page);
      await page.goto('/#research/' + taskId);
      await expect(page.locator('.research-candidate')).toHaveCount(30);
    }
    const control = page.locator(
      workspace === 'source' ? '#filter' : '#research-run-select',
    );
    const entry = page
      .locator(workspace === 'source' ? '.article-entry' : '.research-candidate')
      .nth(15);
    await control.focus();
    await settleReading(page);
    const frames = await holdReadingFrames(page);
    try {
      await page.setViewportSize({ width: 651, height: 640 });
      await expect
        .poll(() => frames.evaluate((gate) => gate.count()))
        .toBeGreaterThan(0);
      await entry.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      expect(Math.abs((await entry.boundingBox())!.y)).toBeLessThan(80);
    } finally {
      await frames.evaluate((gate) => gate.release());
      await frames.dispose();
    }
    await settleReading(page);
    await expect
      .poll(async () => Math.abs((await entry.boundingBox())!.y))
      .toBeLessThan(80);
    await expect(control).toBeFocused();
    await page.setViewportSize({ width: 650, height: 720 });
    await expect
      .poll(async () => Math.abs((await entry.boundingBox())!.y))
      .toBeLessThan(80);
  });
}
for (const [from, to] of [
  [1280, 390],
  [390, 1280],
  [651, 650],
  [900, 901],
]) {
  test(`visible content search survives reflow ${from} to ${to}`, async ({
    page,
  }) => {
    await openSource(page, from!);
    await page.locator('#filter').focus();
    await expect.poll(() => visible(page, '#filter')).toBe(true);
    await page.setViewportSize({ width: to!, height: 640 });
    await expect(page.locator('#filter')).toBeFocused();
    await expect.poll(() => visible(page, '#filter')).toBe(true);
    await page.keyboard.type('阅读条目 20');
    await expect(page.locator('.article-entry')).toHaveCount(1);
  });
}
test('reading survives reflow without returning to an offscreen focused search', async ({
  page,
}) => {
  await openSource(page, 1280);
  await page.locator('#filter').focus();
  const article = page.locator('.article-entry').nth(20);
  await article.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const before = await article.boundingBox();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect
    .poll(async () => (await article.boundingBox())!.y)
    .toBeLessThan(80);
  expect((await article.boundingBox())!.y).toBeGreaterThan(-80);
  expect(before!.y).toBeLessThan(80);
  await expect(page.locator('#filter')).toBeFocused();
});
test('scrolled heading stays below persistent mobile navigation', async ({
  page,
}) => {
  await openSource(page, 390);
  const title = page.locator('#source-detail h2');
  await title.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  expect(
    await title.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + 6, r.top + 10));
    }),
  ).toBe(true);
});
test('closing a drawer during desktop reflow preserves the selected navigation control', async ({
  page,
}) => {
  await openSource(page, 390);
  await openNavigation(page);
  await page.locator('#nav-research').focus();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator('.platform-navigation-drawer')).not.toBeVisible();
  await expect(page.locator('#nav-research')).toBeFocused();
});

for (const [from, to] of [
  [1280, 390],
  [390, 1280],
  [1051, 1050],
  [650, 651],
]) {
  test(`discovery evidence and its run choice survive reflow ${from} to ${to}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: from!, height: 720 });
    await fixture(page);
    await page.goto('/#research/' + taskId);
    await expect(page.locator('.research-candidate')).toHaveCount(30);
    const selector = page.locator('#research-run-select');
    await selector.focus();
    await page.setViewportSize({ width: to!, height: 640 });
    await expect(selector).toBeFocused();
    await expect.poll(() => visible(page, '#research-run-select')).toBe(true);
    const card = page.locator('.research-candidate').nth(15);
    await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const location = page.url();
    await page.setViewportSize({ width: from!, height: 720 });
    await expect
      .poll(async () => Math.abs((await card.boundingBox())!.y))
      .toBeLessThan(80);
    await expect(selector).toBeFocused();
    expect(page.url()).toBe(location);
    await card.locator('summary').click();
    await expect(card.locator('details')).toHaveAttribute('open', '');
    await page.setViewportSize({ width: to!, height: 420 });
    await expect(card.locator('summary')).toBeFocused();
    await expect(card.locator('details')).toHaveAttribute('open', '');
  });
}
test('a page at the top stays at the top when only viewport height changes', async ({
  page,
}) => {
  await openSource(page, 390);
  await page.evaluate(async () => {
    (document.activeElement as HTMLElement)?.blur();
    window.scrollTo(0, 0);
    // Let the reading observer receive this explicit scroll reset before a
    // second, independent viewport change freezes the previous anchor.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await page.setViewportSize({ width: 390, height: 420 });
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
});

test('desktop navigation focus transfers to the mobile drawer trigger on shrink', async ({
  page,
}) => {
  await openSource(page, 1280);
  await page.locator('#nav-research').focus();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect(page.locator('.platform-navigation-toggle')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.platform-navigation-drawer')).toBeVisible();
});

const modalParagraphs = Array.from(
  { length: 70 },
  (_, index) =>
    `<p>第${index + 1}段核对材料。${'使用者正在阅读完整保存的证据，需要在不同屏幕之间继续理解原始内容。'.repeat(8)}</p>`,
).join('');
const modalBody =
  modalParagraphs +
  '<pre><code>' +
  'const saved_evidence = "complete";\n'.repeat(4) +
  '</code></pre>';
async function openArticle(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page, modalBody);
  await page.goto('/#sources/' + sourceId);
  await page.locator('.article-open').first().click();
  await expect(page.locator('#article-dialog')).toBeVisible();
}
async function settleReading(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}
for (const [from, to] of [
  [1280, 390],
  [390, 1280],
  [651, 650],
  [650, 651],
]) {
  test(`long source-modal reading retains a visible paragraph through ${from} to ${to}`, async ({
    page,
  }) => {
    await openArticle(page, from!);
    const paragraph = page.locator('#article-dialog .article-html p').nth(22);
    await paragraph.evaluate((el) => {
      const dialog = el.closest('dialog')!;
      dialog.scrollTop +=
        el.getBoundingClientRect().top -
        dialog.querySelector('.drawer-top')!.getBoundingClientRect().bottom -
        24;
    });
    await settleReading(page);
    await expect(page.locator('#close-dialog')).toBeFocused();
    await page.setViewportSize({ width: to!, height: 640 });
    await expect
      .poll(() =>
        paragraph.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const top = el
            .closest('dialog')!
            .querySelector('.drawer-top')!
            .getBoundingClientRect().bottom;
          return r.bottom > top && r.top < innerHeight;
        }),
      )
      .toBe(true);
    await expect(page.locator('#close-dialog')).toBeFocused();
    await page.locator('#close-dialog').click();
    await expect(page.locator('.article-open').first()).toBeFocused();
  });
}
test('source-modal reflow retains partial paragraph progress instead of its old pixel scroll', async ({
  page,
}) => {
  await openArticle(page, 1280);
  const paragraph = page.locator('#article-dialog .article-html p').nth(22);
  const progress = () =>
    paragraph.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = el
        .closest('dialog')!
        .querySelector('.drawer-top')!
        .getBoundingClientRect().bottom;
      return (top - r.top) / r.height;
    });
  await paragraph.evaluate((el) => {
    const dialog = el.closest('dialog')!;
    const r = el.getBoundingClientRect();
    dialog.scrollTop +=
      r.top -
      dialog.querySelector('.drawer-top')!.getBoundingClientRect().bottom +
      r.height / 2;
  });
  await settleReading(page);
  const before = await progress();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect
    .poll(async () => Math.abs((await progress()) - before))
    .toBeLessThan(0.08);
});
test('source-modal code focus remains visible below the close bar after a short resize', async ({
  page,
}) => {
  await openArticle(page, 1280);
  const code = page.locator('#article-dialog .article-html pre');
  await code.focus();
  await code.evaluate((el) => {
    const dialog = el.closest('dialog')!;
    dialog.scrollTop += el.getBoundingClientRect().bottom - innerHeight + 24;
  });
  await settleReading(page);
  await page.setViewportSize({ width: 390, height: 320 });
  await expect(code).toBeFocused();
  await expect
    .poll(() =>
      code.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = el
          .closest('dialog')!
          .querySelector('.drawer-top')!
          .getBoundingClientRect().bottom;
        return r.top >= top && r.bottom <= innerHeight;
      }),
    )
    .toBe(true);
});

zoomTest(
  'native browser zoom changes the viewport and keeps source reading usable',
  async ({ page, zoom }, info) => {
    await fixture(page, modalBody);
    await page.goto('/#sources/' + sourceId);
    await page.locator('.article-open').first().click();
    const initial = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
    }));
    for (const factor of [2, 4, 1]) {
      expect(await zoom(factor)).toBeCloseTo(factor, 6);
      await expect
        .poll(() => page.evaluate(() => innerWidth))
        .toBeCloseTo(initial.width / factor, 0);
      const viewport = await page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
        document: document.documentElement.scrollWidth,
      }));
      expect(viewport.document).toBe(viewport.width);
      expect(viewport.dpr).toBeCloseTo(initial.dpr * factor, 1);
      const close = page.locator('#close-dialog');
      const r = (await close.boundingBox())!;
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.y + r.height).toBeLessThanOrEqual(viewport.height);
      await expect(page.locator('#article-dialog .article-html')).toContainText(
        '第70段核对材料',
      );
      await nativeZoomScreenshot(
        page,
        info.outputPath(`native-browser-zoom-${factor}.png`),
      );
    }
  },
);

test('source-modal plain text retains its reading progress without paragraph elements', async ({
  page,
}) => {
  const text = Array.from(
    { length: 70 },
    (_, i) => `第${i + 1}段原始文字。${'完整保留的未格式化材料。'.repeat(20)}`,
  ).join('\n\n');
  await page.setViewportSize({ width: 1280, height: 900 });
  await fixture(page, '', text);
  await page.goto('/#sources/' + sourceId);
  await page.locator('.article-open').first().click();
  const copy = page.locator('#article-dialog .content-plain');
  const progress = () =>
    copy.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = el
        .closest('dialog')!
        .querySelector('.drawer-top')!
        .getBoundingClientRect().bottom;
      return (top - r.top) / r.height;
    });
  await copy.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const dialog = el.closest('dialog')!;
    dialog.scrollTop +=
      r.top -
      dialog.querySelector('.drawer-top')!.getBoundingClientRect().bottom +
      r.height * 0.35;
  });
  await settleReading(page);
  const before = await progress();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect
    .poll(async () => Math.abs((await progress()) - before))
    .toBeLessThan(0.03);
  await expect(copy).toHaveText(text);
});

test('newer header focus owns a pending source-modal reflow', async ({
  page,
}) => {
  await openArticle(page, 1280);
  await page.locator('#article-dialog .article-html pre').focus();
  await settleReading(page);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('resize'));
    document
      .querySelector<HTMLButtonElement>('#close-dialog')!
      .focus({ preventScroll: true });
    document.querySelector<HTMLDialogElement>('#article-dialog')!.scrollTop = 0;
  });
  await settleReading(page);
  await expect(page.locator('#close-dialog')).toBeFocused();
  expect(
    await page.locator('#article-dialog').evaluate((el) => el.scrollTop),
  ).toBe(0);
});

test('pending source-modal reflow cannot move a newly opened record', async ({
  page,
}) => {
  await openArticle(page, 1280);
  await page.locator('#article-dialog .article-html pre').focus();
  await settleReading(page);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('resize'));
    document.querySelector<HTMLButtonElement>('#close-dialog')!.click();
    document
      .querySelector<HTMLButtonElement>('.article-open[data-item="article-1"]')!
      .click();
  });
  await expect(page.locator('#article-title')).toHaveText('阅读条目 2');
  await settleReading(page);
  expect(
    await page.locator('#article-dialog').evaluate((el) => el.scrollTop),
  ).toBe(0);
  await expect(page.locator('#close-dialog')).toBeFocused();
});

test('a large focused code region retains its visible lines through modal reflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await fixture(
    page,
    '<pre><code>' +
      Array.from(
        { length: 80 },
        (_, i) => `line_${i + 1} = "complete evidence";`,
      ).join('\n') +
      '</code></pre>',
  );
  await page.goto('/#sources/' + sourceId);
  await page.locator('.article-open').first().click();
  const code = page.locator('#article-dialog .article-html pre');
  await code.focus();
  const progress = () =>
    code.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = el
        .closest('dialog')!
        .querySelector('.drawer-top')!
        .getBoundingClientRect().bottom;
      return (top - r.top) / r.height;
    });
  await code.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const dialog = el.closest('dialog')!;
    dialog.scrollTop +=
      r.top -
      dialog.querySelector('.drawer-top')!.getBoundingClientRect().bottom +
      r.height / 2;
  });
  await settleReading(page);
  const before = await progress();
  await page.setViewportSize({ width: 390, height: 640 });
  await expect(code).toBeFocused();
  await expect
    .poll(async () => Math.abs((await progress()) - before))
    .toBeLessThan(0.03);
});

zoomTest(
  'native zoom preserves a partially read source paragraph at200 and400percent',
  async ({ page, zoom }, info) => {
    await fixture(page, modalBody);
    await page.goto('/#sources/' + sourceId);
    await page.locator('.article-open').first().click();
    const paragraph = page.locator('#article-dialog .article-html p').nth(22);
    const progress = () =>
      paragraph.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = el
          .closest('dialog')!
          .querySelector('.drawer-top')!
          .getBoundingClientRect().bottom;
        return (top - r.top) / r.height;
      });
    await paragraph.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const dialog = el.closest('dialog')!;
      dialog.scrollTop +=
        r.top -
        dialog.querySelector('.drawer-top')!.getBoundingClientRect().bottom +
        r.height / 2;
    });
    await settleReading(page);
    const before = await progress();
    for (const factor of [2, 4, 1]) {
      expect(await zoom(factor)).toBeCloseTo(factor, 6);
      await expect
        .poll(async () => Math.abs((await progress()) - before))
        .toBeLessThan(0.08);
      await expect(page.locator('#close-dialog')).toBeFocused();
      await nativeZoomScreenshot(
        page,
        info.outputPath(`native-reading-progress-${factor}.png`),
      );
    }
  },
);

for (const area of ['source', 'discovery'] as const) {
  zoomTest(
    `native zoom retains ${area} controls and their keyboard focus at200 and400percent`,
    async ({ page, zoom }, info) => {
      await fixture(page);
      await page.goto(
        area === 'source' ? '/#sources/' + sourceId : '/#research/' + taskId,
      );
      const control = page.locator(
        area === 'source' ? '#filter' : '#research-run-select',
      );
      await expect(control).toBeVisible();
      await control.focus();
      await expect(control).toBeFocused();
      const width = await page.evaluate(() => innerWidth);
      for (const factor of [2, 4, 1]) {
        expect(await zoom(factor)).toBeCloseTo(factor, 6);
        await expect
          .poll(() => page.evaluate(() => innerWidth))
          .toBeCloseTo(width / factor, 0);
        await expect(control).toBeFocused();
        await expect
          .poll(() =>
            control.evaluate((el) => {
              const r = el.getBoundingClientRect();
              const top =
                document
                  .querySelector('.platform-mobile-navigation')
                  ?.getBoundingClientRect().bottom ?? 0;
              const visible =
                r.top >= top &&
                r.bottom <= innerHeight &&
                r.left >= 0 &&
                r.right <= innerWidth;
              return visible
                ? null
                : {
                    top,
                    bounds: r.toJSON(),
                    scroll: scrollY,
                    viewport: [innerWidth, innerHeight],
                    ratio: devicePixelRatio,
                  };
            }),
          )
          .toBeNull();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(await page.evaluate(() => innerWidth));
        if (area === 'source') {
          await control.fill('阅读条目 20');
          await expect(page.locator('.article-entry')).toHaveCount(1);
          await control.clear();
        }
        await nativeZoomScreenshot(
          page,
          info.outputPath(`native-${area}-controls-${factor}.png`),
        );
      }
    },
  );
}
