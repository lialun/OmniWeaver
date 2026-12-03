import { auditAcrossThemes } from './accessibility-check';
import { expect, test } from '@playwright/test';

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
    if (path === '/api/overview')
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
  await expect(panel.getByLabel('数据保留期限')).toHaveCount(0);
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
    .getByRole('button', { name: /视频归档/ });
  await expect(sourceCard).toBeVisible();
  await expect(sourceCard).toContainText(/0\s*条/);
  await expect(sourceCard).not.toContainText('MiB');
  await expect(page.locator('#source-detail')).not.toContainText('MiB');
});

test('source retention can be adjusted independently and restored to the current default', async ({
  page,
}) => {
  const sources = [
    {
      id: '00000000-0000-4000-8000-000000000001',
      name: '来源甲',
      retentionDays: null as number | null,
    },
    {
      id: '00000000-0000-4000-8000-000000000002',
      name: '来源乙',
      retentionDays: null as number | null,
    },
    {
      id: '00000000-0000-4000-8000-000000000003',
      name: '来源丙',
      retentionDays: null as number | null,
    },
  ];
  let defaultDays = 0;
  let revision = 1;
  let acceptChange = true;
  let failNextSave = false;
  let sourceDetailsRead = 0;
  page.on('dialog', async (dialog) => {
    expect(dialog.message()).toContain('永久删除');
    if (acceptChange) await dialog.accept();
    else await dialog.dismiss();
  });
  let preview: { sourceId?: string; days: number | null } | undefined;
  const settings = (sourceId?: string | null) => {
    const days = sourceId
      ? sources.find((source) => source.id === sourceId)!.retentionDays
      : defaultDays;
    return {
      days,
      defaultDays,
      effectiveDays: days ?? defaultDays,
      revision,
      lastRunAt: null,
      lastDeleted: 0,
      pendingMediaCount: 0,
    };
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let json: unknown = {};
    if (path === '/api/settings')
      json = { language: { value: 'zh', configured: true } };
    if (path === '/api/overview')
      json = { sources: [], serverTime: new Date().toISOString() };
    if (path === '/api/storage/status') json = { volume: null };
    if (path === '/api/storage/overview')
      json = {
        volume: null,
        sources: sources.map((source) => ({
          ...source,
          itemCount: 0,
          storage: null,
        })),
      };
    if (path.startsWith('/api/storage/sources/')) {
      sourceDetailsRead++;
      json = { storage: null, files: [] };
    }
    if (path === '/api/storage/retention/preview') {
      preview = route.request().postDataJSON();
      json = {
        token: 'preview-token',
        sourceCount: preview?.sourceId
          ? 1
          : sources.filter((source) => source.retentionDays === null).length,
        itemCount: 0,
        protectedCount: 0,
        mediaBytes: 0,
      };
    }
    if (path === '/api/storage/retention') {
      if (route.request().method() === 'PUT') {
        if (failNextSave) {
          failNextSave = false;
          await route.fulfill({
            status: 409,
            json: { error: 'STORAGE_PREVIEW_CHANGED' },
          });
          return;
        }
        expect(route.request().postDataJSON()).toEqual({
          token: 'preview-token',
        });
        if (preview!.sourceId)
          sources.find(
            (source) => source.id === preview!.sourceId,
          )!.retentionDays = preview!.days;
        else defaultDays = preview!.days!;
        revision++;
        json = settings(preview!.sourceId);
      } else json = settings(url.searchParams.get('sourceId'));
    }
    await route.fulfill({ json });
  });
  await page.goto('/#settings/storage');
  const panel = page.getByRole('tabpanel', { name: '存储管理' });
  const retention = panel.getByLabel('数据保留期限');
  const edit = (name: string) =>
    panel.getByRole('combobox', {
      name: `调整「${name}」的保留期限`,
      exact: true,
    });
  const confirm = async () => {
    await panel.getByRole('button', { name: '预览变更' }).click();
    await panel.getByRole('button', { name: '确认保存' }).click();
    await expect(retention).toBeEnabled();
  };
  await expect(edit('来源甲')).toHaveValue('inherit');
  await expect(edit('来源甲').locator('option:checked')).toHaveText(
    '继承默认（保留全部）',
  );
  acceptChange = false;
  await edit('来源甲').selectOption('30');
  await expect(edit('来源甲')).toBeEnabled();
  await expect(edit('来源甲')).toHaveValue('inherit');
  expect(sources[0].retentionDays).toBe(null);
  acceptChange = true;
  for (const [index, days] of [30, 90].entries()) {
    await edit(sources[index].name).selectOption(String(days));
    await expect(edit(sources[index].name)).toBeEnabled();
    expect(preview).toEqual({ sourceId: sources[index].id, days });
    expect(defaultDays).toBe(0);
    await expect(edit(sources[index].name)).toHaveValue(String(days));
    await expect(
      panel.getByRole('heading', { name: '默认保留期限' }),
    ).toBeVisible();
  }
  expect(sourceDetailsRead).toBe(0);
  await expect(edit('来源丙').locator('option:checked')).toHaveText(
    '继承默认（保留全部）',
  );
  await retention.selectOption('days');
  await panel.getByLabel('保留天数').fill('180');
  await confirm();
  await expect(edit('来源甲')).toHaveValue('30');
  await expect(edit('来源乙')).toHaveValue('90');
  await expect(edit('来源丙').locator('option:checked')).toHaveText(
    '继承默认（保留 180 天）',
  );
  failNextSave = true;
  await edit('来源乙').selectOption('365');
  await expect(edit('来源乙')).toBeEnabled();
  await expect(edit('来源乙')).toHaveValue('90');
  await expect(panel.getByRole('alert')).toBeVisible();
  await edit('来源甲').selectOption('inherit');
  await expect(edit('来源甲')).toBeEnabled();
  await expect(edit('来源甲').locator('option:checked')).toHaveText(
    '继承默认（保留 180 天）',
  );
  await edit('来源乙').selectOption('0');
  await expect(edit('来源乙')).toBeEnabled();
  await expect(edit('来源乙')).toHaveValue('0');
  await page.reload();
  await expect(edit('来源甲').locator('option:checked')).toHaveText(
    '继承默认（保留 180 天）',
  );
  await expect(edit('来源乙')).toHaveValue('0');
});
