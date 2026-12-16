import { expect, test, type Page } from '@playwright/test';
import { auditAcrossThemes } from './accessibility-check';
import { expectZoomControl, zoomTest } from './browser-zoom';
const sourceId = '11111111-1111-4111-8111-111111111111';
const conversationId = '22222222-2222-4222-8222-222222222222';
const now = '2026-12-04T00:00:00Z';
const failures = [
  '修复失败：LLM_NOT_CONFIGURED: 请先配置 AI 模型',
  'AI model call failed: LLM_RATE_LIMITED: fixture retry budget exhausted',
];
type Result = {
  status: string;
  diagnosis: string;
  committed: boolean;
  report?: { summary?: string; nextStep?: string; reason?: string };
};
async function fixture(
  page: Page,
  surface: 'source' | 'chat',
  language: string,
  result: Result,
  sections?:string[],
) {
  await page.addInitScript(
    (lang) => localStorage.setItem('ui_language', lang),
    language,
  );
  const source = {
    id: sourceId,
    name: '演示来源',
    type: 'api',
    enabled: false,
    intervalSeconds: 3600,
    config: {},
    useProxy: false,
    createdAt: now,
    updatedAt: now,
    itemCount: 0,
    running: false,
    consecutiveFailures: 1,
    lastRun: null,
  };
  const summary = {
    id: conversationId,
    kind: 'auto_repair',
    sourceId,
    title: '诊断记录',
    status: 'failed',
    updatedAt: now,
    messageCount: 1,
  };
  const writes: string[] = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(path);
    let json: unknown = { items: [] };
    if(path==='/api/applications' && sections) json={revision:2,items:[{
      id:'repair',title:'Repair',state:'enabled',views:['chat.repairs'],requires:[],
      layouts:{'chat.repairs':{available:['summary','nextStep','actions','diagnosis'],defaults:['summary'],sections,customized:true}},
    }]};
    if ((path === '/api/overview' || path === '/api/sources/catalog')) json = { sources: [source], serverTime: now };
    if (path === `/api/sources/${sourceId}`) json = source;
    if (path === `/api/sources/${sourceId}/repairs`)
      json = [
        {
          ...result,
          id: 'repair-record',
          sourceId,
          startedAt: now,
          finishedAt: now,
          createdAt: now,
        },
      ];
    if (path === '/api/agent/conversations') json = { items: [summary] };
    if (path === `/api/agent/conversations/${conversationId}`)
      json = {
        ...summary,
        messages: [
          {
            id: 'message',
            role: 'assistant',
            content: {
              uiMessage: {
                id: 'message',
                role: 'assistant',
                parts: [
                  { type: 'data-repair-result', data: { ...result, sourceId } },
                ],
                metadata: { status: 'failed' },
              },
            },
          },
        ],
      };
    await route.fulfill({ json });
  });
  await page.goto(
    surface === 'source'
      ? `/#sources/${sourceId}?view=repairs`
      : `/#chat/${conversationId}`,
  );
  const card = page.locator(
    surface === 'source' ? '.repair-entry' : '.chat-result',
  );
  await expect(card).toBeVisible();
  return { card, writes };
}

for (const [index, diagnosis] of failures.entries())
  for (const surface of ['source', 'chat'] as const)
    for (const language of ['zh', 'en'])
      for (const width of [390, 1440])
        test(`${surface} ${language} legacy model failure${index} leads with recovery and preserves full evidence at${width}`, async ({
          page,
        }, info) => {
          await page.setViewportSize({ width, height: 900 });
          const { card, writes } = await fixture(page, surface, language, {
            status: 'failed',
            diagnosis,
            committed: false,
          });
          await expect(card.locator('.repair-summary')).toHaveCount(0);
          await expect(card.locator('.repair-next')).toContainText(
            language === 'zh'
              ? '检查系统设置中的模型连接'
              : 'Check the model connection in settings',
          );
          await expect(card.getByText(diagnosis, { exact: true })).toBeHidden();
          await card.locator('.repair-disclosure > summary').click();
          await expect(
            card.getByText(diagnosis, { exact: true }),
          ).toBeVisible();
          expect(writes).toEqual([]);
          if (index === 0 && language === 'zh' && width === 390)
            await auditAcrossThemes(
              page,
              info,
              `repair-${surface}-full-technical-evidence`,
            );
        });

