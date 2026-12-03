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
      if (path === '/api/overview')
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
      const requests: Array<{ message: string; retry?: boolean }> = [];
      let fail = true;
      await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/overview')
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
      expect(requests[1].retry).toBeUndefined();
      await expect(page.locator('#chat-input')).toHaveValue(
        '另外保留这个待发送的补充说明',
      );
      await expect(setup).toHaveCount(0);
    });
