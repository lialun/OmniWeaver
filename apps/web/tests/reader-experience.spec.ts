import { expect, test, type Page } from '@playwright/test';

const topicId = '22334455-2233-4455-8899-aabbccddeeff';
const pictures = ['a', 'b', 'c'].map((letter) => letter.repeat(64));
const base = {
  tableId: 'dispatches',
  layout: 'list',
  fields: [
    { key: 'title', label: '标题' },
    { key: 'summary', label: '摘要' },
    { key: 'verdict', label: '核验状态', format: 'badge' },
  ],
  reader: {
    mode: 'feed',
    identity: 'id',
    date: 'date',
    summary: 'summary',
    byline: 'publisher',
    media: { images: 'photos', avatar: 'portrait' },
    coverageCount: 'coverage',
  },
};
const views = [
  {
    ...base,
    id: 'feed',
    title: '观察动态',
    where: { kind: 'article', picked: true },
    reader: {
      ...base.reader,
      filter: { field: 'region', label: '观察地区', values: ['北区', '南区'] },
      presets: [
        { id: 'verified', label: '核验记录', where: { verified: true } },
      ],
      related: { view: 'all', localField: 'group', remoteField: 'group' },
    },
  },
  { ...base, id: 'all', title: '全部记录', where: { kind: 'article' } },
  {
    ...base,
    id: 'rank',
    title: '关注排行',
    where: { kind: 'event' },
    reader: {
      ...base.reader,
      mode: 'ranking',
      metric: { field: 'score', label: '关注度' },
    },
  },
  {
    tableId: 'issues',
    layout: 'timeline',
    id: 'issues',
    title: '观察简报',
    where: {},
    fields: [
      { key: 'title', label: '刊期' },
      { key: 'body', label: '本期内容', format: 'markdown' },
    ],
    reader: { mode: 'briefing', identity: 'id', date: 'date' },
  },
];
const articles = [
  {
    key: 'a',
    value: {
      id: 'a',
      kind: 'article',
      picked: true,
      group: 'same-event',
      coverage: 2,
      title: '新的观察记录',
      summary: '有证据的观察结果。',
      date: '2026-11-15T01:00:00Z',
      publisher: '观察站',
      verdict: '独立核验 <待复查>',
      photos: [...pictures, 'javascript:alert(1)', '../private', pictures[0]],
      portrait: pictures[0],
    },
  },
  {
    key: 'b',
    value: {
      id: 'b',
      kind: 'article',
      picked: false,
      group: 'same-event',
      title: '另一份独立记录',
      summary: '补充观察。',
      date: '2026-11-15T02:00:00Z',
      publisher: '实验室',
    },
  },
  ...[1, 2, 3, 4].map((i) => ({
    key: 'event-' + i,
    value: {
      id: 'event-' + i,
      kind: 'event',
      title: '关注事件 ' + i,
      summary: '这是可追溯的观察。',
      date: '2026-11-15T02:00:00Z',
      score: 90 - i,
    },
  })),
];
const issues = Array.from({ length: 21 }, (_, i) => {
  const date = new Date(Date.UTC(2026, 10, 15 - i)).toISOString();
  const id = date.slice(0, 10);
  return {
    key: id,
    value: {
      id,
      title: id + ' 观察简报',
      date,
      body:
        '### 本期观察\n\n' +
        id +
        ' 的真实发布记录。\n\n' +
        `[事件与报道](#topic/${topicId}?view=rank&item=event-1)\n\n` +
        '[原始记录](https://example.com/report)\n\n' +
        '[其他专题](#topic/11111111-1111-4111-8111-111111111111?view=rank&item=event-1)\n\n' +
        '[设置操作](#settings/auth)\n\n' +
        `[额外操作](#topic/${topicId}?view=rank&item=event-1&delete=true)`,
    },
  };
});

