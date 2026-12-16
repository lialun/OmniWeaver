import { test, expect } from '@playwright/test';
import { openNavigation } from './navigation';
import { expectZoomControl } from './browser-zoom';
import { auditAcrossThemes } from './accessibility-check';

const conversationId = 'e1111111-1111-4111-8111-111111111111';
const at = '2026-12-03T06:00:00Z';
const user = {
  id: 'e2222222-2222-4222-8222-222222222222',
  role: 'user',
  parts: [{ type: 'text', text: 'Earlier failed request' }],
};
const failed = {
  id: 'e3333333-3333-4333-8333-333333333333',
  role: 'assistant',
  parts: [],
  metadata: { status: 'failed', error: 'Earlier fixture failure' },
};
const stream = (text: string) =>
  [
    { type: 'start', messageId: 'e4444444-4444-4444-8444-444444444444' },
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: text },
    { type: 'text-end', id: 'text' },
    { type: 'finish', finishReason: 'stop' },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('') + 'data: [DONE]\n\n';
type Submission = {
  message: string;
  turnId: string;
  conversationId?: string;
  retry?: boolean;
};
for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    for (const width of [320, 1440]) {
      test(`${language} ${theme} admission recovery targets the submitted request at${width}`, async ({
        page,
      }, info) => {
        await page.addInitScript(
          ({ language, id }) => {
            localStorage.setItem('ui_language', language);
            localStorage.setItem('omniweaver.chatConversation', id);
          },
          { language, id: conversationId },
        );
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ colorScheme: theme });
        const requests: Submission[] = [];
        let showLatest = false;
        let refreshLatest = false;
        const laterUser = {
          id: 'e6666666-6666-4666-8666-666666666666',
          role: 'user',
          parts: [{ type: 'text', text: 'Later persisted request' }],
        };
        await page.route('**/api/**', (route) => {
          const path = new URL(route.request().url()).pathname;
          if ((path === '/api/overview' || path === '/api/sources/catalog'))
            return route.fulfill({ json: { sources: [], serverTime: at } });
          if (path === '/api/agent/conversations')
            return route.fulfill({
              json: {
                items: [
                  {
                    id: conversationId,
                    kind: 'internal_chat',
                    title: 'Existing conversation',
                    status: refreshLatest ? 'running' : 'failed',
                    messageCount: 2,
                    createdAt: at,
                    updatedAt: at,
                  },
                ],
              },
            });
          if (path === `/api/agent/conversations/${conversationId}`) {
            refreshLatest = false;
            return route.fulfill({
              json: {
                id: conversationId,
                kind: 'internal_chat',
                status: 'failed',
                messageCount: 2,
                messages: (showLatest
                  ? [laterUser, failed]
                  : [user, failed]
                ).map((uiMessage) => ({
                  role: uiMessage.role,
                  content: { uiMessage },
                })),
              },
            });
          }
          if (path === '/api/agent/chat/stream') {
            requests.push(route.request().postDataJSON());
            if (requests.length === 1)
              return route.fulfill({
                status: 503,
                json: {
                  error: 'AGENT_FAILED',
                  message: 'Temporary admission failure',
                },
              });
            return route.fulfill({
              headers: {
                'content-type': 'text/event-stream',
                'x-vercel-ai-ui-message-stream': 'v1',
                'x-conversation-id': conversationId,
              },
              body: stream('Recovered current request'),
            });
          }
          return route.fulfill({ json: { items: [] } });
        });
        await page.goto('/#chat');
        await expect(page.locator('#chat-messages')).toContainText(
          'Earlier failed request',
        );
        await page.locator('#chat-input').fill('Current distinct request');
        await page.locator('#chat-send').click();
        await expect(page.locator('.chat-error')).toContainText(
          'Temporary admission failure',
        );
        await page.locator('#chat-input').fill('Newer unsent draft');
        await page.locator('.chat-error [data-chat-retry]').click();
        await expect(page.locator('#chat-messages')).toContainText(
          'Recovered current request',
        );
        expect(requests).toHaveLength(2);
        expect(requests[0].turnId).toMatch(/^[0-9a-f-]{36}$/);
        expect(requests[1]).toMatchObject({
          turnId: requests[0].turnId,
          message: 'Current distinct request',
          conversationId,
          retry: true,
        });
        await expect(page.locator('#chat-input')).toHaveValue(
          'Newer unsent draft',
        );
        await expect(page.locator('.chat-message.user')).toHaveCount(2);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath('chat-admission-recovery.png'),
        });
        showLatest = true;
        refreshLatest = true;
        await openNavigation(page);
        await page.locator('#nav-all').click();
        await openNavigation(page);
        await page.locator('#nav-chat').click();
        await expect(page.locator('#chat-messages')).toContainText(
          'Later persisted request',
        );
        await page.locator('.chat-message.assistant [data-chat-retry]').click();
        await expect.poll(() => requests.length).toBe(3);
        expect(requests[2]).toMatchObject({
          turnId: laterUser.id,
          message: 'Later persisted request',
          retry: true,
        });
        await expect(page.locator('#chat-input')).toHaveValue(
          'Newer unsent draft',
        );
      });

      test(`${language} ${theme} a lost first acknowledgement reveals the saved reply at${width}`, async ({
        page,
      }, info) => {
        await page.addInitScript(
          (lang) => localStorage.setItem('ui_language', lang),
          language,
        );
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ colorScheme: theme });
        const requests: Submission[] = [];
        let reads = 0;
        let failRead = width === 320;
        let savedId = '';
        await page.route('**/api/**', (route) => {
          const url = new URL(route.request().url());
          const path = url.pathname;
          if ((path === '/api/overview' || path === '/api/sources/catalog'))
            return route.fulfill({ json: { sources: [], serverTime: at } });
          if (path === '/api/agent/chat/stream') {
            const data = route.request().postDataJSON() as Submission;
            requests.push(data);
            savedId = data.turnId;
            if (requests.length === 1) return route.abort('failed');
            return route.fulfill({
              status: 400,
              json: {
                error: 'CONVERSATION_TURN_RECORDED',
                message: '此请求已有保存记录，请查看结果后继续。',
              },
            });
          }
          if (path === `/api/agent/conversations/${savedId}`) {
            reads++;
            if (failRead)
              return route.fulfill({
                status: 503,
                json: { error: 'UNAVAILABLE' },
              });
            const submitted = {
              id: savedId,
              role: 'user',
              parts: [{ type: 'text', text: requests[0].message }],
            };
            const reply = {
              id: 'e5555555-5555-4555-8555-555555555555',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Already completed saved result' }],
              metadata: { status: 'completed' },
            };
            const earlier =
              width === 1440
                ? Array.from({ length: 248 }, (_, index) => ({
                    id: `saved-earlier-${index}`,
                    role: 'assistant',
                    parts: [
                      { type: 'text', text: `Earlier saved reply ${index}` },
                    ],
                  }))
                : [];
            return route.fulfill({
              json: {
                id: savedId,
                kind: 'internal_chat',
                status: 'completed',
                messageCount: width === 1440 ? 250 : 2,
                messages: [...earlier, submitted, reply].slice(Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('offset') ?? 0) + Number(url.searchParams.get('limit') ?? 100)).map((uiMessage) => ({
                  role: uiMessage.role,
                  content: { uiMessage },
                })),
              },
            });
          }
          return route.fulfill({ json: { items: [] } });
        });
        await page.goto('/#chat');
        await page.locator('#chat-input').fill('First submitted request');
        await page.locator('#chat-send').click();
        await expect(page.locator('.chat-error')).toBeVisible();
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath('chat-unconfirmed-request.png'),
        });
        if (language === 'zh' && theme === 'light' && width === 320)
          await auditAcrossThemes(page, info, 'chat-unconfirmed-request');
        await page.locator('#chat-input').fill('Newer unsent draft');
        await page.locator('.chat-error [data-chat-retry]').click();
        if (failRead) {
          const readAgain = page.locator('.chat-error [data-chat-retry]');
          await expect(readAgain).toBeVisible();
          expect(requests).toHaveLength(1);
          await expect(page.locator('#chat-input')).toHaveValue(
            'Newer unsent draft',
          );
          await page.screenshot({
            path: info.outputPath('chat-saved-read-failed.png'),
          });
          if (language === 'zh' && theme === 'light')
            await auditAcrossThemes(page, info, 'chat-saved-read-failed');
          failRead = false;
          await readAgain.press('Enter');
          await expect(page.locator('#chat-messages')).toContainText('Already completed saved result');
          await page.locator('#chat-input').focus();
          await expectZoomControl(page.locator('#chat-input'));
        }
        await expect(page.locator('#chat-messages')).toContainText(
          'Already completed saved result',
        );
        expect(requests).toHaveLength(1);
        expect(reads).toBeGreaterThanOrEqual(2);
        await expect(page.locator('.chat-message.user')).toHaveCount(1);
        await expect(page.locator('.chat-error')).toHaveCount(0);
        await expect(page.locator('#chat-input')).toHaveValue(
          'Newer unsent draft',
        );
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await page.screenshot({
          path: info.outputPath('chat-recorded-recovery.png'),
        });
        if (language === 'zh' && theme === 'light' && width === 320)
          await auditAcrossThemes(page, info, 'chat-recorded-recovery');
      });
    }
