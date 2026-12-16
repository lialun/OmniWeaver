import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';

const topicId = 'bcf5374b-99c0-4ffd-8cd3-3fdc7e9ad2b5';
const sourceId = 'e7eff3b9-e221-4099-837f-e6b575d6723d';
const asset = 'a'.repeat(64);
const paragraph =
  '阅读应该帮助使用者理解证据与结论，而不需要在过长的文字行之间反复寻找下一行。'.repeat(
    10,
  ) +
  ' Reading should keep the evidence and its context understandable without stretching a paragraph across the entire workbench. '.repeat(
    6,
  );
const headings = Array.from({ length: 24 }, (_, i) => '指标' + (i + 1));
const table =
  '<table><caption>完整比较数据</caption><thead><tr>' +
  headings.map((h) => '<th>' + h + '</th>').join('') +
  '</tr></thead><tbody><tr>' +
  headings.map((_, i) => '<td>' + (i + 100) + '</td>').join('') +
  '</tr></tbody></table>';
const longCode =
  'const verified_record = ' +
  JSON.stringify('preserve_complete_code_'.repeat(15)) +
  ';';
const rich =
  '## 研究正文\n\n' +
  paragraph +
  '\n\n```js\n' +
  longCode +
  '\n```\n\n' +
  table +
  '\n\n<img data-asset-id="' +
  asset +
  '" width="1600" height="400" alt="完整研究图">\n\n**最后一段完整结论。**';
type Surface = 'feed' | 'list' | 'media' | 'source';
async function fixture(page: Page, surface: Surface) {
  const now = '2026-12-03T01:00:00Z';
  const item = {
    id: 'd1a1b67d-b924-4a72-a03a-b5c44ce931cf',
    sourceId,
    externalId: 'evidence',
    title: '完整研究记录',
    content: paragraph,
    contentHtml:
      '<h2>研究正文</h2><p>' +
      paragraph +
      '</p><pre><code>' +
      longCode.replace(/</g, '&lt;') +
      '</code></pre>' +
      table +
      '<img data-asset-id="' +
      asset +
      '" width="1600" height="400" alt="完整研究图"><p><strong>最后一段完整结论。</strong></p>',
    firstSeenAt: now,
    lastSeenAt: now,
    publishedAt: now,
  };
  const source = {
    id: sourceId,
    name: '研究档案',
    type: 'custom',
    url: 'https://example.com/research',
    contentKind: 'document',
    description: '完整保存的证据记录',
    config: {},
    enabled: false,
    intervalSeconds: 600,
    createdAt: now,
    updatedAt: now,
    nextRunAt: now,
    itemCount: 1,
    recentItemCount: 1,
    lastRun: null,
    running: false,
    consecutiveFailures: 0,
    failingSince: null,
  };
  const topic = {
    id: topicId,
    name: '长文排版验证',
    taskIds: [],
    views: [
      {
        id: 'research',
        title: '研究记录',
        tableId: 'reading-records',
        fields: [
          { key: 'title', label: '标题' },
          { key: 'body', label: '研究正文', format: 'markdown' },
        ],
        where: {},
        reader: {
          summary: 'body',
          ...(surface === 'feed'
            ? { mode: 'feed' }
            : { catalog: { layout: surface, columns: ['title'] } }),
        },
      },
    ],
  };
  await page.addInitScript(() => {
    localStorage.setItem('api_token', 'fixture-token');
    localStorage.setItem('ui_language', 'zh');
  });
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/assets/'))
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHUkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    const data =
      (path === '/api/overview' || path === '/api/sources/catalog')
        ? { sources: surface === 'source' ? [source] : [], serverTime: now }
        : path === '/api/settings'
          ? { language: 'zh' }
          : path === '/api/topics'
            ? { items: surface === 'source' ? [] : [topic] }
            : path === '/api/topics/' + topicId
              ? { topic }
              : path === '/api/tables/reading-records/rows'
                ? {
                    items: [
                      {
                        key: 'record',
                        value: { title: '完整研究记录', body: rich },
                      },
                    ],
                    nextOffset: null,
                    total: 1,
                  }
                : path.endsWith('/items')
                  ? [item]
                  : path === '/api/items/' + item.id
                    ? item
                    : path.endsWith('/runs') || path.endsWith('/repairs')
                      ? []
                      : { items: [] };
    return route.fulfill({ json: data });
  });
  await page.goto(
    surface === 'source'
      ? '/#sources'
      : '/#topic/' + topicId + '?view=research',
  );
  if (surface === 'source') {
    await page.locator('#source-type-filter').focus();
    await page.locator('.article-open').click();
  } else if (surface === 'feed')
    await page.locator('.reader-card h2 a').click();
  else
    await page
      .locator(surface === 'media' ? '.tc-media-copy button' : '.tc-card')
      .click();
  const copy = page.locator(
    surface === 'source'
      ? '#article-dialog .article-html'
      : surface === 'feed'
        ? '.reader-lead'
        : '.tc-prose',
  );
  await expect(copy).toContainText('最后一段完整结论。');
  if (surface === 'list')
    await expect(page.locator('.tc-text-tabs')).toHaveCount(0);
  if (surface === 'list' || surface === 'media')
    await expect(
      page.locator('.tc-record-page').getByRole('heading', {
        name: '研究正文',
        exact: true,
      }),
    ).toHaveCount(1);
  return copy;
}

