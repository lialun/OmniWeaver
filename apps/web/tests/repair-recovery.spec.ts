import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { expectZoomControl, zoomTest } from './browser-zoom';
const id = '11111111-1111-4111-8111-111111111111';
const repairId = '22222222-2222-4222-8222-222222222222';
const now = '2026-12-04T00:00:00Z';
async function fixture(page: Page, language: string, reason: string) {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const writes: string[] = [];
  const source = {
    id,
    name: '演示来源',
    type: 'api',
    enabled: true,
    intervalSeconds: 3600,
    config: {},
    useProxy: false,
    createdAt: now,
    updatedAt: now,
    itemCount: 0,
    running: false,
    consecutiveFailures: 1,
    persistentFailure: false,
    lastRun: null,
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path !== '/api/settings/llm/models')
      writes.push(path);
    let json: unknown = { items: [] };
    if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [source], serverTime: now };
    if (path === `/api/sources/${id}`) json = source;
    if (path === `/api/sources/${id}/repairs`)
      json = [
        {
          id: repairId,
          sourceId: id,
          status: reason === 'proxy' ? 'needs_user' : 'failed',
          report: {
            reason,
            summary: '需要处理配置后继续。',
            nextStep: '核对系统设置。',
          },
          committed: false,
          startedAt: now,
          finishedAt: now,
          createdAt: now,
          conversationId: null,
        },
      ];
    if (path === '/api/settings')
      json = { language, proxy: { configured: false, url: null } };
    if (path === '/api/settings/llm')
      json = {
        llm: {
          enabled: true,
          autoRepair: true,
          activeProfileId: null,
          profiles: [],
        },
      };
    await route.fulfill({ json });
  });
  const hash = `#sources/${id}?view=repairs`;
  await page.goto('/' + hash);
  await expect(page.locator('.repair-entry')).toBeVisible();
  return { writes, hash };
}

for (const language of ['zh', 'en'])
  for (const reason of ['model_unavailable', 'model_interrupted', 'proxy'])
    for (const width of [390, 1440])
      test(`${language} ${reason} source recovery opens its setting and returns to the original record at${width}`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width, height: 900 });
        const { writes, hash } = await fixture(page, language, reason);
        const section = reason === 'proxy' ? 'proxy' : 'llm';
        const link = page.locator(
          `.repair-entry a[href="#settings/${section}"]`,
        );
        await expect(link).toBeVisible();
        await link.click();
        await expect(page).toHaveURL(new RegExp(`#settings/${section}$`));
        await expect(page.locator(`#settings-${section}`)).toBeVisible();
        await page.goBack();
        await expect.poll(() => new URL(page.url()).hash).toBe(hash);
        await expect(page.locator('.repair-entry')).toBeVisible();
        await expect(page.locator('#tab-repairs')).toHaveAttribute(
          'aria-selected',
          'true',
        );
        await expect(page.locator('.repair-entry')).toContainText(
          '需要处理配置后继续',
        );
        expect(writes).toEqual([]);
        if (
          language === 'zh' &&
          reason === 'model_unavailable' &&
          width === 390
        )
          await auditAcrossThemes(page, info, 'repair-direct-recovery-return');
      });

for (const reason of ['verification_failed', 'interrupted'])
  test(`${reason} has no unrelated configuration action or empty action strip`, async ({
    page,
  }) => {
    const { writes } = await fixture(page, 'zh', reason);
    await expect(
      page.locator('.repair-entry a[href^="#settings/"]'),
    ).toHaveCount(0);
    await expect(
      page.locator('.repair-entry .chat-result-actions'),
    ).toHaveCount(0);
    expect(writes).toEqual([]);
  });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'])
    zoomTest(
      `${language} ${theme} native400percent repair recovery remains reachable`,
      async ({ page, zoom }) => {
        await page.emulateMedia({ colorScheme: theme });
        const { writes, hash } = await fixture(
          page,
          language,
          'model_unavailable',
        );
        expect(await zoom(4)).toBeCloseTo(4, 8);
        const link = page.locator('.repair-entry a[href="#settings/llm"]');
        await link.focus();
        await expectZoomControl(link);
        await link.press('Enter');
        await expect(page.locator('#settings-llm')).toBeVisible();
        await page.goBack();
        await expect.poll(() => new URL(page.url()).hash).toBe(hash);
      await expect(page.locator('.repair-entry')).toBeVisible();
        await expect(page.locator('#tab-repairs')).toHaveAttribute(
          'aria-selected',
          'true',
        );
        expect(writes).toEqual([]);
      },
    );

test('source history offers older repairs beyond the first fifty entries',async({page})=>{
  const {hash}=await fixture(page,'zh','proxy');
  const rows=Array.from({length:53},(_,i)=>({id:'record-'+i,sourceId:id,status:'failed',committed:false,
    diagnosis:'diagnosis '+i,startedAt:now,finishedAt:now,createdAt:now,conversationId:null}));
  await page.route('**/api/sources/*/repairs*',route=>{
    const params=new URL(route.request().url()).searchParams;
    const offset=Number(params.get('offset'));
    return route.fulfill({json:rows.slice(offset,offset+Number(params.get('limit')))});
  });
  await page.reload();
  await expect(page.locator('.repair-entry')).toHaveCount(50);
  await page.locator('#load-more-repairs').click();
  await expect(page.locator('.repair-entry')).toHaveCount(53);
  await expect(page.locator('#load-more-repairs')).toHaveCount(0);
  expect(new URL(page.url()).hash).toEqual(hash);
});
