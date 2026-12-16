import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import {
  zoomTest,
  expectZoomControl,
  nativeZoomScreenshot,
} from './browser-zoom';

const at = '2026-12-03T05:00:00Z';
const inventory = () =>
  Array.from({ length: 400 }, (_, index) => ({
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`,
    name:
      index === 0
        ? 'Alpha research'
        : index === 1
          ? 'Beta notes'
          : index === 300
            ? 'Zebra research archive'
            : index === 399
              ? 'Zebra releases'
              : `Research source ${String(index + 1).padStart(3, '0')}`,
    type: index % 5 === 0 ? 'api' : 'rss',
    enabled: index !== 1,
    url: 'https://example.test/feed',
    intervalSeconds: 1200,
    itemCount: 1,
    recentItemCount: 1,
    createdAt: at,
    updatedAt: at,
    nextRunAt: '2026-12-03T05:20:00Z',
    running: false,
    lastRun: null,
    consecutiveFailures: 0,
    persistentFailure: false,
    lastSuccessAt: null,
  }));
async function fixture(page: Page) {
  const state = {
    sources: inventory(),
    overviewReads: 0,
    failOverview: false,
    itemReads: [] as string[],
    writes: [] as string[],
  };
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') state.writes.push(path);
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) {
      state.overviewReads++;
      if (state.failOverview)
        return route.fulfill({
          status: 503,
          json: { error: 'OVERVIEW_UNAVAILABLE' },
        });
      json = { sources: state.sources, serverTime: at };
    } else if (path === '/api/settings')
      json = {
        proxy: { configured: false },
        privateNetworkAllowlist: [],
      };
    else if (path === '/api/settings/llm')
      json = { llm: { profiles: [], routing: { rules: [] } } };
    else if (path.endsWith('/items')) {
      const sourceId = path.split('/')[3];
      state.itemReads.push(sourceId);
      json = [
        {
          id: 'article-' + sourceId,
          externalId: 'article-' + sourceId,
          sourceId,
          title: 'Saved article',
          content: 'Read this saved source content.',
          firstSeenAt: at,
          lastSeenAt: at,
          publishedAt: at,
        },
      ];
    } else if (path.endsWith('/runs') || path.endsWith('/repairs')) json = [];
    else if (path.endsWith('/icon')) return route.fulfill({ status: 404 });
    return route.fulfill({ json });
  });
  return state;
}
const entryCount = (page: Page) =>
  page
    .locator('#source-list .source-card')
    .evaluateAll(
      (cards) =>
        cards.filter((card) => (card as HTMLElement).tabIndex === 0).length,
    );

for (const width of [1440, 1920]) {
  test(`collapsing the source browser keeps keyboard reading in view at ${width}px`, async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page);
    await page.route('**/api/sources/*/items**', (route) => route.fulfill({
      json: Array.from({ length: 40 }, (_, index) => ({
        id: `reading-${index}`,
        externalId: `reading-${index}`,
        sourceId: f.sources[0].id,
        title: `Reading material ${index}`,
        content: 'Source material for continued reading. '.repeat(30),
        firstSeenAt: at,
        lastSeenAt: at,
        publishedAt: at,
      })),
    }));
    await page.goto('/#sources');
    const summary = page.locator('.source-panel > summary');
    const entry = page.locator('.article-entry').nth(15);
    await entry.scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy({ top: 100, behavior: 'instant' }));
    const summaryBounds = (await summary.boundingBox())!;
    expect(summaryBounds.y).toBeGreaterThanOrEqual(0);
    expect(summaryBounds.y + summaryBounds.height).toBeLessThan(900);
    const before = (await entry.boundingBox())!;
    await summary.click();
    await expect(page.locator('.source-panel')).not.toHaveAttribute('open');
    await expect(page.locator('#data-content [data-item]:focus')).toHaveCount(1);
    const focusedId = await page.locator('#data-content [data-item]:focus').getAttribute('data-item');
    const after = (await entry.boundingBox())!;
    expect(Math.abs(after.y - before.y)).toBeLessThan(3);
    await page.keyboard.press('Tab');
    if (browserName === 'webkit') {
      // This WebKit environment skips ordinary buttons with Tab. Both its
      // default navigation and its all-controls shortcut must retain reading.
      expect(Math.abs((await entry.boundingBox())!.y - after.y)).toBeLessThan(3);
      await page.locator(`#data-content [data-item="${focusedId}"]`).focus();
      await page.keyboard.press('Alt+Tab');
    }
    const focus = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement;
      const rect = active.getBoundingClientRect();
      return { inContent: !!active.closest('#data-content'), top: rect.top, bottom: rect.bottom, tag: active.tagName, id: active.id, scrollY };
    });
    expect(focus).toMatchObject({ inContent: true });
    expect(focus.top).toBeGreaterThanOrEqual(0);
    expect(focus.bottom).toBeLessThanOrEqual(900);
    expect(Math.abs((await entry.boundingBox())!.y - after.y)).toBeLessThan(3);
    // A later reader choice owns focus while the native toggle is queued.
    await page.locator('.source-panel').evaluate((node) => {
      (node as HTMLDetailsElement).open = true;
    });
    const newer = entry.locator('[data-item]');
    await newer.evaluate((node) => {
      const summary = document.querySelector<HTMLElement>('.source-panel > summary')!;
      summary.focus({ preventScroll: true });
      summary.click();
      (node as HTMLElement).focus({ preventScroll: true });
    });
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(newer).toBeFocused();
    expect(f.writes).toEqual([]);
  });
}

