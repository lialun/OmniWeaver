import { auditAcrossThemes } from './accessibility-check';
import { expect, test } from '@playwright/test';

for (const language of ['zh', 'en']) {
  for (const width of [320, 1512]) {
    test(`${language} empty storage hides unavailable browsing but preserves recovery at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      const at = '2026-12-04T00:00:00Z';
      const storage = { dataBytes: 1024, mediaBytes: 0, measuredAt: at };
      const available = ['Archive A', 'Archive B'].map((name, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        name,
        itemCount: index + 1,
        retentionDays: null,
        storage,
      }));
      let sources: typeof available = [];
      let failOverview = false;
      const writes: string[] = [];
      await page.route('**/api/**', (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname;
        if (request.method() !== 'GET') writes.push(path);
        let json: unknown = { items: [] };
        if (path === '/api/settings') json = { language };
        if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [], serverTime: at };
        if (path === '/api/storage/overview') {
          if (failOverview)
            return route.fulfill({
              status: 503,
              json: { error: 'UNAVAILABLE' },
            });
          json = { sources, volume: null };
        }
        if (path === '/api/storage/retention')
          json = {
            days: 0,
            defaultDays: 0,
            effectiveDays: 0,
            revision: 1,
            lastDeleted: 0,
          };
        if (path.startsWith('/api/storage/sources/'))
          json = { storage, files: [] };
        return route.fulfill({ json });
      });
      await page.goto('/#settings/storage');
      const empty = page
        .locator('.storage-body')
        .getByText(
          language === 'zh' ? '还没有数据源' : 'No linked sources yet',
          { exact: true },
        );
      const search = page.locator('#storage-search');
      const sort = page.locator('#storage-sort');
      const refresh = page.locator('#storage-refresh');
      await expect(empty).toBeVisible();
      await expect(search).toHaveCount(0);
      await expect(sort).toHaveCount(0);
      await expect(page.locator('.storage-source-hint')).toHaveCount(0);
      await expect(page.locator('#retention-mode')).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: info.outputPath(`storage-empty-${language}-${width}.png`),
      });

      sources = available;
      await refresh.click();
      await expect(page.locator('[data-storage-row]')).toHaveCount(2);
      await sort.selectOption('count');
      await search.fill('no matching archive');
      await expect(page.locator('[data-storage-row]:visible')).toHaveCount(0);
      await expect(page.locator('[data-storage-no-match]')).toBeVisible();
      await expect(search).toBeVisible();
      await expect(sort).toBeVisible();

      failOverview = true;
      await refresh.click();
      await expect(page.locator('.storage-body .settings-error')).toBeVisible();
      await expect(search).toHaveValue('no matching archive');
      await expect(sort).toHaveValue('count');
      await expect(page.locator('[data-storage-no-match]')).toBeVisible();
      failOverview = false;

      sources = [];
      await refresh.click();
      await expect(empty).toBeVisible();
      await expect(search).toHaveCount(0);
      await expect(sort).toHaveCount(0);
      await expect(page.locator('[data-storage-no-match]')).not.toBeVisible();
      await expect(refresh).toBeFocused();

      sources = available;
      await refresh.click();
      await expect(search).toHaveValue('');
      await expect(sort).toHaveValue('count');
      await expect(page.locator('[data-storage-row]:visible')).toHaveCount(2);
      await page.locator('[data-storage-source]').first().click();
      await expect(page.locator('#storage-back')).toBeVisible();
      sources = [];
      await refresh.click();
      await expect(empty).toBeVisible();
      await expect(page.locator('#storage-back')).toHaveCount(0);
      await expect(refresh).toBeFocused();
      expect(writes).toEqual([]);
    });
  }
}

for (const width of [390, 1512]) {
  test(`long storage inventories retain column context and source return at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const at = '2026-12-04T00:00:00Z';
    const storage = { dataBytes: 1024, mediaBytes: 2048, measuredAt: at };
    const sources = Array.from({ length: 400 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `Archive ${String(index).padStart(3, '0')}`,
      itemCount: 400 - index,
      retentionDays: null,
      storage,
    }));
    const writes: string[] = [];
    await page.route('**/api/**', (route) => {
      const request = route.request(),
        path = new URL(request.url()).pathname;
      if (request.method() !== 'GET') writes.push(path);
      let json: unknown = { items: [] };
      if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [], serverTime: at };
      if (path === '/api/settings') json = { language: 'zh' };
      if (path === '/api/storage/overview') json = { sources, volume: null };
      if (path === '/api/storage/retention')
        json = {
          days: 0,
          defaultDays: 0,
          effectiveDays: 0,
          revision: 1,
          lastDeleted: 0,
        };
      if (path.startsWith('/api/storage/sources/'))
        json = { storage, files: [] };
      return route.fulfill({ json });
    });
    await page.goto('/#settings/storage');
    const wrap = page.locator('.storage-table-wrap');
    const rows = page.locator('[data-storage-source]');
    await expect(rows).toHaveCount(400);
    expect((await wrap.boundingBox())!.height).toBeLessThanOrEqual(900 * 0.7);
    const last = rows.last();
    await last.focus();
    await expect
      .poll(() => wrap.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    const header = wrap.locator('thead');
    const headerBounds = (await header.boundingBox())!;
    const rowBounds = (await last.boundingBox())!;
    expect(headerBounds.y).toBeGreaterThanOrEqual(width <= 900 ? 56 : 0);
    expect(headerBounds.y + headerBounds.height).toBeLessThanOrEqual(
      rowBounds.y,
    );
    await page.screenshot({
      path: info.outputPath(`storage-long-${width}.png`),
    });
    await last.press('Enter');
    await expect(page.locator('.storage-breakdown')).toBeVisible();
    await page.locator('#storage-back').click();
    await expect(last).toBeFocused();
    await expect
      .poll(() => wrap.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);
    await rows.first().focus();
    await expect
      .poll(async () => {
        const row = (await rows.first().boundingBox())!;
        const head = (await header.boundingBox())!;
        return row.y >= head.y + head.height;
      })
      .toBe(true);
    await page.locator('#storage-search').fill('Archive 399');
    await expect(page.locator('[data-storage-row]:visible')).toHaveCount(1);
    await expect(rows.last()).toBeVisible();
    expect((await wrap.boundingBox())!.height).toBeLessThan(200);
    expect(writes).toEqual([]);
  });
}

