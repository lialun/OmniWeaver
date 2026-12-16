import { auditAcrossThemes } from './accessibility-check';
import { openNavigation } from './navigation';
import { test, expect } from '@playwright/test';

test('internal AI chat streams UIMessage parts, tools, markdown and usage', async ({
  page,
}, info) => {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              kind: 'internal_chat',
              status: 'completed',
              title: '列出失败的来源',
              sourceId: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 2,
            },
          ],
        }),
      });
    if (url.pathname === '/api/agent/chat/stream') {
      const chunks = [
        {
          type: 'start',
          messageId: '44444444-4444-4444-8444-444444444444',
        },
        { type: 'start-step' },
        { type: 'reasoning-start', id: 'reasoning-0' },
        {
          type: 'reasoning-delta',
          id: 'reasoning-0',
          delta: '先看失败的来源。',
        },
        { type: 'reasoning-end', id: 'reasoning-0' },
        {
          type: 'tool-input-start',
          toolCallId: 'call-1',
          toolName: 'sources_list',
        },
        {
          type: 'tool-input-available',
          toolCallId: 'call-1',
          toolName: 'sources_list',
          input: { apiKey: 'super-secret' },
        },
        {
          type: 'tool-output-available',
          toolCallId: 'call-1',
          output: { items: [] },
        },
        { type: 'text-start', id: 'text-0' },
        {
          type: 'text-delta',
          id: 'text-0',
          delta:
            '收到：**没有失败来源**。\n\n| 指标 | 数量 |\n| --- | --- |\n| 来源 | 3 |\n| 失败 | 0 |\n\n```js\nconst ok = true;\n```',
        },
        { type: 'text-end', id: 'text-0' },
        { type: 'finish-step' },
        {
          type: 'finish',
          finishReason: 'stop',
          messageMetadata: {
            model: 'test-model',
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
            },
            contextBytes: 2048,
            skills: ['omniweaver-overview', 'omniweaver-repair-source'],
            status: 'completed',
          },
        },
      ];
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': '33333333-3333-4333-8333-333333333333',
        },
        body:
          chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
          'data: [DONE]\n\n',
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  await expect(page.locator('#chat-page')).toBeVisible();
  await expect(page.locator('#chat-conversations')).toContainText(
    '列出失败的来源',
  );
  await page.locator('#chat-input').fill('列出失败的来源');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-messages')).toContainText(
    '收到：没有失败来源。',
  );
  await expect(page.locator('#chat-messages strong')).toContainText(
    '没有失败来源',
  );
  await expect(page.locator('#chat-stop')).toBeHidden();
  await expect(page.locator('.chat-activity')).toContainText('执行过程');
  await expect(page.locator('.chat-activity')).toContainText(
    '1 段思考 · 1 个工具',
  );
  await expect(page.locator('.chat-activity')).not.toHaveAttribute('open', '');
  await expect(page.locator('.chat-reasoning')).not.toBeVisible();
  await expect(page.locator('.chat-tool').first()).not.toBeVisible();
  await page.locator('.chat-activity > summary').click();
  await expect(page.locator('.chat-reasoning')).toBeVisible();
  await expect(page.locator('.chat-tool').first()).toBeVisible();
  await expect(page.locator('.chat-activity')).toContainText('sources_list');
  await expect(page.locator('.chat-activity')).toContainText('参数');
  await expect(page.locator('.chat-activity')).toContainText('结果');
  const table = page.locator('.chat-markdown table').last();
  await expect(table).toBeVisible();
  expect(
    await table
      .locator('td')
      .first()
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return `${style.borderTopWidth} ${style.borderTopStyle}`;
      }),
  ).toBe('1px solid');
  await expect(page.locator('.chat-copy').first()).toBeVisible();
  await expect(page.locator('#chat-messages')).toContainText('[redacted]');
  await expect(page.locator('#chat-messages')).not.toContainText(
    'super-secret',
  );
  await expect(page.locator('#chat-messages')).toContainText('缓存 0 (0%)');
  await expect(page.locator('#chat-messages')).toContainText('↑ 100');
  await expect(page.locator('#chat-messages')).toContainText('↓ 20');
  await expect(page.locator('#chat-cost')).toContainText('本会话');
  await auditAcrossThemes(page, info, 'chat-response-and-evidence');
});

test('internal AI chat retries a failed turn without duplicating the user message', async ({
  page,
}) => {
  const conversationId = '55555555-5555-4555-8555-555555555555';
  let attempts = 0;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (url.pathname === `/api/agent/conversations/${conversationId}`) return route.fulfill({json:{id:conversationId,kind:'internal_chat',status:'failed',messageCount:0,messages:[]}});
    if (url.pathname === '/api/agent/chat/stream') {
      attempts += 1;
      if (attempts === 1)
        return route.fulfill({
          status: 500,
          headers: { 'x-conversation-id': conversationId },
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'AGENT_FAILED',
            message: 'temporary provider failure',
          }),
        });
      const chunks = [
        { type: 'start', messageId: '66666666-6666-4666-8666-666666666666' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-0' },
        { type: 'text-delta', id: 'text-0', delta: '重试成功。' },
        { type: 'text-end', id: 'text-0' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ];
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': conversationId,
        },
        body:
          chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
          'data: [DONE]\n\n',
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  await page.locator('#chat-input').fill('重试我');
  await page.locator('#chat-send').click();
  await expect(page.locator('.chat-error')).toContainText(
    'temporary provider failure',
  );
  await page.locator('#chat-input').fill('这是稍后再发送的新问题');
  await page.locator('[data-chat-retry]').click();
  await expect(page.locator('#chat-messages')).toContainText('重试成功。');
  await expect(page.locator('.chat-message.user')).toHaveCount(1);
  await expect(page.locator('#chat-input')).toHaveValue(
    '这是稍后再发送的新问题',
  );
});

test('incremental chat rendering preserves existing message nodes', async ({
  page,
}) => {
  let turn = 0;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (url.pathname === '/api/agent/chat/stream') {
      turn += 1;
      const text = `第 ${turn} 次回答`;
      const chunks = [
        {
          type: 'start',
          messageId: `7777777${turn}-7777-4777-8777-777777777777`,
        },
        { type: 'start-step' },
        { type: 'text-start', id: `text-${turn}` },
        { type: 'text-delta', id: `text-${turn}`, delta: text },
        { type: 'text-end', id: `text-${turn}` },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ];
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': '88888888-8888-4888-8888-888888888888',
        },
        body:
          chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
          'data: [DONE]\n\n',
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  await page.locator('#chat-input').fill('第一次');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-stop')).toBeHidden();
  const firstUser = await page
    .locator('.chat-message.user')
    .first()
    .elementHandle();
  expect(firstUser).not.toBeNull();
  await page.locator('#chat-input').fill('第二次');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-stop')).toBeHidden();
  await expect(page.locator('#chat-messages')).toContainText('第 2 次回答');
  expect(
    await firstUser!.evaluate(
      (element) => element === document.querySelector('.chat-message.user'),
    ),
  ).toBe(true);
});

