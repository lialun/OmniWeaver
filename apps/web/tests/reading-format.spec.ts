import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';

const topicId = 'bd94df35-6321-4ca6-8c82-c1f575e5456a';
const markdown =
  '## 可核对结论\n\n**关键证据**与[原始出处](https://example.com/evidence)。\n\n- 第一条事实\n- 第二条事实\n\n[不安全入口](javascript:alert(1))';
const fields = [
  { key: 'title', label: '标题' },
  // Prefer the configured summary even when an identical body is declared first.
  { key: 'copy', label: '重复正文', format: 'markdown' },
  { key: 'summary', label: '内容纪要', format: 'markdown' },
  { key: 'literal', label: '原样文字', format: 'prose' },
  { key: 'spacing', label: '独立排版', format: 'markdown' },
  { key: 'origin', label: '出发地' },
  { key: 'destination', label: '目的地' },
];
const records = [
  {
    key: 'formatted',
    value: {
      title: '证据阅读记录',
      summary: markdown,
      copy: markdown.replace(/\n/g, '\r\n'),
      literal: markdown,
      spacing: markdown
        .replace('可核对结论', '独立排版')
        .replace('- 第二条', '\n- 第二条'),
      origin: '同一地点',
      destination: '同一地点',
    },
  },
  {
    key: 'caption',
    value: {
      title: '只有完整标题',
      summary: '只有完整标题',
      copy: '只有完整标题',
      literal: '只有完整标题',
    },
  },
  {
    key: 'symbols',
    value: { title: 'C++', summary: 'C#', copy: 'C#', literal: 'c#' },
  },
];
async function fixture(
  page: Page,
  layout: 'feed' | 'list' | 'media',
  language: string,
) {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const topic = {
      id: topicId,
      name: '完整阅读验证',
      taskIds: [],
      views: [
        {
          id: 'records',
          title: '证据记录',
          tableId: 'evidence-records',
          where: {},
          fields,
          reader: {
            summary: 'summary',
            ...(layout === 'feed'
              ? { mode: 'feed' }
              : { catalog: { layout, columns: ['title'] } }),
          },
        },
      ],
    };
    let data: unknown = { items: [] };
    if (url.pathname === '/api/settings') data = { language };
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog')) data = { sources: [] };
    if (url.pathname === '/api/topics') data = { items: [topic] };
    if (url.pathname === '/api/topics/' + topicId) data = { topic };
    if (url.pathname === '/api/tables/evidence-records/rows') {
      const key = url.searchParams.get('key');
      data = {
        items: key ? records.filter((row) => row.key === key) : records,
        nextOffset: null,
        total: key ? 1 : records.length,
      };
    }
    return route.fulfill({ json: data });
  });
  await page.goto('/#topic/' + topicId + '?view=records');
}
async function open(
  page: Page,
  layout: 'feed' | 'list' | 'media',
  index: number,
) {
  if (layout === 'feed')
    await page.locator('.reader-card h2 a').nth(index).click();
  else
    await page
      .locator(layout === 'media' ? '.tc-media-copy button' : '.tc-card')
      .nth(index)
      .click();
  return page.locator(layout === 'feed' ? '.reader-detail' : '.tc-record-page');
}

test('pointer focus keeps a reading link under the pressed pointer until release', async ({ page }) => {
  await page.setViewportSize({ width: 3840, height: 640 });
  await fixture(page, 'feed', 'en');
  const link = page.locator('.reader-card h2 a').nth(2);
  await link.hover();
  const bounds = (await link.boundingBox())!;
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const scroll = await page.evaluate(() => scrollY);
  await page.mouse.down();
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  ));
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
  expect(await link.evaluate((el, point) => el.contains(document.elementFromPoint(point.x, point.y)), point)).toBe(true);
  await page.mouse.up();
  await expect(page.locator('.reader-detail header h2')).toHaveText('C++');
});