async function fixture(
  page: Page,
  collected = false,
  extra: { key: string; value: Record<string, unknown> }[] = [],
) {
  const related: URL[] = [];
  let failOnce = true;
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if (url.pathname === '/api/tasks') return json({ items: [] });
    if (url.pathname === '/api/topics')
      return json({
        items: [
          { id: topicId, name: '观察站', taskIds: [], viewCount: views.length },
        ],
      });
    if (url.pathname === '/api/topics/' + topicId)
      return json({
        topic: {
          id: topicId,
          name: '观察站',
          taskIds: [],
          views: collected
            ? views.map((view) =>
                view.id === 'feed'
                  ? {
                      ...view,
                      itemField: 'collectedId',
                      reader: { ...view.reader, media: undefined },
                    }
                  : view,
              )
            : views,
        },
      });
    if (url.pathname.startsWith('/api/assets/'))
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="teal"/></svg>',
      });
    const where = JSON.parse(url.searchParams.get('where') ?? '{}') as Record<
      string,
      unknown
    >;
    if (url.pathname === '/api/tables/dispatches/rows' && where.group) {
      related.push(url);
      if (failOnce) {
        failOnce = false;
        return route.fulfill({ status: 503, json: {} });
      }
    }
    const all =
      url.pathname === '/api/tables/issues/rows'
        ? issues
        : [...extra, ...articles];
    const q = url.searchParams.get('query') ?? '';
    const matching = all.filter(
      (row) =>
        Object.entries(where).every(
          ([key, value]) =>
            (row.value as Record<string, unknown>)[key] === value,
        ) && row.value.title.includes(q),
    );
    const offset = Number(url.searchParams.get('offset') ?? 0),
      limit = Number(url.searchParams.get('limit') ?? 20);
    return json({
      items: matching.slice(offset, offset + limit).map((row) =>
        collected && row.key === 'a'
          ? {
              ...row,
              value: {
                ...row.value,
                collectedId: '12345678-1234-4234-8234-123456789abc',
              },
            }
          : row,
      ),
      nextOffset: offset + limit < matching.length ? offset + limit : null,
    });
  });
  return related;
}

for (const width of [390, 1728])
  for (const shared of [true, false])
    test(`reader metadata ${shared ? 'shares one field once' : 'retains equal independent fields'} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await fixture(page, false, [{
        ...articles[0], key: 'shared-metadata',
        value: { ...articles[0].value, id: 'shared-metadata', title: '字段绑定核对', publisher: '已核对', verdict: '已核对' },
      }]);
      await page.route('**/api/topics/' + topicId, route => route.fulfill({ json: { topic: {
        id: topicId, name: '观察站', taskIds: [], views: views.map(view => view.id === 'feed' ? {
          ...view, reader: { ...view.reader, byline: shared ? 'verdict' : 'publisher' },
        } : view),
      } } }));
      await page.goto('/#topic/' + topicId + '?view=feed');
      const card = page.locator('.reader-card').filter({ hasText: '字段绑定核对' });
      await expect(card).toBeVisible();
      const metadata = card.locator('.reader-meta');
      expect((await metadata.innerText()).match(/已核对/g)).toHaveLength(shared ? 1 : 2);
      await expect(metadata.locator('.reader-badge')).toHaveCount(shared ? 0 : 1);
      await card.getByRole('link', { name: '字段绑定核对', exact: true }).click();
      await expect(page.locator('[data-reader-content] .reader-badge').filter({ hasText: '已核对' }).first()).toBeVisible();
    });

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} feed gives reading and highlights separate space across narrow, wide and exact container boundaries`, async ({
    page,
  }, info) => {
    await fixture(page, false, [
      {
        key: 'wide-reading',
        value: {
          id: 'wide-reading',
          kind: 'article',
          picked: true,
          title: '用于核对宽屏阅读的完整内容',
          summary:
            '这是一段需要保持完整、便于连续阅读和核对原始证据的内容。'.repeat(
              10,
            ),
        },
      },
    ]);
    await page.emulateMedia({ colorScheme: theme });
    await page.route('**/api/topics/' + topicId, (route) =>
      route.fulfill({
        json: {
          topic: {
            id: topicId,
            name: '观察站',
            taskIds: [],
            views: views.map((view) =>
              view.id === 'feed'
                ? { ...view, reader: { ...view.reader, highlight: 'rank' } }
                : view,
            ),
          },
        },
      }),
    );
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/#topic/' + topicId);
    const highlight = page.locator('.reader-highlight');
    const stream = page.locator('.reader-feed-stream');
    const summary = page
      .locator('.reader-card')
      .filter({ hasText: '用于核对宽屏阅读的完整内容' })
      .locator('.reader-summary');
    await expect(highlight).toBeVisible();
    await expect(highlight).not.toHaveAttribute('open');
    await expect(
      page.getByRole('link', {
        name: '用于核对宽屏阅读的完整内容',
        exact: true,
      }),
    ).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: info.outputPath(`feed-${theme}-phone-initial.png`),
      fullPage: true,
    });
    await highlight.locator('summary').click();
    await expect(highlight.locator('ol')).toBeVisible();
    await highlight.locator('summary').press('Enter');
    await expect(highlight.locator('ol')).toBeHidden();
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect(highlight).not.toHaveAttribute('open');
    await highlight.locator('summary').press('Enter');
    const widthDelta = await page
      .locator('[data-reader-content]')
      .evaluate((element) => innerWidth - element.clientWidth);
    for (const width of [
      320,
      390,
      768,
      1280,
      1920,
      3840,
      widthDelta + 1119,
      widthDelta + 1120,
      widthDelta + 1121,
    ]) {
      await page.setViewportSize({ width, height: 900 });
      const hot = (await highlight.boundingBox())!,
        feed = (await stream.boundingBox())!;
      const containerWidth = await page
        .locator('[data-reader-content]')
        .evaluate((element) => element.clientWidth);
      if (containerWidth >= 1120) {
        expect(hot.x).toBeGreaterThanOrEqual(feed.x + feed.width + 20);
        expect(feed.y).toBeLessThan(hot.y + hot.height);
      } else expect(feed.y).toBeGreaterThanOrEqual(hot.y + hot.height);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      const reading = await summary.evaluate((element) => ({
        characters:
          element.getBoundingClientRect().width /
          parseFloat(getComputedStyle(element).fontSize),
        clipped: element.scrollHeight > element.clientHeight + 1,
      }));
      expect(reading.characters).toBeLessThanOrEqual(50);
      expect(reading.clipped).toBe(false);
      if (width === 320 || width === 1920)
        await page.screenshot({
          path: info.outputPath(`feed-${theme}-${width}.png`),
          fullPage: true,
        });
    }
  });
}

