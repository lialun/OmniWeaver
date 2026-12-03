import { auditAcrossThemes } from './accessibility-check';
import { openNavigation } from './navigation';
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

async function fixture(page: Page) {
  const queries: URL[] = [];
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.pathname === '/api/overview')
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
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
    page
      .locator('.topic-workspace-heading')
      .getByRole('button', { name: '编辑专题' }),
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
    page.locator('.tc-record-page').getByRole('tabpanel'),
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
  await page.getByRole('button', { name: '编辑专题', exact: true }).click();
  await expect(page.getByLabel('专题名称')).toBeVisible();
  await page.locator('.topic-view-editor > summary').first().click();
  await auditAcrossThemes(page, info, 'topic-editor');
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 650, 651, 768, 1024, 1440, 1920, 3840]) {
    test(`${theme} topic view editing keeps labels and fields readable at ${width}px`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 900 });
      await fixture(page);
      await page.goto('/#topic/' + archiveId);
      await page.getByRole('button', { name: '编辑专题', exact: true }).click();
      const first = page.locator('.topic-view-editor').first();
      const title = first.getByLabel('标题', { exact: true });
      await expect(title).toBeHidden();
      await first.locator('summary').first().press('Enter');
      await expect(title).toBeVisible();
      await title.fill('访谈与完整记录');
      await expect(first.locator('[data-view-title]')).toHaveText(
        '访谈与完整记录',
      );
      await title.click();
      const bounds = await title.boundingBox();
      expect(bounds!.width).toBeGreaterThan(200);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(
        await title.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return (
            document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            ) === element
          );
        }),
      ).toBe(true);
      await page.screenshot({
        path: info.outputPath(`topic-view-${theme}-${width}.png`),
      });
      let previous = title;
      for (const control of [
        first.locator('select[name="table"]'),
        first.locator('select[name="layout"]'),
        first.locator('select[name="field"]'),
        first.locator('select[name="itemField"]'),
        first.locator('fieldset > details > summary').first(),
      ]) {
        await previous.press('Tab');
        await expect(control).toBeFocused();
        const visibility = await control.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          return {
            unobscured:
              hit === element || (hit !== null && element.contains(hit)),
            name: element.getAttribute('name'),
            y: box.y,
            bottom: box.bottom,
            hit: hit?.className,
            padding: getComputedStyle(document.documentElement)
              .scrollPaddingBottom,
          };
        });
        expect(visibility.unobscured, JSON.stringify(visibility)).toBe(true);
        previous = control;
      }
      await first.locator('summary').first().click();
      await expect(title).toBeHidden();
      await first.locator('summary').first().press('Space');
      await expect(title).toHaveValue('访谈与完整记录');
      await first
        .getByRole('button', { name: '移除视图', exact: true })
        .click();
      await expect(page.locator('.topic-view-editor > summary')).toHaveCount(1);
      await expect(page.locator('.topic-view-editor > summary')).toBeFocused();
      await page
        .getByRole('button', { name: '添加结果视图', exact: true })
        .click();
      const added = page.locator('.topic-view-editor').last();
      await expect(added.getByLabel('标题', { exact: true })).toBeFocused();
      await expect(added).toHaveAttribute('open', '');
    });
  }
}

test('saving reveals a collapsed invalid view and targets malformed advanced JSON without losing drafts', async ({
  page,
}) => {
  await fixture(page);
  const writes: unknown[] = [];
  await page.route('**/api/topics', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: '暂时无法保存专题' } });
  });
  await page.goto('/#topic/' + archiveId);
  await page.getByRole('button', { name: '编辑专题', exact: true }).click();
  const first = page.locator('.topic-view-editor').first();
  await first.locator('summary').first().click();
  const title = first.getByLabel('标题', { exact: true });
  await title.fill('');
  await first.locator('summary').first().click();
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(title).toBeFocused();
  expect(writes).toHaveLength(0);
  await title.fill('保留修改后的标题');
  await first.getByText('筛选条件', { exact: true }).click();
  const json = first.getByRole('textbox', {
    name: 'JSON 字段匹配',
    exact: true,
  });
  await json.fill('{');
  await first.locator('summary').first().click();
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(json).toBeFocused();
  await expect(page.locator('[data-topic-error]')).toContainText(
    '筛选条件必须是有效的 JSON 对象',
  );
  expect(writes).toHaveLength(0);
  await json.fill('{"section":"a"}');
  await first.getByText('阅读页设置', { exact: true }).click();
  const reader = first.getByRole('textbox', {
    name: '阅读页配置 JSON',
    exact: true,
  });
  await reader.fill('[]');
  await first.locator('summary').first().click();
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(reader).toBeFocused();
  await expect(page.locator('[data-topic-error]')).toContainText(
    '阅读页配置必须是有效的 JSON 对象',
  );
  expect(writes).toHaveLength(0);
  await reader.fill('{"summary":"summary"}');
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  await expect(page.locator('[data-topic-error]')).toContainText(
    '暂时无法保存专题',
  );
  await expect(page.locator('[data-topic-error]')).toBeInViewport();
  await expect(page.locator('[data-topic-error]')).toBeFocused();
  expect(writes).toHaveLength(1);
  await expect(title).toHaveValue('保留修改后的标题');
});

