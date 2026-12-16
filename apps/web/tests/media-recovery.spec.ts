import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';

const topicId = 'a570f491-820d-4102-8a11-38f24b91251c';
const itemId = '42f15d16-79ec-43d7-91d4-68e3977ad6db';
const imageId = 'a'.repeat(64);
const videoId = 'b'.repeat(64);

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function fixture(
  page: Page,
  layout: 'list' | 'media' = 'media',
  reference = itemId,
) {
  const state = {
    failMedia: false,
    failRows: false,
    mediaGate: undefined as ReturnType<typeof deferred> | undefined,
    video: false,
    emptyMedia: false,
    mediaReads: 0,
    recordReads: 0,
    videoReads: 0,
  };
  const record = {
    key: 'record-a',
    value: {
      title: '观察影像',
      summary: '第一节研究说明。\n\n' + '完整保存的研究内容。\n\n'.repeat(100),
      transcript: '原始转录文字。\n\n' + '逐句保存的转录。\n\n'.repeat(100),
      itemId: reference,
      source: '测试档案',
    },
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog')) return json({ sources: [] });
    if (url.pathname === '/api/settings') return json({ language: 'zh' });
    if (url.pathname === '/api/tasks') return json({ items: [] });
    if (url.pathname === '/api/storage/status') return json({ volume: null });
    if (url.pathname === '/api/topics')
      return json({ items: [{ id: topicId, name: '媒体档案', taskIds: [] }] });
    if (url.pathname === '/api/topics/' + topicId)
      return json({
        topic: {
          id: topicId,
          name: '媒体档案',
          taskIds: [],
          views: [
            {
              id: 'records',
              title: '影像记录',
              tableId: 'media-records',
              itemField: 'itemId',
              where: {},
              fields: [
                { key: 'title', label: '标题' },
                { key: 'summary', label: '内容纪要', format: 'markdown' },
                { key: 'transcript', label: '逐字转写', format: 'prose' },
                { key: 'source', label: '来源' },
              ],
              reader: {
                summary: 'summary',
                catalog: { layout, columns: ['title'] },
              },
            },
          ],
        },
      });
    if (url.pathname === '/api/tables/media-records/rows') {
      if (url.searchParams.has('key')) {
        state.recordReads++;
        if (state.failRows)
          return route.fulfill({ status: 503, json: { error: 'READ_FAILED' } });
      }
      return json({ items: [record], nextOffset: null, total: 1 });
    }
    if (url.pathname === '/api/items/' + itemId) {
      state.mediaReads++;
      const fail = state.failMedia;
      await state.mediaGate?.promise;
      if (fail)
        return route.fulfill({
          status: 503,
          json: { error: 'MEDIA_READ_FAILED' },
        });
      return json({
        attachments: state.emptyMedia
          ? []
          : [
              {
                assetId: state.video ? videoId : imageId,
                contentType: state.video ? 'video/mp4' : 'image/png',
              },
            ],
      });
    }
    if (url.pathname === '/api/assets/' + videoId) {
      state.videoReads++;
      return route.fulfill({ status: 503, contentType: 'video/mp4', body: '' });
    }
    if (url.pathname === '/api/assets/' + imageId)
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHUkAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    return json({ items: [] });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?reader=' + topicId);
  await expect(
    page.locator('.tc-card-footer button[data-record], .tc-card'),
  ).toBeVisible();
  if (layout === 'media')
    await expect(page.locator('.tc-media-card img')).toHaveCount(1);
  return state;
}

for (const layout of ['media', 'list'] as const) {
  test(`${layout} media retries preserve the text, section and disclosures without rereading the record`, async ({
    page,
  }) => {
    const state = await fixture(page, layout);
    state.failMedia = true;
    await page.locator('.tc-card-footer button[data-record], .tc-card').click();
    const record = page.locator('.tc-record-page');
    const media = record.locator('[data-media]');
    await expect(media.getByRole('button', { name: '重试读取' })).toBeVisible();
    if (layout === 'media')
      await record
        .getByRole('button', { name: '逐字转写', exact: true })
        .click();
    else await record.getByRole('tab', { name: '逐字转写' }).click();
    await record.getByText('作品信息', { exact: true }).click();
    await record
      .locator('.tc-prose')
      .last()
      .evaluate((node) => node.setAttribute('data-retained', 'true'));
    const reads = state.recordReads;
    const scroll = page.locator(
      layout === 'media' ? '.tc-reading-scroll' : '.tc-section:not([hidden])',
    );
    const before = await scroll.evaluate((node) => node.scrollTop);
    await media.getByRole('button', { name: '重试读取' }).click();
    await expect(media.getByRole('button', { name: '重试读取' })).toBeFocused();
    expect(state.recordReads).toBe(reads);
    await expect(record.locator('[data-retained]')).toHaveCount(1);
    await expect(record.locator('.tc-expander').first()).toHaveAttribute(
      'open',
      '',
    );
    expect(await scroll.evaluate((node) => node.scrollTop)).toBe(before);
    state.failMedia = false;
    state.mediaGate = deferred();
    await media.getByRole('button', { name: '重试读取' }).click();
    await expect(media).toHaveAttribute('aria-busy', 'true');
    await expect(media.getByRole('status')).toBeFocused();
    state.mediaGate.release();
    await expect(media.locator('img')).toHaveCount(1);
    await expect(media).not.toHaveAttribute('aria-busy');
    await expect(
      media.locator(layout === 'media' ? 'button' : 'summary').first(),
    ).toBeFocused();
    expect(state.recordReads).toBe(reads);
    await expect(record.locator('[data-retained]')).toHaveCount(1);
    await expect(media).not.toContainText('正在读取媒体');
  });
}

test('media loading, failure, reading and image gallery keep accessible controls across themes and widths', async ({
  page,
}, info) => {
  const state = await fixture(page);
  state.failMedia = true;
  state.mediaGate = deferred();
  await page.locator('.tc-card-footer button[data-record], .tc-card').click();
  const media = page.getByRole('dialog').locator('[data-media]');
  await expect(media).toHaveAttribute('aria-busy', 'true');
  await auditAcrossThemes(page, info, 'media-record-loading');
  state.mediaGate.release();
  await expect(media.getByRole('status')).toHaveText('媒体暂时无法读取');
  await auditAcrossThemes(page, info, 'media-record-read-failure');
  state.failMedia = false;
  state.mediaGate = undefined;
  await media.getByRole('button', { name: '重试读取' }).click();
  await expect(media.locator('img')).toHaveCount(1);
  await expect(media.getByRole('group', { name: '作品图片' })).toBeVisible();
  await auditAcrossThemes(page, info, 'media-record-image-reading');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  state.video = true;
  await page.locator('.tc-card-footer button[data-record]').click();
  await expect(
    page.getByRole('dialog').getByRole('button', { name: '重试播放' }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'media-record-playback-failure');
});

test('closing media loading aborts its item request and does not restore a dismissed record', async ({
  page,
}) => {
  const state = await fixture(page);
  state.mediaGate = deferred();
  const failures: string[] = [];
  page.on('requestfailed', (request) =>
    failures.push(new URL(request.url()).pathname),
  );
  const trigger = page.locator('.tc-card-footer button[data-record], .tc-card');
  await trigger.click();
  await expect(
    page.getByRole('dialog').locator('[data-media]'),
  ).toHaveAttribute('aria-busy', 'true');
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(trigger).toBeFocused();
  await expect.poll(() => failures).toContain('/api/items/' + itemId);
  state.mediaGate.release();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.tc-record-page')).toHaveCount(0);
});

test('a failed media record read can retry without leaving the overlay', async ({
  page,
}) => {
  const state = await fixture(page);
  state.failRows = true;
  await page.locator('.tc-card-footer button[data-record], .tc-card').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('读取失败');
  await dialog.getByRole('button', { name: '重试读取' }).click();
  await expect(dialog.getByRole('button', { name: '重试读取' })).toBeFocused();
  state.failRows = false;
  await dialog.getByRole('button', { name: '重试读取' }).click();
  await expect(dialog.getByRole('heading', { level: 1 })).toHaveText(
    '观察影像',
  );
  await expect(dialog.locator('[data-media] img')).toHaveCount(1);
});

test('media recovery does not steal focus after the reader moves to a text section', async ({
  page,
}) => {
  const state = await fixture(page);
  state.failMedia = true;
  await page.locator('.tc-card-footer button[data-record]').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '重试读取' }).click();
  await expect(dialog.getByRole('button', { name: '重试读取' })).toBeFocused();
  state.failMedia = false;
  state.mediaGate = deferred();
  await dialog.getByRole('button', { name: '重试读取' }).click();
  await dialog.getByRole('button', { name: '逐字转写', exact: true }).click();
  const heading = dialog.getByRole('heading', {
    name: '逐字转写',
    exact: true,
  });
  await expect(heading).toBeFocused();
  state.mediaGate.release();
  await expect(dialog.locator('[data-media] img')).toHaveCount(1);
  await expect(heading).toBeFocused();
});

