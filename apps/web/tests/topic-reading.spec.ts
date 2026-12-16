import {
  zoomTest,
  nativeZoomScreenshot,
  expectZoomControl,
} from './browser-zoom';
import { auditAcrossThemes } from './accessibility-check';
import { openNavigation, openTopicManagement } from './navigation';
import { expect, test, type Page } from '@playwright/test';

const archiveId = '35ae0821-6928-42dc-85bb-fa1911caa871';
const newsId = '7746f141-52a9-4cd2-bf3c-fdb955b79a84';
const itemId = '37a0b88d-a4ca-4355-ace3-a32b912ad312';
const assetId = 'c'.repeat(64);
const archive = {
  id: archiveId,
  revision: 1,
  name: '观察档案',
  taskIds: [],
  views: ['a', 'b'].map((id) => ({
    id,
    title: id === 'a' ? '访谈' : '实验',
    tableId: 'records',
    layout: 'list',
    itemField: 'itemId',
    where: { section: id },
    requiredField: 'title',
    fields: [
      { key: 'title', label: '标题' },
      { key: 'summary', label: '纪要', format: 'markdown' },
      { key: 'transcript', label: '逐字稿', format: 'prose' },
    ],
    reader: {
      summary: 'summary',
      catalog: { columns: ['title'], exportName: '观察记录' },
    },
  })),
};
const news = {
  id: newsId,
  revision: 1,
  name: '研究动态',
  taskIds: [],
  views: [
    {
      id: 'feed',
      title: '最新动态',
      tableId: 'news',
      layout: 'list',
      where: {},
      fields: [
        { key: 'title', label: '标题' },
        { key: 'summary', label: '摘要' },
      ],
      reader: { summary: 'summary' },
    },
  ],
};
const records = ['a', 'b'].map((section) => ({
  key: section,
  value: {
    section,
    itemId,
    title: section === 'a' ? '第一场访谈' : '第二次实验',
    summary: '**实质结论** <img src=x onerror=alert(1)>：有证据的内容预览。',
    transcript: '原始记录逐字稿。',
  },
}));

async function fixture(page: Page, language = 'zh') {
  const queries: URL[] = [];
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language });
    if (url.pathname === '/api/topics')
      return json({
        items: [archive, news].map((topic) => ({
          ...topic,
          viewCount: topic.views.length,
        })),
      });
    if (url.pathname === '/api/topics/' + archiveId)
      return json({ topic: archive });
    if (url.pathname === '/api/topics/' + newsId) return json({ topic: news });
    if (url.pathname === '/api/tables')
      return json({
        items: [
          {
            id: 'records',
            title: '访谈记录',
            schema: {
              properties: {
                title: {},
                summary: {},
                transcript: {},
                itemId: {},
                section: {},
              },
            },
          },
          {
            id: 'news',
            title: '研究消息',
            schema: { properties: { title: {}, summary: {} } },
          },
        ],
      });
    if (url.pathname === '/api/items/' + itemId)
      return json({ attachments: [{ assetId, contentType: 'video/mp4' }] });
    if (url.pathname === '/api/assets/' + assetId)
      return route.fulfill({ contentType: 'video/mp4', body: '' });
    if (url.pathname === '/api/tables/news/rows')
      return json({
        items: [
          {
            key: 'note',
            value: { title: '独立的研究消息', summary: '来自另一种专题。' },
          },
        ],
        nextOffset: null,
      });
    if (url.pathname === '/api/tables/records/rows') {
      queries.push(url);
      const where = JSON.parse(url.searchParams.get('where') ?? '{}');
      const key = url.searchParams.get('key');
      const q = url.searchParams.get('query');
      const items = records.filter(
        (row) =>
          (!key || row.key === key) &&
          row.value.section === where.section &&
          (!q || row.value.title.includes(q)),
      );
      return json({ items, total: items.length, nextOffset: null });
    }
    return json({ items: [] });
  });
  return queries;
}

async function originalFixture(page: Page) {
  await fixture(page);
  const href = `#topic/${newsId}?view=feed&item=note&original=${itemId}`;
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({ json: { topic: { ...news, views: [{
      ...news.views[0], fields: [
        { key: 'title', label: '标题' },
        { key: 'summary', label: '摘要' },
        { key: 'body', label: '正文', format: 'markdown' },
      ],
    }] } } }),
  );
  await page.route('**/api/tables/news/rows*', (route) =>
    route.fulfill({
      json: {
        items: [{ key: 'note', value: {
          title: '研究汇总', summary: '汇总摘要', body: `汇总正文。[查看引用的访谈](${href})`,
        } }],
        nextOffset: null,
      },
    }),
  );
  await page.route('**/api/items/' + itemId, (route) =>
    route.fulfill({ json: {
      id: itemId, sourceId: archiveId, externalId: 'interview',
      title: '准确引用的原始访谈', content: '这条原始消息包含完整的访谈条件。',
      contentKind: 'document', publishedAt: '2026-12-04T03:00:00Z',
      firstSeenAt: '2026-12-04T03:01:00Z', lastSeenAt: '2026-12-04T03:01:00Z',
    } }),
  );
  return href;
}

