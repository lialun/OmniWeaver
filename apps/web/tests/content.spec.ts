import { auditAcrossThemes } from './accessibility-check';
import { test, expect, type Page } from '@playwright/test';
const id = '00000000-0000-4000-8000-000000000001';
const asset = 'a'.repeat(64);
const now = '2026-11-09T08:00:00Z';
const source = {
  id,
  name: '研究讨论',
  type: 'custom',
  url: 'https://example.com/chat',
  contentKind: 'message',
  description: '每日交流',
  config: {},
  enabled: false,
  intervalSeconds: 600,
  createdAt: now,
  updatedAt: now,
  nextRunAt: now,
  itemCount: 3,
  recentItemCount: 3,
  lastRun: null,
  running: false,
  consecutiveFailures: 0,
  failingSince: null,
};
const items = [
  {
    id: 'last',
    sourceId: id,
    externalId: '3',
    author: '研究员',
    content: '第三条',
    publishedAt: now,
    firstSeenAt: now,
    lastSeenAt: now,
    message: {
      conversationId: 'group',
      replyTo: { author: '小林', content: '原始提问' },
    },
    attachments: [
      {
        assetId: asset,
        name: '研究资料.pdf',
        contentType: 'application/pdf',
        bytes: 1024,
      },
    ],
  },
  {
    id: 'middle',
    sourceId: id,
    externalId: '2',
    author: '小林',
    content: '第二条',
    contentHtml: `<p>第二条 <strong>重点</strong></p><p>第二段</p><img data-asset-id="${asset}"><script>window.injected=1</script><a data-source="evil" data-item="evil" href="javascript:alert(1)">无效链接</a><img src="https://tracker.example/x"><video autoplay poster="https://tracker.example/poster"><source data-asset-id="${asset}"><track src="https://tracker.example/subtitles"></video><table background="https://tracker.example/background"><tr><td>表格</td></tr></table>`,
    publishedAt: '2026-11-09T07:00:00Z',
    firstSeenAt: now,
    lastSeenAt: now,
  },
  {
    id: 'first',
    sourceId: id,
    externalId: '1',
    author: '小林',
    content: '第一条\n保留换行',
    publishedAt: '2026-11-08T07:00:00Z',
    firstSeenAt: now,
    lastSeenAt: now,
  },
];
async function mock(page: Page, kind = 'message', rows: unknown[] = items) {
  await page.addInitScript(() => {
    localStorage.setItem('api_token', 'fixture-token');
    localStorage.setItem('ui_language', 'zh');
  });
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.startsWith('/api/assets/'))
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAZkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    const json =
      path === '/api/overview'
        ? {
            sources: [{ ...source, contentKind: kind, itemCount: rows.length }],
            serverTime: now,
          }
        : path.endsWith('/items')
          ? rows.slice(
              Number(url.searchParams.get('offset') || 0),
              Number(url.searchParams.get('offset') || 0) +
                Number(url.searchParams.get('limit') || 30),
            )
          : path.endsWith('/runs') || path.endsWith('/repairs')
            ? []
            : path === '/api/auth/sites' || path === '/api/auth/connections'
              ? { items: [] }
              : path === '/api/settings'
                ? { proxy: { configured: false } }
                : path === '/api/settings/llm'
                  ? { llm: { enabled: false } }
                  : { items: [] };
    return route.fulfill({ json });
  });
  await page.goto('/#sources');
}
for (const width of [390, 1440])
  test(`chat shows chronological rich messages and local resources at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await mock(page);
    await expect(page.locator('.message-entry')).toHaveCount(3);
    await expect(page.locator('.message-entry').first()).toContainText(
      '第一条',
    );
    await expect(page.locator('.message-entry').last()).toContainText('第三条');
    await expect(page.locator('.message-day')).toHaveCount(2);
    await expect(page.locator('.message-body strong')).toHaveText('重点');
    await expect(page.locator('.message-reply')).toContainText('原始提问');
    await expect(page.locator('.content-attachment')).toContainText(
      '研究资料.pdf',
    );
    await expect(page.locator('.message-body img')).toHaveCount(1);
    await expect(page.locator('.message-body video source')).toHaveAttribute(
      'src',
      `/api/assets/${asset}`,
    );
    await expect(page.locator('.message-body video')).toHaveAttribute(
      'controls',
      '',
    );
    await expect(
      page.locator(
        '.message-body [poster],.message-body [background],.message-body [autoplay],.message-body track',
      ),
    ).toHaveCount(0);
    await expect(
      page.locator('.message-body [data-source],.message-body [data-item]'),
    ).toHaveCount(0);
    await expect(
      page.locator('.message-body a[href^="javascript"]'),
    ).toHaveCount(0);
    await expect(page.locator('.message-feed')).not.toContainText('无标题内容');
    expect(
      await page.evaluate(
        () => (window as unknown as { injected?: number }).injected,
      ),
    ).toBeUndefined();
    expect(
      await page.evaluate(() => document.body.scrollWidth <= window.innerWidth),
    ).toBe(true);
    if (width === 390) {
      expect(
        (await page.locator('.detail-heading > div').first().boundingBox())!
          .width,
      ).toBeGreaterThan(200);
      await expect(page.locator('#source-management-toggle')).toBeVisible();
    }
    await page.screenshot({
      path: `/tmp/ow-chat-${width}.png`,
      fullPage: true,
    });
    await page.getByRole('link', { name: '查看大图' }).click();
    await expect(page.locator('.asset-lightbox')).toBeVisible();
    await page.locator('.asset-lightbox').press('Escape');
    await expect(page.locator('.asset-lightbox')).toHaveCount(0);
    await page.getByPlaceholder('筛选已加载的内容').fill('第三条');
    await expect(page.locator('.message-entry')).toHaveCount(1);
    await page.getByRole('button', { name: '查看消息详情' }).click();
    await expect(page.locator('#article-content')).toContainText('第三条');
    await expect(page.locator('#article-title')).toHaveCount(0);
  });

test('document list and reader show body without a heading when the original has no title', async ({
  page,
}) => {
  await mock(page, 'document', [
    {
      ...items[2],
      title: '  ',
      translation: {
        title: '额外生成的标题',
        content: '译文第一行\n译文第二行',
        language: 'zh',
      },
    },
    { ...items[1], title: '原始标题' },
  ]);
  const untitled = page.locator('.article-open[data-item="first"]');
  const titled = page.locator('.article-open[data-item="middle"]');
  await expect(untitled.locator('.article-title')).toHaveCount(0);
  await expect(untitled.locator('.article-preview')).toHaveText(
    '译文第一行 译文第二行',
  );
  await expect(titled.locator('.article-title')).toHaveText('原始标题');

  await untitled.click();
  const reader = page.getByRole('dialog', { name: '采集内容' });
  await expect(reader.locator('#article-title')).toHaveCount(0);
  await expect(reader.locator('.content-plain')).toHaveText(
    '译文第一行 译文第二行',
  );
  await reader.locator('#switch-article-language').click();
  await expect(reader.locator('#article-title')).toHaveCount(0);
  await expect(reader.locator('.content-plain')).toHaveText('第一条 保留换行');
  await reader.press('Escape');
  await expect(untitled).toBeFocused();

  await titled.click();
  await expect(page.getByRole('dialog', { name: '原始标题' })).toBeVisible();
});

test('record and mixed item forms use the same contract without provider detection', async ({
  page,
}) => {
  await mock(page, 'record', [
    {
      ...items[0],
      title: '报价',
      extra: { price: 42, market: 'A' },
      message: undefined,
    },
    { ...items[1], contentKind: 'message' },
  ]);
  await expect(page.locator('.record-card')).toHaveCount(1);
  await expect(page.locator('.record-fields')).toContainText('price');
  await expect(page.locator('.record-fields')).toContainText('42');
  await expect(page.locator('.message-entry')).toHaveCount(1);
});

test('chat opens at the latest message and loading earlier preserves the reading anchor', async ({
  page,
}) => {
  const rows = Array.from({ length: 60 }, (_, index) => ({
    ...items[0],
    id: `row-${60 - index}`,
    externalId: String(60 - index),
    publishedAt: new Date(Date.parse(now) - index * 60_000).toISOString(),
    content: `消息 ${60 - index}`,
    attachments: undefined,
    message: undefined,
  }));
  await mock(page, 'message', rows);
  const feed = page.locator('.message-feed');
  await expect(page.locator('.message-entry')).toHaveCount(30);
  expect(
    await feed.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
    ),
  ).toBeLessThan(5);
  await feed.evaluate((el) => {
    el.scrollTop = 0;
  });
  const anchor = page.locator('[data-message-id="31"]');
  const before = await anchor.evaluate(
    (el) =>
      el.getBoundingClientRect().top -
      el.closest('.message-feed')!.getBoundingClientRect().top,
  );
  await page.getByRole('button', { name: '加载更早的消息' }).click();
  await expect(page.locator('.message-entry')).toHaveCount(60);
  const after = await anchor.evaluate(
    (el) =>
      el.getBoundingClientRect().top -
      el.closest('.message-feed')!.getBoundingClientRect().top,
  );
  expect(Math.abs(after - before)).toBeLessThan(3);
  const original = await anchor.elementHandle();
  await page.locator('#source-management-toggle').click();
  await page.locator('#source-config').click();
  await page
    .locator('#source-config-dialog')
    .getByRole('button', { name: '取消', exact: true })
    .click();
  expect(await original!.evaluate((el) => el.isConnected)).toBe(true);
});

for (const width of [390, 1440]) {
  test(`document cards keep short descriptions, identifying names and complete reading at ${width}px`, async ({
    page,
  }, info) => {
    const summary =
      '摘要开头。' + '可核对的摘要材料。'.repeat(80) + '摘要末尾标记';
    const original =
      '原文开头。' + '原文完整材料。'.repeat(100) + '原文末尾标记';
    const translated =
      '译文开头。' + '译文完整材料。'.repeat(100) + '译文末尾标记';
    await page.setViewportSize({ width, height: 900 });
    await mock(page, 'document', [
      {
        ...items[0],
        id: 'summary',
        title: '摘要条目',
        summary,
        content: undefined,
        message: undefined,
        attachments: undefined,
      },
      {
        ...items[1],
        id: 'translated',
        title: '原文标题',
        content: original,
        contentHtml: undefined,
        translation: { title: '译文标题', content: translated, language: 'zh' },
      },
      {
        ...items[2],
        id: 'duplicate',
        title: '重复标题',
        summary: ' 重复标题 ',
        content: '有用的补充正文。',
      },
    ]);
    const row = page.locator('.article-open[data-item="translated"]');
    const excerpt = row.locator('..').locator('.article-preview');
    await expect(row).toHaveAccessibleName(/^译文标题.*小林.*AI 译文.*采集于/);
    await expect(row).not.toHaveAccessibleName(/译文开头|译文末尾标记/);
    await expect(row).toHaveAccessibleDescription(/^译文开头。.*…$/);
    await expect(excerpt).not.toContainText('译文末尾标记');
    expect([...(await excerpt.innerText())].length).toBeLessThan(200);
    const summaryRow = page.locator('.article-open[data-item="summary"]');
    await expect(summaryRow).toHaveAccessibleName(
      /^摘要条目.*研究员.*文章摘要/,
    );
    await expect(summaryRow).toHaveAccessibleDescription(/^摘要开头。.*…$/);
    await expect(
      page
        .locator('.article-open[data-item="duplicate"]')
        .locator('..')
        .locator('.article-preview'),
    ).toHaveText('有用的补充正文。');
    await excerpt.scrollIntoViewIfNeeded();
    const previewBox = (await excerpt.boundingBox())!;
    await page.mouse.click(
      previewBox.x + previewBox.width / 2,
      previewBox.y + previewBox.height / 2,
    );
    await expect(page.locator('#article-content .content-plain')).toHaveText(
      translated,
    );
    await page.locator('#switch-article-language').click();
    await expect(page.locator('#article-content .content-plain')).toHaveText(
      original,
    );
    await page.locator('#article-dialog').press('Escape');
    await expect(row).toBeFocused();
    await row.press('Tab');
    const actions = page.locator('[data-item-actions="translated"]');
    await expect(actions).toBeFocused();
    await page.evaluate(() =>
      document
        .querySelector('#article-dialog')!
        .dispatchEvent(new Event('close')),
    );
    await expect(actions).toBeFocused();
    await actions.press('Enter');
    await expect(page.locator('#item-actions-popover')).toBeVisible();
    await expect(page.locator('#article-dialog')).not.toBeVisible();
    await actions.press('Escape');
    await expect(page.locator('#item-actions-popover')).not.toBeVisible();
    await summaryRow.click();
    await expect(
      page.locator('#article-content .article-summary p'),
    ).toHaveText(summary);
    await page.locator('#article-dialog').press('Escape');
    await page.getByPlaceholder('筛选已加载的内容').fill('译文末尾标记');
    await expect(page.locator('.article-row')).toHaveCount(1);
    await expect(row).toBeVisible();
    await page.getByPlaceholder('筛选已加载的内容').fill('');
    const label = await row.getAttribute('aria-labelledby');
    const before = await row.elementHandle();
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/sources/' + id + '/items',
    );
    await page.locator('#refresh').click();
    await (await response).finished();
    await expect(row).toHaveAttribute('aria-labelledby', label!);
    expect(
      await row.evaluate((node, previous) => node === previous, before!),
    ).toBe(true);
    await row.focus();
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: info.outputPath(`compact-${width}.png`),
      fullPage: true,
    });
    if (width === 1440)
      await auditAcrossThemes(page, info, 'content-compact-document');
  });
}

test('untitled previews and their action names keep complete emoji and combining characters', async ({
  page,
}) => {
  const start = '文'.repeat(159) + '👩🏽‍💻';
  const body = start + 'e\u0301'.repeat(40) + '原文最后一段';
  await mock(page, 'document', [
    {
      ...items[2],
      title: undefined,
      content: body,
      translation: {
        title: '不能额外生成的标题',
        content: body,
        language: 'zh',
      },
    },
  ]);
  const row = page.locator('.article-open');
  await expect(row.locator('.article-title')).toHaveCount(0);
  const preview = await row.locator('.article-preview').innerText();
  expect(preview).toContain(start);
  expect(preview).toMatch(/e\u0301…$/u);
  expect(preview).not.toContain('原文最后一段');
  await expect(row).not.toHaveAccessibleName(/不能额外生成的标题|原文最后一段/);
  const actions = page.locator('[data-item-actions="first"]');
  const actionName = await actions.getAttribute('aria-label');
  expect(actionName).toContain(start + '…');
  await row.click();
  await expect(page.locator('#article-title')).toHaveCount(0);
  await expect(page.locator('#article-content .content-plain')).toHaveText(
    body,
  );
});

test('mixed-feed document previews are bounded while messages and records retain their complete bodies', async ({
  page,
}) => {
  const long = '材料开头。' + '独立的材料段落。'.repeat(100) + '材料尾部';
  await mock(page, 'message', [
    {
      ...items[0],
      id: 'doc',
      contentKind: 'document',
      title: '阅读入口',
      content: long,
      attachments: undefined,
      message: undefined,
    },
    {
      ...items[1],
      id: 'message',
      contentKind: 'message',
      content: long,
      contentHtml: undefined,
    },
    {
      ...items[2],
      id: 'record',
      contentKind: 'record',
      title: '原始记录',
      content: long,
      extra: { count: 0 },
    },
  ]);
  const document = page.locator('.document-card');
  await expect(
    document.getByRole('button', { name: '阅读入口', exact: true }),
  ).toBeVisible();
  await expect(document.locator('p')).toHaveText(/^材料开头。.*…$/);
  await expect(document).not.toContainText('材料尾部');
  await expect(page.locator('.message-body .content-plain')).toHaveText(long);
  await expect(page.locator('.record-card .content-plain')).toHaveText(long);
  await document.getByRole('button', { name: '阅读入口', exact: true }).click();
  await expect(page.locator('#article-content .content-plain')).toHaveText(
    long,
  );
});