for (const theme of ['light', 'dark'] as const) {
  test(`media reading retains its section when the scroll owner changes at the phone breakpoint (${theme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await fixture(page);
    await page.locator('.tc-card-footer button[data-record]').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '逐字转写', exact: true }).click();
    const heading = dialog.getByRole('heading', {
      name: '逐字转写',
      exact: true,
    });
    await expect(heading).toBeFocused();
    for (const width of [760, 761, 390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(
        heading,
        `section remains visible at ${width}px`,
      ).toBeInViewport();
      await expect(heading).toBeFocused();
    }
    const paragraph = dialog
      .locator('.tc-reading-section')
      .nth(1)
      .locator('p')
      .nth(60);
    await paragraph.scrollIntoViewIfNeeded();
    await expect(paragraph).toBeInViewport();
    for (const width of [390, 761, 760, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(paragraph).toBeInViewport();
    }
  });
}

for (const layout of ['media', 'list'] as const) {
  test(`${layout} playback failure retries the same video without refetching or rebuilding the reading text`, async ({
    page,
  }) => {
    const state = await fixture(page, layout);
    state.video = true;
    await page.locator('.tc-card-footer button[data-record], .tc-card').click();
    const record = page.locator('.tc-record-page');
    const player = record.locator('video');
    await expect(
      record.getByRole('button', { name: '重试播放' }),
    ).toBeVisible();
    await player.evaluate((node) => node.setAttribute('data-retained', 'true'));
    await record
      .locator('.tc-prose')
      .first()
      .evaluate((node) => node.setAttribute('data-retained', 'true'));
    const mediaReads = state.mediaReads;
    const videoReads = state.videoReads;
    await record.getByRole('button', { name: '重试播放' }).click();
    await expect.poll(() => state.videoReads).toBeGreaterThan(videoReads);
    await expect(
      record.getByRole('button', { name: '重试播放' }),
    ).toBeEnabled();
    await expect(player).toBeFocused();
    await expect(record.locator('[data-retained]')).toHaveCount(2);
    expect(state.mediaReads).toBe(mediaReads);
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [320, 390, 650, 760, 761, 1000, 1440, 3840]) {
    test(`media playback recovery is reachable at ${theme} ${width}px`, async ({
      page,
    }, info) => {
      await page.emulateMedia({ colorScheme: theme });
      const state = await fixture(page);
      state.video = true;
      await page.setViewportSize({ width, height: 650 });
      await page.locator('.tc-card-footer button[data-record]').click();
      const retry = page
        .getByRole('dialog')
        .getByRole('button', { name: '重试播放' });
      await expect(retry).toBeVisible();
      for (
        let i = 0;
        i < 30 &&
        !(await retry.evaluate((node) => node === document.activeElement));
        i++
      )
        await page.keyboard.press('Tab');
      await expect(retry).toBeFocused();
      const box = await retry.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(650);
      if (width === 390 || width === 1440)
        await page.screenshot({
          path: info.outputPath(`media-playback-${theme}-${width}.png`),
        });
    });
  }
}

test('ordinary detail media states keep their actual themed surface and readable recovery', async ({
  page,
}, info) => {
  const state = await fixture(page, 'list');
  state.emptyMedia = true;
  state.mediaGate = deferred();
  await page.locator('.tc-card').click();
  const record = page.locator('.tc-record-page'),
    media = record.locator('[data-media]');
  await expect(media).toHaveAttribute('aria-busy', 'true');
  await expect(media.getByRole('status')).toHaveText('正在读取媒体…');
  await auditAcrossThemes(page, info, 'ordinary-media-loading');
  state.mediaGate.release();
  await expect(media).toHaveText('暂无本地媒体');
  await expect(media).not.toHaveAttribute('aria-busy');
  await expect(media.getByRole('button')).toHaveCount(0);
  await expect(
    record.locator('.tc-section:not([hidden]) .tc-prose'),
  ).toContainText('完整保存的研究内容');
  await auditAcrossThemes(page, info, 'ordinary-media-empty');
  const layout = (await record.locator('.tc-record-layout').boundingBox())!;
  const reading = (await record.locator('.tc-article-body').boundingBox())!;
  expect(reading.width).toBeGreaterThanOrEqual(layout.width - 2);
});

for (const reference of ['', 'unavailable-item', '-'.repeat(36)])
  test(`ordinary detail does not leave an empty media column for reference ${JSON.stringify(reference)}`, async ({
    page,
  }) => {
    const state = await fixture(page, 'list', reference);
    await page.locator('.tc-card').click();
    await expect(page.locator('.tc-record-page h1')).toHaveText('观察影像');
    await expect(page.locator('.tc-media-column')).toHaveCount(0);
    expect(state.mediaReads).toBe(0);
  });

test.describe('ordinary media touch interaction', () => {
  test.use({ hasTouch: true });
  test('catalog controls and record text sections have usable independent touch targets', async ({
    page,
  }) => {
    await fixture(page, 'list');
    await page.setViewportSize({ width: 390, height: 640 });
    expect(
      await page.evaluate(() => matchMedia('(pointer:coarse)').matches),
    ).toBe(true);
    for (const control of await page.locator('.tc-density button').all()) {
      const r = (await control.boundingBox())!;
      expect(r.height).toBeGreaterThanOrEqual(44);
    }
    await page.locator('.tc-card').tap();
    for (const tab of await page.locator('.tc-text-tabs button').all()) {
      const r = (await tab.boundingBox())!;
      expect(r.height).toBeGreaterThanOrEqual(44);
    }
    await page
      .locator('.tc-text-tabs')
      .getByRole('tab', { name: '逐字转写' })
      .tap();
    await expect(page.locator('.tc-section:not([hidden])')).toContainText(
      '原始转录文字',
    );
  });
});

for (const keepFocus of [true, false])
  test(`empty-media recovery preserves the active text and ${keepFocus ? 'owned' : 'newer'} focus`, async ({
    page,
  }) => {
    const state = await fixture(page, 'list');
    state.failMedia = true;
    await page.locator('.tc-card').click();
    const record = page.locator('.tc-record-page'),
      media = record.locator('[data-media]');
    await expect(media.getByRole('button', { name: '重试读取' })).toBeVisible();
    const text = record.getByRole('tab', { name: '逐字转写' });
    await text.click();
    const content = record.locator('.tc-section:not([hidden]) .tc-prose');
    const node = await content.elementHandle();
    await page.evaluate(() => window.scrollBy(0, 900));
    state.failMedia = false;
    state.emptyMedia = true;
    state.mediaGate = deferred();
    await media.getByRole('button', { name: '重试读取' }).click();
    await expect(media.getByRole('status')).toBeFocused();
    if (!keepFocus) await text.click();
    state.mediaGate.release();
    await expect(media).toHaveClass('is-empty');
    await expect(media).toHaveText('暂无本地媒体');
    await expect(keepFocus ? media : text).toBeFocused();
    if (keepFocus) await expect(media).toBeInViewport({ ratio: 1 });
    expect(await node!.evaluate((el) => el.isConnected)).toBe(true);
    await expect(content).toContainText('原始转录文字');
    const layout = (await record.locator('.tc-record-layout').boundingBox())!,
      reading = (await record.locator('.tc-article-body').boundingBox())!;
    expect(reading.width).toBeGreaterThanOrEqual(layout.width - 2);
  });

test('confirmed empty media does not lose a paragraph already being read', async ({
  page,
}) => {
  const state = await fixture(page, 'list');
  state.emptyMedia = true;
  state.mediaGate = deferred();
  await page.route('**/api/tables/media-records/rows?*', async (route) => {
    const text = Array.from(
      { length: 60 },
      (_, i) =>
        `阅读段落 ${i}。` +
        '这是保存的长段落，媒体读取不应重建它或改变当前阅读的记录。'.repeat(20),
    ).join('\n\n');
    return route.fulfill({
      json: {
        items: [
          {
            key: 'record-a',
            value: {
              title: '观察影像',
              summary: text,
              transcript: '原始转录文字',
              itemId,
              source: '测试档案',
            },
          },
        ],
        nextOffset: null,
        total: 1,
      },
    });
  });
  await page.locator('.tc-card').click();
  const record = page.locator('.tc-record-page'),
    media = record.locator('[data-media]');
  await expect(media).toHaveAttribute('aria-busy', 'true');
  const paragraph = record
    .locator('.tc-section:not([hidden]) .tc-prose p')
    .nth(30);
  await paragraph.evaluate((el) => {
    const heading = el.closest('.tc-record-page')!.querySelector<HTMLElement>('h1')!;
    heading.blur();
    heading.scrollIntoView({ block: 'start' });
    heading.focus({ preventScroll: true });
    // Read another block before the queued focus correction gets its next frame.
    el.scrollIntoView({ block: 'start' });
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 640 });
    await expect
      .poll(async () => (await paragraph.boundingBox())!.y)
      .toBeLessThan(150);
    await expect
      .poll(
        async () =>
          (await paragraph.boundingBox())!.y +
          (await paragraph.boundingBox())!.height,
      )
      .toBeGreaterThan(0);
  }
  const before = (await paragraph.boundingBox())!;
  state.mediaGate.release();
  await expect(media).toHaveClass('is-empty');
  await expect
    .poll(async () => (await paragraph.boundingBox())!.y)
    .toBeLessThan(150);
  await expect
    .poll(
      async () =>
        (await paragraph.boundingBox())!.y +
        (await paragraph.boundingBox())!.height,
    )
    .toBeGreaterThan(0);
  expect(before.y).toBeLessThan(150);
});