test('source citations and copied deep links open the exact original while retaining the report', async ({ page }) => {
  const href = await originalFixture(page);
  await page.goto(`/#topic/${newsId}?view=feed&item=note`);
  await page.getByRole('link', { name: '查看引用的访谈', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '准确引用的原始访谈' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('完整的访谈条件');
  expect(page.url()).toContain(`view=feed&item=note`);
  expect(page.url()).not.toContain('original=');
  await dialog.press('Escape');
  await expect(page.locator('.reader-detail')).toContainText('研究汇总');
  await page.goto('/' + href);
  await expect(dialog).toBeVisible();
  await dialog.press('Escape');
  await page.reload();
  await expect(page.locator('.reader-detail')).toContainText('研究汇总');
  await expect(dialog).not.toBeVisible();
});

test('opening a citation retains the reading position and returns focus to that citation', async ({ page }) => {
  const href = await originalFixture(page);
  await page.route('**/api/tables/news/rows*', (route) => route.fulfill({ json: {
    items: [{ key: 'note', value: {
      title: '长篇研究汇总', summary: '保留上下文与阅读位置。',
      body: Array.from({ length: 60 }, (_, i) => `第${i + 1}段：这是有独立证据和条件的研究记录。`).join('\n\n') + `\n\n[查看引用的访谈](${href})`,
    } }], nextOffset: null,
  } }));
  await page.goto(`/#topic/${newsId}?view=feed&item=note`);
  const link = page.getByRole('link', { name: '查看引用的访谈', exact: true });
  await link.scrollIntoViewIfNeeded();
  const position = await page.evaluate(() => scrollY);
  expect(position).toBeGreaterThan(1000);
  await link.click();
  const dialog = page.getByRole('dialog', { name: '准确引用的原始访谈' });
  await expect(dialog).toBeVisible();
  await dialog.press('Escape');
  await expect(link).toBeFocused();
  await expect.poll(async () => Math.abs((await page.evaluate(() => scrollY)) - position)).toBeLessThan(2);
});

test('selecting another citation cancels the earlier same-page original request', async ({ page }) => {
  const href = await originalFixture(page);
  const otherId = '90c97c92-c264-46b4-9f20-74dddb64d048';
  await page.route('**/api/tables/news/rows*', (route) => route.fulfill({ json: {
    items: [{ key: 'note', value: {
      title: '两条引用', summary: '按最后选择的原文阅读。',
      body: `[第一条](${href})\n\n[第二条](${href.replace(itemId, otherId)})`,
    } }], nextOffset: null,
  } }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/items/' + itemId, async (route) => {
    await gate;
    await route.fulfill({ json: { id: itemId, title: '较早选择的原文' } });
  });
  await page.route('**/api/items/' + otherId, (route) => route.fulfill({ json: {
    id: otherId, sourceId: archiveId, externalId: 'second',
    title: '最后选择的原文', content: '第二条访谈的完整内容。',
    publishedAt: '2026-12-04T03:00:00Z', firstSeenAt: '2026-12-04T03:01:00Z', lastSeenAt: '2026-12-04T03:01:00Z',
  } }));
  await page.goto(`/#topic/${newsId}?view=feed&item=note`);
  const requested = page.waitForRequest('**/api/items/' + itemId);
  await page.getByRole('link', { name: '第一条', exact: true }).click();
  await requested;
  const cancelled = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith('/api/items/' + itemId),
  });
  try {
    await page.getByRole('link', { name: '第二条', exact: true }).click();
    expect((await cancelled).failure()?.errorText).toContain('ERR_ABORTED');
    await expect(page.getByRole('dialog', { name: '最后选择的原文' })).toBeVisible();
  } finally { release(); }
});

test('late source fetches cannot open an original over a different topic', async ({ page }) => {
  const href = await originalFixture(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/items/' + itemId, async (route) => {
    await gate;
    await route.fulfill({ json: { id: itemId, title: '过期的原文', content: '过期的内容' } });
  });
  const requested = page.waitForRequest('**/api/items/' + itemId);
  await page.goto('/' + href);
  await requested;
  const cancelled = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith('/api/items/' + itemId),
  });
  await page.evaluate((id) => { location.hash = '#topic/' + id + '?view=a'; }, archiveId);
  await expect(page.getByRole('button', { name: /^第一场访谈/ })).toBeVisible();
  expect((await cancelled).failure()?.errorText).toContain('ERR_ABORTED');
  release();
  await page.evaluate((id) => { location.hash = '#topic/' + id + '?view=feed&item=note'; }, newsId);
  await expect(page.locator('.reader-detail')).toContainText('研究汇总');
  await expect(page.locator('#article-dialog')).not.toBeVisible();
});