for (const width of [390, 1280]) {
  test(`reading entry names the article and returns to its originating link at ${width}px`, async ({
    page,
  }) => {
    await fixture(page);
    await page.setViewportSize({ width, height: 720 });
    await page.goto('/#topic/' + topicId);
    const origin = page.getByRole('link', {
      name: '新的观察记录',
      exact: true,
    });
    await origin.click();
    await expect(
      page.getByRole('heading', { name: '新的观察记录', exact: true }),
    ).toBeFocused();
    await page.getByRole('link', { name: '返回列表' }).click();
    await expect(origin).toBeFocused();
    await expect(origin).toBeInViewport();
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('heading', { name: '新的观察记录', exact: true }),
    ).toBeFocused();
  });
}

test('saved reading returns to the same bookmarked entry', async ({ page }) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId);
  await page.getByRole('button', { name: '加入稍后阅读', exact: true }).click();
  await page.locator('[data-result-view="~saved"]').click();
  const entry = page.getByRole('link', { name: '新的观察记录', exact: true });
  await entry.click();
  await expect(
    page.getByRole('heading', { name: '新的观察记录', exact: true }),
  ).toBeFocused();
  await page.getByRole('link', { name: '返回列表' }).click();
  await expect(entry).toBeFocused();
  await expect(page.locator('[data-result-view="~saved"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

for (const destination of ['article', 'list']) {
  test(`a delayed ${destination} read preserves newer search focus`, async ({
    page,
  }) => {
    await fixture(page);
    await page.goto('/#topic/' + topicId);
    const origin = page.getByRole('link', {
      name: '新的观察记录',
      exact: true,
    });
    await expect(origin).toBeVisible();
    if (destination === 'list') {
      await origin.click();
      await expect(
        page.getByRole('heading', { name: '新的观察记录', exact: true }),
      ).toBeFocused();
    }
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    await page.route('**/api/tables/dispatches/rows?**', async (route) => {
      const where = JSON.parse(
        new URL(route.request().url()).searchParams.get('where') ?? '{}',
      );
      if (
        (destination === 'article' ? where.id === 'a' : !where.id) &&
        !where.group
      ) {
        requested();
        await pending;
      }
      await route.fallback();
    });
    await (
      destination === 'article'
        ? origin
        : page.getByRole('link', { name: '返回列表' })
    ).click();
    await started;
    const search = page.getByRole('searchbox', { name: '搜索此视图' });
    await search.focus();
    await search.fill('新的草稿');
    release();
    await expect(page.locator('#reader-main')).not.toHaveAttribute('aria-busy');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('新的草稿');
  });
}

test('configured presets combine with categories before pagination and survive search, unread and list return', async ({
  page,
}) => {
  const record = (i: number, verified: boolean, region: string) => ({
    key: 'record-' + i,
    value: {
      id: 'record-' + i,
      title: '核验观察 ' + i,
      kind: 'article',
      picked: true,
      verified,
      region,
      date: '2026-11-15T01:00:00Z',
    },
  });
  await fixture(page, false, [
    ...Array.from({ length: 25 }, (_, i) => record(i, false, '北区')),
    ...Array.from({ length: 21 }, (_, i) => record(i + 25, true, '北区')),
    record(46, true, '南区'),
  ]);
  await page.goto('/#topic/' + topicId);
  await page
    .getByRole('navigation', { name: '筛选预设' })
    .getByRole('link', { name: '核验记录', exact: true })
    .click();
  await page
    .getByRole('navigation', { name: '观察地区' })
    .getByRole('link', { name: '北区', exact: true })
    .click();
  await expect(page.locator('.reader-card')).toHaveCount(20);
  await expect(
    page.getByRole('link', { name: '核验观察 25', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '核验观察 0', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('link', { name: '只看未读', exact: true }).click();
  await page.getByRole('searchbox').fill('核验观察');
  await page.getByRole('searchbox').press('Enter');
  await expect(
    page.getByRole('link', { name: '显示全部', exact: true }),
  ).toBeVisible();
  const next = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname === '/api/tables/dispatches/rows' &&
      url.searchParams.get('offset') === '20'
    );
  });
  await page.getByRole('link', { name: '下一页', exact: true }).click();
  const query = new URL((await next).url()).searchParams;
  expect(JSON.parse(query.get('where')!)).toEqual({
    kind: 'article',
    picked: true,
    verified: true,
    region: '北区',
  });
  expect(query.get('query')).toBe('核验观察');
  await expect(page.locator('.reader-card')).toHaveCount(1);
  await page.getByRole('link', { name: '核验观察 45', exact: true }).click();
  await page.getByRole('link', { name: '返回列表' }).click();
  await expect(
    page.getByRole('link', { name: '核验观察 45', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toBeFocused();
  const state = new URLSearchParams(page.url().split('?')[1]);
  expect(Object.fromEntries(state)).toMatchObject({
    preset: 'verified',
    facet: '北区',
    unread: '1',
    q: '核验观察',
    offset: '20',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('unknown preset URLs cannot inject conditions into the view', async ({
  page,
}) => {
  await fixture(page);
  const request = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/tables/dispatches/rows',
  );
  await page.goto('/#topic/' + topicId + '?preset=unconfigured&verified=false');
  expect(
    JSON.parse(new URL((await request).url()).searchParams.get('where')!),
  ).toEqual({ kind: 'article', picked: true });
  await expect(
    page
      .getByRole('navigation', { name: '筛选预设' })
      .getByRole('link', { name: '全部', exact: true }),
  ).toHaveAttribute('aria-current', 'true');
});

test('feed pictures use managed assets, preserve gallery order and return keyboard focus', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId);
  const images = page.locator('.reader-images button');
  await expect(images).toHaveCount(3);
  await images.nth(2).click();
  const dialog = page.getByRole('dialog', { name: '查看大图' });
  await expect(dialog).toContainText('3 / 3');
  await expect(dialog.locator('img')).toHaveAttribute(
    'src',
    '/api/assets/' + pictures[2],
  );
  await expect(
    dialog.getByRole('button', { name: '下一张图片' }),
  ).toBeDisabled();
  await page.keyboard.press('ArrowLeft');
  await expect(dialog).toContainText('2 / 3');
  await expect(dialog.getByRole('link', { name: '打开原图' })).toHaveAttribute(
    'href',
    '/api/assets/' + pictures[1],
  );
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(images.nth(2)).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.reader-mobile-time')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('configured record badges appear beside the source and in detail without interpreting markup or duplicating fields', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId);
  const badge = page.locator('.reader-badge');
  await expect(badge).toHaveText('独立核验 <待复查>');
  await expect(badge).toHaveAttribute(
    'aria-label',
    '核验状态: 独立核验 <待复查>',
  );
  await expect(badge.locator('*')).toHaveCount(0);
  await page.getByRole('link', { name: '新的观察记录', exact: true }).click();
  await expect(page.locator('.reader-detail header .reader-badge')).toHaveText(
    '独立核验 <待复查>',
  );
  await expect(page.getByRole('alert')).toContainText('正文仍可阅读');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(
    page.locator('[data-reader-related] .reader-card h2'),
  ).toHaveText('另一份独立记录');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('.reader-detail header .reader-badge')).toHaveCount(
    1,
  );
  await expect(
    page.locator('.reader-field h3').filter({ hasText: '核验状态' }),
  ).toHaveCount(0);
});

test('related reports load on demand, retry in place and keep the configured view scope', async ({
  page,
}) => {
  const related = await fixture(page);
  await page.goto('/#topic/' + topicId);
  await expect(
    page.getByRole('link', { name: '新的观察记录', exact: true }),
  ).toBeVisible();
  expect(related).toHaveLength(0);
  await page.locator('.reader-coverage > summary').click();
  await expect(page.getByRole('alert')).toContainText('报道暂时无法读取');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  const other = page.getByRole('link', { name: '另一份独立记录', exact: true });
  await expect(other).toBeVisible();
  expect(JSON.parse(related.at(-1)!.searchParams.get('where')!)).toEqual({
    kind: 'article',
    group: 'same-event',
  });
  await other.click();
  await expect(page.locator('.reader-detail h2')).toHaveText('另一份独立记录');
  await page.goBack();
  await expect(
    page.getByRole('link', { name: '新的观察记录', exact: true }),
  ).toBeVisible();
});

test('rankings distinguish the top three without losing later entries or search', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId + '?view=rank');
  await expect(page.locator('.reader-ranking-podium .reader-card')).toHaveCount(
    3,
  );
  await expect(page.locator('.reader-ranking .reader-card')).toHaveCount(1);
  await page.getByRole('searchbox').fill('关注事件 4');
  await page.getByRole('searchbox').press('Enter');
  await expect(
    page.getByRole('link', { name: '关注事件 4', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.reader-ranking-podium')).toHaveCount(0);
});

test('issue archives remain available after selecting an issue and reach older pages on mobile', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixture(page);
  await page.goto('/#topic/' + topicId + '?view=issues');
  await expect(page.locator('.reader-issue-current h2').first()).toHaveText(
    '2026-11-15 观察简报',
  );
  await page
    .locator('.reader-archive a')
    .filter({ hasText: '2026-11-10 观察简报' })
    .click();
  await expect(page.locator('.reader-issue-current h2').first()).toHaveText(
    '2026-11-10 观察简报',
  );
  await expect(page.locator('.reader-archive')).toBeVisible();
  await expect(page.locator('.reader-archive a[aria-current]')).toContainText(
    '2026-11-10',
  );
  await page.getByRole('link', { name: '更早刊期', exact: true }).click();
  await expect(page.locator('.reader-issue-current h2').first()).toHaveText(
    '2026-10-26 观察简报',
  );
  await expect(
    page.getByRole('link', { name: '较新刊期', exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator('.reader-issue-current h2').first()).toBeVisible();
  await page.locator('.reader-archive-panel > summary').click();
  await expect(
    page.getByRole('link', { name: '较新刊期', exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('a collected-item view loads lightweight media without fetching original bodies', async ({
  page,
}) => {
  await fixture(page, true);
  const paths: string[] = [];
  await page.route('**/api/items/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    paths.push(path);
    return route.fulfill({
      json: {
        imageAssetIds: pictures,
        avatarAssetId: pictures[0],
        contentHash: 'd'.repeat(64),
      },
    });
  });
  await page.goto('/#topic/' + topicId);
  await expect(page.locator('.reader-images button')).toHaveCount(3);
  expect(paths).toEqual([
    '/api/items/12345678-1234-4234-8234-123456789abc/media',
  ]);
  await expect(page.locator('.reader-avatar img')).toHaveAttribute(
    'src',
    '/api/assets/' + pictures[0],
  );
});

test('issue story links navigate inside their own topic while unsafe app links stay inert', async ({
  page,
}) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId + '?view=issues');
  const body = page.locator('.reader-issue-current .reader-field');
  const story = body.getByRole('link', { name: '事件与报道', exact: true });
  await expect(story).toHaveAttribute(
    'href',
    `#topic/${topicId}?view=rank&item=event-1`,
  );
  await expect(story).not.toHaveAttribute('target', '_blank');
  await expect(
    body.getByRole('link', { name: '原始记录', exact: true }),
  ).toHaveAttribute('target', '_blank');
  for (const name of ['其他专题', '设置操作', '额外操作']) {
    await expect(body).toContainText(name);
    await expect(body.locator('a').filter({ hasText: name })).toHaveCount(0);
  }
  await story.click();
  await expect(page.locator('.reader-detail h2').first()).toHaveText(
    '关注事件 1',
  );
  await page.goBack();
  await expect(page.locator('.reader-issue-current h2').first()).toHaveText(
    '2026-11-15 观察简报',
  );
});