for (const surface of ['feed', 'list', 'media', 'source'] as const) {
  test(`${surface} long reading has a bounded measure without truncation at wide resolutions`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1000 });
    const copy = await fixture(page, surface);
    await expect(copy.getByRole('table', { name: '完整比较数据' })).toHaveCount(
      1,
    );
    for (const width of [1440, 1920, 3840]) {
      await page.setViewportSize({ width, height: 1000 });
      const measure = await copy
        .locator('p')
        .first()
        .evaluate((el) => ({
          width: el.getBoundingClientRect().width,
          font: parseFloat(getComputedStyle(el).fontSize),
        }));
      expect(
        measure.width,
        'CJK paragraphs should not become workbench-wide',
      ).toBeLessThanOrEqual(measure.font * 40 + 1);
      await expect(copy).toContainText(paragraph.trim());
    }
  });
  test(`${surface} rich reading keeps tables, code and images locally usable through reflow and larger text`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const copy = await fixture(page, surface);
    for (const width of [
      320, 390, 650, 651, 760, 761, 900, 901, 1440, 1920, 3840,
    ]) {
      await page.setViewportSize({ width, height: 640 });
      const bounds = await copy.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          width: el.clientWidth,
          scroll: el.scrollWidth,
          document: document.documentElement.scrollWidth,
          viewport: innerWidth,
        };
      });
      expect(bounds.document).toBe(bounds.viewport);
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(width + 1);
      expect(bounds.scroll).toBeLessThanOrEqual(bounds.width + 1);
      const image = copy.getByRole('img', { name: '完整研究图' });
      await image.scrollIntoViewIfNeeded();
      await expect
        .poll(() =>
          image.evaluate(
            (element: HTMLImageElement) =>
              element.complete && element.naturalWidth > 0,
          ),
        )
        .toBe(true);
      const imageSize = await image.boundingBox();
      const frame = await copy.boundingBox();
      expect(imageSize!.width).toBeLessThanOrEqual(frame!.width + 1);
      expect(imageSize!.height / imageSize!.width).toBeCloseTo(1, 1);
      await expect(copy.locator('code')).toHaveText(longCode);
      await expect(copy.locator('th')).toHaveCount(24);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const code = copy.getByRole('region', { name: '预格式化文本' });
    await code.focus();
    // WebKit's native scroll needs a physical key hold to advance an animation.
    await page.keyboard.press('ArrowRight', { delay: 100 });
    await expect
      .poll(() => code.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(0);
    await page.keyboard.press('Tab');
    const target = copy.getByRole('region', { name: '完整比较数据' });
    await expect(target).toBeFocused();
    await page.keyboard.press('ArrowRight', { delay: 100 });
    await expect
      .poll(() => target.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(0);
    if (surface === 'source') {
      const close = page.locator('#close-dialog');
      const bounds = (await close.boundingBox())!;
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
    }
    await copy.locator('p').first().scrollIntoViewIfNeeded();
    await page.screenshot({
      path: info.outputPath(`reading-layout-${surface}-390.png`),
    });
    await auditAcrossThemes(page, info, 'rich-reading-layout-' + surface);
    // This is a text-size override, not a claim of browser UI zoom acceptance.
    await copy.evaluate((el) => {
      el.style.fontSize = '30px';
    });
    expect(
      await copy
        .locator('p')
        .first()
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
    ).toBeGreaterThanOrEqual(28);
    expect(
      await copy.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await expect(copy).toContainText('最后一段完整结论。');
    await copy.evaluate((el) => el.style.removeProperty('font-size'));
    await page.setViewportSize({ width: 1440, height: 900 });
    await copy
      .getByRole('heading', { name: '研究正文', exact: true })
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: info.outputPath(`reading-layout-${surface}-1440.png`),
    });
    if (surface === 'source') {
      await page.locator('#close-dialog').click();
      await expect(page.locator('.article-open')).toBeFocused();
      await page.locator('.article-open').click();
      await page.evaluate(() => {
        document.querySelector<HTMLDialogElement>('#article-dialog')!.close();
        document.querySelector<HTMLInputElement>('#source-search')!.focus();
      });
      await expect(page.locator('#source-search')).toBeFocused();
    }
  });
}