for (const layout of ['feed', 'list', 'media'] as const) {
  for (const language of ['zh', 'en']) {
    test(`${language} ${layout} reading honors declared text formats and omits only identical reading blocks`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await fixture(page, layout, language);
      const detail = await open(page, layout, 0);
      await expect(
        detail.locator('.tc-record-context, .tc-record-actions, .reader-meta'),
      ).toHaveCount(0);
      const lead = detail.locator(
        layout === 'feed'
          ? '.reader-lead'
          : layout === 'list'
            ? '.tc-section:not([hidden])'
            : '.tc-reading-section.is-summary',
      );
      await expect(
        lead.getByRole('heading', { name: '可核对结论', exact: true }),
      ).toBeVisible();
      await expect(lead.locator('strong')).toHaveText('关键证据');
      await expect(
        lead.getByRole('link', { name: '原始出处' }),
      ).toHaveAttribute('href', 'https://example.com/evidence');
      await expect(lead.locator('li')).toHaveCount(2);
      await expect(
        detail.locator('a[href^="javascript:"], script'),
      ).toHaveCount(0);
      await expect(lead).toContainText('不安全入口');
      await expect(
        lead.locator('a').filter({ hasText: '不安全入口' }),
      ).toHaveCount(0);
      const labels =
        layout === 'feed'
          ? detail.locator('.reader-field > h3')
          : layout === 'list'
            ? detail.getByRole('tab')
            : detail.locator('.tc-reading-section [id^="tc-reading-section-"]');
      await expect(labels).not.toContainText(['重复正文']);
      await expect(labels).toContainText(['原样文字', '独立排版']);
      if (layout === 'media') {
        await detail
          .getByRole('button', { name: '独立排版', exact: true })
          .click();
        await expect(
          detail.getByRole('heading', { name: '独立排版', exact: true }),
        ).toBeFocused();
        await expect(
          detail.getByRole('heading', { name: '独立排版', exact: true }),
        ).toHaveCount(1);
      }
      // Equal facts can answer different questions; only reading blocks merge.
      await expect(detail).toContainText('出发地');
      await expect(detail).toContainText('目的地');
      if (layout === 'list')
        await detail.getByRole('tab', { name: '原样文字' }).click();
      const literal =
        layout === 'feed'
          ? detail.locator('.reader-field').filter({
              has: page.getByRole('heading', {
                name: '原样文字',
                exact: true,
              }),
            })
          : layout === 'list'
            ? detail.locator('.tc-section:not([hidden])')
            : detail.locator('.tc-reading-section').filter({
                has: page.getByRole('heading', {
                  name: '原样文字',
                  exact: true,
                }),
              });
      await expect(literal).toContainText('## 可核对结论');
      await expect(literal).toContainText('**关键证据**');
      await expect(literal.locator('strong, li, a')).toHaveCount(0);
      await auditAcrossThemes(
        page,
        info,
        `declared-reading-format-${layout}-${language}`,
      );
      if (layout === 'list')
        await detail.getByRole('tab', { name: '内容纪要' }).click();
      for (const width of [
        320, 390, 650, 651, 768, 900, 901, 1440, 1920, 3840,
      ]) {
        await page.setViewportSize({ width, height: 640 });
        await expect(
          lead.getByRole('link', { name: '原始出处' }),
        ).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(width);
        if (language === 'zh' && (width === 390 || width === 1440))
          await page.screenshot({
            path: info.outputPath(`reading-format-${layout}-${width}.png`),
          });
      }
      if (layout === 'media') await page.keyboard.press('Escape');
      await page.goto('/#topic/' + topicId + '?view=records');
      const caption = await open(page, layout, 1);
      await expect(
        caption.locator(layout === 'feed' ? 'header h2' : 'h1'),
      ).toHaveText('只有完整标题');
      await expect(
        caption.locator(
          '.reader-lead, .reader-field, .tc-reading-section, .tc-text-tabs, .tc-empty-text',
        ),
      ).toHaveCount(0);
      if (layout === 'media') await page.keyboard.press('Escape');
      await page.goto('/#topic/' + topicId + '?view=records');
      const symbols = await open(page, layout, 2);
      await expect(symbols).toContainText('C++');
      await expect(symbols).toContainText('C#');
      if (layout === 'list')
        await symbols.getByRole('tab', { name: '原样文字' }).click();
      await expect(symbols).toContainText('c#');
    });
  }
}