test('a failed stream keeps the reason behind a marker and offers retry', async ({
  page,
}) => {
  const conversationId = '99999999-9999-4999-8999-999999999999';
  let attempts = 0;
  let submitted: {turnId:string;message:string};
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (url.pathname === `/api/agent/conversations/${conversationId}`) return route.fulfill({json:{id:conversationId,kind:'internal_chat',status:'failed',messageCount:2,messages:[{role:'user',content:{uiMessage:{id:submitted.turnId,role:'user',parts:[{type:'text',text:submitted.message}]}}},{role:'assistant',content:{uiMessage:{id:'aaaaaaa1-1111-4111-8111-111111111111',role:'assistant',parts:[],metadata:{status:'failed',error:'模型请求失败（HTTP 429）'}}}}]}});
    if (url.pathname === '/api/agent/chat/stream') {
      submitted = route.request().postDataJSON();
      attempts += 1;
      const headers = {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
        'x-conversation-id': conversationId,
      };
      if (attempts === 1) {
        const chunks = [
          { type: 'start', messageId: 'aaaaaaa1-1111-4111-8111-111111111111' },
          { type: 'start-step' },
          { type: 'reasoning-start', id: 'reasoning-0' },
          { type: 'reasoning-delta', id: 'reasoning-0', delta: '先列技能。' },
          { type: 'reasoning-end', id: 'reasoning-0' },
          {
            type: 'tool-input-start',
            toolCallId: 'call-1',
            toolName: 'skills_list',
          },
          {
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'skills_list',
            input: {},
          },
          {
            type: 'tool-output-available',
            toolCallId: 'call-1',
            output: '{"items":[]}',
          },
          { type: 'error', errorText: '模型请求失败（HTTP 429）' },
        ];
        return route.fulfill({
          status: 200,
          headers,
          body:
            chunks
              .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
              .join('') + 'data: [DONE]\n\n',
        });
      }
      const chunks = [
        { type: 'start', messageId: 'aaaaaaa2-2222-4222-8222-222222222222' },
        { type: 'start-step' },
        { type: 'text-start', id: 'text-0' },
        { type: 'text-delta', id: 'text-0', delta: '重试成功。' },
        { type: 'text-end', id: 'text-0' },
        { type: 'finish-step' },
        { type: 'finish', finishReason: 'stop' },
      ];
      return route.fulfill({
        status: 200,
        headers,
        body:
          chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
          'data: [DONE]\n\n',
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  await page.locator('#chat-input').fill('列一下技能');
  await page.locator('#chat-send').click();
  const failed = page.locator('.chat-failure').first();
  await expect(failed).toBeVisible();
  await expect(failed).toHaveAttribute('title', '模型请求失败（HTTP 429）');
  await expect(page.locator('.chat-failed-label').first()).toHaveText('失败');
  await expect(page.locator('.chat-error')).toHaveCount(0);
  await expect(page.locator('#chat-messages')).not.toContainText(
    '模型没有返回文本',
  );
  await page.locator('[data-chat-retry]').click();
  await expect(page.locator('#chat-messages')).toContainText('重试成功。');
  await expect(page.locator('.chat-message.user')).toHaveCount(1);
  await expect(page.locator('.chat-failure')).toHaveCount(0);
});

test('a persisted failed turn shows its stored reason on hover', async ({
  page,
}) => {
  const conversationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await page.addInitScript((id) => {
    localStorage.setItem('omniweaver.chatConversation', id);
  }, conversationId);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (url.pathname === `/api/agent/conversations/${conversationId}`)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          messages: [
            {
              role: 'user',
              content: {
                uiMessage: {
                  id: 'aaaaaaaa-0000-4000-8000-000000000001',
                  role: 'user',
                  parts: [{ type: 'text', text: '你都支持哪些 skills' }],
                },
              },
            },
            {
              role: 'assistant',
              content: {
                uiMessage: {
                  id: 'aaaaaaaa-0000-4000-8000-000000000002',
                  role: 'assistant',
                  parts: [
                    { type: 'step-start' },
                    {
                      type: 'reasoning',
                      id: 'reasoning-0',
                      text: '先列出技能。',
                      state: 'done',
                    },
                  ],
                  metadata: {
                    model: 'fixture',
                    status: 'failed',
                    error: '模型请求失败（HTTP 429）',
                  },
                },
              },
            },
          ],
        }),
      });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  const failed = page.locator('.chat-failure').first();
  await expect(failed).toBeVisible();
  await expect(failed).toHaveAttribute('title', '模型请求失败（HTTP 429）');
  await expect(page.locator('[data-chat-retry]')).toBeVisible();
  await expect(page.locator('.chat-error')).toHaveCount(0);
});

test('switching conversations while a stream runs keeps both sessions alive', async ({
  page,
}) => {
  const conversationA = '11111111-aaaa-4aaa-8aaa-111111111111';
  const conversationB = '22222222-bbbb-4bbb-8bbb-222222222222';
  let releaseA: (() => void) | undefined;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const conversation = (id: string, title: string) => ({
    id,
    kind: 'internal_chat',
    status: 'completed',
    title,
    sourceId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messageCount: 2,
  });
  const history = (text: string) => ({
    messages: [
      {
        role: 'user',
        content: {
          uiMessage: {
            id: cryptoLabel(text, 'user'),
            role: 'user',
            parts: [{ type: 'text', text: `${text} 的问题` }],
          },
        },
      },
      {
        role: 'assistant',
        content: {
          uiMessage: {
            id: cryptoLabel(text, 'assistant'),
            role: 'assistant',
            parts: [{ type: 'text', text: `${text} 的历史回答` }],
          },
        },
      },
    ],
  });
  const cryptoLabel = (text: string, role: string) =>
    `${role}-${text.replace(/\s/g, '')}`;
  const stream = (answer: string) => {
    const chunks = [
      { type: 'start', messageId: `stream-${answer}` },
      { type: 'start-step' },
      { type: 'text-start', id: 'text-0' },
      { type: 'text-delta', id: 'text-0', delta: answer },
      { type: 'text-end', id: 'text-0' },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' },
    ];
    return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
  };
  await page.addInitScript((id) => {
    localStorage.setItem('omniweaver.chatConversation', id);
  }, conversationA);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            conversation(conversationA, '会话 A'),
            conversation(conversationB, '会话 B'),
          ],
        }),
      });
    if (url.pathname === `/api/agent/conversations/${conversationA}`)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(history('A')),
      });
    if (url.pathname === `/api/agent/conversations/${conversationB}`)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(history('B')),
      });
    if (url.pathname === '/api/agent/chat/stream') {
      const input = route.request().postDataJSON() as {
        conversationId?: string;
      };
      const answer =
        input.conversationId === conversationA ? 'A 的新回答' : 'B 的新回答';
      if (input.conversationId === conversationA) await gateA;
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-vercel-ai-ui-message-stream': 'v1',
          'x-conversation-id': input.conversationId ?? conversationB,
        },
        body: stream(answer),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  await expect(page.locator('#chat-messages')).toContainText('A 的历史回答');
  await page.locator('#chat-input').fill('继续 A');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-stop')).toBeVisible();
  // Switching must not be blocked while A is still streaming.
  await page.locator(`[data-conversation="${conversationB}"]`).click();
  await expect(page.locator('#chat-messages')).toContainText('B 的历史回答');
  await expect(page.locator('#chat-messages')).not.toContainText(
    'A 的历史回答',
  );
  await expect(page.locator('#chat-stop')).toBeHidden();
  // B can stream while A is still pending.
  await page.locator('#chat-input').fill('问 B');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-messages')).toContainText('B 的新回答');
  releaseA!();
  await expect(page.locator('#chat-messages')).not.toContainText('A 的新回答');
  // Back to A: the background answer is intact and the user turn is not duplicated.
  await page.locator(`[data-conversation="${conversationA}"]`).click();
  await expect(page.locator('#chat-messages')).toContainText('A 的新回答');
  await expect(page.locator('#chat-messages')).toContainText('A 的历史回答');
  await expect(
    page.locator('.chat-message.user').filter({ hasText: '继续 A' }),
  ).toHaveCount(1);
});