test('invalid original identifiers are discarded without reading an item', async ({ page }) => {
  await originalFixture(page);
  const requests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/items/')) requests.push(request.url());
  });
  await page.goto(`/#topic/${newsId}?view=feed&item=note&original=invalid`);
  await expect(page.locator('.reader-detail')).toContainText('研究汇总');
  await expect(page).not.toHaveURL(/original=/);
  expect(requests).toEqual([]);
});

test('a failed original read preserves the report and offers a working retry', async ({ page }) => {
  const href = await originalFixture(page);
  let reads = 0;
  await page.route('**/api/items/' + itemId, (route) => {
    reads++;
    return reads === 1
      ? route.fulfill({ status: 503, json: { error: '暂时无法读取原文' } })
      : route.fallback();
  });
  await page.goto('/' + href);
  await expect(page.getByRole('alert')).toContainText('暂时无法读取原文');
  await expect(page.locator('.reader-detail')).toContainText('研究汇总');
  await page.getByRole('link', { name: '重试打开原文', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '准确引用的原始访谈' })).toBeVisible();
  expect(reads).toBe(2);
});

test('citation Markdown only admits valid originals in the current topic and reading context', async ({ page }) => {
  const href = await originalFixture(page);
  await page.route('**/api/tables/news/rows*', (route) => route.fulfill({ json: {
    items: [{ key: 'note', value: {
      title: '引用边界', summary: '验证引用',
      body: `[正确引用](${href})\n\n[无效编号](${href.replace(itemId, 'invalid')})\n\n[其他专题](${href.replace(newsId, archiveId)})\n\n[管理入口](${href}&panel=settings)`,
    } }], nextOffset: null,
  } }));
  await page.goto(`/#topic/${newsId}?view=feed&item=note`);
  const report = page.locator('.reader-detail');
  await expect(report.getByRole('link', { name: '正确引用', exact: true })).toHaveAttribute('href', href);
  for (const name of ['无效编号', '其他专题', '管理入口']) {
    await expect(report).toContainText(name);
    await expect(report.getByRole('link', { name, exact: true })).toHaveCount(0);
  }
});

test('refreshing a feed replaces stale rows while preserving the current search and reading state', async ({
  page,
}) => {
  await fixture(page);
  let latest = false;
  await page.route('**/api/tables/news/rows*', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            key: 'note',
            value: {
              title: latest ? '更新后的研究消息' : '原来的研究消息',
              summary: '原文内容更新。',
            },
          },
        ],
        nextOffset: null,
      },
    }),
  );
  await page.goto('/#topic/' + newsId + '?view=feed&q=研究');
  await expect(
    page.getByRole('link', { name: '原来的研究消息', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '加入稍后阅读' }).click();
  latest = true;
  const address = page.url();
  await page.getByRole('button', { name: '刷新此视图', exact: true }).click();
  await expect(
    page.getByRole('link', { name: '更新后的研究消息', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '原来的研究消息', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toHaveValue('研究');
  await expect(
    page.getByRole('button', { name: '已加入稍后阅读', exact: true }),
  ).toBeVisible();
  expect(page.url()).toBe(address);
});

test.describe('date-only publications', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });
  test('preserves the publisher calendar day without inventing a clock time', async ({
    page,
  }) => {
    await fixture(page);
    await page.route('**/api/topics/' + newsId, (route) =>
      route.fulfill({
        json: {
          topic: {
            ...news,
            views: [
              {
                ...news.views[0],
                reader: {
                  mode: 'feed',
                  summary: 'summary',
                  date: 'publishedAt',
                  byline: 'publisher',
                },
              },
            ],
          },
        },
      }),
    );
    await page.route('**/api/tables/news/rows*', (route) =>
      route.fulfill({
        json: {
          items: [
            {
              key: 'day',
              value: {
                title: '只有日期的文章',
                summary: '保留原生日期精度。',
                publisher: '示例站',
                publishedAt: '2026-11-27',
              },
            },
            {
              key: 'instant',
              value: {
                title: '精确发布时间文章',
                summary: '保留原生时间。',
                publisher: '示例站',
                publishedAt: '2026-11-27T14:30:00Z',
              },
            },
          ],
          nextOffset: null,
        },
      }),
    );
    await page.goto('/#topic/' + newsId + '?view=feed');
    await expect(page.locator('.reader-day')).toHaveCount(1);
    await expect(
      page.getByRole('heading', { name: '11月27日', exact: true }),
    ).toBeVisible();
    const day = page
      .locator('.reader-card')
      .filter({ hasText: '只有日期的文章' });
    await expect(day.locator('.reader-gutter time')).toHaveText('');
    await expect(day.locator('.reader-mobile-time')).toHaveText('');
    const instant = page
      .locator('.reader-card')
      .filter({ hasText: '精确发布时间文章' });
    await expect(instant.locator('.reader-gutter time')).toHaveText('06:30');
  });
});

