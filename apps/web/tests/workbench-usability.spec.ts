import { openTopicManagement } from './navigation';
import { expectZoomControl, zoomTest } from './browser-zoom';
import { assertAccessible } from './accessibility-check';
import { expect, test, type Page } from '@playwright/test';

const at = '2026-12-02T08:00:00Z';
const sources = Array.from({ length: 40 }, (_, i) => ({
  id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
  name: `公开信息来源 ${i + 1}`,
  type: 'rss',
  description: '',
  contentKind: 'document',
  config: {},
  dependencies: {},
  enabled: true,
  url: 'https://example.com/feed',
  intervalSeconds: 1200,
  itemCount: 1,
  recentItemCount: 1,
  createdAt: at,
  updatedAt: at,
  running: false,
  lastRun: null,
  consecutiveFailures: 0,
}));
const discoveries = Array.from({ length: 40 }, (_, i) => ({
  id: `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
  name: `持续发现任务 ${i + 1}`,
  objective: '寻找有原始内容的公开信息栏目',
  enabled: false,
  mode: 'find',
  intervalSeconds: 604800,
  nextRunAt: at,
  guidance: '',
  summary: '',
  nextActions: [],
  contextTables: [],
}));
async function fixture(page: Page, language = 'zh') {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [] };
    if (path === '/api/settings') data = { language };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) data = { sources, serverTime: at };
    if (path === '/api/research/tasks') data = { items: discoveries };
    const task = discoveries.find(
      (item) => path === '/api/research/tasks/' + item.id,
    );
    if (task) data = { task, candidates: [], runs: [], moreRuns: false };
    if (
      path.endsWith('/items') ||
      path.endsWith('/runs') ||
      path.endsWith('/repairs')
    )
      data = [];
    if (path === '/api/settings/llm')
      data = { llm: { profiles: [], routing: { rules: [] } } };
    return route.fulfill({ json: data });
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [
    320, 390, 650, 651, 768, 800, 801, 900, 901, 1050, 1051, 1100, 1280, 1440,
    1728, 1920, 2560, 3840,
  ]) {
    test(`${theme} populated discovery panes stay separate at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: width < 650 ? 844 : 906 });
      await page.emulateMedia({ colorScheme: theme });
      await fixture(page);
      await page.goto('/#research');
      if (width <= 1050)
        await page.locator('[data-research-browser] > summary').click();
      const browser = page.locator('.research-layout > .task-browser');
      const detail = page.locator('.research-detail');
      await expect(detail).toContainText(discoveries[0].name);
      const heading = (await page
        .locator('#research-page .task-page-heading')
        .boundingBox())!;
      expect(heading.height).toBeLessThan(240);
      const list = page.locator('[data-research-list]');
      expect(
        await list.evaluate((el) => el.scrollHeight > el.clientHeight),
      ).toBe(true);
      const a = (await browser.boundingBox())!,
        b = (await detail.boundingBox())!;
      expect(a.x + a.width <= b.x + 1 || a.y + a.height <= b.y + 1).toBe(true);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      await list.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      const last = list.getByRole('button').last();
      await last.click();
      await expect(detail).toContainText(discoveries[39].name);
      if (width <= 1050)
        await page.locator('[data-research-browser] > summary').click();
      await page
        .getByRole('searchbox', { name: '搜索发现任务' })
        .fill('不存在');
      await expect(list).toContainText('没有匹配的发现任务');
      await expect(detail).toContainText(discoveries[39].name);
      await page
        .getByRole('searchbox', { name: '搜索发现任务' })
        .fill('任务 40');
      await expect(list.getByRole('button')).toHaveCount(1);
      await page.screenshot({
        path: info.outputPath(`discovery-${width}.png`),
        fullPage: true,
      });
    });
  }
}

