import { openNavigation } from './navigation';
import { accountSite } from './fixtures/auth';
import { test, expect } from '@playwright/test';

// A 1x1 transparent PNG, enough for the browser to report naturalWidth=1.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const now = new Date().toISOString();
const assetId = '11111111-1111-4111-8111-111111111111';
const interaction = {
  id: '22222222-2222-4222-8222-222222222222',
  title: '扫码登录',
  expiresAt: now,
  blocks: [
    { type: 'text', text: '请使用雪球 App 扫码。' },
    {
      type: 'image',
      image: {
        assetId,
        resourceUri: `omniweaver://assets/temporary/${assetId}`,
        mimeType: 'image/png',
      },
      alt: '登录二维码',
    },
  ],
  fields: [],
  actions: [{ id: 'refresh', label: '刷新二维码', submitFields: [] }],
};
const session = (status: string, withInteraction: boolean) => ({
  sessionId: '33333333-3333-4333-8333-333333333333',
  connectionId: 'xueqiu-user',
  driverKey: 'xueqiu-user',
  driverHash: 'hash',
  method: 'qr',
  createdAt: now,
  expiresAt: now,
  fallbackUrl: 'http://127.0.0.1:3000/login/sessions/x',
  pollAfterMs: 2000,
  status,
  ...(withInteraction ? { interaction } : {}),
});

test('QR login keeps the code image visible while the session is validating', async ({
  page,
}) => {
  let polls = 0;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sources: [], serverTime: now }),
      });
    if (url.pathname === '/api/auth/sites')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            accountSite({
              id: 'xueqiu-user',
              label: '雪球',
              driverKey: 'xueqiu-user',
              driverHash: 'hash',
              methods: [
                {
                  id: 'qr',
                  label: '扫码登录',
                  description:
                    '使用雪球 App 扫描二维码，登录成功后凭据自动保存。',
                  verification: 'optional',
                  available: true,
                  requiredCapabilities: [],
                },
              ],
              defaultMethod: 'qr',
              sourceIds: [],
              sourceNames: ['雪球'],
              secretNames: [],
              configured: false,
              lastCompletedMethod: null,
              verification: 'unverified',
              lastCheckedAt: null,
              lastError: null,
            }),
          ],
          declared: { providers: [] },
        }),
      });
    if (url.pathname === '/api/auth/connections/xueqiu-user/login')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(session('waiting_user', true)),
      });
    if (url.pathname.startsWith('/api/auth/sessions/')) {
      polls += 1;
      // The driver reports `validating` between timer ticks. The dialog must
      // keep showing the QR instead of blanking out.
      const body =
        polls === 1
          ? session('validating', false)
          : polls === 2
            ? session('waiting_user', true)
            : session('succeeded', false);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    }
    if (url.pathname === `/api/assets/temporary/${assetId}`)
      return route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: PNG,
      });
    if (url.pathname === '/api/settings')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          proxy: { configured: false, url: null, hasCredentials: false },
        }),
      });
    if (url.pathname === '/api/settings/llm')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ llm: { endpoint: '', model: '' } }),
      });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });

  await page.goto('/#sources');
  await openNavigation(page);
  await page.getByRole('button', { name: '系统设置' }).click();
  const card = page
    .locator('#auth-list .auth-site', { hasText: '雪球' })
    .first();
  await card.locator('[data-auth-login]').click();

  await expect(page.locator('#login-content .drawer-top')).toContainText(
    '雪球',
  );
  await expect(page.locator('#login-content')).toContainText(
    '请使用雪球 App 扫码。',
  );
  await expect(page.locator('#login-content')).not.toContainText(
    '登录成功后凭据自动保存',
  );
  await expect(page.locator('#login-content .login-text')).toHaveCount(1);
  await expect(page.locator('#login-content a')).toHaveCount(0);
  const image = page.locator('#login-content img.login-image');
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute(
    'src',
    `/api/assets/temporary/${assetId}`,
  );
  await expect
    .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
    .toBeGreaterThan(0);
  await expect(page.locator('#login-dialog')).toHaveAttribute('open', '');
  await page.screenshot({ path: '/tmp/omniweaver-login-qr-clean.png' });

  // Wait for the validating poll to land, then confirm the QR is still shown.
  await expect.poll(() => polls).toBeGreaterThan(0);
  await expect(image).toBeVisible();
  await expect(page.locator('#login-dialog')).toHaveAttribute('open', '');

  await expect(page.locator('#login-dialog')).not.toHaveAttribute('open', '', {
    timeout: 8000,
  });
  await expect(page.locator('#toast')).toContainText('凭据已保存');
});