for (const timezoneId of ['Asia/Shanghai', 'America/Los_Angeles']) {
  test.describe(`declared dates in ${timezoneId}`, () => {
    test.use({ timezoneId });
    for (const mode of ['feed', 'briefing']) {
      test(`${mode} retains secondary dates without repeating its primary date`, async ({ page }) => {
        await fixture(page);
        await page.route('**/api/topics/' + newsId, (route) => route.fulfill({ json: {
          topic: { ...news, views: [{ ...news.views[0],
            reader: { ...news.views[0].reader, mode, date: 'publishedAt' },
            fields: [...news.views[0].fields,
              { key: 'publishedAt', label: '观察时间', format: 'date' },
              { key: 'updatedAt', label: '修改时间', format: 'date' },
              { key: 'validUntil', label: '截止日期', format: 'date' },
              { key: 'invalidDate', label: '待核对日期', format: 'date' },
              { key: 'yearOnly', label: '年份线索', format: 'date' },
            ],
          }] },
        } }));
        await page.route('**/api/tables/news/rows*', (route) => route.fulfill({ json: {
          items: [{ key: 'note', value: {
            title: '可追溯记录', summary: '观察与修改发生在不同时间。',
            publishedAt: '2026-11-27T08:00:00Z',
            updatedAt: '2026-11-27T20:00:00Z',
            validUntil: '2026-11-30', invalidDate: '2026-02-31',
            yearOnly: '2027',
          } }], nextOffset: null,
        } }));
        await page.goto(`/#topic/${newsId}?view=feed&item=note`);
        const detail = page.locator('.reader-detail');
        await expect(detail.locator('.reader-meta')).toContainText('11月27日');
        await expect(detail.getByRole('heading', { name: '观察时间', exact: true })).toHaveCount(0);
        const revised = detail.locator('.reader-field').filter({
          has: page.getByRole('heading', { name: '修改时间', exact: true }),
        });
        await expect(revised).toContainText(timezoneId === 'Asia/Shanghai' ? '2026年11月28日' : '2026年11月27日');
        await expect(revised).toContainText(timezoneId === 'Asia/Shanghai' ? '04:00' : '12:00');
        const deadline = detail.locator('.reader-field').filter({
          has: page.getByRole('heading', { name: '截止日期', exact: true }),
        });
        await expect(deadline).toContainText('2026年11月30日');
        await expect(deadline).not.toContainText(/\d{2}:\d{2}/);
        await expect(detail.locator('.reader-field').filter({
          has: page.getByRole('heading', { name: '待核对日期', exact: true }),
        })).toContainText('2026-02-31');
        await expect(detail.locator('.reader-field').filter({
          has: page.getByRole('heading', { name: '年份线索', exact: true }),
        }).locator('div')).toHaveText('2027');
      });
    }
  });
}

test('RSS exposes a stable scoped subscription URL and a truthful manual-copy fallback on desktop and mobile', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async () => {
          throw new Error('denied');
        },
      },
      configurable: true,
    });
    document.execCommand = () => false;
  });
  await fixture(page);
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({
      json: {
        topic: {
          ...news,
          views: [
            { ...news.views[0], reader: { mode: 'feed', summary: 'summary' } },
          ],
        },
      },
    }),
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/#topic/' + newsId + '?view=feed');
    await page.getByLabel('RSS 订阅', { exact: true }).click();
    const input = page.getByRole('textbox', { name: 'RSS 订阅地址' });
    const expected = new URL(
      '/api/topics/' + newsId + '/views/feed/rss',
      page.url(),
    ).href;
    await expect(input).toHaveValue(expected);
    await expect(
      page.getByRole('link', { name: '打开订阅地址' }),
    ).toHaveAttribute('href', expected);
    await expect(
      page.getByRole('button', { name: '下载此视图的 RSS' }),
    ).toBeVisible();
    await page.getByRole('button', { name: '复制订阅链接' }).click();
    await expect(
      page.getByRole('button', { name: '链接已选中，请复制' }),
    ).toBeVisible();
    await expect(input).toBeFocused();
    expect(
      await input.evaluate((element: HTMLInputElement) => ({
        start: element.selectionStart,
        end: element.selectionEnd,
      })),
    ).toEqual({ start: 0, end: expected.length });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.getByLabel('RSS 订阅', { exact: true }).click();
    await expect(input).not.toBeVisible();
  }
});

