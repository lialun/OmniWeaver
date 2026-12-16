import { test, expect, type Page } from '@playwright/test';

const sourceId = 'a1111111-1111-4111-8111-111111111111';
const at = '2026-12-06T00:00:00Z';
const source = {
  id: sourceId,
  name: '研究动态',
  type: 'rss',
  enabled: true,
  url: 'https://research.example/feed',
  description: '',
  contentKind: 'document',
  config: {},
  dependencies: {},
  intervalSeconds: 1200,
  createdAt: at,
  updatedAt: at,
  nextRunAt: at,
  lastSuccessAt: at,
  lastRun: null,
  running: false,
  consecutiveFailures: 0,
  failingSince: null,
  persistentFailure: false,
};
const items = Array.from({ length: 32 }, (_, index) => ({
  id: 'article-' + index,
  externalId: String(index),
  sourceId,
  title: '研究消息 ' + index,
  summary: '简洁的列表说明。',
  contentHtml: '<p>完整原文与证据仍可阅读。</p>',
  publishedAt: at,
  firstSeenAt: at,
  lastSeenAt: at,
}));

async function fixture(page: Page, failure: boolean, language = 'zh') {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = {
    failed: failure,
    failAppend: false,
    overviewReads: 0,
    holdCatalog: false,
    total: 32,
    writes: [] as string[],
    catalogSource: { ...source },
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname;
    if (request.method() !== 'GET') state.writes.push(path);
    if (path === '/api/settings') return route.fulfill({ json: { language } });
    if (path === '/api/sources/catalog') {
      if (state.holdCatalog) await gate;
      return route.fulfill({
        json: { sources: [state.catalogSource], serverTime: at },
      });
    }
    if (path === '/api/overview') {
      if (!url.searchParams.has('sourceId')) {
        state.overviewReads++;
        if (!state.failed) await gate;
        if (state.failed)
          return route.fulfill({
            status: 500,
            json: { error: 'SOURCE_STATS_UNAVAILABLE' },
          });
      }
      return route.fulfill({
        json: {
          sources: [{ ...source, itemCount: state.total, recentItemCount: 12 }],
          serverTime: at,
        },
      });
    }
    if (path === `/api/sources/${sourceId}/items`) {
      const offset = Number(url.searchParams.get('offset') ?? 0),
        limit = Number(url.searchParams.get('limit') ?? 30);
      if (offset && state.failAppend)
        return route.fulfill({
          status: 503,
          json: { error: 'ITEM_READ_UNAVAILABLE' },
        });
      return route.fulfill({
        json: items.slice(0, state.total).slice(offset, offset + limit),
      });
    }
    if (path.endsWith('/runs') || path.endsWith('/repairs'))
      return route.fulfill({ json: [] });
    return route.fulfill({ json: { items: [] } });
  });
  return { state, release };
}

for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} unknown source totals retain honest paging and retryable statistics at ${width}`, async ({
      page,
    }) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 900 });
      const f = await fixture(page, true, language);
      try {
        await page.goto('/#sources');
        await expect(page.locator('.article-open')).toHaveCount(30);
        await expect(page.locator('#data-footer')).toContainText(
          language === 'zh' ? '已加载 30 条' : 'Loaded 30 items',
        );
        await expect(page.locator('#item-count')).toBeHidden();
        await page.locator('#load-more').click();
        await expect(page.locator('.article-open')).toHaveCount(32);
        await expect(page.locator('#load-more')).toHaveCount(0);
        await expect(page.locator('#data-footer')).toContainText(
          language === 'zh' ? '已显示全部内容' : 'All content shown',
        );
        f.state.failed = false;
        f.release();
        await page.locator('#refresh').click();
        await expect(page.locator('#item-count')).toHaveText('32');
        await expect(page.locator('.article-open')).toHaveCount(32);
        expect(f.state.writes).toEqual([]);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
        ).toBe(false);
      } finally {
        f.release();
      }
    });

test('late source statistics cannot rename a newer directory or discard content filtering', async ({
  page,
}) => {
  const f = await fixture(page, false);
  try {
    await page.goto('/#sources');
    await expect(page.locator('.article-open')).toHaveCount(30);
    await page.locator('#filter').fill('研究消息');
    f.state.catalogSource = {
      ...source,
      name: '更新后的研究来源',
      updatedAt: '2026-12-06T00:01:00Z',
    };
    await page.locator('#refresh').click();
    await expect(page.locator('#source-reading-title')).toHaveText(
      '更新后的研究来源',
    );
    expect(f.state.overviewReads).toBe(1);
    f.release();
    await expect(
      page.locator('#stats .stat-card').nth(2).locator('strong'),
    ).toHaveText('32');
    await expect(page.locator('#source-reading-title')).toHaveText(
      '更新后的研究来源',
    );
    await expect(page.locator('#source-search')).toHaveValue('');
    await expect(page.locator('#filter')).toHaveValue('研究消息');
    expect(f.state.writes).toEqual([]);
  } finally {
    f.release();
  }
});
for (const failure of [false, true])
  test(`${failure ? 'failed' : 'pending'} complete source statistics do not block the directory or full reading`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const f = await fixture(page, failure);
    try {
      await page.goto('/#sources');
      await expect(page.locator('.source-card')).toHaveCount(1);
      const article = page.locator('.article-open').first();
      await expect(article).toContainText('研究消息 0');
      await page.locator('#source-search').fill('研究');
      await article.click();
      const dialog = page.locator('#article-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('完整原文与证据仍可阅读。');
      await expect(
        page.locator('#stats .stat-card').nth(2).locator('strong'),
      ).toHaveText('—');
      await expect(page.locator('#connection-error')).toBeHidden();
      if (!failure) {
        f.release();
        await expect(
          page.locator('#stats .stat-card').nth(2).locator('strong'),
        ).toHaveText('32');
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText('完整原文与证据仍可阅读。');
        await expect(page.locator('#source-search')).toHaveValue('研究');
      }
      expect(f.state.writes).toEqual([]);
    } finally {
      f.release();
    }
  });

test('quick find can open an indexed source before visiting the data center', async ({
  page,
}) => {
  const f = await fixture(page, true);
  try {
    await page.goto('/#chat');
    await expect(page.locator('#connection')).toContainText('采集服务已连接');
    await page.getByRole('button', { name: /快速查找/ }).click();
    const find = page.locator('.workbench-command');
    await find.getByRole('searchbox').fill('研究动态');
    const results = find.locator('[data-command-result]');
    await expect(results).toHaveCount(1);
    expect(f.state.overviewReads).toBe(0);
    await results.first().press('Enter');
    await expect(page.locator('#source-reading-title')).toHaveText(source.name);
    await expect(page.locator('.article-open').first()).toContainText(
      '研究消息 0',
    );
    expect(f.state.writes).toEqual([]);
  } finally {
    f.release();
  }
});

test('an already typed quick-find query receives the initial source directory without losing input', async ({
  page,
}) => {
  const f = await fixture(page, true);
  f.state.holdCatalog = true;
  try {
    await page.goto('/#chat');
    await page.getByRole('button', { name: /快速查找/ }).click();
    const find = page.locator('.workbench-command');
    const input = find.getByRole('searchbox');
    await input.fill('研究动态');
    await expect(find.locator('[data-command-result]')).toHaveCount(0);
    f.release();
    await expect(find.locator('[data-command-result]')).toHaveCount(1);
    await expect(input).toHaveValue('研究动态');
    await expect(input).toBeFocused();
    expect(f.state.overviewReads).toBe(0);
    expect(f.state.writes).toEqual([]);
  } finally {
    f.release();
  }
});

test('late source statistics retain the owning load-more focus and loaded records', async ({
  page,
}) => {
  const f = await fixture(page, false);
  try {
    await page.goto('/#sources');
    const more = page.locator('#load-more');
    await expect(page.locator('.article-open')).toHaveCount(30);
    await more.focus();
    f.release();
    await expect(page.locator('#item-count')).toHaveText('32');
    await expect(more).toBeFocused();
    await expect(page.locator('.article-open')).toHaveCount(30);
    await more.press('Enter');
    await expect(page.locator('.article-open')).toHaveCount(32);
    expect(f.state.writes).toEqual([]);
  } finally {
    f.release();
  }
});

test('confirmed end-of-list counts return removed load-more focus to the visible record range', async ({
  page,
}) => {
  const f = await fixture(page, false);
  f.state.total = 30;
  try {
    await page.goto('/#sources');
    const more = page.locator('#load-more');
    await expect(page.locator('.article-open')).toHaveCount(30);
    await more.focus();
    f.release();
    await expect(page.locator('#item-count')).toHaveText('30');
    await expect(more).toHaveCount(0);
    const range = page.locator('#data-footer > span').first();
    await expect(range).toBeFocused();
    await expect(range).toBeInViewport();
    await expect(range).toContainText('30');
    expect(f.state.writes).toEqual([]);
  } finally {
    f.release();
  }
});

test('an additional-page read failure retains the already loaded source records and offers the same retry', async ({
  page,
}) => {
  const f = await fixture(page, true);
  try {
    await page.goto('/#sources');
    await expect(page.locator('.article-open')).toHaveCount(30);
    f.state.failAppend = true;
    await page.locator('#load-more').press('Enter');
    await expect(page.locator('#toast')).toContainText('内容加载失败');
    await expect(page.locator('.article-open')).toHaveCount(30);
    await expect(page.locator('#data-footer > span').first()).toBeFocused();
    f.state.failAppend = false;
    await page.locator('#load-more').press('Enter');
    await expect(page.locator('.article-open')).toHaveCount(32);
    await expect(page.locator('#data-footer > span').first()).toBeFocused();
    expect(f.state.writes).toEqual([]);
  } finally {
    f.release();
  }
});