test('an unavailable saved result table stays selected until an explicit replacement is chosen', async ({
  page,
}) => {
  await fixture(page);
  await page.route('**/api/tables', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: 'replacement',
            title: '另一张数据表',
            schema: { properties: { title: {} } },
          },
        ],
      },
    }),
  );
  let writes = 0;
  await page.route('**/api/topics', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    writes++;
    return route.fulfill({ json: { topic: archive } });
  });
  await page.goto('/#topic/' + archiveId);
  await page.getByRole('button', { name: '编辑专题', exact: true }).click();
  await page.getByRole('button', { name: '保存专题', exact: true }).click();
  const table = page
    .locator('.topic-view-editor')
    .first()
    .getByRole('combobox', { name: '数据表', exact: true });
  await expect(table).toBeFocused();
  await expect(table).toHaveValue('records');
  await expect(table.locator('option:checked')).toHaveText(
    '已保存的数据表（当前不可用）',
  );
  expect(writes).toBe(0);
  await table.selectOption('replacement');
  await expect(table).toHaveValue('replacement');
  expect(
    await table.evaluate(
      (element: HTMLSelectElement) => element.validationMessage,
    ),
  ).toBe('');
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

for (const moveFocus of [false, true])
  test(`workflow metadata retry retains mounted reading content and ${moveFocus ? 'newer' : 'owned'} focus`, async ({
    page,
  }, info) => {
    await fixture(page);
    let failed = true,
      release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/tasks', async (route) => {
      if (failed)
        return route.fulfill({
          status: 503,
          json: { error: 'SERVICE_UNAVAILABLE' },
        });
      await gate;
      return route.fulfill({ json: { items: [] } });
    });
    await page.goto('/#topic/' + newsId);
    const card = page.getByText('独立的研究消息', { exact: true });
    await expect(card).toBeVisible();
    const original = await card.elementHandle();
    await page.getByText('运行状态暂不可用', { exact: true }).click();
    if (!moveFocus)
      await auditAcrossThemes(page, info, 'topic-content-status-unavailable');
    failed = false;
    await page
      .getByRole('button', { name: '重新读取运行状态', exact: true })
      .click();
    await expect(
      page.getByRole('button', { name: '正在读取…', exact: true }),
    ).toBeDisabled();
    if (moveFocus)
      await page.getByRole('tab', { name: '内容', exact: true }).focus();
    release();
    await expect(
      page.getByText('运行状态暂不可用', { exact: true }),
    ).toHaveCount(0);
    expect(await card.evaluate((e, before) => e === before, original)).toBe(
      true,
    );
    await expect(
      page.getByRole('tab', { name: '内容', exact: true }),
    ).toBeFocused();
  });

test('a late workflow response from the first topic visit cannot overwrite the newer visit', async ({
  page,
}) => {
  await fixture(page);
  const flowId = '88888888-8888-4888-8888-888888888888';
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({ json: { topic: { ...news, taskIds: [flowId] } } }),
  );
  let initial = true,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks', async (route) => {
    if (initial) {
      await gate;
      return route.fulfill({
        json: {
          items: [
            {
              id: flowId,
              name: '旧读取的失败状态',
              lastRun: { status: 'failed' },
            },
          ],
        },
      });
    }
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/#topic/' + newsId);
  await expect(page.getByText('独立的研究消息', { exact: true })).toBeVisible();
  initial = false;
  await page.goto('/#topic/' + archiveId);
  await expect(
    page.getByRole('heading', { name: '观察档案', exact: true }),
  ).toBeVisible();
  await page.goto('/#topic/' + newsId);
  await expect(page.getByText('独立的研究消息', { exact: true })).toBeVisible();
  release();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.locator('[data-topic-health]')).not.toContainText(
    '有运行失败',
  );
});

test('editing and cancelling a topic ignores older workflow reads and keeps operation loading recoverable', async ({
  page,
}) => {
  await fixture(page);
  let reads = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/tasks', async (route) => {
    if (++reads === 1) {
      await gate;
      return route.fulfill({ status: 503, json: { error: 'OLD_READ' } });
    }
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/#topic/' + newsId);
  await expect(page.getByText('独立的研究消息', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '编辑专题', exact: true }).click();
  const name = page.locator('.topic-editor input[name="name"]');
  await name.fill('保留编辑器草稿');
  release();
  await expect(name).toHaveValue('保留编辑器草稿');
  await expect(page.locator('[data-topic-health]')).toHaveCount(0);
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('[data-cancel-topic]').click();
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '这个专题如何更新', exact: true }),
  ).toBeVisible();
});

test('a late operational read cannot replace the newer topic reading panel', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + newsId);
  await expect(page.getByText('独立的研究消息', { exact: true })).toBeVisible();
  let release!: () => void,
    pending = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/overview', async (route) => {
    pending = true;
    await gate;
    return route.fallback();
  });
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  await expect.poll(() => pending).toBe(true);
  await page.getByRole('tab', { name: '内容', exact: true }).click();
  await expect(page.getByText('独立的研究消息', { exact: true })).toBeVisible();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/overview',
  );
  release();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.getByText('独立的研究消息', { exact: true })).toBeVisible();
  await expect(page.locator('[data-topic-content]')).not.toContainText(
    '这个专题如何更新',
  );
});