test('source tabs support keyboard navigation and the skip link preserves the page', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#sources');
  await expect(page.locator('#source-detail')).toContainText(sources[0].name);
  const tabs = page.locator('.tabs-row [role="tab"]');
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#tab-runs')).toBeFocused();
  await expect(page.locator('#data-content')).toHaveAttribute(
    'aria-labelledby',
    'tab-runs',
  );
  await page.keyboard.press('End');
  await expect(page.locator('#tab-deleted')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tabs.first()).toBeFocused();
  const beforeSkip = page.url();
  expect(new URL(beforeSkip).hash).toBe('#sources/' + sources[0].id);
  await page.locator('.skip-to-content').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(beforeSkip);
  await expect(page.locator('#main-content')).toBeFocused();
});

for (const language of ['zh', 'en'])
test.describe(`${language} discovery browser intent across reflow`, () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(lang => localStorage.setItem('ui_language', lang), language);
  });
  for (const [from, to] of [[1440, 390], [1051, 1050]] as const)
    test(`desktop default yields to selected discovery content at ${from}to${to}`, async ({ page }) => {
      await page.setViewportSize({ width: from, height: 900 });
      await fixture(page, language);
      await page.goto('/#research');
      const browser = page.locator('[data-research-browser]');
      const search = page.locator('[data-research-filter]');
      await expect(browser).toHaveAttribute('open', '');
      await search.fill('任务 40');
      await page.locator('[data-research-name]').focus();
      await page.setViewportSize({ width: to, height: 900 });
      await expect(browser).not.toHaveAttribute('open');
      await expect(search).toHaveValue('任务 40');
      await expect(page.locator('[data-research-name]')).toContainText(discoveries[0].name);
      await expect(page.locator('[data-research-name]')).toBeInViewport();
      await page.setViewportSize({ width: from, height: 900 });
      await expect(browser).toHaveAttribute('open', '');
      await expect(search).toHaveValue('任务 40');
      await page.setViewportSize({ width: to, height: 900 });
      await expect(browser).not.toHaveAttribute('open');
    });

  test('an explicitly expanded compact discovery browser keeps its query and choice across desktop return', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await fixture(page, language);
    await page.goto('/#research');
    const browser = page.locator('[data-research-browser]');
    const summary = browser.locator(':scope > summary');
    const search = page.locator('[data-research-filter]');
    await expect(browser).not.toHaveAttribute('open');
    await summary.click();
    await search.fill('任务 40');
    await page.locator('[data-research-name]').focus();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(browser).toHaveAttribute('open', '');
    await expect(search).toHaveValue('任务 40');
    await summary.click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(browser).not.toHaveAttribute('open');
    await expect(search).toHaveValue('任务 40');
  });

  test('focused discovery search remains usable on compact entry and selecting a task resets the compact expansion', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fixture(page, language);
    await page.goto('/#research');
    const browser = page.locator('[data-research-browser]');
    const search = page.locator('[data-research-filter]');
    await search.fill('任务 40');
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(browser).toHaveAttribute('open', '');
    await expect(search).toBeFocused();
    await expect(search).toBeInViewport();
    const choices = page.locator('[data-research-list] button');
    await expect(choices).toHaveCount(1);
    await choices.first().click();
    await expect(page.locator('[data-research-name]')).toHaveText(discoveries[39].name);
    await expect(browser).not.toHaveAttribute('open');
    await expect(page.locator('[data-research-name]')).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(browser).not.toHaveAttribute('open');
    await expect(search).toHaveValue('任务 40');
  });
});