test('collapsing a visible source summary retains its keyboard focus', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fixture(page);
  await page.goto('/#sources');
  const summary = page.locator('.source-panel > summary');
  await summary.focus();
  await summary.press('Enter');
  await expect(page.locator('.source-panel')).not.toHaveAttribute('open');
  await expect(summary).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#source-reading-title')).toBeFocused();
});

for (const width of [390, 900]) {
  test(`initial overview recovery preserves compact reading space and explicit browser choice at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page);
    f.failOverview = true;
    await page.goto('/#sources');
    await expect(page.locator('#connection-error')).toBeVisible();
    const panel = page.locator('.source-panel');
    await expect(panel).not.toHaveAttribute('open');
    f.failOverview = false;
    await page.locator('#retry').click();
    await expect(page.locator('#source-reading-title')).toHaveText(f.sources[0].name);
    await expect(page.locator('#connection-error')).toBeHidden();
    await expect(panel).not.toHaveAttribute('open');
    const article = (await page.locator('.article-entry').first().boundingBox())!;
    expect(article.y + article.height).toBeLessThanOrEqual(900);
    await panel.locator(':scope > summary').click();
    f.failOverview = true;
    await page.locator('#refresh').click();
    await expect(page.locator('#connection-error')).toBeVisible();
    f.failOverview = false;
    await page.locator('#retry').click();
    await expect(page.locator('#connection-error')).toBeHidden();
    await expect(panel).toHaveAttribute('open');
    expect(f.writes).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`source search identifies matching sites without changing the current content at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page);
    f.sources[398].name = f.sources[399].name = 'Research releases';
    f.sources[398].url = 'https://archive.example.test/feed';
    f.sources[399].url = 'https://current.example.test/feed';
    await page.goto('/#sources');
    await expect(page.locator('#source-reading-title')).toHaveText('Alpha research');
    await page.locator('#find-data-source').click();
    const chooser = page.getByRole('dialog', { name: '查找数据源', exact: true });
    const search = chooser.getByRole('searchbox');
    await search.fill('Research releases RSS');
    const results = chooser.locator('[data-command-result]');
    await expect(results).toHaveCount(2);
    await expect(results.first()).toContainText('archive.example.test');
    await expect(results.last()).toContainText('current.example.test');
    const dialogBounds = (await chooser.boundingBox())!;
    const footerBounds = (await chooser.locator('footer').boundingBox())!;
    expect(dialogBounds.y + dialogBounds.height - footerBounds.y - footerBounds.height).toBeLessThan(3);
    for (const result of await results.all()) {
      const box = (await result.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    await page.screenshot({ path: info.outputPath(`source-choice-${width}.png`) });
    await search.fill('missing-source');
    await expect(results).toHaveCount(0);
    await expect(chooser).toContainText('没有找到匹配的数据源');
    await chooser.press('Escape');
    await expect(page.locator('#find-data-source')).toBeFocused();
    await expect(page.locator('#source-reading-title')).toHaveText('Alpha research');
    expect(f.writes).toEqual([]);
  });
}