test('auto-repair conversations render their stored records', async ({
  page,
}) => {
  const conversationId = '33333333-cccc-4ccc-8ccc-333333333333';
  const sourceId = '44444444-dddd-4ddd-8ddd-444444444444';
  await page.addInitScript((id) => {
    localStorage.setItem('omniweaver.chatConversation', id);
  }, conversationId);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          sources: [],
          serverTime: new Date().toISOString(),
        }),
      });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              id: conversationId,
              kind: 'auto_repair',
              status: 'failed',
              // Older rows embed the source id; the list shows the name instead.
              title: `自动修复 ${sourceId}`,
              sourceId,
              sourceName: '示例源',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 3,
            },
          ],
        }),
      });
    if (url.pathname === `/api/agent/conversations/${conversationId}`)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          messages: [
            {
              role: 'user',
              content: {
                failureCode: 'SOURCE_FAILED',
                failureMessage: '采集失败：站点返回 404',
              },
            },
            {
              role: 'system',
              content: {
                repairPrompt: {
                  system: 'REPAIR SYSTEM PROMPT\nContract: fixture',
                  user: 'Source metadata:\n{"name":"示例源"}',
                  tools: ['sources_get', 'runs_list'],
                },
              },
            },
            {
              role: 'assistant',
              content: {
                outcome: 'unfixable',
                diagnosis: '站点结构已变更，需要人工确认入口地址。',
                model: 'fixture',
              },
            },
          ],
        }),
      });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'AI 对话' }).click();
  await expect(page.locator('#chat-conversations')).toContainText(
    '自动修复 示例源',
  );
  await expect(page.locator('#chat-conversations')).not.toContainText(sourceId);
  const prompt = page.locator('#chat-prompt');
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText('本次修复使用的 Prompt');
  await expect(prompt).toContainText('sources_get');
  const promptText = prompt.locator('pre').first();
  await expect(promptText).toBeHidden();
  await prompt.locator('summary').click();
  await expect(promptText).toBeVisible();
  await expect(promptText).toContainText('REPAIR SYSTEM PROMPT');
  await expect(prompt.locator('pre').nth(1)).toContainText('Source metadata:');
  const messages = page.locator('#chat-messages');
  await expect(messages).toContainText('来源失败');
  await expect(messages).toContainText('SOURCE_FAILED');
  await expect(messages).toContainText('采集失败：站点返回 404');
  await expect(messages.locator('.chat-result')).toContainText(
    '本轮未恢复采集',
  );
  await expect(messages.locator('.repair-attempts')).toContainText(
    '未保存可核对的工具尝试',
  );
  await expect(messages).toContainText(
    '站点结构已变更，需要人工确认入口地址。',
  );
  await expect(messages).not.toContainText('[object Object]');
  await expect(page.locator('#chat-form')).toBeHidden();
  await expect(page.locator('#chat-note')).toContainText('只读');
});

