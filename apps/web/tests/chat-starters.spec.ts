import {
  zoomTest,
  nativeZoomScreenshot,
  expectZoomControl,
} from './browser-zoom';
import { auditAcrossThemes } from './accessibility-check';
import { expect, test } from '@playwright/test';

for (const width of [1440, 390])
  test(`chat starters guide topic creation and editing before sending at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const requests: Array<{ purpose?: string; message: string }> = [];
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/agent/chat/stream') {
        requests.push(route.request().postDataJSON());
        return route.fulfill({
          headers: {
            'content-type': 'text/event-stream',
            'x-vercel-ai-ui-message-stream': 'v1',
          },
          body:
            [
              { type: 'start', messageId: 'reply' },
              { type: 'text-start', id: 'text' },
              {
                type: 'text-delta',
                id: 'text',
                delta: '先查看现有配置，再讨论如何调整。',
              },
              { type: 'text-end', id: 'text' },
              { type: 'finish', finishReason: 'stop' },
            ]
              .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
              .join('') + 'data: [DONE]\n\n',
        });
      }
      if (path === '/api/overview' || path === '/api/sources/catalog')
        return route.fulfill({
          json: { sources: [], serverTime: new Date().toISOString() },
        });
      return route.fulfill({ json: { items: [] } });
    });
    await page.goto('/#chat');
    await expect(
      page.getByRole('heading', { name: '今天想完成什么？' }),
    ).toBeVisible();
    await expect(page.locator('.chat-starter')).toHaveCount(6);
    const input = page.locator('#chat-input');

    await page.getByRole('button', { name: '新建专题', exact: true }).click();
    await expect(
      page.getByRole('heading', { name: '创建你的专题' }),
    ).toBeVisible();
    await expect(input).toHaveValue('');
    await page.getByRole('button', { name: '填入输入模板' }).click();
    await expect(input).toHaveValue(/关注范围：\n使用场景：\n期望结果：/);
    await expect(input).toBeFocused();
    expect(requests).toHaveLength(0);

    await page.getByRole('button', { name: '帮我梳理专题需求' }).click();
    await expect(input).toHaveValue('帮我梳理专题需求');
    await page.getByRole('button', { name: '查看可复用的专题和任务' }).click();
    await expect(input).toHaveValue('查看可复用的专题和任务');
    expect(requests).toHaveLength(0);

    await input.fill('这是我手工补充的专题目标');
    await page.getByRole('button', { name: '填入输入模板' }).click();
    const dialog = page.getByRole('dialog', { name: '替换当前草稿？' });
    await dialog.getByRole('button', { name: '保留草稿' }).click();
    await expect(input).toHaveValue('这是我手工补充的专题目标');

    await page.getByRole('button', { name: '填入输入模板' }).click();
    await dialog.getByRole('button', { name: '替换草稿' }).click();
    await expect(input).toHaveValue(
      /^我想创建一个专题。\n关注范围：\n使用场景：\n期望结果：$/,
    );
    expect(requests).toHaveLength(0);

    await page.getByRole('button', { name: '所有开始方式' }).click();
    await page.getByRole('button', { name: '修改专题', exact: true }).click();
    await expect(page.getByRole('heading', { name: '修改专题' })).toBeVisible();
    await expect(input).toHaveAttribute('placeholder', /专题名称或链接/);
    await expect(input).toHaveValue('');
    await input.fill('技术观察，改成只收录国内的论文。');
    await page.locator('#chat-send').click();
    await expect(page.locator('#chat-messages')).toContainText(
      '先查看现有配置，再讨论如何调整。',
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      purpose: 'topic',
      message: expect.stringContaining('技术观察，改成只收录国内的论文。'),
    });
    expect(requests[0]?.message).toContain('本次任务：修改专题');

    await page.getByRole('button', { name: '新对话', exact: true }).click();
    await page
      .getByRole('button', { name: '工作流与数据', exact: true })
      .click();
    await expect(
      page.getByRole('button', { name: '查询数据与运行结果' }),
    ).toBeVisible();
    await page.getByRole('button', { name: '平台管理', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '分析模型用量' }),
    ).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });

for (const width of [390, 1440])
  for (const code of [
    'LLM_NOT_CONFIGURED',
    'LLM_PROFILE_NOT_FOUND',
    'NETWORK_ERROR',
  ])
    test(`${code} recovery preserves the creation request and newer draft at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      const requests: Array<{
        message: string;
        retry?: boolean;
        turnId: string;
      }> = [];
      let fail = true;
      await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.startsWith('/api/agent/conversations/'))
          return route.fulfill({
            status: 404,
            json: { error: 'CONVERSATION_NOT_FOUND' },
          });
        if (path === '/api/overview' || path === '/api/sources/catalog')
          return route.fulfill({
            json: { sources: [], serverTime: new Date().toISOString() },
          });
        if (path === '/api/settings')
          return route.fulfill({
            json: {
              language: 'zh',
              proxy: { configured: false },
              privateNetworkAllowlist: [],
            },
          });
        if (path === '/api/settings/llm')
          return route.fulfill({
            json: { llm: { profiles: [], routing: { rules: [] } } },
          });
        if (path === '/api/agent/chat/stream') {
          requests.push(route.request().postDataJSON());
          if (fail)
            return route.fulfill({
              status: 400,
              json: {
                error: code,
                message:
                  code === 'NETWORK_ERROR'
                    ? '连接失败（并非 LLM_NOT_CONFIGURED）'
                    : '请先检查 AI 模型配置',
              },
            });
          return route.fulfill({
            headers: {
              'content-type': 'text/event-stream',
              'x-vercel-ai-ui-message-stream': 'v1',
            },
            body:
              [
                { type: 'start', messageId: 'recovered' },
                { type: 'text-start', id: 'reply' },
                {
                  type: 'text-delta',
                  id: 'reply',
                  delta: '连接已恢复，继续确认你的来源需求。',
                },
                { type: 'text-end', id: 'reply' },
                { type: 'finish', finishReason: 'stop' },
              ]
                .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
                .join('') + 'data: [DONE]\n\n',
          });
        }
        return route.fulfill({ json: { items: [] } });
      });
      await page.goto('/#chat');
      await page
        .getByRole('button', { name: '接入数据来源', exact: true })
        .click();
      await page.locator('#chat-input').fill('请接入我关注的研究来源');
      await page.locator('#chat-send').click();
      await expect(page.locator('.chat-error')).toBeVisible();
      const setup = page.getByRole('button', {
        name: '配置 AI 模型',
        exact: true,
      });
      if (code === 'NETWORK_ERROR') {
        await expect(setup).toHaveCount(0);
        expect(requests).toHaveLength(1);
        return;
      }
      await expect(setup).toBeVisible();
      await setup.focus();
      await page.keyboard.press('Tab');
      await expect(
        page.getByRole('button', { name: '重试', exact: true }),
      ).toBeFocused();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
      ).toBe(false);
      await page.locator('#chat-input').fill('另外保留这个待发送的补充说明');
      await page.screenshot({
        path: info.outputPath('model-setup-recovery.png'),
      });
      if (code === 'LLM_NOT_CONFIGURED' && width === 1440)
        await auditAcrossThemes(page, info, 'chat-model-setup-recovery');
      await setup.click();
      await expect(page).toHaveURL(/#settings\/llm$/);
      await expect(page.locator('#settings-llm')).toBeVisible();
      await expect(
        page.locator('#settings-llm .llm-page-header h2'),
      ).toBeFocused();
      await expect(page.locator('#llm-add')).toBeEnabled();
      expect(requests).toHaveLength(1);
      await page.goBack();
      await expect(page.locator('#chat-page')).toBeVisible();
      await expect(page.locator('#chat-input')).toHaveValue(
        '另外保留这个待发送的补充说明',
      );
      await expect(setup).toBeFocused();
      await expect(setup).toBeInViewport({ ratio: 0.99 });
      await expect(page.locator('#chat-messages')).toContainText(
        '请接入我关注的研究来源',
      );
      fail = false;
      await page.getByRole('button', { name: '重试', exact: true }).click();
      await expect(page.locator('#chat-messages')).toContainText('连接已恢复');
      expect(requests).toHaveLength(2);
      expect(requests[1].message).toBe(requests[0].message);
      expect(requests[1].retry).toBe(true);
      expect(requests[1].turnId).toBe(requests[0].turnId);
      await expect(page.locator('#chat-input')).toHaveValue(
        '另外保留这个待发送的补充说明',
      );
      await expect(setup).toHaveCount(0);
    });

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(`${language} ${theme} native chat zoom`, () => {
      zoomTest.use({ colorScheme: theme });
      zoomTest(
        'native chat zoom retains a multiline draft and usable composer',
        async ({ page, zoom }, info) => {
          await page.addInitScript(
            (lang) => localStorage.setItem('ui_language', lang),
            language,
          );
          const submissions: string[] = [];
          await page.route('**/api/**', (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path === '/api/agent/chat/stream') {
              submissions.push(route.request().postDataJSON().message);
              return route.fulfill({
                headers: {
                  'content-type': 'text/event-stream',
                  'x-vercel-ai-ui-message-stream': 'v1',
                },
                body:
                  [
                    { type: 'start', messageId: 'zoom-reply' },
                    { type: 'text-start', id: 'zoom-text' },
                    {
                      type: 'text-delta',
                      id: 'zoom-text',
                      delta: '已收到缩放后的完整输入。',
                    },
                    { type: 'text-end', id: 'zoom-text' },
                    { type: 'finish', finishReason: 'stop' },
                  ]
                    .map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n')
                    .join('') + 'data: [DONE]\n\n',
              });
            }

            return route.fulfill({
              json:
                path === '/api/settings'
                  ? { language }
                  : path === '/api/overview' || path === '/api/sources/catalog'
                    ? { sources: [], serverTime: new Date().toISOString() }
                    : { items: [] },
            });
          });
          await page.goto('/#chat');
          const input = page.locator('#chat-input');
          const draft =
            '保留这一份对话草稿。\nKeep this draft across browser zoom.';
          await expect(input).toBeVisible();
          await input.fill(draft);
          for (const factor of [2, 4, 1]) {
            expect(await zoom(factor)).toBeCloseTo(factor, 6);
            await nativeZoomScreenshot(
              page,
              info.outputPath(`chat-zoom-before-${factor}.png`),
            );
            await expectZoomControl(input);
            await expect(input).toHaveValue(draft);
            await expect(page.locator('#chat-send')).toBeEnabled();
            if (factor === 4) {
              const send = page.locator('#chat-send');
              await send.focus();
              await expectZoomControl(send);
              await send.press('Enter');
              await expect(page.locator('#chat-messages')).toContainText(
                '已收到缩放后的完整输入。',
              );
              expect(submissions).toEqual([draft]);
              await input.fill(draft);
            }

            expect(
              await page.evaluate(() => document.documentElement.scrollWidth),
            ).toBe(await page.evaluate(() => innerWidth));
            await nativeZoomScreenshot(
              page,
              info.outputPath(`chat-zoom-${factor}.png`),
            );
          }
        },
      );
    });