for (const width of [390, 1280, 1920]) {
  test(`source choice yields the workspace to news and opens a comfortable reader at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page);
    await page.goto('/#sources');
    const inventory = page.locator('.source-panel');
    await expect(page.locator('#source-reading-title')).toHaveText(
      f.sources[0].name,
    );
    if (width > 900) await inventory.locator(':scope > summary').click();
    await expect(inventory).not.toHaveAttribute('open');
    const available = (await page.locator('.collection-layout').boundingBox())!;
    const content = (await page
      .locator('#source-content-region')
      .boundingBox())!;
    expect(content.width).toBeGreaterThanOrEqual(available.width - 2);
    await page.locator('#find-data-source').click();
    const chooser = page.getByRole('dialog', {
      name: '查找数据源',
      exact: true,
    });
    await expect(chooser.locator('[data-command-result]')).toHaveCount(400);
    await chooser
      .getByRole('searchbox', { name: '查找数据源', exact: true })
      .fill('Zebra RSS');
    await expect(chooser.locator('[data-command-result]')).toHaveCount(1);
    await chooser.locator('[data-command-result]').press('Enter');
    await expect(chooser).not.toBeVisible();
    await expect(page.locator('#source-reading-title')).toHaveText(
      'Zebra releases',
    );
    await expect(inventory).not.toHaveAttribute('open');
    const article = page.locator('#data-content [data-item]').first();
    await expect(article).toBeVisible();
    await page.screenshot({
      path: info.outputPath(`news-workspace-${width}.png`),
      fullPage: true,
    });
    await article.click();
    const reader = page.locator('#article-dialog');
    await expect(reader).toBeVisible();
    const bounds = (await reader.boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(width < 650 ? width - 1 : 1000);
    expect(Math.abs(bounds.x + bounds.width / 2 - width / 2)).toBeLessThan(2);
    await expect(reader).toContainText('Read this saved source content.');
    await page.screenshot({
      path: info.outputPath(`news-reader-${width}.png`),
    });
    await reader.press('Escape');
    await expect(article).toBeFocused();
    expect(f.writes).toEqual([]);
  });
}

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    for (const width of [320, 1440])
      test(`${language} ${theme} source browser has one keyboard entry at${width}`, async ({
        page,
      }, info) => {
        test.setTimeout(40000);
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 800 });
        const f = await fixture(page);
        await page.goto('/#sources');
        if (width <= 900) await page.locator('.source-panel > summary').click();
        const list = page.locator('#source-list');
        const cards = list.locator('.source-card');
        await expect(cards).toHaveCount(400);
        expect(await entryCount(page)).toBe(1);
        await expect(list).toHaveAttribute('role', 'listbox');
        await expect(list).toHaveAttribute('tabindex', '-1');
        await expect(list).toHaveAttribute(
          'aria-describedby',
          'source-list-help',
        );
        await page.locator('#source-type-filter').press('Tab');
        await expect(cards.first()).toBeFocused();
        const help = page.locator('#source-list-help');
        await expect(help).toBeVisible();
        const helpBounds = await help.boundingBox();
        expect(helpBounds!.y).toBeGreaterThanOrEqual(width <= 900 ? 56 : 0);
        expect(helpBounds!.y + helpBounds!.height).toBeLessThanOrEqual(800);
        expect(helpBounds!.x).toBeGreaterThanOrEqual(0);
        expect(helpBounds!.x + helpBounds!.width).toBeLessThanOrEqual(width);
        const before = f.itemReads.length;
        const address = page.url();
        await cards.first().press('ArrowDown');
        await expect(cards.nth(1)).toBeFocused();
        await expect(cards.first()).toHaveAttribute('aria-selected', 'true');
        await expect(cards.nth(1)).toHaveAttribute('aria-selected', 'false');
        await expect(page.locator('#source-detail h2')).toHaveText(
          f.sources[0].name,
        );
        await expect(page).toHaveURL(address);
        await cards.nth(1).press('End');
        await expect(cards.last()).toBeFocused();
        await cards.last().press('Home');
        await expect(cards.first()).toBeFocused();
        await cards.first().press('z');
        await expect(cards.nth(300)).toBeFocused();
        await cards.nth(300).press('z');
        await expect(cards.last()).toBeFocused();
        expect(f.itemReads).toHaveLength(before);
        await cards.last().press('Enter');
        await expect(page.locator('#source-detail h2')).toHaveText(
          f.sources[399].name,
        );
        await expect(cards.last()).toHaveAttribute('aria-selected', 'true');
        await expect(list.locator('[aria-selected=true]')).toHaveCount(1);
        await cards.last().press('Tab');
        const heading = page.locator('#source-detail h2');
        await expect(heading).toBeFocused();
        await expectZoomControl(heading);
        await heading.press('Shift+Tab');
        await expect(cards.last()).toBeFocused();
        await cards.last().press('ArrowUp');
        await expect(cards.nth(398)).toBeFocused();
        await cards.nth(398).press('Space');
        await expect(heading).toHaveText(f.sources[398].name);
        expect(await entryCount(page)).toBe(1);
        await page.screenshot({
          path: info.outputPath('source-browser-keyboard.png'),
        });
        if (language === 'zh' && theme === 'light' && width === 320)
          await auditAcrossThemes(page, info, 'source-browser-keyboard');
        expect(f.writes).toHaveLength(0);
      });

for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} source browser filtering retains opened content and a usable entry at${width}`, async ({
      page,
    }) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 800 });
      const f = await fixture(page);
      await page.goto('/#sources');
      if (width <= 900) await page.locator('.source-panel > summary').click();
      const list = page.locator('#source-list');
      const selected = f.sources[204];
      await list.locator('.source-card').nth(204).click();
      const heading = page.locator('#source-detail h2');
      await expect(heading).toHaveText(selected.name);
      const reads = f.itemReads.length;
      await page.locator('#source-search').fill('No matching source');
      await expect(list.locator('.source-card')).toHaveCount(0);
      await expect(list).toHaveAttribute('role', 'region');
      await expect(page.locator('#source-list-help')).toBeHidden();
      await expect(heading).toHaveText(selected.name);
      await page.locator('#clear-source-filters').click();
      await expect(list.locator('.source-card')).toHaveCount(400);
      expect(await entryCount(page)).toBe(1);
      await page.locator('#source-type-filter').press('Tab');
      await expect(list.locator('[aria-selected=true]')).toBeFocused();
      await page.locator('#source-status-filter').selectOption('paused');
      await expect(list.locator('.source-card')).toHaveCount(1);
      await expect(heading).toHaveText(selected.name);
      await page.locator('#source-type-filter').press('Tab');
      await expect(list.locator('.source-card')).toBeFocused();
      await expect(list.locator('.source-card')).toHaveAttribute(
        'aria-selected',
        'false',
      );
      expect(f.itemReads).toHaveLength(reads);
      await list.locator('.source-card').press('Enter');
      await expect(heading).toHaveText(f.sources[1].name);
      await list.locator('.source-card').press('Tab');
      await expect(heading).toBeFocused();
      expect(f.writes).toHaveLength(0);
    });