for (const width of [1280, 390]) {
  test(`repair history shows readable messages and live progress at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const id = '33333333-cccc-4ccc-8ccc-333333333333';
    let finished = false;
    await page.addInitScript(
      (id) => localStorage.setItem('omniweaver.chatConversation', id),
      id,
    );
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const json = (body: unknown) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      if ((path === '/api/overview' || path === '/api/sources/catalog'))
        return json({ sources: [], serverTime: new Date().toISOString() });
      if (path === '/api/agent/conversations')
        return json({
          items: [
            {
              id,
              kind: 'auto_repair',
              status: finished ? 'completed' : 'running',
              title: '修复 示例来源',
              sourceId: null,
              updatedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              messageCount: finished ? 4 : 2,
            },
          ],
        });
      if (path === `/api/agent/conversations/${id}`)
        return json({
          messages: [
            {
              id: 'request',
              role: 'user',
              content: {
                text: '请修复数据源「示例来源」。\n\n最近采集失败：列表结构已变化。',
                failureCode: 'SOURCE_SCHEMA_CHANGED',
              },
            },
            {
              id: 'evidence',
              role: 'assistant',
              content: {
                uiMessage: {
                  id: 'evidence',
                  role: 'assistant',
                  parts: [
                    {
                      type: 'dynamic-tool',
                      toolCallId: 'lookup',
                      toolName: 'sources_get',
                      state: 'output-available',
                      input: { id: 'source' },
                      output: {
                        evidence: '已确认当前入口',
                        apiKey: 'never-display-this',
                      },
                    },
                    {
                      type: 'text',
                      text: '已核对当前来源，正在预览候选修复。',
                    },
                  ],
                },
              },
            },
            ...(finished
              ? [
                  {
                    id: 'candidate',
                    role: 'assistant',
                    content: {
                      outcome: 'candidate',
                      diagnosis: '已依据实际接口修正列表解析。',
                      code: 'export default async function collect() { return []; }',
                    },
                  },
                  {
                    id: 'result',
                    role: 'assistant',
                    content: {
                      status: 'succeeded',
                      diagnosis: '正式采集验证通过。',
                      committed: true,
                      runId: 'verified-run',
                    },
                  },
                ]
              : []),
          ],
        });
      return json({});
    });
    await page.goto('/');
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    const messages = page.locator('#chat-messages');
    await expect(messages).toContainText('请修复数据源「示例来源」');
    await expect(messages).toContainText('列表结构已变化');
    await expect(messages).toContainText('正在预览候选修复');
    await messages.locator('.chat-activity > summary').click();
    await messages.locator('.chat-tool > summary').click();
    await expect(messages).toContainText('已确认当前入口');
    await expect(messages).not.toContainText('never-display-this');
    finished = true;
    await expect(messages).toContainText('正式采集验证通过', { timeout: 8000 });
    await expect(messages).toContainText('来源修改已保存');
    await expect(messages).toContainText('verified-run');
    await expect(messages.locator('pre code')).toContainText(
      'export default async function collect',
    );
    await expect(
      messages.locator('[data-message="evidence"] .chat-tool'),
    ).toHaveAttribute('open', '');
    await expect(messages.locator('[data-message="request"]')).toHaveCount(1);
    const dimensions = await messages.evaluate((element) => ({
      width: element.clientWidth,
      content: element.scrollWidth,
    }));
    expect(dimensions.content).toBeLessThanOrEqual(dimensions.width + 1);
    await page.reload();
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    await expect(messages).toContainText('请修复数据源「示例来源」');
    await expect(messages).toContainText('正式采集验证通过');
  });
}

for (const width of [1280, 390]) {
  test(`fragmented historical repair becomes one turn with one result and a contextual follow-up at ${width}px`, async ({
    page,
  }) => {
    const id = '77777777-7777-4777-8777-777777777777';
    const sourceId = '88888888-8888-4888-8888-888888888888';
    const diagnosis =
      '已核对入口和历史链接，均返回 404。本次未修改来源，需要确认新的官方入口。';
    const records: Array<{ id: string; role: string; content: unknown }> = [
      {
        id: 'request',
        role: 'user',
        content: { text: '请修复数据源「示例来源」。' },
      },
      {
        id: 'start',
        role: 'assistant',
        content: {
          text: '正在读取当前采集代码、近期运行和已采集内容，调查失败原因。',
        },
      },
    ];
    const names = [
      'sources_get',
      'browser_session_open',
      'browser_navigate',
      'browser_find',
      'browser_navigate',
      'browser_navigate',
    ];
    for (const [index, name] of names.entries())
      records.push(
        {
          id: `start-${index}`,
          role: 'assistant',
          content: { text: `调用调研工具：\`${name}\`` },
        },
        {
          id: `tool-${index}`,
          role: 'assistant',
          content: {
            uiMessage: {
              id: `tool-${index}`,
              role: 'assistant',
              parts: [
                {
                  type: 'dynamic-tool',
                  toolCallId: `call-${index}`,
                  toolName: name,
                  input: { url: 'https://fixture.example/feed' },
                  state: 'output-available',
                  output: { status: 404 },
                },
                {
                  type: 'text',
                  text: `调研工具 \`${name}\` 已完成，可展开查看参数和结果。`,
                },
              ],
            },
          },
        },
        {
          id: `round-${index}`,
          role: 'assistant',
          content: { text: `正在执行第 ${index + 1} 轮 AI 调查。` },
        },
      );
    records.push(
      {
        id: 'candidate',
        role: 'assistant',
        content: { outcome: 'unfixable', diagnosis },
      },
      {
        id: 'result',
        role: 'assistant',
        content: {
          status: 'unfixable',
          diagnosis,
          committed: false,
          runId: null,
        },
      },
    );
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(
      (id) => localStorage.setItem('omniweaver.chatConversation', id),
      id,
    );
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      const json = (body: unknown) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      if ((path === '/api/overview' || path === '/api/sources/catalog'))
        return json({ sources: [], serverTime: new Date().toISOString() });
      if (path === '/api/agent/conversations')
        return json({
          items: [
            {
              id,
              kind: 'auto_repair',
              sourceId,
              sourceName: '示例来源',
              title: '自动修复 示例来源',
              status: 'failed',
              updatedAt: new Date().toISOString(),
              messageCount: records.length,
            },
          ],
        });
      if (path === `/api/agent/conversations/${id}`)
        return json({ messages: records });
      return json({});
    });
    await page.goto('/');
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    const messages = page.locator('#chat-messages');
    await expect(messages.locator('.chat-message.assistant')).toHaveCount(1);
    await expect(messages.locator('.chat-result')).toHaveCount(1);
    await expect(messages.locator('.chat-result')).toContainText(
      '本轮未恢复采集',
    );
    await expect(messages.locator('.chat-result')).toContainText('建议操作');
    await expect(messages.locator('.chat-result')).not.toContainText(
      '未保存修复代码',
    );
    await expect(messages.locator('.repair-attempts li')).toHaveCount(6);
    await expect(messages.locator('.repair-attempts')).toBeHidden();
    await messages.locator('.repair-evidence > summary').click();
    await expect(messages.locator('.repair-attempts')).toBeVisible();
    await expect(messages.locator('.chat-result .repair-summary')).toHaveText(
      diagnosis,
    );
    await expect(messages.locator('.chat-tool')).toHaveCount(6);
    await expect(messages.locator('.chat-tool').first()).toBeHidden();
    await messages.locator('.chat-activity > summary').click();
    await expect(messages.locator('.chat-tool').first()).toBeVisible();
    await expect(messages.locator('.chat-tool-result-note').first()).toHaveText(
      'HTTP 404',
    );
    await messages.locator('.chat-tool > summary').first().click();
    await expect(messages.locator('.chat-tool-code').first()).toContainText(
      'sources_get',
    );
    const dimensions = await messages.evaluate((el) => ({
      width: el.clientWidth,
      content: el.scrollWidth,
    }));
    expect(dimensions.content).toBeLessThanOrEqual(dimensions.width + 1);
    await messages.locator('[data-chat-followup]').click();
    await expect(page.locator('#chat-form')).toBeVisible();
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(sourceId));
    await expect(page.locator('#chat-input')).toHaveValue(new RegExp(id));
    await expect(page.locator('#chat-input')).toHaveValue(
      new RegExp('我的补充指导'),
    );
    await expect(page.locator('#chat-input')).toHaveValue(
      new RegExp('本次未修改来源'),
    );
    await expect(page.locator('#chat-input')).toBeFocused();
  });
}