test('changing page resets the document scroll and mobile source search remains usable', async ({
  page,
}) => {
  await fixture(page);
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto('/#sources');
  await page.locator('.source-panel > summary').click();
  const list = page.locator('#source-list');
  await expect(list.locator('.source-card')).toHaveCount(40);
  expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
    true,
  );
  const box = (await list.boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(241);
  await page.locator('#source-search').fill('来源 40');
  await expect(list.locator('.source-card')).toHaveCount(1);
  await page.evaluate(() => {
    document.body.style.minHeight = '2000px';
    window.scrollTo(0, 500);
  });
  await page.getByRole('button', { name: '导航', exact: true }).click();
  await page.getByRole('button', { name: '来源发现', exact: true }).click();
  await expect(page.locator('.research-detail')).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('storage search filters locally without resetting an unsaved retention form', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/storage/overview', (route) =>
    route.fulfill({
      json: {
        volume: null,
        sources: sources.map((s) => ({
          ...s,
          storage: { dataBytes: 100, mediaBytes: 0, measuredAt: at },
        })),
      },
    }),
  );
  await page.route('**/api/storage/retention', (route) =>
    route.fulfill({ json: { defaultDays: 0, revision: 1 } }),
  );
  await page.goto('/#settings/storage');
  await expect(page.locator('[data-storage-row]')).toHaveCount(40);
  await page.locator('#retention-mode').selectOption('days');
  await page.locator('#retention-days').fill('90');
  await page.locator('#storage-search').fill('来源 40');
  await expect(page.locator('[data-storage-row]:visible')).toHaveCount(1);
  await expect(page.locator('#retention-days')).toHaveValue('90');
  await page.locator('#storage-search').fill('没有');
  await expect(page.locator('[data-storage-no-match]')).toBeVisible();
  await page.locator('#storage-search').fill('');
  await expect(page.locator('[data-storage-row]:visible')).toHaveCount(40);
});

test('discovery explains model rate limits while keeping the diagnostic code available', async ({
  page,
}) => {
  await fixture(page);
  const task = discoveries[0];
  await page.route(
    (url) => url.pathname === '/api/research/tasks/' + task.id,
    (route) =>
      route.fulfill({
        json: {
          task,
          candidates: [],
          runs: [
            {
              id: task.id,
              status: 'partial',
              trigger: 'manual',
              startedAt: at,
              finishedAt: at,
              errorCode: 'LLM_HTTP_429',
              sourceIds: [],
              toolCalls: 0,
              tokens: 0,
              details: { steps: [] },
            },
          ],
        },
      }),
  );
  await page.goto('/#research');
  await expect(page.locator('[data-research-run]')).toContainText(
    '模型服务限流或额度不足',
  );
  await page.getByText('错误代码', { exact: true }).click();
  await expect(page.locator('[data-research-run] code')).toHaveText(
    'LLM_HTTP_429',
  );
});

