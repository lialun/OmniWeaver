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
async function mock(
  page: Page,
  kind = 'message',
  rows: unknown[] = items,
  language = 'zh',
) {
  await page.addInitScript((lang) => {
    localStorage.setItem('api_token', 'fixture-token');
    localStorage.setItem('ui_language', lang);
  }, language);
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
      path === '/api/sources/' + id
        ? {
            ...source,
            contentKind: kind,
            code: 'export default async function () { return { items: [] }; }',
            dependencies: {},
          }
        : (path === '/api/overview' || path === '/api/sources/catalog')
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
    browserName,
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
    await expect(row).toHaveAccessibleName(/^译文标题.*小林.*AI 译文.*发布于/);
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
    await row.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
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
    await expect(page.locator('#article-content .content-plain')).toHaveText(
      summary,
    );
    await expect(page.locator('#article-content .article-summary')).toHaveCount(
      0,
    );
    await expect(page.locator('#article-content .summary-label')).toBeVisible();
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

const fullSummary =
  '独立核对的完整摘要。' +
  '保留这些文字与组成字符👩🏽‍💻，不因去重截断内容。'.repeat(20);
const summaryCases = [
  {
    id: 'summary-only',
    title: '仅保存摘要的记录',
    summary: fullSummary,
    content: undefined,
    contentHtml: undefined,
    showLead: false,
    summaryOnly: true,
    attachment: true,
  },
  {
    id: 'same-plain-body',
    title: '原文与摘要相同',
    summary: fullSummary,
    content: fullSummary,
    contentHtml: undefined,
    showLead: false,
    summaryOnly: false,
    attachment: true,
  },
  {
    id: 'same-rich-body',
    title: '保留格式与图片',
    summary: fullSummary,
    content: undefined,
    contentHtml:
      '<p>' +
      fullSummary +
      '</p><img data-asset-id="' +
      asset +
      '" alt="完整证据图">',
    showLead: false,
    summaryOnly: false,
    attachment: false,
  },
  {
    id: 'independent-summary',
    title: '短摘要与完整原文',
    summary: '这是一段独立的短摘要。',
    content: fullSummary,
    contentHtml: undefined,
    showLead: true,
    summaryOnly: false,
    attachment: false,
  },
  {
    id: 'title-only-summary',
    title: '标题已经表达的唯一摘要',
    summary: '标题已经表达的唯一摘要',
    content: undefined,
    contentHtml: undefined,
    showLead: false,
    summaryOnly: true,
    attachment: false,
  },
  {
    id: 'meaningful-symbols',
    title: 'C++',
    summary: 'C#',
    content: fullSummary,
    contentHtml: undefined,
    showLead: true,
    summaryOnly: false,
    attachment: false,
  },
];
for (const width of [390, 1440])
  for (const scenario of summaryCases) {
    test(`source detail ${scenario.id} retains one complete reading copy at${width}`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await mock(page, 'document', [
        {
          ...items[0],
          id: 'summary-case',
          message: undefined,
          title: scenario.title,
          summary: scenario.summary,
          content: scenario.content,
          contentHtml: scenario.contentHtml,
          attachments: scenario.attachment
            ? [{ assetId: asset, name: '证据.png', contentType: 'image/png' }]
            : undefined,
        },
      ]);
      await page.locator('.article-open').click();
      const dialog = page.locator('#article-dialog');
      await expect(dialog.locator('.article-summary')).toHaveCount(
        scenario.showLead ? 1 : 0,
      );
      await expect(dialog.locator('.summary-label')).toHaveCount(
        scenario.summaryOnly ? 1 : 0,
      );
      await expect(dialog.locator('#article-title')).toHaveText(scenario.title);
      const titleOnly = scenario.id === 'title-only-summary';
      await expect(dialog.locator('.article-html')).toHaveCount(
        titleOnly ? 0 : 1,
      );
      if (!titleOnly)
        await expect(dialog.locator('.article-html')).toContainText(
          scenario.content ?? fullSummary,
        );
      await expect(dialog.locator('.content-attachments a')).toHaveCount(
        scenario.attachment ? 1 : 0,
      );
      await expect(dialog.locator('.article-html img')).toHaveCount(
        scenario.id === 'same-rich-body' ? 1 : 0,
      );
      if (width === 390)
        await auditAcrossThemes(page, info, 'source-summary-' + scenario.id);
      await page.screenshot({
        path: info.outputPath(`source-summary-${scenario.id}-${width}.png`),
      });
    });
  }

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    for (const width of [320, 1440])
      test(`${language} ${theme} source provenance stays on demand with complete long IDs at${width}`, async ({
        page,
      }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 640 });
        const externalId = 'entry-' + 'complete_unbroken_identity_'.repeat(24);
        await mock(
          page,
          'document',
          [
            {
              ...items[0],
              title: 'A complete saved article',
              content: 'Complete saved reading body.',
              externalId,
              message: undefined,
              attachments: undefined,
              url: 'https://example.com/article',
            },
          ],
          language,
        );
        const reading = page.locator('.article-open');
        await reading.click();
        const dialog = page.locator('#article-dialog');
        await expect(dialog.locator('.article-html')).toContainText(
          'Complete saved reading body.',
        );
        const record = dialog.locator('.record-info');
        expect(await record.evaluate((el) => el.tagName)).toBe('DETAILS');
        await expect(record).not.toHaveAttribute('open');
        await expect(record.locator('dd').last()).toBeHidden();
        await expect(dialog.locator('.original-link')).toHaveAttribute(
          'href',
          'https://example.com/article',
        );
        const summary = record.locator('summary');
        await expect(summary).toHaveText(
          language === 'zh'
            ? '采集信息与完整记录'
            : 'Collection info & full record',
        );
        await summary.focus();
        await summary.press('Enter');
        await expect(record).toHaveAttribute('open');
        await expect(record.locator('dd').last()).toHaveText(externalId);
        const raw = JSON.parse(await record.locator('pre').innerText());
        expect(raw.externalId).toBe(externalId);
        expect(raw.content).toBe('Complete saved reading body.');
        const layout = await record.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return {
            width: el.clientWidth,
            scroll: el.scrollWidth,
            left: r.left,
            right: r.right,
            viewport: innerWidth,
          };
        });
        expect(layout.scroll).toBeLessThanOrEqual(layout.width + 1);
        expect(layout.left).toBeGreaterThanOrEqual(0);
        expect(layout.right).toBeLessThanOrEqual(layout.viewport);
        if (width === 320) {
          const valueWidth = await record
            .locator('dd')
            .last()
            .evaluate((el) => el.getBoundingClientRect().width);
          expect(valueWidth).toBeGreaterThanOrEqual(layout.width * 0.9);
        }
        await page.screenshot({
          path: info.outputPath('source-provenance-expanded.png'),
        });
        if (language === 'zh' && theme === 'light')
          await auditAcrossThemes(page, info, 'source-provenance-expanded');
        await summary.focus();
        await summary.press('Enter');
        await expect(record.locator('dd').last()).toBeHidden();
        await dialog.press('Escape');
        await expect(reading).toBeFocused();
      });