test('an interrupted conversation remains stopped after reload and accepts a continuation', async ({
  page,
}) => {
  const id = '88888888-8888-4888-8888-888888888888';
  await page.addInitScript(
    (id) => localStorage.setItem('omniweaver.chatConversation', id),
    id,
  );
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (value: unknown) => route.fulfill({ json: value });
    const c = {
      id,
      kind: 'internal_chat',
      status: 'aborted',
      title: '已中止的调研',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messageCount: 2,
      sourceId: null,
    };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (path === '/api/agent/conversations') return json({ items: [c] });
    if (path === `/api/agent/conversations/${id}`)
      return json({
        ...c,
        messages: [
          {
            role: 'user',
            content: {
              uiMessage: {
                id: 'u',
                role: 'user',
                parts: [{ type: 'text', text: '调研来源。' }],
              },
            },
          },
          {
            role: 'assistant',
            content: {
              uiMessage: {
                id: 'a',
                role: 'assistant',
                metadata: { status: 'aborted' },
                parts: [
                  {
                    type: 'tool-browser_evaluate',
                    toolCallId: 'pending',
                    state: 'input-available',
                    input: {},
                  },
                ],
              },
            },
          },
        ],
      });
    return json({});
  });
  await page.goto('/');
  await openNavigation(page);
  await page.locator('#nav-chat').click();
  await expect(page.locator('.chat-conv-meta')).toContainText('已中止');
  await expect(page.locator('.chat-activity.running')).toHaveCount(0);
  await page.locator('#chat-input').fill('先核对上次结果，再继续。');
  await expect(page.locator('#chat-send')).toBeEnabled();
});

test('a reloaded running internal conversation refreshes its checkpoint and keeps open evidence', async ({
  page,
}) => {
  const id = '99999999-9999-4999-8999-999999999999';
  let finished = false;
  await page.addInitScript(
    (id) => localStorage.setItem('omniweaver.chatConversation', id),
    id,
  );
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (value: unknown) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(value),
      });
    const conversation = {
      id,
      kind: 'internal_chat',
      title: '检查已有来源',
      status: finished ? 'completed' : 'running',
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      messageCount: 2,
      sourceId: null,
    };
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return json({ sources: [], serverTime: new Date().toISOString() });
    if (path === '/api/agent/conversations')
      return json({ items: [conversation] });
    if (path === `/api/agent/conversations/${id}`)
      return json({
        ...conversation,
        messages: [
          {
            id: 'user-checkpoint',
            role: 'user',
            content: {
              uiMessage: {
                id: 'user-checkpoint',
                role: 'user',
                parts: [{ type: 'text', text: '核对已有来源。' }],
              },
            },
          },
          {
            id: 'assistant-checkpoint',
            role: 'assistant',
            content: {
              uiMessage: {
                id: 'assistant-checkpoint',
                role: 'assistant',
                metadata: { status: finished ? 'completed' : 'running' },
                parts: [
                  {
                    type: 'tool-sources_list',
                    toolCallId: 'existing-read',
                    state: 'output-available',
                    input: {},
                    output: '{"items":[{"name":"已保存的示例来源"}]}',
                  },
                  ...(finished
                    ? [{ type: 'text', text: '核对完成，没有重复创建来源。' }]
                    : []),
                ],
              },
            },
          },
        ],
      });
    return json({});
  });
  await page.goto('/');
  await openNavigation(page);
  await page.locator('#nav-chat').click();
  await expect(page.locator('.chat-activity.running')).toBeVisible();
  await page.locator('#chat-input').fill('后续指导');
  await expect(page.locator('#chat-send')).toBeDisabled();
  await page.locator('.chat-activity > summary').click();
  await page.locator('.chat-tool > summary').click();
  finished = true;
  await expect(page.locator('#chat-messages')).toContainText(
    '核对完成，没有重复创建来源。',
    { timeout: 8000 },
  );
  await expect(page.locator('.chat-tool')).toHaveAttribute('open', '');
  await expect(page.locator('#chat-send')).toBeEnabled();
  await expect(page.locator('.chat-message.user')).toHaveCount(1);
  await expect(page.locator('.chat-message.assistant')).toHaveCount(1);
});

for (const [label, diagnosis, statusLabel, showModelSettings] of [
  [
    'current restart',
    '## 结论\n\n本轮调查因平台后端重启而中断，不能认定代理或模型故障。\n\n## 建议处理\n\n平台维护者安排稳定运行窗口。',
    '诊断未完成 · 服务重启',
    false,
  ],
  [
    'historical restart mention',
    '## 结论\n\n目标资源当前返回 404。此前有 SERVICE_RESTARTED 中断，本轮已取得新证据。',
    '修复执行失败',
    false,
  ],
  [
    'missing model configuration',
    '修复失败：LLM_NOT_CONFIGURED: 请先配置 AI 模型',
    'AI 诊断未执行 · 模型配置缺失',
    true,
  ],
] as const)
  test(`repair result distinguishes ${label} from a source diagnosis`, async ({
    page,
  }) => {
    const id = 'b7d2296b-aa25-49b1-83e3-74610a5db123';
    const sourceId = 'b272ebd1-d5a7-46dd-91ab-b2ccb281942c';
    await page.addInitScript(
      (id) => localStorage.setItem('omniweaver.chatConversation', id),
      id,
    );
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      const summary = {
        id,
        kind: 'auto_repair',
        sourceId,
        title: '修复结果',
        status: 'failed',
        updatedAt: new Date().toISOString(),
        messageCount: 1,
      };
      const result = {
        status: 'failed',
        sourceId,
        diagnosis,
        committed: false,
        runId: null,
      };
      const body =
        (path === '/api/overview' || path === '/api/sources/catalog')
          ? { sources: [], serverTime: new Date().toISOString() }
          : path === '/api/agent/conversations'
            ? { items: [summary] }
            : path === `/api/agent/conversations/${id}`
              ? {
                  ...summary,
                  messages: [
                    {
                      role: 'assistant',
                      content: {
                        uiMessage: {
                          id: 'result',
                          role: 'assistant',
                          parts: [
                            { type: 'data-repair-result', data: result },
                            { type: 'text', text: diagnosis },
                          ],
                          metadata: { status: 'failed' },
                        },
                      },
                    },
                  ],
                }
              : {};
      return route.fulfill({ json: body });
    });
    await page.goto('/');
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    await expect(page.locator('.chat-result')).toContainText(statusLabel);
    await expect(page.locator('.chat-result a[href="#settings/llm"]')).toHaveCount(Number(showModelSettings));
  });