test('opening a completed login link shows confirmation without opening the dialog', async ({
  page,
}) => {
  const completed = {
    ...session('succeeded', false),
    result: { verification: 'verified', identity: 'identified' },
  };
  const sessionPath = `/login/sessions/${completed.sessionId}`;
  const sessionRequests: string[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/auth/sessions/${completed.sessionId}`) {
      sessionRequests.push(route.request().method());
      return route.fulfill({ json: completed });
    }
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return route.fulfill({ json: { sources: [], serverTime: now } });
    if (path === '/api/auth/sites')
      return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: {} });
  });

  await page.goto(`${sessionPath}#settings/auth`);
  await expect(page.locator('#toast')).toContainText('登录成功，凭据已验证');
  await expect(page.locator('#login-dialog')).not.toHaveAttribute('open', '');
  await expect(page).toHaveURL(/\/#settings\/auth$/);
  expect(sessionRequests).toEqual(['GET']);
});

test('an unavailable login link returns to account settings with restart guidance', async ({
  page,
}) => {
  const { sessionId } = session('waiting_user', true);
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/auth/sessions/${sessionId}`)
      return route.fulfill({
        status: 404,
        json: { error: 'LOGIN_SESSION_UNAVAILABLE' },
      });
    if ((path === '/api/overview' || path === '/api/sources/catalog'))
      return route.fulfill({ json: { sources: [], serverTime: now } });
    if (path === '/api/auth/sites')
      return route.fulfill({ json: { items: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`/login/sessions/${sessionId}`);
  await expect(page).toHaveURL(/\/#settings\/auth$/);
  await expect(page.locator('#settings-auth')).toBeVisible();
  await expect(page.locator('#login-dialog')).not.toBeVisible();
  await expect(page.locator('#toast')).toContainText(
    '请在账号授权中重新发起登录',
  );
});

const formInteraction = {
  id: 'form-step',
  title: '验证账号',
  blocks: [],
  fields: [
    {
      name: 'token',
      label: 'Token',
      control: 'password',
      sensitive: true,
      required: true,
    },
  ],
  actions: [
    { id: 'save', label: '保存并验证', submitFields: ['token'] },
    { id: 'refresh', label: '重新获取', submitFields: [] },
  ],
};
const formSession = (id = 'form-session', step = formInteraction) => ({
  ...session('waiting_user', false),
  sessionId: id,
  interaction: step,
});
async function mockForm(page: import('@playwright/test').Page) {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    let body: unknown = {};
    if ((url.pathname === '/api/overview' || url.pathname === '/api/sources/catalog'))
      body = { sources: [], serverTime: now };
    else if (url.pathname === '/api/auth/sites')
      body = {
        items: [
          accountSite({
            id: 'form-account',
            label: '测试账号',
            driverKey: 'dynamic',
            configured: false,
            verification: 'not_configured',
            sourceNames: [],
            defaultMethod: 'custom',
            methods: [{ id: 'custom', label: '登录', available: true }],
          }),
        ],
      };
    else if (url.pathname === '/api/settings') body = { proxy: {} };
    else if (url.pathname === '/api/settings/llm') body = { llm: {} };
    else if (
      url.pathname.endsWith('/login') ||
      url.pathname.startsWith('/api/auth/sessions/')
    )
      body = formSession();
    await route.fulfill({ json: body });
  });
  await page.goto('/#sources');
  await openNavigation(page);
  await page.click('#nav-settings');
}

test('polling preserves typed input and focus through waiting and validating states', async ({
  page,
}) => {
  await mockForm(page);
  let polls = 0;
  await page.route('**/api/auth/sessions/*', async (route) => {
    polls++;
    const body =
      polls === 1
        ? { ...formSession(), status: 'validating', interaction: undefined }
        : formSession();
    await route.fulfill({ json: body });
  });
  await page.locator('[data-auth-login]').click();
  const field = page.getByLabel('Token', { exact: true });
  await field.fill('fixture-partial-input');
  await expect.poll(() => polls).toBeGreaterThanOrEqual(2);
  await expect(field).toHaveValue('fixture-partial-input');
  await expect(field).toBeFocused();
  await page.keyboard.type('-continued');
  await expect(field).toHaveValue('fixture-partial-input-continued');
});

test('failed submission keeps input and actions submit only their declared fields', async ({
  page,
}) => {
  await mockForm(page);
  const submissions: Array<{
    actionId: string;
    values: Record<string, string>;
  }> = [];
  await page.route('**/api/auth/sessions/*/submit', async (route) => {
    submissions.push(route.request().postDataJSON());
    await route.fulfill({
      status: 503,
      json: { error: '暂时无法验证，请重试' },
    });
  });
  await page.locator('[data-auth-login]').click();
  const field = page.getByLabel('Token', { exact: true });
  await field.fill('fixture-token');
  await page.getByRole('button', { name: '保存并验证' }).click();
  await expect(page.locator('#login-error')).toContainText('暂时无法验证');
  await expect(field).toHaveValue('fixture-token');
  await page.getByRole('button', { name: '重新获取' }).click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[0].values).toEqual({ token: 'fixture-token' });
  expect(submissions[1].values).toEqual({});
  await expect(field).toHaveValue('fixture-token');
});

test('a new interaction clears the previous secret and renders the next step', async ({
  page,
}) => {
  await mockForm(page);
  const otp = {
    ...formInteraction,
    id: 'otp-step',
    title: '输入验证码',
    fields: [{ ...formInteraction.fields[0], name: 'otp', label: '验证码' }],
    actions: [{ id: 'save', label: '继续', submitFields: ['otp'] }],
  };
  await page.route('**/api/auth/sessions/*/submit', (route) =>
    route.fulfill({ json: formSession('form-session', otp) }),
  );
  await page.locator('[data-auth-login]').click();
  await page.getByLabel('Token', { exact: true }).fill('fixture-token');
  await page.getByRole('button', { name: '保存并验证' }).click();
  await expect(page.getByLabel('验证码', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Token', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('验证码', { exact: true })).toBeFocused();
});

test('Escape cancels a session and removes sensitive input', async ({
  page,
}) => {
  await mockForm(page);
  let cancelled = false;
  await page.route('**/api/auth/sessions/*', async (route) => {
    if (route.request().method() === 'DELETE') cancelled = true;
    await route.fulfill({ json: formSession() });
  });
  await page.locator('[data-auth-login]').click();
  await page.getByLabel('Token', { exact: true }).fill('fixture-token');
  await page.keyboard.press('Escape');
  await expect(page.locator('#login-dialog[open]')).toHaveCount(0);
  await expect(page.locator('#login-content')).toBeEmpty();
  await expect.poll(() => cancelled).toBe(true);
});

test('closing during startup cancels a late session instead of reopening it', async ({
  page,
}) => {
  await mockForm(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let cancelled = false;
  await page.route(
    '**/api/auth/connections/form-account/login',
    async (route) => {
      await pending;
      await route.fulfill({ json: formSession('late-session') });
    },
  );
  await page.route('**/api/auth/sessions/late-session', async (route) => {
    cancelled = route.request().method() === 'DELETE';
    await route.fulfill({ json: {} });
  });
  await page.locator('[data-auth-login]').click();
  await page.getByRole('button', { name: '关闭登录' }).click();
  release();
  await expect.poll(() => cancelled).toBe(true);
  await expect(page.locator('#login-dialog[open]')).toHaveCount(0);
  await expect(page.locator('#login-content')).toBeEmpty();
});

test('an old poll cannot replace a newly opened session', async ({ page }) => {
  await mockForm(page);
  let starts = 0;
  await page.route('**/api/auth/connections/form-account/login', (route) =>
    route.fulfill({ json: formSession(`session-${++starts}`) }),
  );
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pollStarted = false;
  let pollReturned = false;
  await page.route('**/api/auth/sessions/session-1', async (route) => {
    if (route.request().method() === 'GET') {
      pollStarted = true;
      await pending;
      await route.fulfill({
        json: {
          ...formSession('session-1'),
          status: 'failed',
          error: { message: '旧会话错误' },
        },
      });
      pollReturned = true;
    } else await route.fulfill({ json: {} });
  });
  await page.locator('[data-auth-login]').click();
  await expect.poll(() => pollStarted).toBe(true);
  await page.keyboard.press('Escape');
  await page.locator('[data-auth-login]').click();
  const field = page.getByLabel('Token', { exact: true });
  await field.fill('new-session-input');
  release();
  await expect.poll(() => pollReturned).toBe(true);
  await expect(field).toHaveValue('new-session-input');
  await expect(page.locator('#login-content')).not.toContainText('旧会话错误');
});

test('polling retries a transient network failure without discarding input', async ({
  page,
}) => {
  await mockForm(page);
  let polls = 0;
  await page.route('**/api/auth/sessions/*', async (route) => {
    if (++polls === 1) await route.abort();
    else await route.fulfill({ json: formSession() });
  });
  await page.locator('[data-auth-login]').click();
  const field = page.getByLabel('Token', { exact: true });
  await field.fill('fixture-token');
  await expect(page.locator('#login-error')).toContainText('正在重试');
  await expect.poll(() => polls).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#login-error')).toBeHidden();
  await expect(field).toHaveValue('fixture-token');
});

test('a missing active session stops polling and offers a new sign-in', async ({
  page,
}) => {
  await mockForm(page);
  await page.route('**/api/auth/connections/form-account/login', (route) =>
    route.fulfill({ json: { ...formSession(), pollAfterMs: 500 } }),
  );
  let polls = 0;
  await page.route('**/api/auth/sessions/form-session', (route) => {
    polls++;
    return route.fulfill({
      status: 404,
      json: { error: 'LOGIN_SESSION_UNAVAILABLE' },
    });
  });
  await page.locator('[data-auth-login]').click();
  await expect(page.locator('#login-content')).toContainText(
    '这次登录会话已失效',
  );
  await expect(page.locator('#retry-login')).toBeEnabled();
  await expect(page.getByLabel('Token', { exact: true })).toHaveCount(0);
  expect(polls).toBe(1);
});

test('a poll started before submission cannot restore the previous step', async ({
  page,
}) => {
  await mockForm(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pollStarted = false;
  let pollReturned = false;
  await page.route('**/api/auth/sessions/form-session', async (route) => {
    pollStarted = true;
    await pending;
    await route.fulfill({ json: formSession() });
    pollReturned = true;
  });
  const otp = {
    ...formInteraction,
    id: 'otp-step',
    title: '输入验证码',
    fields: [{ ...formInteraction.fields[0], name: 'otp', label: '验证码' }],
  };
  await page.route('**/api/auth/sessions/*/submit', (route) =>
    route.fulfill({ json: formSession('form-session', otp) }),
  );
  await page.locator('[data-auth-login]').click();
  await page.getByLabel('Token', { exact: true }).fill('fixture-token');
  await expect.poll(() => pollStarted).toBe(true);
  await page.getByRole('button', { name: '保存并验证' }).click();
  await page.getByLabel('验证码', { exact: true }).fill('123456');
  release();
  await expect.poll(() => pollReturned).toBe(true);
  await expect(page.getByLabel('验证码', { exact: true })).toHaveValue(
    '123456',
  );
  await expect(page.getByLabel('Token', { exact: true })).toHaveCount(0);
});

test('stale login submission loads the current interaction without replaying the action', async ({
  page,
}) => {
  await mockForm(page);
  let stale = false;
  const submitted: string[] = [];
  await page.route('**/api/auth/sessions/form-session', (route) =>
    route.fulfill({
      json: formSession(
        'form-session',
        stale
          ? {
              ...formInteraction,
              id: 'current-step',
              title: '更新后的登录页面',
            }
          : formInteraction,
      ),
    }),
  );
  await page.route(
    '**/api/auth/sessions/form-session/submit',
    async (route) => {
      submitted.push(route.request().postDataJSON().interactionId);
      if (!stale) {
        stale = true;
        return route.fulfill({
          status: 409,
          json: { error: 'INTERACTION_STALE' },
        });
      }
      return route.fulfill({
        json: { ...formSession(), status: 'succeeded', interaction: undefined },
      });
    },
  );
  await page.locator('[data-auth-login]').click();
  await page.getByRole('button', { name: '重新获取' }).click();
  await expect(page.locator('#login-title')).toHaveText('更新后的登录页面');
  await expect(page.locator('#login-error')).toContainText('登录页面已更新');
  expect(submitted).toEqual(['form-step']);
  await page.getByRole('button', { name: '重新获取' }).click();
  await expect(page.locator('#login-dialog')).not.toBeVisible();
  expect(submitted).toEqual(['form-step', 'current-step']);
});

test('a stale interaction that is still expired offers restart guidance instead of another dead action', async ({
  page,
}) => {
  await mockForm(page);
  await page.route('**/api/auth/sessions/form-session', (route) =>
    route.fulfill({
      json: formSession('form-session', {
        ...formInteraction,
        expiresAt: '2000-01-01T00:00:00Z',
      } as typeof formInteraction),
    }),
  );
  await page.route('**/api/auth/sessions/form-session/submit', (route) =>
    route.fulfill({ status: 409, json: { error: 'INTERACTION_STALE' } }),
  );
  await page.locator('[data-auth-login]').click();
  await page.getByRole('button', { name: '重新获取' }).click();
  await expect(page.locator('#login-content')).toContainText(
    '请在账号授权中重新发起登录',
  );
  await expect(page.getByRole('button', { name: '重新获取' })).toHaveCount(0);
  await expect(page.locator('#login-content')).not.toContainText(
    'INTERACTION_STALE',
  );
});

test('an existing login is visible and can be stopped before restarting, including cancellation failure', async ({
  page,
}) => {
  let starts = 0,
    stops = 0;
  let release: (() => void) | undefined;
  const old = {
    ...session('waiting_user', true),
    connectionId: 'observatory-account',
    driverKey: 'observatory',
    sessionId: '44444444-4444-4444-8444-444444444444',
    interaction: {
      ...interaction,
      title: '上次登录的二维码已过期',
      blocks: [{ type: 'text', text: '请继续当前会话或重新登录。' }],
    },
  };
  const fresh = {
    ...old,
    sessionId: '55555555-5555-4555-8555-555555555555',
    interaction: {
      ...old.interaction,
      id: '66666666-6666-4666-8666-666666666666',
      title: '新的登录二维码',
    },
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (value: unknown) => route.fulfill({ json: value });
    if ((path === '/api/overview' || path === '/api/sources/catalog')) return json({ sources: [], serverTime: now });
    if (path === '/api/settings') return json({ language: 'zh' });
    if (path === '/api/auth/sites')
      return json({
        items: [
          accountSite({
            id: 'observatory-account',
            driverKey: 'observatory',
            label: '观察站',
            methods: [
              {
                id: 'qr',
                label: '扫码登录',
                available: true,
                requiredCapabilities: [],
              },
            ],
            defaultMethod: 'qr',
            sourceIds: [],
            sourceNames: [],
            secretNames: [],
            configured: false,
            verification: 'unverified',
          }),
        ],
      });
    if (path === '/api/auth/connections/observatory-account/login') {
      starts++;
      return json(starts === 1 ? old : fresh);
    }
    if (
      path === '/api/auth/sessions/' + old.sessionId &&
      route.request().method() === 'DELETE'
    ) {
      stops++;
      if (stops === 1)
        return route.fulfill({
          status: 503,
          json: {
            error: 'TEMPORARILY_UNAVAILABLE',
            message: '暂时无法停止，请重试',
          },
        });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return json({ ...old, status: 'cancelled' });
    }
    if (path.startsWith('/api/auth/sessions/'))
      return json(starts === 1 ? old : fresh);
    return json({ items: [] });
  });
  await page.goto('/#settings/auth');
  await page.locator('[data-auth-login="observatory-account"]').click();
  await expect(page.locator('#login-content')).toContainText(
    '上次登录的二维码已过期',
  );
  await expect(page.locator('#login-content')).toContainText(
    '当前登录会话发起于',
  );
  const restart = page.getByRole('button', {
    name: '停止并重新登录',
    exact: true,
  });
  await page.getByText('登录遇到问题？', { exact: true }).click();
  await restart.click();
  await expect(page.locator('#login-error')).toHaveText('暂时无法停止，请重试');
  expect(starts).toBe(1);
  await expect(page.locator('#login-title')).toHaveText(
    '上次登录的二维码已过期',
  );
  await restart.click();
  await expect.poll(() => Boolean(release)).toBe(true);
  await expect(restart).toBeDisabled();
  expect(starts).toBe(1);
  release!();
  await expect(page.locator('#login-title')).toHaveText('新的登录二维码');
  expect(starts).toBe(2);
  expect(stops).toBe(2);
});