test('a non-developer can start model adaptation and save a method without submitting a request', async ({
  page,
}) => {
  let writes = 0;
  await page.route('**/api/**', (route) => {
    if (route.request().method() !== 'GET') writes++;
    return route.fulfill({
      json: { items: [], sources: [], serverTime: new Date().toISOString() },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#chat');
  await page.getByRole('button', { name: '平台管理', exact: true }).click();
  await page
    .getByRole('button', { name: '接入或修复模型', exact: true })
    .click();
  await expect(page.getByText(/密钥只在系统设置里填写/)).toBeVisible();
  await page.getByRole('button', { name: '填入输入模板' }).click();
  await expect(page.locator('#chat-input')).toHaveValue(/接口文档/);
  await page.getByRole('button', { name: '所有开始方式' }).click();
  await page.getByRole('button', { name: '平台管理', exact: true }).click();
  await page.getByRole('button', { name: '保存常用做法', exact: true }).click();
  await page.getByRole('button', { name: '填入输入模板' }).click();
  await expect(page.locator('#chat-input')).toHaveValue(/按需使用的技能/);
  expect(writes).toBe(0);
});

test('published assistants load on demand as safe drafts alongside the application guide', async ({
  page,
}) => {
  const writes: string[] = [];
  let reads = 0;
  await page.route('**/api/**', (route) => {
    const request = route.request(),
      url = new URL(request.url());
    if (request.method() !== 'GET') writes.push(url.pathname);
    if (url.pathname === '/api/services') {
      reads++;
      expect(url.searchParams.get('starters')).toBe('1');
      return route.fulfill({
        json: {
          items: [
            {
              name: 'biz_estimate',
              title: '快速报价',
              starter: '输入件数 <img src=x onerror=alert(1)>',
            },
          ],
          nextOffset: null,
        },
      });
    }
    return route.fulfill({
      json: { items: [], sources: [], serverTime: new Date().toISOString() },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#chat');
  const group = page.getByRole('button', { name: '工作流与数据', exact: true });
  await expect(group).toBeVisible();
  expect(reads).toBe(0);
  await group.click();
  const starter = page.getByRole('button', { name: '快速报价', exact: true });
  await expect(starter).toBeVisible();
  await expect(starter.locator('img')).toHaveCount(0);
  await starter.click();
  await expect(page.locator('#chat-input')).toHaveValue(/biz_estimate/);
  await page.getByRole('button', { name: '创建业务应用', exact: true }).click();
  await page.getByRole('button', { name: '填入输入模板' }).click();
  await expect(page.locator('#chat-input')).toHaveValue(/通常会提供的信息/);
  expect(writes).toEqual([]);
});