test('an entry-only repair shows the proposed URL and saved changes without claiming a code rewrite', async ({
  page,
}) => {
  const id = 'ec2d38fa-ea30-4d9b-862d-c5b0b0e2c55c';
  const sourceId = '149d698f-c19d-489b-a51f-bb7d4154d9db';
  const url = 'https://publisher.example/current-feed.xml';
  const diagnosis =
    '## 结论\n\n同一频道的新入口已通过正式采集验证，条目身份保持一致。';
  const result = {
    status: 'succeeded',
    sourceId,
    diagnosis,
    committed: true,
    runId: 'verified-entry-run',
  };
  await page.addInitScript(
    (id) => localStorage.setItem('omniweaver.chatConversation', id),
    id,
  );
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const body =
      (path === '/api/overview' || path === '/api/sources/catalog')
        ? { sources: [], serverTime: new Date().toISOString() }
        : path === '/api/agent/conversations'
          ? {
              items: [
                {
                  id,
                  sourceId,
                  kind: 'auto_repair',
                  title: '频道迁移',
                  status: 'completed',
                  updatedAt: new Date().toISOString(),
                  messageCount: 1,
                },
              ],
            }
          : path === `/api/agent/conversations/${id}`
            ? {
                messages: [
                  {
                    role: 'assistant',
                    content: {
                      uiMessage: {
                        id: 'entry-result',
                        role: 'assistant',
                        metadata: { status: 'completed' },
                        parts: [
                          {
                            type: 'data-repair-candidate',
                            data: {
                              outcome: 'candidate',
                              diagnosis: '已核实官方新入口。',
                              url,
                            },
                          },
                          { type: 'data-repair-result', data: result },
                          { type: 'text', text: diagnosis },
                        ],
                      },
                    },
                  },
                ],
              }
            : {};
    return route.fulfill({ json: body });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.locator('#nav-chat').click();
  await expect(page.locator('.chat-result')).toContainText('来源修改已保存');
  await expect(page.locator('.chat-result')).not.toContainText(
    '修复代码已保存',
  );
  await page.locator('.chat-activity > summary').click();
  await expect(page.locator('.chat-candidate')).toContainText('候选来源入口');
  await expect(page.locator('.chat-candidate a')).toHaveAttribute('href', url);
});

for (const width of [390, 1280])
  test(`repair report exposes route evidence and recovery actions at ${width}px`, async ({
    page,
  }) => {
    const id = '41e2a1dd-4711-48a1-a5a1-b85ad7d681b9';
    const diagnosis =
      '## 结论\n\n平台代理不可用，原站故障尚未证实。\n\n## 证据与尝试\n\n- 两个对照站直连通过，代理连接被拒绝。\n\n## 建议处理\n\n1. 平台维护者检查代理服务与认证。\n2. 修复后重新验证采集。';
    const result = {
      status: 'needs_user',
      sourceId: 'a99be4a7-1c4e-4777-8db1-a3e734fe6515',
      diagnosis,
      committed: false,
      runId: null,
      ...(width === 1280
        ? {
            report: {
              reason: 'proxy',
              summary: '两个对照站均无法经平台代理访问。',
              nextStep: '请平台维护者检查代理服务与认证，再复跑来源。',
            },
          }
        : {}),
    };
    const parts = [
      { type: 'data-activity', data: { text: '正在对比访问线路。' } },
      {
        type: 'dynamic-tool',
        toolCallId: 'preview',
        toolName: 'sources_preview',
        input: { id: result.sourceId },
        state: 'output-error',
        errorText:
          'TYPE_ERROR: fixture compiler detail: undefined is not assignable to JsonValue',
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'network',
        toolName: 'network_diagnose',
        input: { url: 'https://target.example/feed?token=not-for-display' },
        state: 'output-available',
        output: {
          probes: [
            {
              url: 'https://target.example/feed',
              route: 'direct',
              method: 'HEAD',
              status: 200,
              elapsedMs: 12,
            },
            {
              url: 'https://example.com/',
              route: 'proxy',
              error: 'ECONNREFUSED',
              elapsedMs: 5,
            },
          ],
        },
      },
      { type: 'data-repair-result', data: result },
      ...(result.report ? [] : [{ type: 'text', text: diagnosis }]),
    ];
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(
      (id) => localStorage.setItem('omniweaver.chatConversation', id),
      id,
    );
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if(path==='/api/applications')return route.fulfill({json:{revision:1,items:[
        {id:'repair',state:'enabled',views:['chat.repairs','source.repair','source.repair-history'],requires:[]},
        {id:'collection',state:'enabled',views:['source.list'],requires:[]}
      ],toolLabels:{sources_preview:{title:'预览采集结果'},sources_run:{title:'执行采集'}},chatResults:{sources_preview:'preview',sources_run:'collection'}}});
      const body =
        (path === '/api/overview' || path === '/api/sources/catalog')
          ? { sources: [], serverTime: new Date().toISOString() }
          : path === '/api/agent/conversations'
            ? {
                items: [
                  {
                    id,
                    kind: 'auto_repair',
                    sourceId: result.sourceId,
                    title: '网络故障排查',
                    status: 'completed',
                    repairOutcome: 'needs_user',
                    updatedAt: new Date().toISOString(),
                    messageCount: 2,
                  },
                ],
              }
            : path === `/api/agent/conversations/${id}`
              ? {
                  messages: [
                    {
                      id: 'user',
                      role: 'user',
                      content: { text: '请排查采集失败。' },
                    },
                    {
                      id: 'assistant',
                      role: 'assistant',
                      content: {
                        uiMessage: {
                          id: 'report',
                          role: 'assistant',
                          parts,
                          metadata: { status: 'failed' },
                        },
                      },
                    },
                  ],
                }
              : {};
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    await page.goto('/');
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    await expect(page.locator('.chat-result')).toContainText('需要人工处理');
    await expect(page.locator('.chat-result .repair-summary')).toHaveText(
      result.report?.summary ?? '平台代理不可用，原站故障尚未证实。',
    );
    await expect(page.locator('.chat-result')).not.toContainText(
      '未保存修复代码',
    );
    await expect(page.locator('.chat-result .repair-next')).toContainText(
      '检查代理服务与认证',
    );
    await expect(
      page.getByRole('heading', { name: '建议处理', exact: true }),
    ).toBeHidden();
    await page.locator('.chat-result .repair-disclosure > summary').click();
    await expect(
      page.getByRole('heading', { name: '建议处理', exact: true }),
    ).toBeVisible();
    await page.locator('.chat-result .repair-disclosure > summary').click();
    await expect(page.locator('.repair-network')).toBeHidden();
    await page.locator('.repair-evidence > summary').click();
    await expect(page.locator('.repair-attempts')).toContainText(
      '对比直连与平台代理',
    );
    await expect(page.locator('.repair-network')).toContainText(
      'HEAD HTTP 200',
    );
    await expect(page.locator('.repair-network')).toContainText(
      '不代表浏览器已通过验证',
    );
    await expect(page.locator('.repair-network')).toContainText('ECONNREFUSED');
    await expect(page.locator('.repair-attempts')).not.toContainText(
      'not-for-display',
    );
    await expect(page.locator('.repair-attempts')).toContainText(
      '代码未通过类型检查',
    );
    await expect(
      page.locator('.repair-attempts .repair-check-details pre'),
    ).not.toBeVisible();
    await page
      .locator('.repair-attempts .repair-check-details summary')
      .click();
    await expect(
      page.locator('.repair-attempts .repair-check-details pre'),
    ).toContainText('fixture compiler detail');
    const size = await page
      .locator('#chat-messages')
      .evaluate((el) => ({ width: el.clientWidth, content: el.scrollWidth }));
    expect(size.content).toBeLessThanOrEqual(size.width + 1);
    await page.screenshot({
      path: `/tmp/ow-repair-1128/repair-${width}.png`,
      fullPage: true,
    });
    await page
      .getByRole('link', { name: '打开代理设置', exact: true })
      .click();
    await expect(page.locator('#settings-proxy')).toBeVisible();
    await page.goBack();
    await expect(page.locator('.chat-result')).toBeVisible();
    await expect(page.locator('.chat-result .repair-summary')).toHaveText(
      result.report?.summary ?? '平台代理不可用，原站故障尚未证实。',
    );
  });