for (const theme of ['light', 'dark'] as const)
  test(`${theme} polling keeps browsing focus separate from the opened source`, async ({
    page,
  }) => {
    await page.clock.install();
    await page.emulateMedia({ colorScheme: theme });
    const f = await fixture(page);
    await page.goto('/#sources');
    const cards = page.locator('#source-list .source-card');
    await expect(cards).toHaveCount(400);
    await cards.first().focus();
    await cards.first().press('ArrowDown');
    await expect(cards.nth(1)).toBeFocused();
    const reads = f.overviewReads;
    f.sources[1].name = 'Updated beta notes';
    f.sources[1].itemCount = 5;
    await page.clock.fastForward(15100);
    await expect.poll(() => f.overviewReads).toBeGreaterThan(reads);
    await expect(cards.nth(1)).toBeFocused();
    await expect(cards.nth(1)).toContainText('Updated beta notes');
    await expect(cards.first()).toHaveAttribute('aria-selected', 'true');
    expect(await entryCount(page)).toBe(1);
    await cards.nth(1).press('Tab');
    await expect(page.locator('#source-detail h2')).toBeFocused();
    await page.locator('#source-detail h2').press('Shift+Tab');
    await expect(cards.first()).toBeFocused();
    await cards.first().press('ArrowDown');
    const nextRead = f.overviewReads;
    f.sources.splice(1, 1);
    await page.clock.fastForward(15100);
    await expect.poll(() => f.overviewReads).toBeGreaterThan(nextRead);
    await expect(page.locator('#source-search')).toBeFocused();
    await expect(page.locator('#source-detail h2')).toHaveText(
      f.sources[0].name,
    );
    expect(await entryCount(page)).toBe(1);
    expect(f.writes).toHaveLength(0);
  });