test('workflow-backed topic panels show unavailable state before a successful empty configuration', async ({
  page,
}, info) => {
  await fixture(page);
  let failed = true;
  await page.route('**/api/tasks', (route) =>
    failed
      ? route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' } })
      : route.fulfill({ json: { items: [] } }),
  );
  await page.goto('/#topic/' + newsId + '?panel=flows');
  await expect(
    page.getByRole('heading', { name: '暂时无法读取工作流状态', exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('[data-topic-content] .topic-operation-empty'),
  ).toHaveCount(0);
  await auditAcrossThemes(page, info, 'topic-operations-status-unavailable');
  failed = false;
  await page
    .getByRole('button', { name: '重新读取运行状态', exact: true })
    .click();
  await expect(
    page.locator('[data-topic-content] .topic-operation-empty'),
  ).toBeVisible();
  await expect(
    page.getByRole('tab', { name: '工作流', exact: true }),
  ).toBeFocused();
});

for (const kind of ['failed', 'unavailable'] as const)
  for (const width of [320, 390, 650, 651, 1440])
    test(`${kind} workflow status stays inside the viewport and dismisses without moving reading at ${width}px`, async ({
      page,
    }, info) => {
      await fixture(page);
      await page.setViewportSize({ width, height: 540 });
      const flowId = '88888888-8888-4888-8888-888888888888';
      await page.route('**/api/topics/' + newsId, (route) =>
        route.fulfill({ json: { topic: { ...news, taskIds: [flowId] } } }),
      );
      await page.route('**/api/tasks', (route) =>
        kind === 'unavailable'
          ? route.fulfill({
              status: 503,
              json: { error: 'SERVICE_UNAVAILABLE' },
            })
          : route.fulfill({
              json: {
                items: [
                  {
                    id: flowId,
                    name: '定期整理与发布已保存的研究消息',
                    lastRun: { status: 'failed' },
                  },
                ],
              },
            }),
      );
      await page.goto('/#topic/' + newsId);
      const warning = page.locator('.topic-workflow-warning');
      const summary = warning.locator(':scope > summary');
      const content = warning.locator(':scope > div');
      const reading = page.getByText('独立的研究消息', { exact: true });
      await expect(reading).toBeVisible();
      const before = await reading.elementHandle();
      await summary.click();
      await expect(content).toBeVisible();
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        const bounds = await content.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(8);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width - 8);
        expect(bounds!.height).toBeLessThanOrEqual(540 * 0.6 + 1);
      }
      if (kind === 'failed' && width === 390)
        await auditAcrossThemes(page, info, 'topic-content-run-failure');
      await summary.press('Tab');
      await page.keyboard.press('Escape');
      await expect(warning).not.toHaveAttribute('open');
      await expect(summary).toBeFocused();
      await summary.press('Enter');
      await expect(content).toBeVisible();
      await page
        .getByRole('heading', { name: '研究动态', exact: true })
        .click();
      await expect(warning).not.toHaveAttribute('open');
      expect(
        await reading.evaluate((e, original) => e === original, before),
      ).toBe(true);
    });

test('a long failed-workflow reminder keeps the last action reachable on a short phone screen', async ({
  page,
}) => {
  await fixture(page);
  await page.setViewportSize({ width: 390, height: 540 });
  const workflows = Array.from({ length: 12 }, (_, i) => ({
    id: `88888888-8888-4888-8888-${String(i).padStart(12, '0')}`,
    name: `研究消息的整理与发布工作流 ${i + 1}`,
    lastRun: { status: 'failed' },
  }));
  await page.route('**/api/topics/' + newsId, (route) =>
    route.fulfill({
      json: { topic: { ...news, taskIds: workflows.map((w) => w.id) } },
    }),
  );
  await page.route('**/api/tasks', (route) =>
    route.fulfill({ json: { items: workflows } }),
  );
  await page.goto('/#topic/' + newsId);
  const summary = page.locator('.topic-workflow-warning > summary');
  const content = page.locator('.topic-workflow-warning > div');
  await summary.click();
  expect(await content.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(
    true,
  );
  for (let i = 0; i < workflows.length; i++) await page.keyboard.press('Tab');
  const last = page.getByRole('button', {
    name: '研究消息的整理与发布工作流 12 · 查看记录 →',
    exact: true,
  });
  await expect(last).toBeFocused();
  const button = (await last.boundingBox())!,
    panel = (await content.boundingBox())!;
  expect(button.y).toBeGreaterThanOrEqual(panel.y);
  expect(button.y + button.height).toBeLessThanOrEqual(panel.y + panel.height);
  expect(button.y + button.height).toBeLessThanOrEqual(540);
  expect(
    await last.evaluate((e) => {
      const b = e.getBoundingClientRect();
      return e.contains(
        document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
      );
    }),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(summary).toBeFocused();
  await expect(content).toBeHidden();
});