for (const status of ['no_change', 'maintenance', 'not_started'])
  test(`repair completion distinguishes ${status} from recovered collection`, async ({
    page,
  }) => {
    const id = '708fc135-e6d3-42ab-a392-bf6021c18e0b';
    const sourceId = '51cb3b07-4dbf-42b3-a750-e256811bd7d2';
    const diagnosis =
      status === 'not_started'
        ? '## 调查因服务重启中断\n\nSERVICE_RESTARTED'
        : '## 结论\n\n诊断已完成，详情如下。';
    await page.addInitScript(
      (id) => localStorage.setItem('omniweaver.chatConversation', id),
      id,
    );
    await page.route('**/api/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if(path==='/api/applications')return route.fulfill({json:{revision:1,items:[
        {id:'repair',state:'enabled',views:['chat.repairs','source.repair','source.repair-history'],requires:[]},
        {id:'collection',state:'enabled',views:['source.list'],requires:[]}
      ],toolLabels:{sources_preview:{title:'预览采集结果'},sources_run:{title:'执行采集'}},chatResults:{sources_preview:'preview',sources_run:'collection'}}});
      const summary = {
        id,
        sourceId,
        kind: 'auto_repair',
        title: '修复结果',
        status: status === 'not_started' ? 'failed' : 'completed',
        executionStarted: status !== 'not_started',
        updatedAt: new Date().toISOString(),
        messageCount: 1,
      };
      const result = {
        status,
        sourceId,
        diagnosis,
        committed: false,
        runId: status === 'no_change' ? 'formal-run' : null,
      };
      const messages =
        status === 'not_started'
          ? [{ role: 'assistant', content: { text: diagnosis } }]
          : [
              {
                role: 'assistant',
                content: {
                  uiMessage: {
                    id: 'a',
                    role: 'assistant',
                    parts: [
                      ...(status === 'maintenance'
                        ? [
                            {
                              type: 'dynamic-tool',
                              toolCallId: 'review',
                              toolName: 'repair_candidate_review',
                              state: 'output-error',
                              input: { id: sourceId },
                              errorText:
                                'REPAIR_REVIEW_REJECTED: 不得删除必需正文图片',
                            },
                          ]
                        : [
                            {
                              type: 'dynamic-tool',
                              toolCallId: 'observation',
                              toolName: 'sources_preview',
                              state: 'output-error',
                              input: { id: sourceId },
                              errorText: 'DIAG_SHAPE: temporary observation',
                            },
                            {
                              type: 'dynamic-tool',
                              toolCallId: 'formal',
                              toolName: 'sources_run',
                              state: 'output-available',
                              input: {
                                id: sourceId,
                                purpose: '验证当前版本的正式采集',
                              },
                              output: {
                                itemCount: 1,
                                runId: 'formal-run',
                                status: 'succeeded',
                              },
                            },
                          ]),
                      { type: 'data-repair-result', data: result },
                      { type: 'text', text: diagnosis },
                    ],
                  },
                },
              },
            ];
      return route.fulfill({
        json:
          (path === '/api/overview' || path === '/api/sources/catalog')
            ? { sources: [], serverTime: new Date().toISOString() }
            : path === '/api/agent/conversations'
              ? { items: [summary] }
              : path === `/api/agent/conversations/${id}`
                ? { ...summary, messages }
                : {},
      });
    });
    await page.goto('/');
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    const card = page.locator('.chat-result');
    await expect(card).toContainText(
      status === 'no_change'
        ? '无需修改 · 采集已恢复'
        : status === 'maintenance'
          ? '待平台维护'
          : '未开始调查',
    );
    if (status === 'maintenance') {
      await expect(card).toContainText('采集尚未恢复');
      await expect(page.locator('.repair-attempts')).toContainText(
        '复核修复方案',
      );
      await expect(page.locator('.repair-attempts')).toContainText(
        '不得删除必需正文图片',
      );
    }
    if (status === 'not_started') {
      await expect(card).toContainText('不计为一次已执行的修复');
      await expect(page.locator('.chat-conv-meta')).toContainText('未开始调查');
    }
    if (status !== 'no_change')
      await expect(card).not.toContainText('正式采集验证已通过');
    if (status === 'no_change') {
      await expect(page.locator('.repair-attempts')).toContainText(
        '验证当前版本的正式采集',
      );
      await expect(page.locator('.repair-attempts')).toContainText(
        '正式采集成功，写入 1 条',
      );
      await expect(page.locator('.chat-activity > summary')).not.toContainText(
        '有失败',
      );
      await expect(page.locator('.chat-operation-progress')).toContainText(
        '已取得结果',
      );
    }
  });