test('a topic opens a preview list and a focused reading page, preserving browser Back and unrelated topics', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const queries = await fixture(page);
  await page.goto('/');
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '观察档案', exact: true })
    .click();
  await expect(page.locator('.tc-card-list')).toContainText('有证据的内容预览');
  await expect(page.locator('#topics-page img')).toHaveCount(0);
  await expect(page.locator('.topbar')).toHaveCount(0);
  await expect(page.locator('#topics-page .topic-management')).toHaveCount(0);
  await page.getByRole('button', { name: /^第一场访谈/ }).click();
  const record = page.locator('.tc-record-page');
  await expect(
    record.getByRole('heading', { name: '第一场访谈' }),
  ).toBeFocused();
  await expect(record.locator('video')).toHaveAttribute(
    'src',
    '/api/assets/' + assetId,
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await record.getByRole('tab', { name: '逐字稿' }).click();
  await expect(record.getByRole('tabpanel')).toContainText('原始记录逐字稿');
  await record.getByRole('tab', { name: '逐字稿' }).press('ArrowLeft');
  await expect(record.getByRole('tab', { name: '纪要' })).toBeFocused();
  await page.goBack();
  await expect(page.getByRole('button', { name: /^第一场访谈/ })).toBeFocused();
  await page
    .locator('#topics-page')
    .getByRole('button', { name: '实验', exact: true })
    .click();
  await expect(page.locator('[data-result-view="b"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('button', { name: /^第二次实验/ })).toBeVisible();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '研究动态', exact: true })
    .click();
  await page.getByRole('link', { name: '独立的研究消息', exact: true }).click();
  await expect(page.locator('.reader-detail')).toContainText('来自另一种专题');
  await page.goBack();
  await expect(page.locator('.reader-card h2')).toHaveText('独立的研究消息');
  await page.goBack();
  await expect(page.getByRole('button', { name: /^第二次实验/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: /^第二次实验/ })).toBeVisible();
  expect(
    queries.every((url) =>
      ['a', 'b'].includes(
        JSON.parse(url.searchParams.get('where') ?? '{}').section,
      ),
    ),
  ).toBe(true);
});

test('shared links keep source, search, empty results and table reading without a record drawer', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/?reader=' + archiveId + '#view=b&q=没有');
  await expect(page.getByText('没有符合当前条件的记录。')).toBeVisible();
  await page.getByRole('button', { name: '清除筛选，查看全部' }).click();
  await expect(page.getByRole('button', { name: /^第二次实验/ })).toBeVisible();
  await expect(page).not.toHaveURL(/q=/);
  await page.getByRole('searchbox', { name: '搜索当前来源' }).fill('实验');
  await page.getByRole('searchbox', { name: '搜索当前来源' }).press('Enter');
  await page.getByRole('button', { name: '表格', exact: true }).click();
  await expect(page.locator('.tc-table-scroll')).toContainText('第二次实验');
  await page.getByRole('button', { name: /^第二次实验/ }).click();
  await expect(page.locator('.tc-record-page h1')).toHaveText('第二次实验');
  await page.getByRole('button', { name: '← 返回列表', exact: true }).click();
  await expect(page.locator('.tc-table-scroll')).toContainText('第二次实验');
  await expect(page).toHaveURL(/q=/);
});

test('mobile reading keeps text visible, restores the list, and exposes the same platform navigation in a drawer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.goto('/#topic/' + archiveId);
  const card = page.getByRole('button', { name: /^第一场访谈/ });
  await card.click();
  await expect(page.locator('.tc-record-page h1')).toBeFocused();
  await expect(
    page.locator('.tc-record-page').getByRole('tabpanel'),
  ).toContainText('实质结论');
  expect(
    (await page.locator('video').boundingBox())!.height,
  ).toBeLessThanOrEqual(180);
  await page.getByRole('button', { name: '← 返回列表', exact: true }).click();
  await expect(card).toBeFocused();
  await page.reload();
  await expect(card).toBeVisible();
  await expect(page.locator('.topbar')).toHaveCount(0);
  await openNavigation(page);
  await expect(page.getByRole('dialog', { name: '平台导航' })).toBeVisible();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '研究动态', exact: true })
    .click();
  await expect(page.getByRole('dialog', { name: '平台导航' })).toBeHidden();
  await expect(page.locator('.reader-card h2')).toHaveText('独立的研究消息');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('late detail requests cannot replace a newly selected topic and resizing keeps the same reading state', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  let release!: () => void, returned!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve)),
    complete = new Promise<void>((resolve) => (returned = resolve));
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/tables/records/rows?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('key') !== 'a')
      return route.fallback();
    await gate;
    await route.fulfill({ json: { items: [records[0]], nextOffset: null } });
    returned();
  });
  await page.goto('/#topic/' + archiveId + '?view=a');
  await page.getByRole('button', { name: /^第一场访谈/ }).click();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '研究动态', exact: true })
    .click();
  await expect(page.locator('.reader-card h2')).toHaveText('独立的研究消息');
  release();
  await complete;
  await expect(page.locator('.reader-card h2')).toHaveText('独立的研究消息');
  await page.goto('/#topic/' + archiveId + '?view=b&item=b');
  await expect(page.locator('.tc-record-page h1')).toHaveText('第二次实验');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.tc-record-page h1')).toHaveText('第二次实验');
  await expect(page).toHaveURL(/item=b/);
  expect(errors).toEqual([]);
});