for (const surface of ['source', 'chat'] as const) {
  test(`${surface} keeps the recovery already written in a legacy diagnosis`, async ({
    page,
  }) => {
    const { card } = await fixture(page, surface, 'zh', {
      status: 'failed',
      diagnosis:
        failures[0] + '\n\n## 下一步\n\n使用保留的连接范围核对本轮配置。',
      committed: false,
    });
    await expect(card.locator('.repair-summary')).toHaveCount(0);
    await expect(card.locator('.repair-next')).toContainText(
      '使用保留的连接范围核对本轮配置。',
    );
    await card.locator('.repair-disclosure > summary').click();
    await expect(card.getByText(failures[0], { exact: true })).toBeVisible();
  });
  test(`${surface} keeps an explicit authored report and its exact next step`, async ({
    page,
  }) => {
    const { card } = await fixture(page, surface, 'zh', {
      status: 'failed',
      diagnosis: failures[0],
      committed: false,
      report: {
        summary: '连接配置需要由维护者核对。',
        nextStep: '使用本轮授权范围核对连接。',
      },
    });
    await expect(card.locator('.repair-summary')).toHaveText(
      '连接配置需要由维护者核对。',
    );
    await expect(card.locator('.repair-next')).toContainText(
      '使用本轮授权范围核对连接。',
    );
  });
  test(`${surface} does not hide an unrelated source error as a model failure`, async ({
    page,
  }) => {
    const diagnosis = '修复失败：SOURCE_BODY_MISSING: 原文内容尚未取得';
    const { card } = await fixture(page, surface, 'zh', {
      status: 'failed',
      diagnosis,
      committed: false,
    });
    await expect(card.locator('.repair-summary')).toHaveText(diagnosis);
    await expect(card.locator('a[href="#settings/llm"]')).toHaveCount(0);
  });
  test(`${surface} a committed change keeps its verification failure and authored evidence`, async ({
    page,
  }) => {
    const { card } = await fixture(page, surface, 'zh', {
      status: 'failed',
      diagnosis: failures[0],
      committed: true,
    });
    await expect(card.locator('.repair-summary')).toHaveText(failures[0]);
    await expect(card.locator('a[href="#settings/llm"]')).toHaveCount(0);
  });
}

for (const surface of ['source', 'chat'] as const)
  for (const theme of ['light', 'dark'])
    zoomTest(
      `${surface} ${theme} native400percent keeps the recovery and full diagnosis reachable`,
      async ({ page, zoom }) => {
        await page.emulateMedia({ colorScheme: theme });
        const { card, writes } = await fixture(page, surface, 'en', {
          status: 'failed',
          diagnosis: failures[0],
          committed: false,
        });
        expect(await zoom(4)).toBeCloseTo(4, 8);
        const summary = card.locator('.repair-disclosure > summary');
        await summary.focus();
        await expectZoomControl(summary);
        await summary.press('Enter');
        await expect(
          card.getByText(failures[0], { exact: true }),
        ).toBeVisible();
        const link = card.locator('a[href="#settings/llm"]');
        await link.focus();
        await expectZoomControl(link);
        expect(writes).toEqual([]);
      },
    );

test('a configured chat repair layout displays only the ordered sections and always keeps the outcome',async({page})=>{
  const {card}=await fixture(page,'chat','zh',{
    status:'failed',diagnosis:'Original diagnosis',committed:false,
    report:{summary:'Original summary',nextStep:'Try the next step',reason:'verification_failed'},
  },['nextStep','summary']);
  await expect(card.locator('.chat-result-heading')).toBeVisible();
  await expect(card.locator('.repair-next + .repair-summary')).toHaveText('Original summary');
  await expect(card.locator('.repair-disclosure,.chat-result-actions')).toHaveCount(0);
});
