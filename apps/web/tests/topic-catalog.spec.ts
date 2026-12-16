import { expect, test } from '@playwright/test';

test('catalog keeps source and filters scoped while opening source notes and media details', async ({
  page,
}) => {
  const topicId = 'a570f491-820d-4102-8a11-38f24b91251c';
  const itemId = '42f15d16-79ec-43d7-91d4-68e3977ad6db';
  const assetId = 'a'.repeat(64);
  const imageId = 'b'.repeat(64);
  const taskId = '4185d2c1-404f-4b9c-ac52-9a044caca62f';
  const runId = 'cb95d5dc-e8eb-4b31-a2ed-a84b88f310e4';
  const remoteRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'tracker.invalid')
      remoteRequests.push(request.url());
  });
  const fields = [
    { key: 'title', label: '名称' },
    { key: 'status', label: '状态', format: 'badge' },
    { key: 'sourceUrl', label: '来源网址', format: 'link' },
    { key: 'file', label: '文件名' },
    { key: 'body', label: '全文', format: 'prose' },
    { key: 'summary', label: '纪要', format: 'markdown' },
    { key: 'empty', label: '未提供的正文', format: 'prose' },
  ];
  const active = {
    key: 'row-a',
    value: {
      section: 'a',
      title: '观察记录',
      status: '待处理',
      history: true,
      sourceUrl: 'https://example.org/record',
      file: 'clip.mp4',
      body: '第一段\n第二段',
      summary: `**采访纪要**\n\n![研究结果图](/api/assets/${imageId})\n\n![远程示意](https://tracker.invalid/markdown-pixel)\n<img data-asset-id="${imageId}" src="https://tracker.invalid/raw-pixel" alt="受控原始图" width="1800" onerror="alert(1)"><button data-run-action>伪造动作</button><a data-run-action href="https://example.org/reference">正文参考</a>`,
      itemId,
    },
  };
  const next = {
    key: 'row-b',
    value: {
      section: 'a',
      title: '新入库记录',
      status: '待处理',
      history: false,
    },
  };
  const other = {
    key: 'row-c',
    value: {
      section: 'b',
      title: '第二来源记录',
      status: '已完成',
      history: true,
    },
  };
  const views = [
    ['a', '本地档案'],
    ['b', '项目档案'],
  ].map(([id, title]) => ({
    id,
    title,
    tableId: 'records',
    itemField: 'itemId',
    where: { section: id },
    fields,
    reader: {
      summary: 'summary',
      original: 'sourceUrl',
      catalog: {
        columns: ['title', 'status'],
        info: { tableId: 'notes', key: id },
        filters: [
          {
            field: 'history',
            label: '记录范围',
            options: [{ label: '历史导入', value: true }],
          },
        ],
        action: {
          taskId,
          label: '重新处理',
          inputField: 'recordId',
          input: { retry: true },
          where: { status: '待处理' },
        },
        exportName: '档案',
      },
    },
  }));
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if (url.pathname === '/api/tasks') return json({ items: [] });
    if (url.pathname === '/api/topics')
      return json({
        items: [{ id: topicId, name: '多来源档案', taskIds: [], viewCount: 2 }],
      });
    if (url.pathname === '/api/topics/' + topicId)
      return json({
        topic: { id: topicId, name: '多来源档案', taskIds: [], views },
      });
    if (url.pathname === '/api/items/' + itemId)
      return json({
        attachments: [
          { assetId, contentType: 'video/mp4' },
          { assetId: imageId, contentType: 'image/webp' },
        ],
      });
    if (url.pathname === '/api/assets/' + assetId)
      return route.fulfill({ status: 200, contentType: 'video/mp4', body: '' });
    if (url.pathname === '/api/assets/' + imageId)
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHUkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    if (url.pathname === '/api/tasks/' + taskId)
      return json({ task: { revision: 2 } });
    if (url.pathname === '/api/tasks/' + taskId + '/run') {
      expect(route.request().postDataJSON()).toMatchObject({
        revision: 2,
        input: { recordId: itemId, retry: true },
      });
      active.value.status = '已完成';
      return json({ runId });
    }
    if (url.pathname === '/api/task-runs/' + runId)
      return json({ run: { status: 'succeeded' } });
    if (url.pathname.includes('/notes/')) {
      expect(url.searchParams.get('key')).toBe('a');
      return json({
        items: [
          {
            key: 'a',
            value: {
              info: [
                { label: '采集说明', value: '原始记录' },
                { label: '处理提示', value: '第一条\n第二条' },
              ],
            },
          },
        ],
        nextOffset: null,
      });
    }
    const where = JSON.parse(url.searchParams.get('where') ?? '{}') as Record<
      string,
      unknown
    >;
    const key = url.searchParams.get('key');
    const matches = [active, next, other].filter(
      (row) =>
        (!key || row.key === key) &&
        Object.entries(where).every(
          ([key, value]) =>
            (row.value as Record<string, unknown>)[key] === value,
        ),
    );
    return json({
      items: matches.slice(0, Number(url.searchParams.get('limit'))),
      nextOffset: null,
      total: matches.length,
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?reader=' + topicId);
  await expect(page.getByRole('button', { name: '新入库记录' })).toBeVisible();
  await page.locator('.tc-filter-menu > summary').click();
  await page.getByLabel('记录范围').selectOption({ label: '历史导入' });
  await expect(page.getByRole('button', { name: '新入库记录' })).toHaveCount(0);
  await page.getByRole('button', { name: '观察记录' }).click();
  const detail = page.locator('.tc-record-page');
  await expect(
    detail.getByRole('link', { name: '打开原页面' }),
  ).toHaveAttribute('href', 'https://example.org/record');
  await expect(detail.locator('video')).toHaveAttribute(
    'src',
    '/api/assets/' + assetId,
  );
  await expect(detail.getByText('采访纪要')).toBeVisible();
  const inlineImages = detail.locator('.tc-prose img');
  await expect(inlineImages).toHaveCount(2);
  await expect(inlineImages.first()).toHaveAttribute(
    'src',
    '/api/assets/' + imageId,
  );
  await expect(inlineImages.last()).toHaveAttribute(
    'src',
    '/api/assets/' + imageId,
  );
  await expect(inlineImages.last()).not.toHaveAttribute('onerror');
  await expect(
    detail.locator('.tc-prose [data-run-action], .tc-prose button'),
  ).toHaveCount(0);
  expect(remoteRequests).toEqual([]);
  await expect(detail.getByText('未提供的正文', { exact: true })).toHaveCount(
    0,
  );
  await detail.getByText('查看图片 (1)', { exact: true }).click();
  await expect(detail.getByRole('img', { name: '作品图片' })).toHaveAttribute(
    'src',
    '/api/assets/' + imageId,
  );
  await detail.getByRole('tab', { name: '全文', exact: true }).click();
  await expect(detail.getByText('第二段', { exact: false })).toBeVisible();
  await detail.getByRole('button', { name: '重新处理' }).click();
  await expect(detail.getByText('已完成。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '← 返回列表', exact: true }).click();

  await page.locator('.tc-more-actions > summary').click();
  await page.getByRole('button', { name: '来源说明' }).click();
  const notes = page.getByRole('dialog');
  await expect(notes.getByText('原始记录')).toBeVisible();
  await notes.getByText('处理提示', { exact: true }).click();
  await expect(notes.getByText('第二条', { exact: false })).toBeVisible();
  await notes.getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: '项目档案' }).click();
  await expect(
    page.getByRole('button', { name: '第二来源记录' }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});

test('media catalogs keep images, video, expanded reading and continuous loading in one scoped surface', async ({
  page,
}) => {
  const topicId = 'a570f491-820d-4102-8a11-38f24b91251c';
  const imageItem = '42f15d16-79ec-43d7-91d4-68e3977ad6db';
  const videoItem = '52f15d16-79ec-43d7-91d4-68e3977ad6db';
  const image = 'a'.repeat(64),
    image2 = 'b'.repeat(64),
    video = 'c'.repeat(64);
  const fields = [
    { key: 'title', label: '标题' },
    { key: 'summary', label: '核心结论', format: 'markdown' },
    { key: 'original', label: '原文', format: 'prose' },
    { key: 'seconds', label: '时长', format: 'number' },
  ];
  const data = Array.from({ length: 21 }, (_, i) => ({
    key: 'record-' + i,
    value: {
      section: 'a',
      title: i === 0 ? '同一项目连续增长。具体的原文内容' : '研究影像 ' + i,
      summary:
        i === 0
          ? ''
          : '核心结论：有一条关键发现。\n\n' + '完整研究依据。'.repeat(80),
      original:
        i === 0
          ? '同一项目连续增长。具体的原文内容'
          : '逐句原文，不应在弹层打开后丢失。',
      seconds: i === 0 ? 0 : 71,
      itemId: i === 0 ? imageItem : videoItem,
    },
  }));
  let appendCount = 0;
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if (url.pathname === '/api/tasks') return json({ items: [] });
    if (url.pathname === '/api/topics')
      return json({
        items: [{ id: topicId, name: '媒体档案', taskIds: [], viewCount: 1 }],
      });
    if (url.pathname === '/api/topics/' + topicId)
      return json({
        topic: {
          id: topicId,
          name: '媒体档案',
          taskIds: [],
          views: [
            {
              id: 'archive',
              title: '观察档案',
              tableId: 'records',
              itemField: 'itemId',
              where: { section: 'a' },
              fields,
              reader: {
                summary: 'summary',
                note: 'original',
                catalog: {
                  layout: 'media',
                  durationField: 'seconds',
                  columns: ['title', 'seconds'],
                },
              },
            },
          ],
        },
      });
    if (url.pathname.startsWith('/api/items/'))
      return json({
        attachments: url.pathname.endsWith(imageItem)
          ? [
              { assetId: image, contentType: 'image/png' },
              { assetId: image2, contentType: 'image/png' },
              {
                assetId: 'https://tracker.invalid/remote',
                contentType: 'image/png',
              },
            ]
          : [{ assetId: video, contentType: 'video/mp4' }],
      });
    if (url.pathname.startsWith('/api/assets/'))
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHUkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    if (url.pathname === '/api/storage/status') return json({ volume: null });
    if (url.pathname === '/api/applications') return json({
      revision: 1,
      items: ['topics','collection'].map(id=>({id,title:id,views:id==='collection'?['source.list']:['topic.directory'],state:'enabled',requires:[]})),
    });
    expect(JSON.parse(url.searchParams.get('where')!)).toEqual({
      section: 'a',
    });
    const key = url.searchParams.get('key');
    const offset = Number(url.searchParams.get('offset'));
    if (offset) appendCount++;
    return json({
      items: key
        ? data.filter((row) => row.key === key)
        : data.slice(offset, offset + 20),
      nextOffset: !key && !offset ? 20 : null,
      total: 21,
    });
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/?reader=' + topicId);
  const grid = page.locator('.tc-media-grid');
  const first = grid.locator('.tc-media-card').first();
  await expect(first.locator('img')).toHaveCount(2);
  await expect(first.locator('.tc-insight')).toHaveCount(0);
  await expect(first).not.toContainText('时长');
  await expect(first).not.toContainText('0:00');
  await expect(
    grid.locator('.tc-media-card').nth(1).locator('.tc-media-kind'),
  ).toContainText('1:11');
  const excerpt = grid.locator('.tc-media-card').nth(1).locator('.tc-insight');
  await expect(excerpt).toHaveText('有一条关键发现。');
  await excerpt.scrollIntoViewIfNeeded();
  const excerptBounds = (await excerpt.boundingBox())!;
  await page.mouse.move(excerptBounds.x + 5, excerptBounds.y + 5);
  await expect(excerpt).toHaveText('有一条关键发现。');
  await first.getByRole('button', { name: '下一张图片' }).click();
  await expect(first.locator('[data-image-position]')).toHaveText('2');
  await first
    .getByRole('button', { name: /^展开阅读 / })
    .scrollIntoViewIfNeeded();
  const listY = await page.evaluate(() => window.scrollY);
  await first.getByRole('button', { name: /^展开阅读 / }).click();
  const overlay = page.getByRole('dialog');
  await expect(overlay).toBeVisible();
  await expect(grid).toHaveCount(1);
  await expect(overlay.getByRole('heading', { level: 1 })).toHaveText(
    data[0].value.title,
  );
  expect((await overlay.innerText()).split('具体的原文内容').length - 1).toBe(
    1,
  );
  await expect(overlay.locator('.tc-empty-text')).toHaveCount(0);
  await expect(overlay.locator('[data-media] img')).toHaveCount(2);
  await overlay
    .getByRole('button', { name: '放大图片 1', exact: true })
    .click();
  await expect(page.locator('.asset-lightbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(overlay).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(overlay).not.toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(listY);
  await grid
    .locator('.tc-media-card')
    .nth(1)
    .getByRole('button', { name: /^展开阅读 / })
    .click();
  const player = overlay.locator('video');
  await expect(player).toBeVisible();
  const playerBefore = await player.boundingBox();
  await expect(overlay.locator('.tc-reading-section').first()).toContainText(
    '完整研究依据。',
  );
  await overlay.getByRole('button', { name: '原文', exact: true }).click();
  await expect(
    overlay.getByRole('heading', { name: '原文', exact: true }),
  ).toBeFocused();
  expect(await player.boundingBox()).toEqual(playerBefore);
  for (let i = 2; i <= 20; i++) {
    await overlay.getByRole('button', { name: '下一篇', exact: true }).click();
    await expect(overlay.getByRole('heading', { level: 1 })).toHaveText(
      '研究影像 ' + i,
    );
  }
  await expect(
    overlay.getByRole('button', { name: '下一篇', exact: true }),
  ).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.locator('.tc-load-more').scrollIntoViewIfNeeded();
  await expect(grid.locator('.tc-media-card')).toHaveCount(21);
  expect(appendCount).toBe(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBe(390);
  await page.getByRole('button', { name: '表格', exact: true }).click();
  await expect(page.locator('.tc-table-scroll')).toBeVisible();
  await page.getByRole('button', { name: '卡片', exact: true }).click();
  await expect(
    grid.locator('.tc-media-card').first().locator('img'),
  ).toHaveCount(2);
});