test('a single-view topic can omit its internal navigation while platform management remains independent', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/topics/' + archiveId, (route) =>
    route.fulfill({
      json: { topic: { ...archive, views: archive.views.slice(0, 1) } },
    }),
  );
  await page.goto('/#topic/' + archiveId);
  await expect(page.getByRole('button', { name: /^第一场访谈/ })).toBeVisible();
  await expect(page.locator('#topics-page .topic-view-picker')).toHaveCount(0);
  await expect(
    page.locator('#topics-page').getByRole('button', { name: '修改关注内容' }),
  ).toHaveCount(0);
  await openTopicManagement(page);
  await expect(
    page.getByRole('button', { name: '修改关注内容', exact: true }),
  ).toBeVisible();
});

test('a failed topic index retries without breaking navigation or browser history', async ({
  page,
}) => {
  await fixture(page);
  let available = false;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/topics', (route) =>
    available
      ? route.fallback()
      : route.fulfill({ json: { unexpected: true } }),
  );
  await page.goto('/');
  await expect(
    page
      .locator('#platform-topics')
      .getByRole('button', { name: '重试加载专题' }),
  ).toBeVisible();
  available = true;
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '重试加载专题' })
    .click();
  await page
    .locator('#platform-topics')
    .getByRole('button', { name: '观察档案', exact: true })
    .click();
  await expect(page.getByRole('button', { name: /^第一场访谈/ })).toBeVisible();
  await page.locator('#nav-all').click();
  await page.goBack();
  await expect(page.getByRole('button', { name: /^第一场访谈/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('continuous reading crosses pages within the source and falls back when a selected text section is absent', async ({
  page,
}) => {
  await fixture(page);
  const entries = Array.from({ length: 21 }, (_, index) => ({
    key: 'r' + (index + 1),
    value: {
      title: '记录 ' + (index + 1),
      section: 'a',
      summary: '纪要内容 ' + (index + 1),
      ...(index === 0 ? { transcript: '第一条的逐字稿' } : {}),
    },
  }));
  await page.route('**/api/tables/records/rows?**', (route) => {
    const url = new URL(route.request().url());
    expect(JSON.parse(url.searchParams.get('where') ?? '{}')).toEqual({
      section: 'a',
    });
    const offset = Number(url.searchParams.get('offset') ?? 0),
      key = url.searchParams.get('key');
    const items = key
      ? entries.filter((row) => row.key === key)
      : entries.slice(offset, offset + 20);
    return route.fulfill({
      json: { items, total: 21, nextOffset: !key && offset === 0 ? 20 : null },
    });
  });
  await page.goto('/#topic/' + archiveId + '?view=a');
  await page.getByRole('button', { name: /^记录 1(?:\s|$)/ }).click();
  await page.getByRole('tab', { name: '逐字稿' }).click();
  await page.getByRole('button', { name: '下一篇', exact: true }).click();
  await expect(page.locator('.tc-record-page h1')).toHaveText('记录 2');
  await expect(
    page
      .locator('.tc-record-page')
      .getByRole('region', { name: '纪要', exact: true }),
  ).toContainText('纪要内容 2');
  await page.goto('/#topic/' + archiveId + '?view=a&item=r20');
  await page.getByRole('button', { name: '下一篇', exact: true }).click();
  await expect(page.locator('.tc-record-page h1')).toHaveText('记录 21');
  await expect(page).toHaveURL(/offset=20/);
  await expect(
    page.getByRole('button', { name: '下一篇', exact: true }),
  ).toBeDisabled();
  await page.getByRole('button', { name: '上一篇', exact: true }).click();
  await expect(page.locator('.tc-record-page h1')).toHaveText('记录 20');
  await page.getByRole('button', { name: '← 返回列表', exact: true }).click();
  await expect(
    page.getByRole('button', { name: /^记录 20(?:\s|$)/ }),
  ).toBeVisible();
});

test('feed details load collected bodies on demand with local images and no source controls', async ({
  page,
}) => {
  await fixture(page);
  let bodyReads = 0;
  let externalRequests = 0;
  page.on('request', (request) => {
    if (request.url().includes('tracker.invalid')) externalRequests++;
  });
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({
      json: {
        topic: {
          ...news,
          views: [{ ...news.views[0], itemField: 'itemId' }],
        },
      },
    }),
  );
  await page.route('**/api/tables/news/rows?**', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            key: 'note',
            value: { itemId, title: '独立的研究消息', summary: '摘要先读。' },
          },
        ],
        nextOffset: null,
      },
    }),
  );
  await page.route('**/api/items/' + itemId, (route) => {
    bodyReads++;
    return route.fulfill({
      json: {
        content: '完整采集正文。',
        contentHtml: `<p>完整采集正文。</p><script>alert(1)</script><button data-copy-link>伪造分享按钮</button><img src="https://tracker.invalid/pixel" onerror="alert(1)"><img data-asset-id="${assetId}" alt="研究结果图">`,
      },
    });
  });
  await page.route('**/api/assets/' + assetId, (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.goto('/#topic/' + newsId + '?view=feed&item=note');
  const detail = page.locator('.reader-detail');
  await expect(detail).toContainText('摘要先读');
  expect(bodyReads).toBe(0);
  await detail.getByText('阅读全文与图片', { exact: true }).click();
  const original = detail.locator('[data-collected-body]');
  await expect(original).toContainText('完整采集正文');
  await expect(original.locator('img')).toHaveCount(1);
  await expect(original.locator('img')).toHaveAttribute(
    'src',
    '/api/assets/' + assetId,
  );
  await expect(original.locator('button,script,[data-copy-link]')).toHaveCount(
    0,
  );
  expect(externalRequests).toBe(0);
  await original.locator('a[data-asset-preview]').click();
  await expect(page.locator('.asset-lightbox')).toBeVisible();
  await page.locator('.asset-lightbox button').click();
  await detail.getByText('阅读全文与图片', { exact: true }).click();
  await detail.getByText('阅读全文与图片', { exact: true }).click();
  await expect(original.locator('img')).toBeVisible();
  expect(bodyReads).toBe(1);
});