for (const language of ['zh', 'en']) {
  for (const width of [390, 1440]) {
    test(`${language} discovery verification timeout explains the outcome at${width}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await fixture(page, language);
      const task = discoveries[0];
      await page.route(
        (url) => url.pathname === '/api/research/tasks/' + task.id,
        (route) =>
          route.fulfill({
            json: {
              task,
              candidates: [],
              runs: [{
                id: task.id,
                status: 'partial',
                trigger: 'manual',
                startedAt: at,
                finishedAt: at,
                errorCode: null,
                sourceIds: [],
                toolCalls: 0,
                tokens: 0,
                details: {
                  mode: 'find',
                  steps: [],
                  findings: [{
                    id: 'retained-channel',
                    name: 'Retained channel',
                    url: 'https://example.com/channel',
                    discoveredFrom: 'https://example.com',
                    reason: 'Publisher and samples checked; execution remains incomplete.',
                    status: 'failed',
                    errorCode: 'SANDBOX_TIMEOUT',
                    evidence: [],
                  }],
                },
              }],
            },
          }),
      );
      await page.goto('/#research/' + task.id);
      const card = page.locator('.research-candidate:visible');
      await expect(card).toContainText(
        language === 'zh'
          ? '执行超时，尚未完成验证。可查看已有依据，稍后继续核对。'
          : 'Execution timed out before verification finished. Review the available evidence and check again later.',
      );
      await expect(
        card.getByRole('link', { name: 'example.com/channel' }),
      ).toBeVisible();
      await expect(card.locator('code')).toBeHidden();
      await card
        .getByText(language === 'zh' ? '错误代码' : 'Error code', { exact: true })
        .click();
      await expect(card.locator('code')).toHaveText('SANDBOX_TIMEOUT');
      await expect(card.locator('code')).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    });
  }
}

test.describe('touch navigation', () => {
  test.use({ hasTouch: true });
  test('landscape keeps the close action reachable and phone inputs avoid zoom', async ({
    page,
  }) => {
    await fixture(page);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/#sources');
    await page.getByRole('button', { name: '导航', exact: true }).click();
    await page.locator('#nav-language').focus();
    const close = page.getByRole('button', { name: '关闭导航', exact: true });
    const box = (await close.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThan(390);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await close.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#source-search')).toHaveCSS('font-size', '16px');
    await page.getByRole('button', { name: '导航', exact: true }).click();
    const nav = page.getByRole('button', { name: '工作流', exact: true });
    expect((await nav.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
});

test('source maintenance remains expanded and focused across refresh, and resets for another source', async ({
  page,
}) => {
  await page.clock.install();
  await fixture(page);
  let reads = 0;
  await page.route('**/api/{overview,sources/catalog}*', (route) => {
    reads++;
    return route.fulfill({
      json: {
        sources: sources.map((s) => ({
          ...s,
          lastSuccessAt: new Date(Date.parse(at) + reads * 1000).toISOString(),
        })),
        serverTime: at,
      },
    });
  });
  await page.goto('/#sources');
  await expect(page.locator('#source-detail')).toContainText(sources[0].name);
  await expect(page.locator('#source-config')).toBeHidden();
  await page.locator('#source-management-toggle').click();
  await page.locator('#manage-secrets').focus();
  const previous = reads;
  await page.clock.fastForward(15100);
  await expect.poll(() => reads).toBeGreaterThan(previous);
  await expect(page.locator('#manage-secrets')).toBeFocused();
  await expect(page.locator('.source-management')).toHaveAttribute('open', '');
  await page.locator('.source-card').nth(1).click();
  await expect(page.locator('#source-detail')).toContainText(sources[1].name);
  await expect(page.locator('#source-config')).toBeHidden();
  await expect(page.locator('#data-content .skeleton-list')).toHaveCount(0);
  await page.locator('.source-card').nth(1).focus();
  const current = reads;
  await page.clock.fastForward(15100);
  await expect.poll(() => reads).toBeGreaterThan(current);
  await expect(page.locator('.source-card').nth(1)).toBeFocused();
});

test('the overview prioritizes failures without repeating the automatic-source count', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/{overview,sources/catalog}*', (route) =>
    route.fulfill({
      json: {
        sources: sources.map((s, i) => ({
          ...s,
          persistentFailure: i === 3,
          consecutiveFailures: i === 3 ? 8 : 0,
        })),
        serverTime: at,
      },
    }),
  );
  await page.goto('/#sources');
  await page.locator('#source-search').fill('来源 1');
  await page.locator('#show-failing-sources').click();
  await expect(page.locator('#source-status-filter')).toHaveValue('persistent');
  await expect(page.locator('#source-status-filter')).toBeFocused();
  await expect(page.locator('.source-card')).toHaveCount(1);
  await expect(page.locator('.source-card')).toContainText('来源 4');
  await expect(page.locator('#source-search')).toHaveValue('');
});

for (const width of [
  320, 390, 650, 651, 720, 721, 768, 900, 901, 1100, 1440, 1920, 3840,
]) {
  test(`source controls and list use their available bounds at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await fixture(page);
    await page.goto('/#sources');
    if (width <= 900) await page.locator('.source-panel > summary').click();
    await page.locator('#source-management-toggle').click();
    const dimensions = await page.locator('#source-list').evaluate((el) => {
      const card = el.querySelector('.source-card')!;
      const style = getComputedStyle(el);
      const available =
        el.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      return {
        available,
        card: card.getBoundingClientRect().width,
        scroll: el.scrollWidth,
        width: el.clientWidth,
      };
    });
    expect(Math.abs(dimensions.available - dimensions.card)).toBeLessThan(2);
    expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width + 1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    const bounds = (await page.locator('.data-panel').boundingBox())!;
    for (const control of await page
      .locator('#source-detail button, #source-detail input')
      .all()) {
      const rect = (await control.boundingBox())!;
      expect(rect.x).toBeGreaterThanOrEqual(bounds.x);
      expect(rect.x + rect.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
    await page.screenshot({
      path: info.outputPath(`source-${width}.png`),
      fullPage: true,
    });
  });
}

test('refresh retains an open collection log and keyboard focus while updating its evidence', async ({
  page,
}) => {
  await page.clock.install();
  await fixture(page);
  let reads = 0;
  await page.route(
    (url) => url.pathname === `/api/sources/${sources[0].id}/runs`,
    (route) => {
      reads++;
      return route.fulfill({
        json: [
          {
            id: 'stable-run',
            sourceId: sources[0].id,
            status: 'succeeded',
            startedAt: at,
            finishedAt: at,
            itemCount: reads,
            logs: 'collection evidence ' + reads,
          },
        ],
      });
    },
  );
  await page.goto('/#sources');
  await expect(page.locator('#data-content .skeleton-list')).toHaveCount(0);
  await page.getByRole('tab', { name: '运行记录', exact: true }).click();
  await page.locator('.run-details > summary').click();
  await page.locator('.run-details > summary').focus();
  const before = reads;
  await page.clock.fastForward(15100);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(page.locator('.run-details')).toHaveAttribute('open', '');
  await expect(page.locator('.run-details > summary')).toBeFocused();
  await expect(page.locator('.run-log')).toContainText(
    'collection evidence ' + reads,
  );
});

for (const language of ['zh', 'en'] as const)
  for (const width of [320, 1440])
    test(`${language} collection elapsed time uses the server snapshot and keeps log reading through refresh at ${width}px`, async ({ page }) => {
      await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
      await page.addInitScript(lang => localStorage.setItem('ui_language', lang), language);
      await page.setViewportSize({ width, height: 900 });
      await fixture(page);
      let snapshot = Date.parse(at) + 41 * 60_000;
      let completed = false;
      let reads = 0;
      const run = () => ({
        id: 'elapsed-run', sourceId: sources[0].id, codeHash: 'fixture',
        status: completed ? 'succeeded' : 'running', startedAt: at,
        finishedAt: completed ? new Date(snapshot).toISOString() : null,
        itemCount: 1, error: null, logs: '完整的采集证据',
      });
      await page.route('**/api/settings', route => route.fulfill({ json: { language } }));
      await page.route(url => ['/api/overview', '/api/sources/catalog'].includes(url.pathname), route => route.fulfill({ json: {
        sources: sources.map((source, index) => index ? source : { ...source, running: !completed, lastRun: run() }),
        serverTime: new Date(snapshot).toISOString(),
      } }));
      await page.route(url => url.pathname === `/api/sources/${sources[0].id}/runs`, route => {
        reads++;
        return route.fulfill({ json: [run()] });
      });
      await page.goto('/#sources');
      await page.locator('#tab-runs').click();
      const entry = page.locator('[data-collection-run="elapsed-run"]');
      const duration = entry.locator('.run-row > span').last();
      await expect(duration).toHaveText(language === 'zh' ? '已持续 41 分钟' : 'Elapsed 41 min');
      const log = entry.locator('.run-details');
      const summary = log.locator('summary');
      await summary.click();
      await summary.focus();
      const previousReads = reads;
      snapshot += 60 * 60_000;
      await page.clock.fastForward(15_100);
      await expect.poll(() => reads).toBeGreaterThan(previousReads);
      await expect(duration).toHaveText(language === 'zh' ? '已持续 1 小时 41 分钟' : 'Elapsed 1 h 41 min');
      expect(await duration.evaluate(el => {
        const row = el.closest('.run-row')!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].every(rect =>
          rect.left >= row.left && rect.right <= row.right &&
          rect.top >= row.top && rect.bottom <= row.bottom,
        );
      })).toBe(true);
      await expect(log).toHaveAttribute('open', '');
      await expect(summary).toBeFocused();
      await expect(log.locator('pre')).toHaveText('完整的采集证据');
      completed = true;
      snapshot += 10_000;
      await page.clock.fastForward(15_100);
      await expect(duration).toHaveText(language === 'zh' ? '6070.0 秒' : '6070.0 s');
      await expect(log).toHaveAttribute('open', '');
      await expect(summary).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    });

test('configuration loads immediately, discards a cancelled response and saves the displayed source once', async ({
  page,
}) => {
  await fixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstStarted = false;
  let saves = 0;
  await page.route(
    (url) => url.pathname === '/api/sources/' + sources[0].id,
    async (route) => {
      firstStarted = true;
      await gate;
      await route.fulfill({
        json: { ...sources[0], config: {}, dependencies: {} },
      });
    },
  );
  await page.route(
    (url) => url.pathname === '/api/sources/' + sources[1].id,
    (route) => {
      if (route.request().method() === 'PUT') saves++;
      return route.fulfill({
        json: { ...sources[1], config: {}, dependencies: {} },
      });
    },
  );
  await page.goto('/#sources');
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  const dialog = page.locator('#source-config-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('status')).toBeVisible();
  await expect.poll(() => firstStarted).toBe(true);
  await page.keyboard.press('Escape');
  await page.locator('.source-card').nth(1).click();
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  await expect(dialog.locator('.config-form')).toBeVisible();
  release();
  await expect(dialog.locator('#source-config-title')).toHaveText(
    sources[1].name,
  );
  await expect(dialog.locator('#source-config-json')).toBeHidden();
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(saves).toBe(1);
});

test('configuration retries a failed read and keeps invalid JSON as an editable inline error', async ({
  page,
}) => {
  await fixture(page);
  let attempts = 0,
    saves = 0;
  await page.route(
    (url) => url.pathname === '/api/sources/' + sources[0].id,
    (route) => {
      if (route.request().method() === 'PUT') saves++;
      if (++attempts === 1)
        return route.fulfill({
          status: 503,
          json: { error: '暂时无法读取配置，请重试' },
        });
      return route.fulfill({
        json: { ...sources[0], config: {}, dependencies: {} },
      });
    },
  );
  await page.goto('/#sources');
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  const dialog = page.locator('#source-config-dialog');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.locator('[data-config-retry]').click();
  await dialog.getByText('高级配置', { exact: true }).click();
  await dialog.getByLabel('config JSON').fill('{invalid');
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(dialog.locator('[data-config-error]')).toContainText(
    'JSON 格式不正确',
  );
  await expect(dialog.getByLabel('config JSON')).toHaveValue('{invalid');
  await expect(
    dialog.getByRole('button', { name: '保存配置', exact: true }),
  ).toBeEnabled();
  expect(saves).toBe(0);
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 768, 1440]) {
    test(`${theme} source configuration fits its dialog at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      await fixture(page);
      await page.route(
        (url) => url.pathname === '/api/sources/' + sources[0].id,
        (route) =>
          route.fulfill({
            json: { ...sources[0], config: {}, dependencies: {} },
          }),
      );
      await page.goto('/#sources');
      await page.locator('#source-management-toggle').click();
      await page.locator('#source-config').click();
      const dialog = page.locator('#source-config-dialog');
      await expect(dialog.locator('.config-form')).toBeVisible();
      await expect(dialog).toHaveCSS(
        'background-color',
        theme === 'dark' ? 'rgb(26, 36, 45)' : 'rgb(255, 255, 255)',
      );
      await dialog.getByText('高级配置', { exact: true }).click();
      const bounds = (await dialog.boundingBox())!;
      for (const control of await dialog.locator('select, textarea').all()) {
        const rect = (await control.boundingBox())!;
        expect(rect.x).toBeGreaterThanOrEqual(bounds.x);
        expect(rect.x + rect.width).toBeLessThanOrEqual(
          bounds.x + bounds.width,
        );
      }
      await page.screenshot({
        path: info.outputPath(`config-${theme}-${width}.png`),
        fullPage: true,
      });
      await page.keyboard.press('Escape');
      await expect(page.locator('#source-config')).toBeFocused();
    });
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 650, 651, 900, 901, 1280, 1920, 3840]) {
    test(`${theme} account adoption warns about separate credentials and preserves selection on failure at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: width < 650 ? 680 : 844 });
      await page.emulateMedia({ colorScheme: theme });
      await fixture(page);
      const source = {
        ...sources[0],
        lastRun: { status: 'failed', error: 'HTTP_STATUS_401' },
      };
      await page.route('**/api/{overview,sources/catalog}*', (route) =>
        route.fulfill({ json: { sources: [source], serverTime: at } }),
      );
      let reads = 0;
      await page.route('**/api/auth/connections', (route) =>
        ++reads === 1
          ? route.fulfill({ status: 503, json: { error: 'AUTH_UNAVAILABLE' } })
          : route.fulfill({
              json: {
                items: [
                  {
                    id: 'shared',
                    driverKey: 'fixture',
                    label: '共享账号',
                    accountName: 'Alice',
                    credentials: [],
                  },
                ],
              },
            }),
      );
      await page.route(`**/api/sources/${source.id}/secrets`, (route) =>
        route.fulfill({ json: { names: ['access_token'] } }),
      );
      const writes: unknown[] = [];
      let allow = false;
      await page.route(`**/api/sources/${source.id}`, async (route) => {
        writes.push(route.request().postDataJSON());
        await route.fulfill(
          allow
            ? { json: source }
            : {
                status: 422,
                json: {
                  error: 'SOURCE_AUTH_REQUIRED',
                  message: '试采失败，原关联已保留',
                },
              },
        );
      });
      await page.goto('/#sources');
      await expect(
        page.getByText(
          '此来源尚未关联登录账号。重新登录不会更新来源单独保存的旧凭据。',
        ),
      ).toBeVisible();
      await page.locator('[data-bind-source]').click();
      const dialog = page.getByRole('dialog', {
        name: '登录连接',
        exact: true,
      });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(
        dialog.getByRole('button', { name: '验证并关联' }),
      ).toBeDisabled();
      await dialog.locator('[data-retry]').click();
      await expect(dialog.locator('[data-legacy-credentials]')).toContainText(
        '其他凭据保留',
      );
      await expect(dialog.getByRole('combobox')).toHaveValue('');
      await dialog.getByRole('combobox').selectOption('shared');
      await dialog.getByRole('button', { name: '验证并关联' }).click();
      await expect(dialog.getByRole('alert')).toContainText('试采失败');
      await expect(dialog.getByRole('combobox')).toHaveValue('shared');
      const bounds = (await dialog.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
      for (const control of await dialog.locator('select, button').all()) {
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(bounds.x);
        expect(box.x + box.width).toBeLessThanOrEqual(
          bounds.x + bounds.width + 1,
        );
      }
      await page.screenshot({
        path: info.outputPath(`account-link-${theme}-${width}.png`),
      });
      allow = true;
      await dialog.getByRole('button', { name: '验证并关联' }).click();
      await expect(dialog).toHaveCount(0);
      expect(writes).toEqual(
        Array(2).fill({
          auth: { driverKey: 'fixture', connectionId: 'shared' },
        }),
      );
    });
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} unavailable account cannot be silently cleared in a short landscape dialog`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.emulateMedia({ colorScheme: theme });
    await fixture(page);
    const source = {
      ...sources[0],
      auth: { driverKey: 'fixture', connectionId: 'missing' },
    };
    await page.route('**/api/{overview,sources/catalog}*', (route) =>
      route.fulfill({ json: { sources: [source], serverTime: at } }),
    );
    await page.route('**/api/auth/connections', (route) =>
      route.fulfill({ json: { items: [] } }),
    );
    await page.route(`**/api/sources/${source.id}/secrets`, (route) =>
      route.fulfill({ json: { names: [] } }),
    );
    let writes = 0;
    await page.route(`**/api/sources/${source.id}`, (route) => {
      writes++;
      return route.fulfill({ json: source });
    });
    await page.goto('/#sources');
    await page.locator('#source-management-toggle').click();
    await page.locator('#source-login').click();
    const dialog = page.getByRole('dialog', { name: '登录连接', exact: true });
    await expect(dialog.getByRole('combobox')).toHaveValue('missing');
    await dialog.getByRole('button', { name: '验证并关联' }).click();
    await expect(dialog.getByRole('alert')).toContainText('原账号暂不可用');
    await expect(dialog.getByRole('combobox')).toBeFocused();
    expect(writes).toBe(0);
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(
      dialog.getByRole('button', { name: '取消', exact: true }),
    ).toBeFocused();
    const box = (await dialog
      .getByRole('button', { name: '取消', exact: true })
      .boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(390);
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('#source-login')).toBeFocused();
  });
}

for (const theme of ['light', 'dark'] as const)
  test(`${theme} compact collection overview preserves disclosure choice, polling focus and the failure filter across reflow`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await fixture(page);
    let failures = 2,
      empty = false;
    await page.route('**/api/{overview,sources/catalog}*', (route) =>
      route.fulfill({
        json: {
          sources: empty
            ? []
            : sources.map((s, i) => ({
                ...s,
                persistentFailure: i < failures,
                consecutiveFailures: i < failures ? 8 : 0,
              })),
          serverTime: at,
        },
      }),
    );
    await page.goto('/#sources');
    const overview = page.locator('#source-overview'),
      summary = overview.locator(':scope > summary'),
      stats = page.locator('#stats');
    await expect(overview).not.toHaveAttribute('open');
    await expect(stats).toBeHidden();
    await expect(summary).toContainText('2 个采集异常');
    await overview.evaluate((element: HTMLDetailsElement) => { element.open = true; });
    await expect(stats).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(overview).not.toHaveAttribute('open');
    await assertAccessible(page, info, `compact-overview-collapsed-${theme}`);
    await summary.click();
    const failureFilter = page.locator('#show-failing-sources');
    await expect(failureFilter).toBeVisible();
    await assertAccessible(page, info, `compact-overview-expanded-${theme}`);
    await failureFilter.focus();
    const original = await failureFilter.elementHandle();
    await page
      .locator('#refresh')
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(failureFilter).toBeFocused();
    expect(await original!.evaluate((el) => el.isConnected)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(failureFilter).toBeFocused();
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(overview).toHaveAttribute('open');
    await expect(failureFilter).toBeFocused();
    await summary.click();
    await expect(overview).not.toHaveAttribute('open');
    await summary.focus();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(stats).toBeFocused();
    await expect(stats).toBeVisible();
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(overview).toHaveAttribute('open');
    await summary.click();
    await page.locator('#refresh').click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(overview).not.toHaveAttribute('open');
    await summary.click();
    await failureFilter.click();
    await expect(page.locator('#source-status-filter')).toHaveValue(
      'persistent',
    );
    await expect(page.locator('#source-status-filter')).toBeFocused();
    await expect(page.locator('.source-card')).toHaveCount(2);
    await failureFilter.focus();
    failures = 0;
    await page
      .locator('#refresh')
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(failureFilter).toHaveCount(0);
    await expect(summary).toBeFocused();
    await expect(summary).toContainText('暂无持续采集异常');
    empty = true;
    await page
      .locator('#refresh')
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(overview).toBeHidden();
    await expect(page.locator('#add-source')).toBeFocused();
    await page.screenshot({ path: info.outputPath('overview-empty.png') });
  });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest(
      `${language} ${theme} compact collection overview keeps failure recovery reachable at native400percent`,
      async ({ page, zoom }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await fixture(page);
        await page.route('**/api/settings', (route) =>
          route.fulfill({ json: { language } }),
        );
        await page.route('**/api/{overview,sources/catalog}*', (route) =>
          route.fulfill({
            json: {
              sources: sources.map((s, i) => ({
                ...s,
                persistentFailure: i === 0,
                consecutiveFailures: i === 0 ? 8 : 0,
              })),
              serverTime: at,
            },
          }),
        );
        await page.goto('/#sources');
        expect(await zoom(4)).toBeCloseTo(4, 8);
        const overview = page.locator('#source-overview'),
          summary = overview.locator(':scope > summary');
        await expect(summary).toBeVisible();
        await expect(overview).not.toHaveAttribute('open');
        await summary.focus();
        await expectZoomControl(summary);
        await page.keyboard.press('Space');
        await expect(overview).toHaveAttribute('open');
        const failures = page.locator('#show-failing-sources');
        await failures.focus();
        await expectZoomControl(failures);
        await page.keyboard.press('Enter');
        await expect(page.locator('#source-status-filter')).toHaveValue(
          'persistent',
        );
        await expectZoomControl(page.locator('#source-status-filter'));
        await expect(page.locator('.source-card')).toHaveCount(1);
      },
    );