for (const language of ['zh', 'en'])
  test(`${language} a recovered source inventory exposes one entry and hides unavailable actions honestly`, async ({
    page,
  }) => {
    await page.addInitScript(
      (lang) => localStorage.setItem('ui_language', lang),
      language,
    );
    const f = await fixture(page);
    f.failOverview = true;
    await page.goto('/#sources');
    await expect(page.locator('#source-list')).toHaveAttribute(
      'role',
      'region',
    );
    await expect(page.locator('#source-list-help')).toBeHidden();
    await expect(page.locator('#source-list .source-card')).toHaveCount(0);
    await expect(page.locator('#connection-error')).toContainText(
      language === 'zh' ? '尚未读取到概览数据' : 'has not loaded yet',
    );
    f.failOverview = false;
    await page.locator('#refresh').click();
    await expect(page.locator('#source-list .source-card')).toHaveCount(400);
    await expect(page.locator('#source-list')).toHaveAttribute(
      'role',
      'listbox',
    );
    f.failOverview = true;
    await page.locator('#refresh').click();
    await expect(page.locator('#connection-error')).toContainText(
      language === 'zh' ? '已保留上次的数据' : 'last known data',
    );
    await expect(page.locator('#source-list .source-card')).toHaveCount(400);
    expect(await entryCount(page)).toBe(1);
    expect(f.writes).toHaveLength(0);
  });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(
      `${language} ${theme} native source-list keyboard reflow`,
      () => {
        zoomTest.use({ colorScheme: theme });
        zoomTest(
          'browsing and entering selected content stays visible at native zoom',
          async ({ page, zoom }, info) => {
            await page.addInitScript(
              (lang) => localStorage.setItem('ui_language', lang),
              language,
            );
            const f = await fixture(page);
            await page.goto('/#sources');
            const cards = page.locator('#source-list .source-card');
            await expect(cards).toHaveCount(400);
            await cards.first().focus();
            await cards.first().press('End');
            await expect(cards.last()).toBeFocused();
            for (const factor of [2, 4]) {
              expect(await zoom(factor)).toBeCloseTo(factor, 6);
              await expectZoomControl(cards.last());
            }
            await cards.last().press('Enter');
            await expect(page.locator('#source-detail h2')).toHaveText(
              f.sources[399].name,
            );
            await cards.last().press('Tab');
            await expectZoomControl(page.locator('#source-detail h2'));
            await nativeZoomScreenshot(
              page,
              info.outputPath('source-list-content-zoom-4.png'),
            );
            expect(f.writes).toHaveLength(0);
          },
        );
      },
    );