for (const language of ['zh', 'en'])
  for (const width of [320, 390, 900, 901, 960, 961, 1440, 3840])
    test(`${language} source reading shows one meaningful date and keeps collection provenance in detail at${width}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await mock(
        page,
        'document',
        [
          {
            ...items[0],
            id: 'published',
            title: '有发布时间的资讯',
            content: '正文材料',
            author: undefined,
            attachments: undefined,
            message: undefined,
            firstSeenAt: '2026-11-09T09:00:00Z',
          },
          {
            ...items[1],
            id: 'unpublished',
            title: '未标注发布时间的资讯',
            author: undefined,
            publishedAt: null,
            contentHtml: undefined,
          },
          {
            ...items[2],
            id: 'day',
            title: '只有日期的资料',
            author: undefined,
            publishedAt: '2026-10-04T00:00:00Z',
            extra: { datePrecision: 'day', publisher: source.name },
          },
        ],
        language,
      );
      const published = page
        .locator('.article-entry')
        .filter({ has: page.locator('[data-item="published"]') });
      const unpublished = page
        .locator('.article-entry')
        .filter({ has: page.locator('[data-item="unpublished"]') });
      const day = page
        .locator('.article-entry')
        .filter({ has: page.locator('[data-item="day"]') });
      const collected = language === 'zh' ? '采集于' : 'Collected';
      await expect(published.locator('.article-time')).toBeVisible();
      await expect(published.locator('.article-time')).not.toContainText(
        collected,
      );
      await expect(published.locator('.article-meta')).toHaveCount(0);
      await expect(published.locator('.article-open')).toHaveAccessibleName(
        language === 'zh'
          ? /^有发布时间的资讯.*发布于/
          : /^有发布时间的资讯.*Published/,
      );
      await expect(published.locator('time')).toHaveAttribute('datetime', now);
      await expect(unpublished.locator('.article-time')).toContainText(
        collected,
      );
      await expect(unpublished.locator('time')).toHaveAttribute(
        'datetime',
        now,
      );
      await expect(unpublished.locator('.article-time')).not.toContainText('—');
      await expect(day.locator('.article-time')).toHaveText(
        /^\s*(发布于|Published)\s*2026-10-04\s*$/,
      );
      await expect(day.locator('time')).toHaveAttribute(
        'datetime',
        '2026-10-04',
      );
      await expect(day.locator('.article-meta')).toHaveText(source.name);
      await published.locator('.article-open').click();
      const record = page.locator('#article-dialog .record-info');
      await expect(record).toBeVisible();
      await expect(record).not.toHaveAttribute('open');
      await record.locator('summary').click();
      await expect(record.locator('dt').first()).toHaveText(
        language === 'zh' ? '首次采集' : 'First collected',
      );
      await expect(record.locator('dd').first()).not.toHaveText('—');
    });

for (const width of [390, 1440])
  test(`article actions follow a visible trigger through delayed scroll events and reflow at${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 650 });
    await mock(
      page,
      'document',
      items.map((item, index) => ({
        ...item,
        title: `阅读材料 ${index}`,
        content: '完整材料。'.repeat(80),
        contentHtml: undefined,
        message: undefined,
        attachments: undefined,
      })),
    );
    const trigger = page.locator('[data-item-actions="middle"]');
    await trigger.scrollIntoViewIfNeeded();
    await trigger.focus();
    await trigger.press('Enter');
    const menu = page.locator('#item-actions-popover');
    await expect(menu).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await expect(menu).toBeVisible();
    await expect(menu.locator('#item-action-delete')).toBeFocused();
    await page.evaluate(() =>
      window.scrollBy({ top: 32, behavior: 'instant' }),
    );
    await expect(menu).toBeVisible();
    await expect
      .poll(async () => {
        const anchor = await trigger.boundingBox(),
          box = await menu.boundingBox();
        return Boolean(
          anchor &&
          box &&
          box.x >= 0 &&
          box.x + box.width <= width &&
          box.y >= 0 &&
          box.y + box.height <= 650 &&
          (Math.abs(box.y - anchor.y - anchor.height - 4) < 2 ||
            Math.abs(box.y + box.height + 4 - anchor.y) < 2),
        );
      })
      .toBe(true);
    await page.setViewportSize({
      width: width === 390 ? 650 : 1280,
      height: 650,
    });
    await expect(menu).toBeVisible();
    await menu.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });
