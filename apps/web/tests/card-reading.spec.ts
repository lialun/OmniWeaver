import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';

const topicId = '13572468-1357-4357-8357-135724681357';
const cluster = '👩🏽‍💻';
const longTitle = '题'.repeat(71) + cluster + '完整标题结尾';
const fullSummary = '摘'.repeat(299) + cluster + '完整摘要结尾';
const insight = '证'.repeat(111) + cluster + '更多已核对的内容';
const fullNote = '说明'.repeat(140) + cluster + '完整补充说明结尾';
const rows = [
  {
    key: 'long',
    value: {
      title: longTitle,
      summary: fullSummary,
      note: fullNote,
      publisher: '观察站',
      date: '2026-12-03T00:00:00Z',
    },
  },
  {
    key: 'duplicate',
    value: {
      title: '同一条观察',
      summary: '同一条观察',
      note: '同一条观察',
      publisher: '独立档案',
    },
  },
  {
    key: 'insight',
    value: {
      title: '独立研究记录',
      summary: insight,
      note: insight,
      publisher: '实验室',
    },
  },
];
rows.push({
  key: 'symbols',
  value: { title: 'C++', summary: 'C#', note: '', publisher: '技术观察' },
});
const imageId = 'a'.repeat(64);
const imageItem = '24681357-2468-4468-8468-246813572468';
const fields = [
  { key: 'title', label: '标题' },
  { key: 'summary', label: '摘要', format: 'prose' },
  { key: 'note', label: '补充说明', format: 'prose' },
];
async function fixture(page: Page, language = 'zh', images = false) {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    let data: unknown = { items: [] };
    const topic = {
      id: topicId,
      name: '内容预览与完整阅读',
      taskIds: [],
      revision: 1,
      views: [
        {
          id: 'feed',
          title: '研究动态',
          tableId: 'records',
          layout: 'list',
          where: {},
          fields,
          reader: {
            mode: 'feed',
            summary: 'summary',
            note: 'note',
            byline: 'publisher',
            date: 'date',
          },
        },
        {
          id: 'media',
          itemField: 'itemId',
          title: '影像档案',
          tableId: 'records',
          layout: 'list',
          where: {},
          fields,
          reader: {
            summary: 'summary',
            note: 'note',
            byline: 'publisher',
            date: 'date',
            catalog: { layout: 'media', columns: ['title'] },
          },
        },
        {
          id: 'fallback',
          title: '原始记录',
          tableId: 'records',
          layout: 'list',
          where: {},
          fields: fields.slice(0, 2),
          reader: { mode: 'feed' },
        },
      ],
    };
    if (url.pathname === '/api/settings') data = { language };
    if (url.pathname === '/api/overview')
      data = { sources: [], serverTime: '2026-12-03T00:00:00Z' };
    if (url.pathname === '/api/topics')
      data = { items: [{ ...topic, viewCount: 3 }] };
    if (url.pathname === '/api/topics/' + topicId) data = { topic };
    if (url.pathname === '/api/tables/records/rows') {
      const key = url.searchParams.get('key');
      data = {
        items: (key ? rows.filter((r) => r.key === key) : rows).map((row) => ({
          ...row,
          value: { ...row.value, itemId: images ? imageItem : undefined },
        })),
        nextOffset: null,
        total: key ? 1 : rows.length,
      };
    }
    if (url.pathname === '/api/items/' + imageItem)
      data = {
        attachments: [
          { assetId: imageId, contentType: 'image/png' },
          { assetId: 'b'.repeat(64), contentType: 'image/png' },
        ],
      };
    if (url.pathname.startsWith('/api/assets/'))
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHUkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    return route.fulfill({ json: data });
  });
}
const segments = (s: string) =>
  [
    ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s),
  ].map((p) => p.segment);
for (const [language, theme, width] of [
  ['zh', 'light', 390],
  ['en', 'dark', 390],
  ['zh', 'dark', 1440],
  ['en', 'light', 1440],
] as const) {
  test(`${language} ${theme} topic previews retain composed text and full reading at${width}`, async ({
    page,
  }, info) => {
    await fixture(page, language);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#topic/' + topicId + '?view=feed');
    const cards = page.locator('.reader-card');
    await expect(cards).toHaveCount(4);
    await expect(cards.first().locator('.reader-summary')).toHaveText(
      '摘'.repeat(299) + cluster + '…',
    );
    await expect(cards.first().locator('.reader-note')).not.toContainText(
      '完整补充说明结尾',
    );
    expect(
      segments(
        (await cards.first().locator('.reader-note').innerText()).replace(
          /^补充说明\s*/,
          '',
        ),
      ).length,
    ).toBeLessThanOrEqual(181);
    await expect(
      cards.nth(1).locator('.reader-summary, .reader-note'),
    ).toHaveCount(0);
    await expect(cards.nth(2).locator('.reader-note')).toHaveCount(0);
    await cards.first().locator('h2 a').click();
    await expect(page.locator('.reader-detail h2')).toHaveText(longTitle);
    await expect(page.locator('.reader-lead')).toHaveText(fullSummary);
    await expect(page.locator('.reader-detail')).toContainText(
      '完整补充说明结尾',
    );
    await page.goto('/#topic/' + topicId + '?view=fallback');
    await page.locator('.reader-card').first().locator('h2 a').click();
    await expect(page.locator('.reader-detail')).toContainText(fullSummary);
    expect(
      (await page.locator('.reader-detail').innerText()).split('完整摘要结尾')
        .length - 1,
    ).toBe(1);
    await page.goto('/#topic/' + topicId + '?view=media');
    const media = page.locator('.tc-media-card');
    await expect(media).toHaveCount(4);
    const first = media.first(),
      copy = first.locator('.tc-media-copy');
    await expect(copy.locator('h2')).toHaveText(
      '题'.repeat(71) + cluster + '…',
    );
    await expect(copy.getByRole('button')).toHaveCount(1);
    await expect(first.locator('button[data-record]')).toHaveCount(1);
    const read = copy.getByRole('button');
    await expect(read).toHaveAccessibleName(
      new RegExp(
        (language === 'zh' ? '展开阅读' : 'Read more') + ' .*' + cluster,
      ),
    );
    await expect(media.nth(2).locator('.tc-insight')).toHaveText(
      '证'.repeat(111) + cluster + '…',
    );
    await expect(media.nth(1).locator('.tc-insight')).toHaveCount(0);
    await expect(media.nth(3).locator('.tc-insight')).toHaveText('C#');
    const headingBox = (await copy.locator('h2').boundingBox())!;
    await page.mouse.click(headingBox.x + 8, headingBox.y + 8);
    const dialog = page.locator('.tc-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { level: 1 })).toHaveText(
      longTitle,
    );
    await expect(dialog).toContainText('完整摘要结尾');
    await page.keyboard.press('Escape');
    await expect(read).toBeFocused();
    await read.press('Tab');
    await expect(media.nth(1).locator('.tc-media-copy button')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { level: 1 })).toHaveText(
      '同一条观察',
    );
    expect((await dialog.innerText()).split('同一条观察').length - 1).toBe(1);
    await expect(
      dialog.locator('.tc-reading-section, .tc-empty-text'),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.screenshot({ path: info.outputPath('native-card-reading.png') });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });
}
test('media reading target leaves the media stage independent across supported widths', async ({
  page,
}, info) => {
  await fixture(page);
  await page.goto('/#topic/' + topicId + '?view=media');
  const card = page.locator('.tc-media-card').first();
  await expect(card).toBeVisible();
  for (const width of [320, 390, 650, 651, 768, 900, 901, 1280, 1920, 3840]) {
    await page.setViewportSize({ width, height: 640 });
    await card.locator('.tc-media-copy button').focus();
    await expect
      .poll(async () => {
        const r = (await card.locator('.tc-media-copy button').boundingBox())!;
        return r.y >= 0 && r.y + r.height <= 640;
      })
      .toBe(true);
    const reachable = await card.locator('h2').evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 5, r.top + 5);
      return !!hit?.closest('button[data-record]');
    });
    expect(reachable).toBe(true);
    const target = await card.locator('.tc-media-copy button').boundingBox();
    expect(target!.width).toBeGreaterThan(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  }
  await auditAcrossThemes(page, info, 'native-media-reading-card');
});

for (const width of [390, 1440])
  test(`media image navigation stays independent of the single reading action at${width}`, async ({
    page,
  }) => {
    await fixture(page, 'zh', true);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#topic/' + topicId + '?view=media');
    const card = page.locator('.tc-media-card').first();
    await expect(card.locator('img')).toHaveCount(2);
    await card.getByRole('button', { name: '下一张图片' }).click();
    await expect(card.locator('[data-image-position]')).toHaveText('2');
    await expect(page.locator('.tc-dialog')).not.toBeVisible();
    await card.getByRole('button', { name: '上一张图片' }).click();
    await expect(card.locator('[data-image-position]')).toHaveText('1');
    const copy = card.locator('.tc-media-copy');
    await expect(copy.getByRole('button')).toHaveCount(1);
    await copy.getByRole('button').click();
    await expect(page.locator('.tc-dialog')).toBeVisible();
    await expect(page.locator('.tc-dialog [data-media] img')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(copy.getByRole('button')).toBeFocused();
  });