test('collected article reading switches between the saved translation and original local images without refetching', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({
      json: {
        topic: { ...news, views: [{ ...news.views[0], itemField: 'itemId' }] },
      },
    }),
  );
  await page.route('**/api/tables/news/rows?**', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            key: 'note',
            value: { itemId, title: '双语文章', summary: '摘要' },
          },
        ],
        nextOffset: null,
      },
    }),
  );
  let reads = 0;
  await page.route('**/api/items/' + itemId, (route) => {
    reads++;
    return route.fulfill({
      json: {
        id: itemId,
        contentKind: 'document',
        content: 'Original article text.',
        contentHtml: `<p>Original article text.</p><img data-asset-id="${assetId}" alt="原始图片">`,
        translation: {
          language: 'zh',
          content: '完整中文译文。<script>不执行</script>',
          truncation: { sourceCharacters: 200000, includedCharacters: 120000 },
        },
      },
    });
  });
  await page.goto('/#topic/' + newsId + '?view=feed&item=note');
  await page.getByText('阅读全文与图片', { exact: true }).click();
  const body = page.locator('[data-collected-body]');
  await expect(body).toContainText('完整中文译文');
  await expect(body.locator('.article-translation')).toContainText(
    'AI 节选译文',
  );
  await expect(body.locator('script')).toHaveCount(0);
  await expect(body).not.toContainText('Original article text.');
  await body.getByRole('button', { name: '查看原文与图片' }).click();
  await expect(body.getByRole('button', { name: '查看译文' })).toBeFocused();
  await expect(body).toContainText('Original article text.');
  await expect(body.locator('img')).toHaveAttribute(
    'src',
    '/api/assets/' + assetId,
  );
  await body.getByRole('button', { name: '查看译文' }).press('Enter');
  await expect(body).toContainText('完整中文译文');
  await expect(body.locator('img')).toHaveCount(0);
  expect(reads).toBe(1);
});