for (const language of ['zh', 'en'])
  for (const width of [320, 390, 900, 1512]) {
    test(`${language} storage source names, search and retention controls remain readable and reachable at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      const at = '2026-12-04T00:00:00Z';
      const id = '00000000-0000-4000-8000-000000000091';
      const name = '中文归档 · 长期关注的行业研究与原始资料';
      const storage = { dataBytes: 1024, mediaBytes: 1024, measuredAt: at };
      const sources = [
        { id, name, itemCount: 6682, retentionDays: null, storage },
        {
          id: '00000000-0000-4000-8000-000000000092',
          name: 'briefs/' + 'long-id-'.repeat(20),
          itemCount: 12,
          retentionDays: 30,
          storage,
        },
      ];
      const writes: string[] = [];
      await page.route('**/api/**', async (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname;
        if (request.method() !== 'GET') writes.push(path);
        let json: unknown = { items: [] };
        if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [], serverTime: at };
        if (path === '/api/settings') json = { language };
        if (path === '/api/storage/overview') json = { sources, volume: null };
        if (path === '/api/storage/retention')
          json = {
            days: new URL(request.url()).searchParams.has('sourceId')
              ? null
              : 0,
            defaultDays: 0,
            effectiveDays: 0,
            revision: 1,
            lastRunAt: null,
            lastDeleted: 0,
          };
        if (path.startsWith('/api/storage/sources/'))
          json = { storage, files: [] };
        await route.fulfill({ json });
      });
      await page.goto('/#settings/storage');
      const source = page.locator(`[data-storage-source="${id}"]`);
      await expect(source).toHaveText(name);
      await expect(source).toBeVisible();
      const wrap = page.locator('.storage-table-wrap');
      const frame = await page.locator('.storage-body').boundingBox();
      const bounds = (await wrap.boundingBox())!;
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(
        frame!.x + frame!.width + 1,
      );
      const field = page.locator('#storage-search');
      const search = (await field.boundingBox())!;
      expect(search.x + search.width).toBeLessThanOrEqual(
        frame!.x + frame!.width + 1,
      );
      expect((await source.boundingBox())!.width).toBeGreaterThan(120);
      await expect(wrap).toHaveAttribute('role', 'region');
      await expect(wrap).toHaveAttribute(
        'aria-labelledby',
        'storage-sources-title',
      );
      await expect(field).toHaveAttribute(
        'placeholder',
        language === 'zh' ? '搜索数据源名称' : 'Search source names',
      );
      await wrap.focus();
      await page.keyboard.down('ArrowRight');
      await page.waitForTimeout(200);
      await page.keyboard.up('ArrowRight');
      if (width < 900)
        expect(await wrap.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
      await source.focus();
      await source.press('Enter');
      const policy = page.locator('#retention-mode');
      await expect(policy).toBeEnabled();
      await policy.focus();
      expect(
        await policy.evaluate((e) => {
          const r = e.getBoundingClientRect();
          return (
            r.left >= 0 &&
            r.right <= innerWidth &&
            e.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            )
          );
        }),
      ).toBe(true);
      await page.locator('#storage-back').click();
      await expect(source).toBeVisible();
      await source.focus();
      await expect
        .poll(() =>
          source.evaluate((e) => {
            const r = e.getBoundingClientRect();
            const hit = document.elementFromPoint(
              r.x + r.width / 2,
              r.y + r.height / 2,
            );
            return e.contains(hit)
              ? null
              : {
                  x: r.x,
                  y: r.y,
                  width: r.width,
                  height: r.height,
                  hit: hit?.tagName,
                };
          }),
        )
        .toBeNull();
      await field.fill('中文归档');
      await expect(page.locator('[data-storage-row]:visible')).toHaveCount(1);
      await page.screenshot({
        path: info.outputPath(`storage-${language}-${width}.png`),
      });
      if (language === 'zh' && width === 390)
        await auditAcrossThemes(page, info, 'storage-table-navigation');
      expect(writes).toEqual([]);
    });
  }

test('returning from source storage retains the source focus after the refreshed list arrives', async ({
  page,
}) => {
  const id = '00000000-0000-4000-8000-000000000091';
  const at = '2026-12-04T00:00:00Z';
  const storage = { dataBytes: 1, mediaBytes: 2, measuredAt: at };
  const source = { id, name: '行业归档', itemCount: 2, storage };
  let reads = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [], serverTime: at };
    if (path === '/api/settings') json = { language: 'zh' };
    if (path === '/api/storage/overview') {
      if (++reads === 3) await gate;
      json = { sources: [source], volume: null };
    }
    if (path === `/api/storage/sources/${id}`)
      json = { storage, files: [{ title: '原始资料', bytes: 2 }] };
    await route.fulfill({ json });
  });
  await page.goto('/#settings/storage');
  const button = page.locator(`[data-storage-source="${id}"]`);
  await button.click();
  await expect(page.locator('.storage-files')).toBeVisible();
  await page.locator('#storage-back').click();
  await expect(button).toBeFocused();
  const retained = await button.elementHandle();
  await expect.poll(() => reads).toBe(3);
  release();
  await expect.poll(() => retained!.evaluate((e) => e.isConnected)).toBe(false);
  await expect(button).toBeFocused();
});

test('storage reflects server protection and previews a shared file before deleting', async ({
  page,
}, info) => {
  const sourceId = '00000000-0000-4000-8000-000000000001';
  const itemId = '00000000-0000-4000-8000-000000000002';
  const measuredAt = '2026-11-28T04:00:00.000Z';
  const contentHash = 'a'.repeat(64);
  const item = {
    id: itemId,
    sourceId,
    contentHash,
    externalId: 'video-1',
    title: '共享回放',
    firstSeenAt: measuredAt,
    lastSeenAt: measuredAt,
    extra: {},
  };
  const storage = { dataBytes: 1024, mediaBytes: 1024 * 1024, measuredAt };
  const sources = [
    { id: sourceId, name: '视频归档', itemCount: 1, storage },
    {
      id: '00000000-0000-4000-8000-000000000003',
      name: '行业快报',
      itemCount: 50,
      storage: { ...storage, mediaBytes: 0 },
    },
  ];
  let paused = false;
  let unknown = true;
  let deleted = false;
  let retentionDays = 0;
  let retentionSaves = 0;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let json: unknown = {};
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      json = {
        sources: [
          {
            ...sources[0],
            type: 'api',
            url: 'https://example.test/videos',
            enabled: false,
            intervalSeconds: 60,
            updatedAt: measuredAt,
            itemCount: deleted ? 0 : 1,
            recentItemCount: deleted ? 0 : 1,
            lastSuccessAt: null,
            lastRun: null,
          },
        ],
        serverTime: measuredAt,
      };
    if (path === `/api/sources/${sourceId}`)
      json = { mediaUsage: { count: 1, bytes: storage.mediaBytes } };
    if (path.startsWith(`/api/sources/${sourceId}/`)) json = [];
    if (path === '/api/settings')
      json = { language: { value: 'zh', configured: true } };
    if (path === '/api/storage/status')
      json = { volume: unknown ? null : { blocked: paused } };
    if (path === '/api/storage/retention') {
      if (route.request().method() === 'PUT') {
        retentionDays = retentionDays === 0 ? 180 : 0;
        retentionSaves++;
      }
      json = {
        days: url.searchParams.has('sourceId') ? null : retentionDays,
        defaultDays: retentionDays,
        effectiveDays: retentionDays,
        revision: retentionSaves + 1,
        lastRunAt: null,
        lastDeleted: 0,
      };
    }
    if (path === '/api/storage/retention/preview')
      json = {
        token: '00000000-0000-4000-8000-000000000010',
        effectiveDays: route.request().postDataJSON().days ?? retentionDays,
        sourceCount: 2,
        itemCount: 1,
        protectedCount: 0,
        mediaBytes: null,
      };
    if (path === '/api/storage/overview')
      json = {
        volume: unknown
          ? null
          : {
              totalBytes: 10 * 1024 ** 3,
              availableBytes: paused ? 300 * 1024 ** 2 : 4 * 1024 ** 3,
              minimumFreeBytes: 512 * 1024 ** 2,
              blocked: paused,
              blockedReason: paused ? 'bytes' : null,
            },
        sources: sources.map((source) =>
          source.id === sourceId && deleted
            ? { ...source, itemCount: 0 }
            : source,
        ),
      };
    if (path === `/api/storage/sources/${sourceId}`)
      json = {
        storage,
        files: deleted
          ? []
          : [
              {
                assetId: 'b'.repeat(64),
                bytes: 1024 * 1024,
                title: item.title,
                itemId,
              },
            ],
      };
    if (path === `/api/items/${itemId}/deletion-preview`)
      json = { contentHash, mediaBytes: 0, protected: false };
    if (path === `/api/items/${itemId}`) {
      json = item;
      if (route.request().method() === 'DELETE') {
        expect(url.searchParams.get('contentHash')).toBe(contentHash);
        expect(url.searchParams.get('mediaBytes')).toBe('0');
        deleted = true;
        json = { deleted: true, mediaCleaned: true };
      }
    }
    await route.fulfill({ json });
  });

  await page.goto('/#settings/storage');
  const panel = page.getByRole('tabpanel', { name: '存储管理' });
  const refresh = panel.getByRole('button', { name: '刷新' });
  await expect(
    panel.getByRole('heading', { name: '媒体目录所在磁盘' }),
  ).toBeVisible();
  await expect(panel.getByText('暂未获取磁盘余量')).toBeVisible();
  await expect(panel.getByText('新媒体保存已暂停')).toHaveCount(0);
  await expect(panel.getByLabel('数据保留期限')).toHaveValue('forever');
  await auditAcrossThemes(page, info, 'storage-overview');
  await panel.getByLabel('数据保留期限').selectOption('days');
  await panel.getByLabel('保留天数').fill('180');
  await panel.getByRole('button', { name: '预览变更' }).click();
  await expect(
    panel.getByText('启用后将定期永久删除到期条目，以及无人引用的本地附件。'),
  ).toBeVisible();
  expect(retentionSaves).toBe(0);
  await expect(panel.getByLabel('数据保留期限')).toBeDisabled();
  await expect(panel.getByLabel('保留天数')).toBeDisabled();
  await panel.getByRole('button', { name: '取消', exact: true }).click();
  expect(retentionSaves).toBe(0);
  await expect(panel.getByLabel('数据保留期限')).toBeEnabled();
  await panel.getByLabel('数据保留期限').selectOption('days');
  await panel.getByLabel('保留天数').fill('180');
  await panel.getByRole('button', { name: '预览变更' }).click();
  await panel.getByRole('button', { name: '确认保存' }).click();
  await expect(panel.getByLabel('数据保留期限')).toHaveValue('days');
  expect(retentionSaves).toBe(1);
  expect(deleted).toBe(false);
  await panel.getByLabel('数据保留期限').selectOption('forever');
  await panel.getByRole('button', { name: '预览变更' }).click();
  await expect(panel.getByText('保存后将保留全部内容。')).toBeVisible();
  await panel.getByRole('button', { name: '确认保存' }).click();
  unknown = false;
  paused = true;
  await refresh.click();
  await expect(panel.getByText('新媒体保存已暂停')).toBeVisible();
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(page.locator('#storage-alert')).toBeVisible();
  await expect(panel.getByRole('row').nth(1)).toContainText('视频归档');
  await expect(panel.getByRole('row').nth(1)).toContainText('MiB');
  await panel.getByLabel('存储排序').selectOption('count');
  await expect(panel.getByRole('row').nth(1)).toContainText('行业快报');
  await panel.getByRole('button', { name: '视频归档', exact: true }).click();
  await expect(
    panel.getByRole('combobox', { name: '数据保留期限', exact: true }),
  ).toBeEnabled();
  await panel.getByRole('button', { name: /预览清理.*共享回放/ }).click();
  const confirmation = page.getByRole('dialog', { name: '删除这条内容？' });
  await expect(confirmation.getByText('预计释放媒体空间 0 B')).toBeVisible();
  await auditAcrossThemes(page, info, 'storage-cleanup-confirmation');
  await confirmation.getByRole('button', { name: '取消' }).click();
  expect(deleted).toBe(false);
  await panel.getByRole('button', { name: /预览清理.*共享回放/ }).click();
  await confirmation.getByRole('button', { name: '删除', exact: true }).click();
  await expect(panel.getByText('此来源暂无本地媒体。')).toBeVisible();
  paused = false;
  await panel.getByRole('button', { name: '返回列表' }).click();
  await expect(panel.getByText('4 GiB', { exact: true })).toBeVisible();
  await expect(
    panel.getByText('可用 / 共 10 GiB', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByText('新媒体保存已暂停')).toHaveCount(0);
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(page.locator('#storage-alert')).toBeHidden();
  await expect(panel.getByText('关于数据大小和共享文件')).toHaveCount(0);
  await page.locator('#nav-all').click();
  const sourceCard = page
    .locator('#source-list')
    .getByRole('option', { name: /视频归档/ });
  await expect(sourceCard).toBeVisible();
  await expect(page.locator('#item-count')).toHaveText('0');
  await expect(sourceCard).not.toContainText('MiB');
  await expect(page.locator('#source-detail')).not.toContainText('MiB');
});