for (const width of [1280, 390])
  test(`deleting chat clears its transcript and preserves the repair section at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const chatId = '708fc135-e6d3-42ab-a392-bf6021c18e0b';
    const repairId = '51cb3b07-4dbf-42b3-a750-e256811bd7d2';
    const updatedAt = new Date().toISOString();
    const chat = {
      id: chatId,
      kind: 'internal_chat',
      title: '用户对话',
      status: 'completed',
      updatedAt,
      messageCount: 1,
    };
    const repair = {
      id: repairId,
      kind: 'auto_repair',
      title: '自动修复记录',
      status: 'completed',
      updatedAt,
      messageCount: 1,
    };
    let deleted = false;
    await page.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
        return route.fulfill({ json: { sources: [], serverTime: updatedAt } });
      if (url.pathname === '/api/agent/conversations')
        return route.fulfill({
          json: {
            items:
              url.searchParams.get('kind') === 'internal_chat'
                ? deleted
                  ? []
                  : [chat]
                : [repair],
          },
        });
      if (url.pathname === `/api/agent/conversations/${chatId}`) {
        if (route.request().method() === 'DELETE') {
          deleted = true;
          return route.fulfill({ json: { deleted: true } });
        }
        return route.fulfill({
          json: {
            ...chat,
            messages: [{ role: 'user', content: { text: '待删除的正文' } }],
          },
        });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto('/');
    await openNavigation(page);
    await page.locator('#nav-chat').click();
    const list = page.locator('#chat-conversations');
    await page.getByRole('button', { name: '会话历史', exact: true }).click();
    await expect(list).toContainText(chat.title);
    await expect(list).not.toContainText(repair.title);
    await list.locator(`[data-conversation="${chat.id}"]`).click();
    await expect(page.locator('#chat-messages')).toContainText('待删除的正文');
    if (width === 390)
      await page.getByRole('button', { name: '会话历史', exact: true }).click();
    const trigger = list.locator(`[data-conversation-menu="${chat.id}"]`);
    await trigger.focus();
    await trigger.press('Enter');
    await page.getByRole('button', { name: '删除', exact: true }).click();
    await page.getByRole('button', { name: '永久删除' }).click();
    await expect(list).not.toContainText(chat.title);
    await expect(page.locator('#chat-messages')).not.toContainText(
      '待删除的正文',
    );
    await page.getByRole('button', { name: '自动修复', exact: true }).click();
    await expect(list).toContainText(repair.title);
    expect(
      await page.evaluate(() =>
        localStorage.getItem('omniweaver.chatConversation'),
      ),
    ).toBeNull();
  });

test('the open repair transcript is discarded after background expiration', async ({
  page,
}) => {
  const id = '97a77c89-cd3f-4636-bfae-80404fea98d1';
  const now = new Date().toISOString();
  const repair = {
    id,
    kind: 'auto_repair',
    title: '待过期修复',
    status: 'completed',
    updatedAt: now,
    messageCount: 1,
  };
  let expired = false;
  await page.clock.install();
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({ json: { sources: [], serverTime: now } });
    if (url.pathname === '/api/agent/conversations')
      return route.fulfill({
        json: {
          items:
            !expired && url.searchParams.get('kind') === 'auto_repair'
              ? [repair]
              : [],
        },
      });
    if (url.pathname === `/api/agent/conversations/${id}`)
      return expired
        ? route.fulfill({
            status: 404,
            json: { error: 'CONVERSATION_NOT_FOUND' },
          })
        : route.fulfill({
            json: {
              ...repair,
              messages: [
                { role: 'assistant', content: { text: '过期调查正文' } },
              ],
            },
          });
    return route.fulfill({ json: {} });
  });
  await page.goto('/#chat');
  await page.getByRole('button', { name: '自动修复', exact: true }).click();
  await page.locator(`[data-conversation="${id}"]`).click();
  await expect(page.locator('#chat-messages')).toContainText('过期调查正文');

  expired = true;
  await page.clock.fastForward(61_000);
  await expect(page.locator(`[data-conversation="${id}"]`)).toHaveCount(0);
  await expect(page.locator('#chat-messages')).not.toContainText(
    '过期调查正文',
  );
  expect(
    await page.evaluate(() =>
      localStorage.getItem('omniweaver.chatConversation'),
    ),
  ).toBeNull();
});

for (const [runId, status, startedAt, evidence] of [
  ['later-success', 'succeeded', '2026-12-02T00:41:20Z', '当前最近采集已成功'],
  ['later-failure', 'failed', '2026-12-02T00:41:20Z', '示例频道导航超时'],
  ['repair-run', 'failed', '2026-12-01T22:58:00Z', ''],
  ['earlier-success', 'succeeded', '2026-12-01T22:30:00Z', ''],
] as const)
  test(`historical repair distinguishes ${runId} when overview loads later`, async ({
    page,
  }) => {
    const id = 'history-repair';
    const sourceId = 'fixture-source';
    const source = {
      id: sourceId,
      name: 'Fixture source',
      description: '',
      type: 'custom',
      config: {},
      url: 'https://example.com/',
      enabled: true,
      itemCount: 1,
      recentItemCount: 1,
      intervalSeconds: 600,
      consecutiveFailures: status === 'failed' ? 1 : 0,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      nextRunAt: '2026-12-02T01:00:00Z',
      lastRun: {
        id: runId,
        status,
        startedAt,
        error:
          status === 'failed'
            ? runId === 'repair-run'
              ? 'SANDBOX_PREPARATION_FAILED: stage=workspace'
              : 'BROWSER_TIMEOUT: 示例频道导航超时。'
            : null,
      },
    };
    const summary = {
      id,
      sourceId,
      kind: 'auto_repair',
      title: '历史调查',
      status: 'completed',
      updatedAt: '2026-12-01T23:00:00Z',
      messageCount: 1,
    };
    const result = {
      status: 'maintenance',
      sourceId,
      diagnosis:
        '## 结论\n\n当时正式复跑卡在沙箱工作区。\n\n原代码正式运行仍失败：SANDBOX_PREPARATION_FAILED: stage=workspace',
      committed: false,
      runId: 'repair-run',
    };
    let releaseOverview!: () => void;
    const overviewGate = new Promise<void>((resolve) => {
      releaseOverview = resolve;
    });
    await page.addInitScript(
      (id) => localStorage.setItem('omniweaver.chatConversation', id),
      id,
    );
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if ((path === '/api/overview' || path === '/api/sources/catalog')) {
        await overviewGate;
        return route.fulfill({
          json: { sources: [source], serverTime: '2026-12-02T01:00:00Z' },
        });
      }
      if (path === '/api/agent/conversations')
        return route.fulfill({ json: { items: [summary] } });
      if (path === `/api/agent/conversations/${id}`)
        return route.fulfill({
          json: {
            ...summary,
            messages: [
              {
                role: 'assistant',
                content: {
                  uiMessage: {
                    id: 'a',
                    role: 'assistant',
                    parts: [
                      { type: 'data-repair-result', data: result },
                      { type: 'text', text: result.diagnosis },
                    ],
                  },
                },
              },
            ],
          },
        });
      return route.fulfill({ json: {} });
    });
    await page.goto('/#chat');
    const card = page.locator('.chat-result');
    await expect(card).toContainText('待平台维护');
    await expect(card.locator('.repair-summary')).toHaveText(
      '平台挂载采集工作目录失败，采集代码未开始运行。',
    );
    await expect(card.locator('.repair-next')).toContainText(
      '再用原配置复跑来源',
    );
    await expect(card).not.toContainText('问题已定位到平台或共享适配器');
    await expect(
      card.locator('.repair-current-recovery, .repair-current-failure'),
    ).toHaveCount(0);
    const overview = page.waitForResponse('**/api/{overview,sources/catalog}*');
    releaseOverview();
    await (await overview).finished();
    await expect(page.locator('#connection')).toHaveText('采集服务已连接');
    if (evidence) {
      await expect(
        card.getByText('当时结论：待平台维护', { exact: true }),
      ).toBeVisible();
      await expect(
        card.locator(
          status === 'succeeded'
            ? '.repair-current-recovery'
            : '.repair-current-failure',
        ),
      ).toContainText(evidence);
    } else {
      await expect(card.getByText('待平台维护', { exact: true })).toBeVisible();
      await expect(
        card.locator('.repair-current-recovery, .repair-current-failure'),
      ).toHaveCount(0);
    }
    await expect(card).toContainText('当时正式复跑卡在沙箱工作区');
    await expect(card).not.toContainText('正式采集验证已通过');
  });