test('long view navigation stays in the content area without expanding the sidebar', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await fixture(page);
  const expanded = {
    ...news,
    views: Array.from({ length: 7 }, (_, i) => ({
      ...news.views[0],
      id: 'view-' + i,
      title: '阅读视图 ' + i,
    })),
  };
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({ json: { topic: expanded } }),
  );
  await page.goto('/#topic/' + newsId + '?view=view-0');
  const links = page.locator('[data-result-view]');
  await expect(links).toHaveCount(8);
  await expect(page.locator('.platform-topic-list')).toBeVisible();
  const topicList = await page.locator('.platform-topic-list').boundingBox();
  const actions = await page.locator('#nav-all').boundingBox();
  expect(topicList).not.toBeNull();
  expect(actions).not.toBeNull();
  expect(actions!.y).toBeGreaterThanOrEqual(topicList!.y + topicList!.height);
  await page.locator('#nav-settings').scrollIntoViewIfNeeded();
  await expect(page.locator('#nav-settings')).toBeInViewport();
  await links.filter({ hasText: '阅读视图 6' }).click();
  await expect(
    page.getByRole('button', { name: '阅读视图 6', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-result-view="view-6"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(links.filter({ hasText: '阅读视图 6' })).toBeFocused();
  await links.filter({ hasText: '阅读视图 6' }).press('Tab');
  await expect(links.last()).toBeFocused();
  await expect(page.locator('.topic-reading-view-picker')).toBeVisible();
});

test('topic feeds, record reading and topic editing remain accessible', async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto('/#topic/' + archiveId);
  await expect(page.getByRole('button', { name: /^第一场访谈/ })).toBeVisible();
  await auditAcrossThemes(page, info, 'topic-feed');
  await page.getByRole('button', { name: /^第一场访谈/ }).click();
  await expect(page.locator('.tc-record-page')).toBeVisible();
  await auditAcrossThemes(page, info, 'topic-reading');
  await page.goBack();
  await openTopicManagement(page);
  await page.getByRole('button', { name: '修改关注内容', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toBeVisible();
  await auditAcrossThemes(page, info, 'topic-editor');
});

for (const theme of ['light', 'dark'] as const)
  for (const width of [320, 390, 650, 651, 768, 1024, 1440, 1920, 3840])
    test(`${theme} basic topic editing keeps fields readable at ${width}px`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 900 });
      await fixture(page);
      await page.goto('/#topic/' + archiveId);
      await openTopicManagement(page);
      await page
        .getByRole('button', { name: '修改关注内容', exact: true })
        .click();
      const name = page.getByLabel('专题名称');
      await name.fill('访谈与完整记录');
      const bounds = await name.boundingBox();
      expect(bounds!.width).toBeGreaterThan(200);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      await name.press('Tab');
      await expect(page.getByLabel('关注目标')).toBeFocused();
      await expect(page.locator('#topic-management select')).toHaveCount(0);
      await page.screenshot({
        path: info.outputPath(`topic-basic-${theme}-${width}.png`),
      });
    });

for (const failure of ['unavailable', 'pending', 'topic-index'] as const)
  test(`saved topic content opens independently of ${failure} metadata`, async ({
    page,
  }) => {
    await fixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      failure === 'topic-index' ? '**/api/topics' : '**/api/tasks',
      async (route) => {
        if (failure === 'pending') await gate;
        return route.fulfill({
          status: 503,
          json: { error: 'SERVICE_UNAVAILABLE' },
        });
      },
    );
    try {
      await page.goto('/#topic/' + newsId);
      await expect(
        page.getByRole('heading', { name: '研究动态', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('独立的研究消息', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('heading', { name: '暂时无法打开专题' }),
      ).toHaveCount(0);
    } finally {
      release();
    }
  });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(`${language} ${theme} native topic zoom`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'native topic zoom retains search drafts and reachable reading actions',
        async ({ page, zoom }, info) => {
          await page.addInitScript(
            (lang) => localStorage.setItem('ui_language', lang),
            language,
          );
          await fixture(page, language);
          await page.goto('/#topic/' + archiveId + '?view=a');
          const search = page.locator('.tc-search input');
          await expect(search).toBeVisible();
          await search.fill('访谈草稿');
          const width = await page.evaluate(() => innerWidth);
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await expect
              .poll(() => page.evaluate(() => innerWidth))
              .toBeCloseTo(width / factor, 0);
            await expectZoomControl(search);
            await expect(search).toHaveValue('访谈草稿');
            expect(
              await page.evaluate(() => document.documentElement.scrollWidth),
            ).toBe(await page.evaluate(() => innerWidth));
            await nativeZoomScreenshot(
              page,
              info.outputPath(`topic-zoom-${factor}.png`),
            );
          }
          await openTopicManagement(page);
          await page
            .getByRole('button', {
              name: language === 'zh' ? '修改关注内容' : 'Edit interests',
              exact: true,
            })
            .click();
          const name = page.locator('.topic-editor input[name="name"]');
          await name.fill('保留专题编辑草稿');
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await nativeZoomScreenshot(
              page,
              info.outputPath(`topic-editor-before-${factor}.png`),
            );
            await expectZoomControl(name);
            await expect(name).toHaveValue('保留专题编辑草稿');
            await nativeZoomScreenshot(
              page,
              info.outputPath(`topic-editor-zoom-${factor}.png`),
            );
          }
        },
      );
    });
