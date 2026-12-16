import { auditAcrossThemes } from './accessibility-check';
import { openNavigation } from './navigation';
import { test, expect, type Page } from '@playwright/test';
import {
  zoomTest,
  expectZoomControl,
  nativeZoomScreenshot,
} from './browser-zoom';

const now = new Date().toISOString();
const method = {
  unavailableReason: undefined as string | undefined,
  id: 'token',
  label: 'Token 登录',
  available: true,
  verification: 'optional',
  requiredCapabilities: [],
};
const account = {
  id: 'work',
  driverKey: 'github',
  label: '工作账号',
  accountName: 'alice' as string | null,
  identity: 'identified',
  createdAt: now,
  driverHash: 'hash',
  methods: [method],
  defaultMethod: 'token',
  sourceIds: [] as string[],
  sourceNames: [] as string[],
  configured: true,
  verification: 'verified',
  lastCompletedMethod: 'token',
  lastError: null,
  lastCheckedAt: now,
  credentials: [
    {
      name: 'token',
      label: 'Token',
      kind: 'secret',
      preview: 'ghp_****work',
      expiresAt: null,
    },
  ],
};
const personal = {
  ...account,
  id: 'personal',
  label: '个人账号',
  accountName: null,
  identity: 'unknown',
  verification: 'unverified',
  credentials: [{ ...account.credentials[0], preview: 'ghp_****mine' }],
};
const site = {
  key: 'github',
  name: 'GitHub',
  accounts: [account, personal],
  methods: [method],
  defaultMethod: 'token' as string | null,
  canLogin: true,
  unboundSourceCount: 0,
};
const interaction = {
  id: 'token-step',
  title: '填写 Token',
  blocks: [{ type: 'text', text: '请填写这个账号的 Token。' }],
  fields: [
    {
      name: 'token',
      label: 'Token',
      control: 'password',
      sensitive: true,
      required: true,
    },
  ],
  actions: [{ id: 'save', label: '保存并验证', submitFields: ['token'] }],
};
const session = {
  sessionId: 'new-session',
  connectionId: 'new-account',
  status: 'waiting_user',
  interaction,
};

async function mock(page: Page, initial = [site]) {
  let sites = structuredClone(initial);
  const writes: Array<{
    method: string;
    path: string;
    body: Record<string, unknown>;
  }> = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const verb = route.request().method();
    const body = route.request().postDataJSON() || {};
    if (verb !== 'GET') writes.push({ method: verb, path, body });
    let result: unknown = {};
    if ((path === '/api/overview' || path === '/api/sources/catalog')) result = { sources: [], serverTime: now };
    else if (path === '/api/auth/sites') result = { items: sites };
    else if (path === '/api/settings') result = { proxy: {} };
    else if (path === '/api/settings/llm') result = { llm: {} };
    else if (path.endsWith('/login')) result = session;
    else if (path.endsWith('/submit')) {
      sites[0].accounts.push({
        ...personal,
        id: 'new-account',
        label: '新账号',
      });
      result = {
        ...session,
        status: 'succeeded',
        interaction: undefined,
        result: {
          verification: 'unverified',
          identity: 'unknown',
          connectionId: 'new-account',
        },
      };
    } else if (path.startsWith('/api/auth/connections/') && verb === 'DELETE') {
      sites = sites.map((site) => ({
        ...site,
        accounts: site.accounts.filter(
          (account) => path !== `/api/auth/connections/${account.id}`,
        ),
      }));
    } else if (path.startsWith('/api/auth/connections/') && verb === 'PATCH') {
      sites = sites.map((site) => ({
        ...site,
        accounts: site.accounts.map((account) =>
          path === `/api/auth/connections/${account.id}`
            ? { ...account, label: String(body.label) }
            : account,
        ),
      }));
      result = sites.flatMap(site => site.accounts).find(account => path === `/api/auth/connections/${account.id}`);
    }
    await route.fulfill({ json: result });
  });
  await page.goto('/');
  await openNavigation(page);
  await page.click('#nav-settings');
  await expect(page.locator('[data-auth-site]').first()).toBeVisible();
  return writes;
}

async function manage(page: Page, id = 'work') {
  await page.locator(`[data-auth-connection="${id}"] .auth-manage`).click();
  return page.locator('#account-dialog');
}
async function requestDelete(page: Page, id = 'personal') {
  const dialog = await manage(page, id);
  await dialog.getByRole('button', { name: '删除账号' }).click();
  return page.locator('#account-delete-dialog');
}

for (const width of [390, 1280, 2560]) {
  test(`site accounts use the settings workspace and remain independently manageable at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const second = { ...site, key: 'archive', name: 'Research archive', accounts: [{ ...personal, driverKey: 'archive', id: 'archive-account' }] };
    const writes = await mock(page, [site, second]);
    const first = (await page.locator('[data-auth-site="github"]').boundingBox())!;
    const last = (await page.locator('[data-auth-site="archive"]').boundingBox())!;
    const panel = (await page.locator('#settings-auth').boundingBox())!;
    if (width >= 1920) {
      expect(Math.abs(last.x - first.x)).toBeLessThanOrEqual(1);
      expect(last.y).toBeGreaterThanOrEqual(first.y + first.height);
      expect(last.x + last.width).toBeGreaterThan(panel.x + panel.width - 50);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: info.outputPath(`site-accounts-${width}.png`), fullPage: true });
    await manage(page, 'archive-account');
    await expect(page.locator('#account-dialog')).toContainText('Research archive');
    await page.locator('#account-dialog').press('Escape');
    await expect(page.locator('[data-auth-connection="archive-account"] .auth-manage')).toBeFocused();
    expect(writes).toHaveLength(0);
  });
}

test('first sign-in configures an application in the platform and continues to authorization without terminal commands', async ({
  page,
}) => {
  const empty = {
    ...site,
    accounts: [],
    methods: [],
    canLogin: false,
    canSetup: true,
  };
  await mock(page, [empty]);
  let saved = false;
  const writes: Record<string, unknown>[] = [];
  await page.route('**/api/auth/sites', (route) =>
    route.fulfill({
      json: {
        items: [
          saved ? { ...empty, canLogin: true, methods: [method] } : empty,
        ],
      },
    }),
  );
  await page.route('**/api/auth/sites/github/setup', async (route) => {
    if (route.request().method() === 'PUT') {
      writes.push(route.request().postDataJSON());
      saved = true;
    }
    await route.fulfill({
      json: {
        driverHash: 'fixture-driver-hash',
        instructions: '在开发者后台创建应用后填写凭证。',
        helpUrl: 'https://example.com/apps',
        profiles: [
          {
            id: 'demo',
            clientId: saved ? 'client-id' : '',
            needsSecret: true,
            secretConfigured: saved,
          },
        ],
      },
    });
  });
  await expect(page.getByRole('button', { name: '新增登录' })).toBeEnabled();
  await page.getByRole('button', { name: '新增登录' }).click();
  const dialog = page.locator('.auth-setup-dialog');
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('link', { name: '打开应用开发者后台' }),
  ).toHaveAttribute('href', 'https://example.com/apps');
  await dialog.getByLabel('App ID / Client ID').fill('client-id');
  const secret = dialog.getByLabel('App Secret', { exact: true });
  await expect(secret).toHaveAttribute('type', 'password');
  await secret.fill('fixture-app-secret');
  await dialog.getByRole('button', { name: '保存并继续登录' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '填写 Token' })).toBeVisible();
  expect(writes).toEqual([
    {
      driverHash: 'fixture-driver-hash',
      profiles: [
        {
          id: 'demo',
          clientId: 'client-id',
          clientSecret: 'fixture-app-secret',
        },
      ],
    },
  ]);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    'fixture-app-secret',
  );
  await expect(page.locator('body')).not.toContainText('fixture-app-secret');
});

test('application settings keep stored secrets blank, cancellation writes nothing and failures remain reviewable', async ({
  page,
}) => {
  const configurable = { ...site, canSetup: true };
  await mock(page, [configurable]);
  let puts = 0;
  await page.route('**/api/auth/sites/github/setup', async (route) => {
    if (route.request().method() === 'PUT') {
      puts++;
      await route.fulfill({
        status: 400,
        json: { error: 'AUTH_SETUP_INVALID' },
      });
      return;
    }
    await route.fulfill({
      json: {
        driverHash: 'hash',
        profiles: [
          {
            id: 'demo',
            clientId: 'existing-client',
            needsSecret: true,
            secretConfigured: true,
          },
        ],
      },
    });
  });
  await page.getByRole('button', { name: '新增登录', exact: true }).click();
  let dialog = page.locator('.auth-setup-dialog');
  await expect(dialog.getByLabel('App Secret', { exact: true })).toHaveValue(
    '',
  );
  await expect(
    dialog.getByLabel('App Secret', { exact: true }),
  ).not.toHaveAttribute('required');
  await dialog.getByLabel('App ID / Client ID').fill('another-client');
  await expect(
    dialog.getByLabel('App Secret', { exact: true }),
  ).toHaveAttribute('required', '');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(puts).toBe(0);
  await page.getByRole('button', { name: '新增登录', exact: true }).click();
  dialog = page.locator('.auth-setup-dialog');
  await dialog
    .getByRole('button', { name: '保存并继续登录', exact: true })
    .click();
  await expect(dialog.getByRole('alert')).toContainText('应用配置未通过校验');
  await expect(dialog.locator('[data-error-details] pre')).toHaveText(
    'AUTH_SETUP_INVALID',
  );
  await expect(
    dialog.getByRole('button', { name: '保存并继续登录', exact: true }),
  ).toBeEnabled();
  await expect(page.locator('.auth-account')).toHaveCount(2);
});

test('application setup loads visibly, ignores dismissed reads and retries in place', async ({
  page,
}) => {
  await mock(page, [{ ...site, canSetup: true }]);
  let attempt = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/auth/sites/github/setup', async (route) => {
    attempt++;
    if (attempt === 1) await gate;
    if (attempt === 2)
      return route.fulfill({
        status: 503,
        json: { error: '应用配置暂时无法读取' },
      });
    return route.fulfill({
      json: {
        driverHash: 'hash',
        profiles: [
          {
            id: 'demo',
            clientId: 'existing',
            needsSecret: true,
            secretConfigured: true,
          },
        ],
      },
    });
  });
  const add = page.getByRole('button', { name: '新增登录', exact: true });
  await add.click();
  let dialog = page.locator('.auth-setup-dialog');
  await expect(dialog.getByRole('status')).toHaveText('正在读取应用配置…');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  release();
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  await add.click();
  dialog = page.locator('.auth-setup-dialog');
  await expect(dialog.getByRole('alert')).toContainText('暂时无法读取应用配置');
  await dialog.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(dialog.getByLabel('App ID / Client ID')).toHaveValue('existing');
  await expect(dialog.getByLabel('App ID / Client ID')).toBeFocused();
});

test('saved application settings recover a failed directory refresh without resubmitting secrets', async ({
  page,
}, info) => {
  await mock(page, [{ ...site, canSetup: true }]);
  let saved = false,
    puts = 0,
    directoryReady = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/auth/sites', (route) =>
    saved && !directoryReady
      ? route.fulfill({ status: 503, json: { error: '账号列表暂不可用' } })
      : route.fulfill({ json: { items: [{ ...site, canSetup: true }] } }),
  );
  await page.route('**/api/auth/sites/github/setup', async (route) => {
    if (route.request().method() === 'PUT') {
      puts++;
      await gate;
      saved = true;
    }
    return route.fulfill({
      json: {
        driverHash: 'hash',
        profiles: [
          {
            id: 'demo',
            clientId: '',
            needsSecret: true,
            secretConfigured: false,
          },
        ],
      },
    });
  });
  await page.getByRole('button', { name: '新增登录', exact: true }).click();
  const dialog = page.locator('.auth-setup-dialog');
  await dialog.getByLabel('App ID / Client ID').fill('new-application');
  await dialog
    .getByLabel('App Secret', { exact: true })
    .fill('fixture-app-secret');
  await dialog
    .getByRole('button', { name: '保存并继续登录', exact: true })
    .click();
  await expect(
    dialog.getByRole('button', { name: '保存中…', exact: true }),
  ).toBeDisabled();
  await expect(dialog.getByLabel('App ID / Client ID')).toBeDisabled();
  await auditAcrossThemes(page, info, 'application-saved-recovery');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  release();
  await expect(dialog.getByRole('alert')).toContainText('应用配置已保存');
  await expect(dialog.getByLabel('App Secret', { exact: true })).toHaveValue(
    '',
  );
  await expect(dialog.getByLabel('App ID / Client ID')).toBeDisabled();
  directoryReady = true;
  await dialog.getByRole('button', { name: '重试并继续', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '填写 Token' })).toBeVisible();
  expect(puts).toBe(1);
});

test('site directory prioritizes accounts while masked credentials remain in account details', async ({
  page,
}) => {
  await mock(page, [{ ...site, accounts: [
    { ...account, credentials: [{ ...account.credentials[0], expiresAt: '2026-12-15T00:00:00Z' }] },
    personal,
  ] }]);
  const group = page.locator('[data-auth-site="github"]');
  await expect(group.getByRole('heading', { name: 'GitHub' })).toBeVisible();
  await expect(group.locator('.auth-account')).toHaveCount(2);
  const work = group.locator('[data-auth-connection="work"]');
  await expect(work).toContainText('alice');
  await expect(work).toContainText('备注：工作账号');
  await expect(work.locator('code')).toHaveCount(0);
  await expect(work).toContainText('Token');
  await expect(work.locator('.credential-expiry')).toContainText('有效期至');
  await expect(
    group.locator('[data-auth-connection="personal"]'),
  ).toContainText('个人账号');
  await expect(
    group.locator('[data-auth-connection="personal"] code'),
  ).toHaveCount(0);
  await expect(
    group.locator('.auth-site-head [data-auth-new]'),
  ).toBeVisible();
  await expect(group.locator('.auth-account [data-auth-new]')).toHaveCount(0);
  await expect(page.locator('#auth-summary')).toContainText(
    '1 个网站 · 2 条登录记录',
  );
  await expect(work.getByRole('button', { name: '删除账号' })).toHaveCount(0);
  const details = await manage(page, 'work');
  await expect(details.locator('.account-detail-credentials code')).toHaveText('ghp_****work');
  await expect(details).toContainText('最近验证');
});

test('same-named accounts retain masked identifiers before choosing a login action', async ({ page }) => {
  await mock(page, [{ ...site, accounts: [
    { ...personal, id: 'first-unknown', label: 'GitHub', credentials: [{ ...account.credentials[0], preview: 'ghp_****first' }] },
    { ...personal, id: 'second-unknown', label: 'GitHub', credentials: [{ ...account.credentials[0], preview: 'ghp_****second' }] },
  ] }]);
  await expect(page.locator('[data-auth-connection="first-unknown"] code')).toHaveText('ghp_****first');
  await expect(page.locator('[data-auth-connection="second-unknown"] code')).toHaveText('ghp_****second');
  await expect(page.locator('[data-auth-login="first-unknown"]')).toBeEnabled();
  await expect(page.locator('[data-auth-login="second-unknown"]')).toBeEnabled();
});

test('new sign-in adds an account, closes automatically and preserves other settings drafts', async ({
  page,
}) => {
  const writes = await mock(page);
  await page.getByRole('tab', { name: 'AI 模型', exact: true }).click();
  await page.getByRole('button', { name: '添加来源', exact: true }).click();
  await page.locator('#llm-name').fill('draft-model');
  await page.getByRole('tab', { name: '登录与凭据', exact: true }).click();
  await page.getByRole('button', { name: '新增登录' }).click();
  await expect(page.getByRole('heading', { name: '填写 Token' })).toBeVisible();
  await page.getByLabel('Token', { exact: true }).fill('fixture-token');
  await page.getByLabel('Token', { exact: true }).press('Enter');
  await expect(page.locator('.auth-account')).toHaveCount(3);
  await expect(page.locator('#login-dialog')).not.toBeVisible();
  await expect(page.locator('#toast')).toContainText('凭据已保存');
  await expect(
    page.locator('[data-auth-site="github"] [data-auth-new]'),
  ).toBeFocused();
  await page.getByRole('tab', { name: 'AI 模型', exact: true }).click();
  await expect(page.locator('#llm-name')).toHaveValue('draft-model');
  expect(writes.find((write) => write.path.endsWith('/login'))).toEqual({
    method: 'POST',
    path: '/api/auth/sites/github/login',
    body: { method: 'token', requestId: expect.any(String) },
  });
  await page.getByRole('tab', { name: '登录与凭据', exact: true }).click();
  const preserved = await manage(page, 'work');
  await expect(preserved.locator('.account-detail-credentials code')).toHaveText('ghp_****work');
});

test('destructive confirmation names the account and deletes only that account', async ({
  page,
}) => {
  const writes = await mock(page);
  const confirmation = await requestDelete(page);
  await expect(confirmation).toContainText('个人账号');
  await expect(confirmation).toContainText('ghp_****mine');
  await expect(
    confirmation.getByRole('button', { name: '取消' }),
  ).toBeFocused();
  expect(writes).toEqual([]);
  await confirmation.getByRole('button', { name: '删除账号' }).click();
  await expect(page.locator('.auth-account')).toHaveCount(1);
  await expect(page.locator('[data-auth-connection="work"]')).toContainText(
    'alice',
  );
  expect(writes.filter((write) => write.method === 'DELETE')).toEqual([
    { method: 'DELETE', path: '/api/auth/connections/personal', body: {} },
  ]);
});

test('last account deletion preserves the site and a fresh login after reload', async ({
  page,
}) => {
  await mock(page, [{ ...site, accounts: [account] }]);
  const confirmation = await requestDelete(page, 'work');
  await confirmation.getByRole('button', { name: '删除账号' }).click();
  await expect(page.locator('.auth-account')).toHaveCount(0);
  await expect(page.locator('[data-auth-site="github"]')).toContainText(
    '还没有登录账号',
  );
  await page.reload();
  await expect(page.locator('#settings-auth')).toBeVisible();
  await page.getByRole('button', { name: '新增登录' }).click();
  await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
});

test('cancel and Escape leave saved accounts intact and restore focus', async ({
  page,
}) => {
  const writes = await mock(page);
  const confirmation = await requestDelete(page);
  await confirmation.press('Escape');
  await expect(page.locator('#account-dialog [data-delete]')).toBeFocused();
  await page.locator('#account-dialog').press('Escape');
  await expect(
    page.locator('[data-auth-connection="personal"] .auth-manage'),
  ).toBeFocused();
  await expect(page.locator('.auth-account')).toHaveCount(2);
  expect(writes).toEqual([]);
});

test('source usage is disclosed in account management and prevents deletion', async ({
  page,
}) => {
  await mock(page, [
    {
      ...site,
      accounts: [
        { ...account, sourceIds: ['source'], sourceNames: ['工作动态'] },
      ],
    },
  ]);
  const row = page.locator('[data-auth-connection="work"]');
  await expect(row).toContainText('关联 1 个数据源');
  const dialog = await manage(page);
  await expect(dialog).toContainText('工作动态');
  await expect(dialog).toContainText('解除关联后可删除');
  await expect(dialog.getByRole('button', { name: '删除账号' })).toBeDisabled();
});

test('saving a remark preserves username and credential, with inline feedback', async ({
  page,
}) => {
  const writes = await mock(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/auth/connections/work', async (route) => {
    if (route.request().method() === 'PATCH') await gate;
    await route.fallback();
  });
  const dialog = await manage(page);
  await dialog.getByLabel('账号备注', { exact: true }).fill('团队账号');
  await dialog.getByRole('button', { name: '保存备注', exact: true }).click();
  await expect(
    dialog.getByLabel('账号备注', { exact: true }),
  ).not.toBeEditable();
  release();
  await expect(dialog.locator('[role=status]')).toHaveText('备注已保存');
  const row = page.locator('[data-auth-connection="work"]');
  await expect(row).toContainText('备注：团队账号');
  await expect(row).toContainText('alice');
  await expect(dialog.locator('.account-detail-credentials code')).toHaveText('ghp_****work');
  expect(writes.find((write) => write.method === 'PATCH')?.body).toEqual({
    label: '团队账号',
  });
  await dialog
    .getByLabel('账号备注', { exact: true })
    .fill('下一次未保存的备注');
  await expect(dialog.locator('[role=status]')).toHaveText('');
});

test('method selection is contextual, keyboard accessible and explains unavailable methods', async ({
  page,
}) => {
  const writes = await mock(page, [
    {
      ...site,
      defaultMethod: null,
      methods: [
        method,
        { ...method, id: 'qr', label: '扫码登录' },
        {
          ...method,
          id: 'oauth',
          label: 'OAuth',
          available: false,
          unavailableReason: '未配置应用',
        },
      ],
    },
  ]);
  await page.getByRole('button', { name: '新增登录' }).click();
  const dialog = page.locator('#login-method-dialog');
  await expect(dialog.getByText('未配置应用')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: /OAuth/ })).toBeDisabled();
  expect(writes).toEqual([]);
  await dialog.getByRole('radio', { name: '扫码登录', exact: true }).check();
  await dialog.getByRole('button', { name: '继续' }).click();
  await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
  expect(writes.find((write) => write.path.endsWith('/login'))?.body).toEqual({
    method: 'qr',
    requestId: expect.any(String),
  });
});

test('search and status filters keep account context and can be cleared', async ({
  page,
}) => {
  await mock(page, [
    {
      ...site,
      accounts: [
        account,
        personal,
        {
          ...personal,
          id: 'expired',
          label: '过期账号',
          verification: 'expired',
        },
      ],
    },
  ]);
  await page.getByPlaceholder('搜索网站或账号').fill('个人');
  await expect(page.locator('.auth-account')).toHaveCount(1);
  await expect(page.locator('[data-auth-site] h3')).toHaveText('GitHub');
  await page.locator('#auth-search').fill('unmatched');
  await expect(page.getByText('没有找到匹配的账号')).toBeVisible();
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.locator('#auth-search')).toBeFocused();
  await page.getByLabel('筛选账号状态').selectOption('attention');
  await expect(page.locator('.auth-account')).toHaveCount(1);
  await expect(page.locator('.auth-account')).toContainText('过期账号');
});

test('settings tabs support keyboard navigation and preserve category across reload', async ({
  page,
}) => {
  await mock(page);
  const tab = page.getByRole('tab', { name: '登录与凭据', exact: true });
  await tab.focus();
  await tab.press('ArrowRight');
  const languageTab = page.getByRole('tab', {
    name: '平台语言',
    exact: true,
  });
  await expect(languageTab).toBeFocused();
  await languageTab.press('ArrowRight');
  const reportsTab = page.getByRole('tab', { name: '上报入口', exact: true });
  await expect(reportsTab).toBeFocused();
  await expect(page.locator('#settings-reports')).toBeVisible();
  await reportsTab.press('ArrowRight');
  await expect(
    page.getByRole('tab', { name: 'AI 模型', exact: true }),
  ).toBeFocused();
  await expect(page.locator('#settings-llm')).toBeVisible();
  await expect(page.locator('#settings-auth')).toBeHidden();
  await page.getByRole('button', { name: '添加来源', exact: true }).click();
  await page.locator('#llm-name').fill('draft-model');
  await expect(page.locator('#settings-tab-llm .settings-draft')).toBeVisible();
  await page.getByRole('tab', { name: '网络代理', exact: true }).click();
  await page.reload();
  await expect(page.locator('#settings-proxy')).toBeVisible();
  await expect(
    page.getByRole('tab', { name: '网络代理', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
});

test('saving repair switches excludes hidden model and API key drafts', async ({
  page,
}) => {
  const writes = await mock(page);
  await page.getByRole('tab', { name: 'AI 模型', exact: true }).click();
  await page.getByRole('button', { name: '添加来源', exact: true }).click();
  await page.locator('#llm-name').fill('unsaved-model');
  await page.locator('#llm-key').fill('fixture-key-draft');
  await page.getByRole('tab', { name: '数据源 AI 修复', exact: true }).click();
  await page
    .getByRole('checkbox', { name: '启用 AI 修复', exact: true })
    .check();
  const retention = page.getByLabel('自动修复记录保留天数');
  await expect(retention).toHaveValue('30');
  await retention.fill('45');
  await page.getByRole('button', { name: '保存修复设置' }).click();
  await expect(page.locator('#toast')).toContainText('修复设置已保存');
  expect(
    writes.find((write) => write.path === '/api/settings/llm')?.body,
  ).toEqual({ repairEnabled: true, autoRepair: false, repairRetentionDays: 45 });
  await page.getByRole('tab', { name: 'AI 模型', exact: true }).click();
  await expect(page.locator('#llm-name')).toHaveValue('unsaved-model');
  await expect(page.locator('#llm-key')).toHaveValue('fixture-key-draft');
  await expect(page.locator('#settings-tab-llm .settings-draft')).toBeVisible();
});

test('unconfirmed startup checks the same intent before another authorization', async ({
  page,
}) => {
  await mock(page);
  const bodies: Array<{ requestId: string; retry?: boolean }> = [];
  await page.route('**/api/auth/sites/github/login', (route) => {
    bodies.push(route.request().postDataJSON());
    return bodies.length === 1
      ? route.fulfill({
          status: 503,
          json: { error: 'REQUEST_FAILED', message: '暂时不可用' },
        })
      : route.fulfill({ json: session });
  });
  await page.getByRole('button', { name: '新增登录' }).click();
  await expect(
    page.getByRole('heading', { name: '登录创建结果待确认' }),
  ).toBeVisible();
  await page.getByRole('button', { name: '读取登录状态' }).click();
  await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(bodies[1].requestId).toBe(bodies[0].requestId);
  expect(bodies[1].retry).toBe(true);
});

test('sensitive fields can be inspected deliberately without losing input on polling', async ({
  page,
}) => {
  await mock(page);
  await page.getByRole('button', { name: '新增登录' }).click();
  const input = page.getByLabel('Token', { exact: true });
  await input.fill('fixture-token');
  await expect(input).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: '显示内容' }).click();
  await expect(input).toHaveAttribute('type', 'text');
  await expect(input).toHaveValue('fixture-token');
  await page.getByRole('button', { name: '隐藏内容' }).click();
  await expect(input).toHaveAttribute('type', 'password');
});

test('failed remark and delete requests preserve drafts and allow retry', async ({
  page,
}) => {
  await mock(page);
  await page.route('**/api/auth/connections/personal', (route) =>
    route.fulfill({
      status: 503,
      json: { error: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用' },
    }),
  );
  const dialog = await manage(page, 'personal');
  await dialog.getByLabel('账号备注', { exact: true }).fill('待保存备注');
  await dialog.getByRole('button', { name: '保存备注' }).click();
  await expect(dialog.locator('[role=alert]')).toBeVisible();
  await expect(dialog.getByLabel('账号备注', { exact: true })).toHaveValue(
    '待保存备注',
  );
  await expect(dialog.getByRole('button', { name: '保存备注', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '删除账号' }).click();
  const confirmation = page.locator('#account-delete-dialog');
  await confirmation.getByRole('button', { name: '删除账号' }).click();
  await expect(confirmation.locator('[role=alert]')).toBeVisible();
  await expect(
    confirmation.getByRole('button', { name: '删除账号' }),
  ).toBeEnabled();
  await expect(page.locator('.auth-account')).toHaveCount(2);
});

test('directory failures offer retry, and a genuinely empty directory gives guidance', async ({
  page,
}) => {
  await mock(page);
  await page.route('**/api/auth/sites', (route) =>
    route.fulfill({ status: 503, json: { error: { message: '连接失败' } } }),
  );
  await openNavigation(page);
  await page.click('#nav-settings');
  await expect(page.locator('#auth-list [role=alert]')).toBeVisible();
  await page.route('**/api/auth/sites', (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.getByRole('button', { name: '重新加载' }).click();
  await expect(
    page.getByRole('heading', { name: '还没有接入网站' }),
  ).toBeVisible();
  await expect(page.locator('#auth-list [role=alert]')).toHaveCount(0);
});

test('account website icons share the source image loader and retain an initial when missing', async ({
  page,
}) => {
  await mock(page);
  await page.route('**/api/auth/sites/github/icon', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAZkAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.reload();
  const image = page.locator('[data-auth-site="github"] .site-icon-image');
  await expect
    .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
  await expect(image).toBeVisible();
  await page.route('**/api/auth/sites/github/icon', (route) =>
    route.fulfill({ status: 404, body: '' }),
  );
  await page.reload();
  await expect(image).toBeHidden();
  await expect(
    page.locator('[data-auth-site="github"] .auth-site-icon'),
  ).toHaveText('G');
});

for (const language of ["zh", "en"])
  for (const width of [320, 390, 768, 1134, 1280, 1512, 1600, 1920, 2048]) {
    test(`${language} account directory and dialogs fit a ${width}px viewport`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem("ui_language", lang),
        language,
      );
      await page.setViewportSize({ width, height: 1000 });
      const cookie = {
        ...personal,
        id: "cookie",
        driverKey: "xueqiu",
        label: "雪球",
        credentials: [
          {
            ...account.credentials[0],
            label: "Cookie",
            kind: "cookies",
            preview: "7720****7890",
          },
        ],
      };
      await mock(page, [
        site,
        { ...site, key: "xueqiu", name: "雪球", accounts: [cookie] },
        {
          ...site,
          key: "pending",
          name: "较长名称的网站 / Public research",
          accounts: [
            {
              ...personal,
              id: "pending",
              driverKey: "pending",
              configured: false,
              verification: "not_configured",
              credentials: [],
            },
          ],
        },
      ]);
      await expect(
        page.locator('[data-auth-connection="cookie"]'),
      ).toContainText("Cookie");
      await expect(
        page.locator('[data-auth-connection="cookie"] code'),
      ).toHaveCount(0);
      const actionSurfaces = await page.locator('.auth-login').evaluateAll(buttons =>
        buttons.map(button => ({
          relogin: button.classList.contains('auth-relogin'),
          background: getComputedStyle(button).backgroundColor,
        })),
      );
      expect(actionSurfaces.find(action => !action.relogin)!.background).not.toBe(
        actionSurfaces.find(action => action.relogin)!.background,
      );
      const cards = page.locator(".auth-site");
      const first = (await cards.first().boundingBox())!;
      for (const group of await cards.all()) {
        const box = (await group.boundingBox())!;
        expect(Math.abs(box.x - first.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(box.width - first.width)).toBeLessThanOrEqual(1);
      }
      const alignment = await page
        .locator(".auth-account")
        .evaluateAll((rows) =>
          rows.map((row) => {
            const get = (selector: string) =>
              row.querySelector(selector)!.getBoundingClientRect();
            const login = get("[data-auth-login]");
            return {
              name: get(".auth-head").x,
              credentials: get(".auth-credentials").x,
              sources: get(".auth-account-meta").x,
              login: login.x,
              loginWidth: login.width,
              manage: get(".auth-manage").right,
            };
          }),
        );
      for (const key of [
        "name",
        "credentials",
        "sources",
        "login",
        "loginWidth",
        "manage",
      ] as const)
        expect(
          Math.max(...alignment.map((row) => row[key])) -
            Math.min(...alignment.map((row) => row[key])),
        ).toBeLessThanOrEqual(1);
      if (
        await page.locator('#settings-auth').evaluate(el => el.clientWidth >= 1000)
      ) {
        const headings = await page
          .locator('.auth-directory-main-columns > span')
          .evaluateAll(elements => elements.map(el => el.getBoundingClientRect().left));
        const keys = ['name', 'credentials', 'sources'] as const;
        for (const [index, key] of keys.entries()) {
          expect(Math.abs(headings[index]! - alignment[0]![key])).toBeLessThanOrEqual(1);
        }
      }
      if (width >= 1100) {
        const nav = (await page.locator(".settings-nav").boundingBox())!;
        const heading = (await page.locator(".auth-page-head").boundingBox())!;
        expect(Math.abs(heading.y - nav.y)).toBeLessThanOrEqual(1);
      }
      for (const card of await cards.all()) {
        const bounds = (await card.boundingBox())!;
        for (const control of await card.locator("button").all()) {
          const box = (await control.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(bounds.x);
          expect(box.x + box.width).toBeLessThanOrEqual(
            bounds.x + bounds.width,
          );
        }
      }
      expect(
        await page
          .locator("body")
          .evaluate((el) => el.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await page.screenshot({
        path: info.outputPath(`directory-${language}-${width}.png`),
        fullPage: true,
      });
      const dialog = await manage(page);
      expect(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      const box = await dialog.boundingBox();
      const contentHeight = await dialog
        .locator("#account-content")
        .evaluate((el) => el.scrollHeight);
      expect(box!.height).toBeLessThanOrEqual(contentHeight + 4);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      await page.screenshot({
        path: info.outputPath(`dialog-${language}-${width}.png`),
      });
    });
  }

test('usable unidentified credentials have a separate neutral identity status', async ({
  page,
}) => {
  await mock(page, [
    { ...site, accounts: [{ ...personal, verification: 'verified' }] },
  ]);
  const row = page.locator('[data-auth-connection="personal"]');
  await expect(row).toContainText('已登录');
  await expect(row.locator('.auth-identity')).toHaveText('账号未识别');
  await expect(row).not.toContainText('添加于');
  await expect(row.locator('code')).toHaveCount(0);
  await expect(row.locator('[data-auth-login]')).toBeEnabled();
  const dialog = await manage(page, 'personal');
  await expect(dialog.locator('.auth-identity')).toHaveText('账号未识别');
  await expect(dialog).toContainText('添加于');
  await expect(dialog.locator('.account-detail-credentials code')).toHaveText('ghp_****mine');
  await page.screenshot({ path: '/tmp/omniweaver-identity-status.png' });
});

test('host identity confirmation stays in the login dialog and supports explicit save as a separate record', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page);
  let submits = 0;
  const confirm = {
    ...session,
    connectionId: 'work',
    interaction: {
      id: 'identity-decision',
      title: '无法确认本次登录的账号',
      blocks: [
        {
          type: 'text',
          text: '本次登录未能识别账号，尚未覆盖原凭据。你可以另存为独立记录；若选择替换，原账号身份和用户名会被清除，关联来源将使用本次凭据。关闭窗口会保留原记录。',
        },
      ],
      fields: [],
      actions: [
        { id: 'identity-save-new', label: '另存为独立记录', submitFields: [] },
        { id: 'identity-replace', label: '替换并清除原身份', submitFields: [] },
      ],
    },
  };
  await page.route('**/api/auth/sessions/*/submit', async (route) => {
    submits++;
    if (submits === 1) await route.fulfill({ json: confirm });
    else {
      expect(route.request().postDataJSON().actionId).toBe('identity-save-new');
      await route.fulfill({
        json: {
          ...session,
          status: 'succeeded',
          interaction: undefined,
          result: {
            verification: 'verified',
            identity: 'unknown',
            connectionId: 'separate-record',
          },
        },
      });
    }
  });
  await page.locator('[data-auth-connection="work"] [data-auth-login]').click();
  await page.getByLabel('Token', { exact: true }).fill('fixture-secret');
  await page.getByRole('button', { name: '保存并验证', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '无法确认本次登录的账号' }),
  ).toBeVisible();
  await expect(page.locator('[data-login-field]')).toHaveCount(0);
  await expect(page.locator('#login-dialog')).not.toContainText(
    'fixture-secret',
  );
  await expect(page.locator('[data-auth-connection="work"]')).toContainText(
    'alice',
  );
  await expect(
    page.getByRole('button', { name: '替换并清除原身份', exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: '/tmp/omniweaver-identity-confirmation.png' });
  await page
    .getByRole('button', { name: '另存为独立记录', exact: true })
    .click();
  await expect(page.locator('#login-dialog')).not.toBeVisible();
  await expect(page.locator('#toast')).toContainText('本次凭据独立保存');
  await expect(
    page.locator('#login-dialog .settings-error:visible'),
  ).toHaveCount(0);
});

test('application selection is inside add sign-in, reuses another account configuration without writes', async ({
  page,
}) => {
  const writes = await mock(page, [{ ...site, canSetup: true }]);
  await page.route('**/api/auth/sites/github/setup', (route) =>
    route.fulfill({
      json: {
        driverHash: 'hash',
        applications: [
          {
            label: 'Default',
            profiles: [{ id: 'demo', clientId: 'app-default' }],
          },
          {
            connectionId: 'personal',
            label: 'Other',
            profiles: [{ id: 'demo', clientId: 'app-other' }],
          },
        ],
        profiles: [
          {
            id: 'demo',
            clientId: 'app-default',
            needsSecret: true,
            secretConfigured: true,
          },
        ],
      },
    }),
  );
  await expect(page.locator('.auth-site [data-auth-setup]')).toHaveCount(
    0,
  );
  await page.getByRole('button', { name: '新增登录', exact: true }).click();
  const dialog = page.locator('.auth-setup-dialog');
  await expect(dialog.getByText('2 · 授权账号')).toBeVisible();
  await expect(dialog.getByLabel('App Secret', { exact: true })).toBeHidden();
  await dialog.getByLabel('选择应用', { exact: true }).selectOption('1');
  await dialog.getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.getByRole('heading', { name: '填写 Token' })).toBeVisible();
  expect(writes.find((w) => w.path.endsWith('/login'))?.body).toEqual({
    method: 'token',
    templateConnectionId: 'personal',
    requestId: expect.any(String),
  });
  expect(writes.some((w) => w.method === 'PUT')).toBe(false);
});

test('account directory, management and login controls remain accessible across themes and widths', async ({
  page,
}, info) => {
  await mock(page);
  await auditAcrossThemes(page, info, 'accounts');
  const dialog = await manage(page);
  await expect(dialog).toBeVisible();
  await auditAcrossThemes(page, info, 'account-management');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '新增登录', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '填写 Token', exact: true }),
  ).toBeVisible();
  await auditAcrossThemes(page, info, 'login-interaction');
});

test('application choices preserve a new application draft and require its own secret', async ({
  page,
}, info) => {
  const writes = await mock(page, [{ ...site, canSetup: true }]);
  await page.route('**/api/auth/sites/github/setup', (route) =>
    route.fulfill({
      json: {
        driverHash: 'fixture-hash',
        applications: [
          {
            label: '已配置应用',
            profiles: [{ id: 'demo', clientId: 'existing-client' }],
          },
        ],
        profiles: [
          {
            id: 'demo',
            clientId: 'existing-client',
            needsSecret: true,
            secretConfigured: true,
          },
        ],
      },
    }),
  );
  await page.getByRole('button', { name: '新增登录', exact: true }).click();
  const dialog = page.locator('.auth-setup-dialog');
  const choice = dialog.getByLabel('选择应用', { exact: true });
  await expect(choice).toBeVisible();
  await auditAcrossThemes(page, info, 'application-reuse');
  await choice.selectOption('new');
  const client = dialog.getByLabel('App ID / Client ID', { exact: true });
  const secret = dialog.getByLabel('App Secret', { exact: true });
  await expect(client).toHaveValue('');
  await client.fill('draft-client');
  await secret.fill('fixture-secret');
  await choice.selectOption('0');
  await expect(client).toBeHidden();
  await choice.selectOption('new');
  await expect(client).toHaveValue('draft-client');
  await expect(secret).toHaveValue('fixture-secret');
  await client.fill('existing-client');
  await secret.fill('');
  await dialog
    .getByRole('button', { name: '保存并继续登录', exact: true })
    .click();
  await expect(secret).toBeFocused();
  expect(writes).toHaveLength(0);
  await auditAcrossThemes(page, info, 'application-new');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(
      `${language} ${theme} native application dialog zoom`,
      () => {
        zoomTest.use({ colorScheme: theme });
        zoomTest(
          'native application dialog zoom retains its draft and visible keyboard controls',
          async ({ page, zoom }, info) => {
            await page.addInitScript(
              (lang) => localStorage.setItem('ui_language', lang),
              language,
            );
            const empty = {
              ...site,
              accounts: [],
              methods: [],
              canLogin: false,
              canSetup: true,
            };
            const writes = await mock(page, [empty]);
            await page.route('**/api/auth/sites/github/setup', (route) =>
              route.fulfill({
                json: {
                  driverHash: 'fixture-driver',
                  instructions:
                    'Create the application in its own console, then enter its credentials here.',
                  profiles: [
                    {
                      id: 'fixture',
                      clientId: '',
                      needsSecret: true,
                      secretConfigured: false,
                    },
                  ],
                },
              }),
            );
            await page
              .getByRole('button', {
                name: language === 'zh' ? '新增登录' : 'Add sign-in',
                exact: true,
              })
              .click();
            const dialog = page.locator('.auth-setup-dialog');
            await expect(dialog).toHaveAccessibleName(
              language === 'zh' ? '配置应用' : 'Configure app',
            );
            await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(
              language === 'zh' ? '配置应用' : 'Configure app',
            );
            await expect(dialog.locator('.settings-hint').first()).toHaveText(
              language === 'zh'
                ? '填写本次登录使用的应用凭证，保存后继续授权账号。'
                : 'Enter the app credentials for this sign-in, then save to authorize your account.',
            );
            const initialBounds = await dialog.evaluate((el) => {
              const r = el.getBoundingClientRect();
              return {
                height: r.height,
                viewport: innerHeight,
                center: (r.left + r.right) / 2,
                viewportCenter: innerWidth / 2,
              };
            });
            expect(initialBounds.height).toBeLessThan(
              initialBounds.viewport - 48,
            );
            expect(initialBounds.center).toBeCloseTo(
              initialBounds.viewportCenter,
              0,
            );
            const client = dialog.getByLabel('App ID / Client ID', {
              exact: true,
            });
            await client.fill('Retain application draft');
            for (const factor of [2, 4, 1]) {
              expect(await zoom(factor)).toBeCloseTo(factor, 6);
              await expectZoomControl(client);
              await expect(client).toHaveValue('Retain application draft');
              if (factor === 4) {
                const headingSize = await dialog
                  .locator('h2')
                  .evaluate((el) => ({
                    height: el.getBoundingClientRect().height,
                    font: parseFloat(getComputedStyle(el).fontSize),
                  }));
                expect(headingSize.height).toBeLessThanOrEqual(
                  headingSize.font * 1.8,
                );
              }
              await nativeZoomScreenshot(
                page,
                info.outputPath(`application-zoom-${factor}.png`),
              );
            }
            expect(await zoom(4)).toBeCloseTo(4, 6);
            await expectZoomControl(client);
            const secret = dialog.getByLabel('App Secret', { exact: true });
            await client.press('Tab');
            await expectZoomControl(secret);
            await secret.fill('fixture-secret');
            const submit = dialog.locator('[type=submit]');
            await secret.press('Tab');
            await expectZoomControl(submit);
            const cancel = dialog.locator('[data-cancel]');
            await cancel.focus();
            await expectZoomControl(cancel);
            await cancel.press('Enter');
            await expect(dialog).toHaveCount(0);
            expect(writes).toHaveLength(0);
            expect(
              await page.evaluate(() => JSON.stringify(localStorage)),
            ).not.toContain('fixture-secret');
          },
        );
      },
    );

for (const language of ['zh', 'en'])
  for (const width of [320, 1440])
    test(`${language} reusable application choices retain truthful guidance at${width}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 640 });
      const writes = await mock(page, [{ ...site, canSetup: true }]);
      await page.route('**/api/auth/sites/github/setup', (route) =>
        route.fulfill({
          json: {
            driverHash: 'fixture-driver',
            applications: [
              {
                label: 'Reusable app',
                profiles: [{ id: 'fixture', clientId: 'saved-client' }],
              },
            ],
            profiles: [
              {
                id: 'fixture',
                clientId: 'saved-client',
                needsSecret: true,
                secretConfigured: true,
              },
            ],
          },
        }),
      );
      await page
        .getByRole('button', {
          name: language === 'zh' ? '新增登录' : 'Add sign-in',
          exact: true,
        })
        .click();
      const dialog = page.locator('.auth-setup-dialog');
      const choice = dialog.locator('[name=application]');
      await expect(choice).toBeVisible();
      await expect(dialog).toHaveAccessibleName(
        language === 'zh' ? '选择应用' : 'Choose app',
      );
      if (width === 320) {
        const headingSize = await dialog.locator('h2').evaluate((el) => ({
          height: el.getBoundingClientRect().height,
          font: parseFloat(getComputedStyle(el).fontSize),
        }));
        expect(headingSize.height).toBeLessThanOrEqual(headingSize.font * 1.8);
      }
      await expect(dialog.locator('.settings-hint').first()).toContainText(
        language === 'zh' ? '复用已有应用' : 'Reuse a saved app',
      );
      await choice.selectOption('new');
      await dialog
        .getByLabel('App ID / Client ID', { exact: true })
        .fill('Keep the new app draft');
      await choice.selectOption('0');
      await choice.selectOption('new');
      await expect(
        dialog.getByLabel('App ID / Client ID', { exact: true }),
      ).toHaveValue('Keep the new app draft');
      await page.screenshot({
        path: info.outputPath('reusable-application-guidance.png'),
      });
      await dialog.locator('[data-cancel]').click();
      await expect(dialog).toHaveCount(0);
      expect(writes).toHaveLength(0);
    });

const recoverySetup = {
  driverHash: 'recovery-fixture',
  profiles: [
    { id: 'fixture', clientId: '', needsSecret: true, secretConfigured: false },
  ],
};
for (const language of ['zh', 'en'])
  for (const width of [320, 1440]) {
    test(`${language} application read failure has safe recovery at${width}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 640 });
      const writes = await mock(page, [{ ...site, canSetup: true }]);
      let fail = true;
      await page.route('**/api/auth/sites/github/setup', (route) =>
        fail
          ? route.fulfill({
              status: 503,
              json: {
                error: 'AUTH_SETUP_UNAVAILABLE',
                message: 'Unexpected credential echo: fixture-private-value',
              },
            })
          : route.fulfill({ json: recoverySetup }),
      );
      await page
        .getByRole('button', {
          name: language === 'zh' ? '新增登录' : 'Add sign-in',
          exact: true,
        })
        .click();
      const dialog = page.locator('.auth-setup-dialog');
      await expect(dialog.getByRole('alert')).toHaveText(
        language === 'zh'
          ? '暂时无法读取应用配置，请重新加载后再继续。'
          : 'Could not load app settings. Reload to continue.',
      );
      await expect(dialog).not.toContainText('fixture-private-value');
      const details = dialog.locator('[data-error-details]');
      await details.locator('summary').press('Enter');
      await expect(details.locator('pre')).toHaveText('AUTH_SETUP_UNAVAILABLE');
      await page.screenshot({
        path: info.outputPath('application-read-recovery.png'),
      });
      if (language === 'zh')
        await auditAcrossThemes(page, info, 'application-read-recovery');
      fail = false;
      await dialog
        .getByRole('button', {
          name: language === 'zh' ? '重新加载' : 'Reload',
          exact: true,
        })
        .click();
      await expect(
        dialog.getByLabel('App ID / Client ID', { exact: true }),
      ).toBeFocused();
      await expect(dialog.getByRole('alert')).toBeEmpty();
      expect(writes).toHaveLength(0);
    });
    test(`${language} application save rejection keeps inputs without echoing credentials at${width}`, async ({
      page,
    }, info) => {
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await page.setViewportSize({ width, height: 640 });
      await mock(page, [{ ...site, canSetup: true }]);
      let code = 'AUTH_SETUP_INVALID',
        puts = 0,
        abortSave = false;
      const secret = 'fixture-private-value';
      await page.route('**/api/auth/sites/github/setup', (route) => {
        if (route.request().method() === 'PUT') {
          puts++;
          if (abortSave) return route.abort('failed');
          return route.fulfill({
            status: 400,
            json: { error: code, message: 'Rejected app secret: ' + secret },
          });
        }
        return route.fulfill({ json: recoverySetup });
      });
      await page
        .getByRole('button', {
          name: language === 'zh' ? '新增登录' : 'Add sign-in',
          exact: true,
        })
        .click();
      const dialog = page.locator('.auth-setup-dialog');
      const client = dialog.getByLabel('App ID / Client ID', { exact: true });
      await client.fill('Retain this client');
      const field = dialog.getByLabel('App Secret', { exact: true });
      await field.fill(secret);
      const copy =
        language === 'zh'
          ? {
              AUTH_SETUP_INVALID:
                '应用配置未通过校验。请检查填写内容后重试，当前输入已保留。',
              AUTH_CONFIGURATION_CHANGED:
                '登录配置已更新。当前输入已保留，请返回账号设置，重新打开并核对后再保存。',
              AUTH_APP_SECRET_REQUIRED:
                '应用配置需要 App Secret。请核对应用密钥后重试，当前输入已保留。',
              AUTH_CREDENTIAL_MASKED:
                '不能使用掩码或占位文字作为密钥。请填写真实的 App Secret 后重试。',
            }
          : {
              AUTH_SETUP_INVALID:
                'App settings did not pass validation. Check the fields and retry; your input is retained.',
              AUTH_CONFIGURATION_CHANGED:
                'Sign-in settings changed. Your input is retained. Return to account settings and reopen the form before saving.',
              AUTH_APP_SECRET_REQUIRED:
                'An App Secret is required. Check the app secret and retry; your input is retained.',
              AUTH_CREDENTIAL_MASKED:
                'A masked value or placeholder cannot be used as a secret. Enter the actual App Secret and retry.',
            };
      for (const [failure, expected] of Object.entries(copy)) {
        code = failure;
        await dialog.locator('[type=submit]').click();
        await expect(dialog.getByRole('alert')).toHaveText(expected);
        await expect(dialog.getByRole('alert')).toBeFocused();
        await expect(client).toHaveValue('Retain this client');
        await expect(client).toBeEnabled();
        await expect(field).toHaveValue(secret);
        await expect(dialog).not.toContainText(secret);
        const details = dialog.locator('[data-error-details]');
        await details.locator('summary').press('Enter');
        await expect(details.locator('pre')).toHaveText(code);
      }
      await page.screenshot({
        path: info.outputPath('application-save-recovery.png'),
      });
      if (language === 'zh')
        await auditAcrossThemes(page, info, 'application-save-recovery');
      code = 'UNEXPECTED_GATEWAY_ERROR';
      await dialog.locator('[type=submit]').click();
      const unconfirmed =
        language === 'zh'
          ? '应用配置的保存结果暂时无法确认。当前输入已保留，请核对配置后再决定是否重试。'
          : 'The app save result could not be confirmed. Your input is retained; check the settings before retrying.';
      await expect(dialog.getByRole('alert')).toHaveText(unconfirmed);
      abortSave = true;
      await dialog.locator('[type=submit]').click();
      await expect(dialog.getByRole('alert')).toHaveText(unconfirmed);
      await expect(dialog.locator('[data-error-details]')).toBeHidden();
      await expect(client).toHaveValue('Retain this client');
      await expect(field).toHaveValue(secret);
      await expect(dialog).not.toContainText(secret);
      if (language === 'zh')
        await auditAcrossThemes(page, info, 'application-save-unconfirmed');
      expect(puts).toBe(6);
      expect(
        await page.evaluate(() => JSON.stringify(localStorage)),
      ).not.toContain(secret);
    });
  }

for (const language of ['zh', 'en'])
  for (const theme of ['light', 'dark'] as const)
    zoomTest.describe(
      `${language} ${theme} native application recovery`,
      () => {
        zoomTest.use({ colorScheme: theme });
        zoomTest(
          'saved application recovery reloads accounts without resubmitting credentials',
          async ({ page, zoom }, info) => {
            await page.addInitScript(
              (lang) => localStorage.setItem('ui_language', lang),
              language,
            );
            const writes = await mock(page, [{ ...site, canSetup: true }]);
            let maySave = false,
              saved = false,
              directoryReady = false,
              puts = 0;
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            await page.route('**/api/auth/sites/github/setup', (route) => {
              if (route.request().method() === 'PUT') {
                puts++;
                if (!maySave)
                  return route.fulfill({
                    status: 400,
                    json: {
                      error: 'AUTH_SETUP_INVALID',
                      message: 'Rejected fixture-private-value',
                    },
                  });
                saved = true;
              }
              return route.fulfill({ json: recoverySetup });
            });
            await page.route('**/api/auth/sites', async (route) => {
              if (saved && !directoryReady)
                return route.fulfill({
                  status: 503,
                  json: { error: 'ACCOUNT_DIRECTORY_UNAVAILABLE' },
                });
              if (saved) await gate;
              return route.fulfill({
                json: { items: [{ ...site, canSetup: true }] },
              });
            });
            await page
              .getByRole('button', {
                name: language === 'zh' ? '新增登录' : 'Add sign-in',
                exact: true,
              })
              .click();
            const dialog = page.locator('.auth-setup-dialog');
            await dialog
              .getByLabel('App ID / Client ID', { exact: true })
              .fill('Retain this client');
            const secret = dialog.getByLabel('App Secret', { exact: true });
            await secret.fill('fixture-private-value');
            expect(await zoom(4)).toBeCloseTo(4, 6);
            await expectZoomControl(secret);
            const submit = dialog.locator('[type=submit]');
            await submit.focus();
            await expectZoomControl(submit);
            await submit.press('Enter');
            const error = dialog.getByRole('alert');
            await expect(error).toContainText(
              language === 'zh' ? '未通过校验' : 'did not pass validation',
            );
            await expectZoomControl(error);
            await expect(dialog).not.toContainText('fixture-private-value');
            await expect(secret).toHaveValue('fixture-private-value');
            maySave = true;
            await submit.focus();
            await submit.press('Enter');
            await expect(error).toContainText(
              language === 'zh' ? '应用配置已保存' : 'App settings are saved',
            );
            await expectZoomControl(error);
            await expect(secret).toHaveValue('');
            await expect(secret).toBeDisabled();
            await expect(submit).toHaveText(
              language === 'zh' ? '重试并继续' : 'Retry and continue',
            );
            await nativeZoomScreenshot(
              page,
              info.outputPath('application-saved-recovery-zoom-4.png'),
            );
            directoryReady = true;
            await submit.focus();
            await expectZoomControl(submit);
            await nativeZoomScreenshot(
              page,
              info.outputPath('application-retry-action-zoom-4.png'),
            );
            await submit.press('Enter');
            await expect(dialog.getByRole('status')).toContainText(
              language === 'zh' ? '刷新账号列表' : 'account list',
            );
            await expect(dialog.locator('[data-cancel]')).toBeEnabled();
            expect(puts).toBe(2);
            release();
            await expect(dialog).toHaveCount(0);
            await expect(
              page.getByRole('heading', { name: '填写 Token', exact: true }),
            ).toBeVisible();
            expect(puts).toBe(2);
            expect(
              writes.filter((w) => w.path.endsWith('/login')),
            ).toHaveLength(1);
          },
        );
      },
    );

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} closing a saved application during account refresh cannot start a late sign-in`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await mock(page, [{ ...site, canSetup: true }]);
    let saved = false,
      puts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/auth/sites/github/setup', (route) => {
      if (route.request().method() === 'PUT') {
        saved = true;
        puts++;
      }
      return route.fulfill({ json: recoverySetup });
    });
    let logins = 0;
    await page.route('**/api/auth/sites/github/login', (route) => {
      logins++;
      return route.fulfill({ json: session });
    });
    await page.route('**/api/auth/sites', async (route) => {
      if (saved) await gate;
      return route.fulfill({ json: { items: [{ ...site, canSetup: true }] } });
    });
    await page.getByRole('button', { name: '新增登录', exact: true }).click();
    const dialog = page.locator('.auth-setup-dialog');
    await dialog
      .getByLabel('App ID / Client ID', { exact: true })
      .fill('saved-client');
    await dialog
      .getByLabel('App Secret', { exact: true })
      .fill('fixture-private-value');
    await dialog.locator('[type=submit]').click();
    await expect(dialog.getByRole('status')).toContainText('应用配置已保存');
    const close = dialog.locator('[data-cancel]');
    await expect(close).toBeEnabled();
    await expect(close).toHaveText('关闭');
    await dialog.press('Escape');
    await expect(dialog).toHaveCount(0);
    const refreshed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/auth/sites',
    );
    release();
    await (await refreshed).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    await expect(page.locator('#auth-summary')).toContainText('1 个网站');
    expect(puts).toBe(1);
    expect(logins).toBe(0);
    await expect(page.locator('#login-dialog')).not.toBeVisible();
  });
  test(`${theme} a dismissed application read respects newer page focus`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const writes = await mock(page, [{ ...site, canSetup: true }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/auth/sites/github/setup', async (route) => {
      await gate;
      return route.fulfill({ json: recoverySetup });
    });
    await page.getByRole('button', { name: '新增登录', exact: true }).click();
    await expect(
      page.locator('.auth-setup-dialog [role=status]'),
    ).toBeVisible();
    await page.evaluate(() => {
      document.querySelector<HTMLDialogElement>('.auth-setup-dialog')!.close();
      document.querySelector<HTMLInputElement>('#auth-search')!.focus();
    });
    await expect(page.locator('#auth-search')).toBeFocused();
    const loaded = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/auth/sites/github/setup',
    );
    release();
    await (await loaded).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    await expect(page.locator('.auth-setup-dialog')).toHaveCount(0);
    await expect(page.locator('#auth-search')).toBeFocused();
    expect(writes).toHaveLength(0);
  });
}


for (const language of ['zh', 'en']) {
  for (const width of [390, 1440]) {
    test(`${language} ${width}px unknown login recovery requires an explicit fresh intent after unavailable`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(
        (lang) => localStorage.setItem('ui_language', lang),
        language,
      );
      await mock(page);
      const bodies: Array<{ requestId: string; retry?: boolean }> = [];
      await page.route('**/api/auth/sites/github/login', (route) => {
        bodies.push(route.request().postDataJSON());
        if (bodies.length === 1) return route.abort('failed');
        if (bodies.length === 2)
          return route.fulfill({
            status: 404,
            json: {
              error: 'LOGIN_SESSION_UNAVAILABLE',
              message: 'Original session unavailable',
            },
          });
        return route.fulfill({ json: session });
      });
      await page.locator('[data-auth-new="github"]').click();
      await expect(page.locator('#retry-login')).toHaveText(
        language === 'zh' ? '读取登录状态' : 'Check login status',
      );
      await page.locator('#retry-login').click();
      await expect(page.locator('#retry-login')).toHaveText(
        language === 'zh' ? '重新发起登录' : 'Start a new sign-in',
      );
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toMatchObject({
        requestId: bodies[0].requestId,
        retry: true,
      });
      await page.locator('#retry-login').click();
      await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
      expect(bodies).toHaveLength(3);
      expect(bodies[2].requestId).not.toBe(bodies[0].requestId);
      expect(bodies[2].retry).toBeUndefined();
    });
  }
}

test('closing an unknown login recovers only to cancel it and a later response cannot displace a new account', async ({
  page,
}) => {
  const writes = await mock(page);
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const bodies: Array<{ requestId: string; retry?: boolean }> = [];
  await page.route('**/api/auth/sites/github/login', async (route) => {
    const body = route.request().postDataJSON();
    bodies.push(body);
    if (bodies.length === 1) return route.abort('failed');
    if (body.retry) {
      entered.resolve();
      await release.promise;
      return route.fulfill({
        json: { ...session, sessionId: 'abandoned-session' },
      });
    }
    return route.fulfill({
      json: { ...session, sessionId: 'current-session' },
    });
  });
  try {
    await page.locator('[data-auth-new="github"]').click();
    await expect(page.locator('#retry-login')).toBeVisible();
    await page.locator('#close-login').click();
    await entered.promise;
    await page.locator('[data-auth-new="github"]').click();
    await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
    await page.getByLabel('Token', { exact: true }).fill('new-intent-draft');
    release.resolve();
    await expect
      .poll(
        () =>
          writes.filter(
            (w) =>
              w.path === '/api/auth/sessions/abandoned-session' &&
              w.method === 'DELETE',
          ).length,
      )
      .toBe(1);
    await expect(page.getByLabel('Token', { exact: true })).toHaveValue(
      'new-intent-draft',
    );
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toMatchObject({
      requestId: bodies[0].requestId,
      retry: true,
    });
    expect(bodies[2].requestId).not.toBe(bodies[0].requestId);
    expect(bodies[2].retry).toBeUndefined();
    expect(
      writes.some(
        (w) =>
          w.path === '/api/auth/sessions/current-session' &&
          w.method === 'DELETE',
      ),
    ).toBe(false);
  } finally {
    release.resolve();
  }
});

test('known terminal retry and switching login methods each create a distinct intent', async ({
  page,
}) => {
  await mock(page, [
    {
      ...site,
      methods: [method, { ...method, id: 'alternate', label: 'Alternate' }],
    },
  ]);
  const bodies: Array<{ requestId: string; method: string; retry?: boolean }> =
    [];
  await page.route('**/api/auth/sites/github/login', (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({
      json:
        bodies.length === 1
          ? {
              ...session,
              status: 'failed',
              interaction: null,
              error: { code: 'FIXTURE', message: 'Fixture ended' },
            }
          : session,
    });
  });
  await page.locator('[data-auth-new="github"]').click();
  await page.locator('#login-method-dialog button[type="submit"]').click();
  await page.locator('#retry-login').click();
  await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
  await page.locator('#change-login-method').click();
  await page.getByRole('radio', { name: 'Alternate', exact: true }).check();
  await page.locator('#login-method-dialog button[type="submit"]').click();
  await expect.poll(() => bodies.length).toBe(3);
  expect(new Set(bodies.map((body) => body.requestId)).size).toBe(3);
  expect(bodies.map((body) => body.method)).toEqual([
    'token',
    'token',
    'alternate',
  ]);
  expect(bodies.every((body) => body.retry === undefined)).toBe(true);
});



async function mockExistingLoginStop(
  page: Page,
  mode: 'known' | 'unconfirmed' | 'pending',
) {
  await mock(page);
  await page.evaluate(() => {
    const original = window.fetch;
    const calls: unknown[] = [];
    window.fetch = (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).endsWith('/auth/connections/work/login')) {
        calls.push(JSON.parse(String(args[1]?.body ?? '{}')));
        document.documentElement.dataset.authStartCalls = JSON.stringify(calls);
      }
      return original(...args);
    };
  });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const startEntered = Promise.withResolvers<void>(),
    releaseStart = Promise.withResolvers<void>();
  let first = true,
    stopped = false,
    firstId = '',
    stopCalls = 0;
  const view = (id = 'abandoned-existing') => ({
    ...session,
    connectionId: 'work',
    sessionId: id,
  });
  await page.route('**/api/auth/connections/work/login', async (route) => {
    const body = route.request().postDataJSON();
    if (first) {
      first = false;
      firstId = body.requestId;
      startEntered.resolve();
      if (mode === 'unconfirmed') return route.abort('failed');
      if (mode === 'pending') await releaseStart.promise;
      return route.fulfill({ json: view() });
    }
    if (body.retry && body.requestId !== firstId)
      return route.fulfill({
        status: 404,
        json: {
          error: 'LOGIN_SESSION_UNAVAILABLE',
          message: 'Fixture intent was never created.',
        },
      });
    return route.fulfill({
      json: view(
        body.retry || !stopped ? 'abandoned-existing' : 'current-existing',
      ),
    });
  });
  await page.route('**/api/auth/sessions/abandoned-existing', async (route) => {
    if (route.request().method() === 'DELETE') {
      stopCalls++;
      entered.resolve();
      if (mode === 'pending' && stopCalls === 1)
        return route.fulfill({
          status: 503,
          json: {
            error: 'REQUEST_FAILED',
            message: 'Fixture stop acknowledgement unavailable.',
          },
        });
      await release.promise;
      stopped = true;
      return route.fulfill({
        json: { ...view(), status: 'cancelled', interaction: null },
      });
    }
    return route.fulfill({ json: view() });
  });
  const calls = async (): Promise<
    Array<{ requestId: string; retry?: boolean }>
  > =>
    page.evaluate(() =>
      JSON.parse(document.documentElement.dataset.authStartCalls ?? '[]'),
    );
  return {
    calls,
    stopCalls: () => stopCalls,
    release: () => {
      release.resolve();
      releaseStart.resolve();
    },
    begin: async () => {
      await page.locator('[data-auth-login="work"]').click();
      await startEntered.promise;
      if (mode === 'unconfirmed')
        await expect(page.locator('#retry-login')).toBeVisible();
      else if (mode === 'known')
        await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
      await page.locator('#close-login').click();
      await entered.promise;
    },
  };
}

for (const mode of ['unconfirmed', 'known', 'pending'] as const) {
  test(`${mode} existing login reopening drains its abandoned start and stop before adopting another session`, async ({
    page,
  }) => {
    const state = await mockExistingLoginStop(page, mode);
    try {
      await state.begin();
      await page.locator('[data-auth-login="work"]').click();
      const calls = await state.calls();
      const before = mode === 'known' ? 1 : 2;
      expect(calls).toHaveLength(before);
      if (mode !== 'known')
        expect(calls[1]).toMatchObject({
          requestId: calls[0].requestId,
          retry: true,
        });
      state.release();
      await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
      const after = await state.calls();
      expect(after).toHaveLength(before + 1);
      expect(after.at(-1)?.requestId).not.toBe(after[0].requestId);
      expect(after.at(-1)?.retry).toBeUndefined();
      expect(state.stopCalls()).toBe(mode === 'pending' ? 2 : 1);
      await page
        .getByLabel('Token', { exact: true })
        .fill('current-existing-draft');
      await expect(page.getByLabel('Token', { exact: true })).toHaveValue(
        'current-existing-draft',
      );
    } finally {
      state.release();
    }
  });
}

test('closing a waiting login window never launches its undispatched new intent', async ({
  page,
}) => {
  const state = await mockExistingLoginStop(page, 'unconfirmed');
  try {
    await state.begin();
    await page.locator('[data-auth-login="work"]').click();
    expect(await state.calls()).toHaveLength(2);
    await page.locator('#close-login').click();
    const finished = page.waitForEvent('requestfinished', {
      predicate: (request) =>
        request.method() === 'DELETE' &&
        request.url().endsWith('/auth/sessions/abandoned-existing'),
    });
    state.release();
    await finished;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    await expect(page.locator('#login-dialog')).not.toBeVisible();
    const calls = await state.calls();
    expect(calls.filter((call) => !call.retry)).toHaveLength(1);
    expect(calls.filter((call) => call.retry)).toHaveLength(2);
  } finally {
    state.release();
  }
});

test('an unrelated new account remains available while an existing account stop is pending', async ({
  page,
}) => {
  const state = await mockExistingLoginStop(page, 'unconfirmed');
  let currentDeletes = 0;
  await page.route('**/api/auth/sessions/new-account-session', (route) => {
    if (route.request().method() === 'DELETE') currentDeletes++;
    return route.fulfill({
      json: { ...session, sessionId: 'new-account-session' },
    });
  });
  await page.route('**/api/auth/sites/github/login', (route) =>
    route.fulfill({ json: { ...session, sessionId: 'new-account-session' } }),
  );
  try {
    await state.begin();
    await page.locator('[data-auth-new="github"]').click();
    await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
    await page.getByLabel('Token', { exact: true }).fill('unrelated-draft');
    const finished = page.waitForEvent('requestfinished', {
      predicate: (request) =>
        request.method() === 'DELETE' &&
        request.url().endsWith('/auth/sessions/abandoned-existing'),
    });
    state.release();
    await finished;
    await expect(page.getByLabel('Token', { exact: true })).toHaveValue(
      'unrelated-draft',
    );
    expect(currentDeletes).toBe(0);
    expect(await state.calls()).toHaveLength(2);
  } finally {
    state.release();
  }
});

test('closing an unconfirmed login refreshes the actual committed account without cancelling it', async ({
  page,
}) => {
  await mock(page);
  let first = true,
    directoryReads = 0,
    deletes = 0;
  await page.route('**/api/auth/sites', (route) => {
    directoryReads++;
    return route.fulfill({
      json: {
        items: [
          {
            ...site,
            accounts: [
              {
                ...account,
                credentials: [
                  { ...account.credentials[0], preview: 'fixture-new-masked' },
                ],
              },
              personal,
            ],
          },
        ],
      },
    });
  });
  await page.route('**/api/auth/connections/work/login', (route) => {
    if (first) {
      first = false;
      return route.abort('failed');
    }
    return route.fulfill({
      json: {
        ...session,
        sessionId: 'committed-existing',
        connectionId: 'work',
        status: 'succeeded',
        interaction: null,
        result: {
          connectionId: 'work',
          verification: 'verified',
          identity: 'identified',
        },
      },
    });
  });
  await page.route('**/api/auth/sessions/committed-existing', (route) => {
    if (route.request().method() === 'DELETE') deletes++;
    return route.fulfill({ json: { ...session, status: 'succeeded' } });
  });
  await page.locator('[data-auth-login="work"]').click();
  await expect(page.locator('#retry-login')).toBeVisible();
  await page.locator('#close-login').click();
  await expect.poll(() => directoryReads).toBe(1);
  const dialog = await manage(page, 'work');
  await expect(dialog.locator('.account-detail-credentials code')).toHaveText(
    'fixture-new-masked',
  );
  expect(deletes).toBe(0);
});

test('a late committed creation receipt refreshes accounts when its earlier recovery read failed', async ({
  page,
}) => {
  await mock(page);
  const release = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  let first = true,
    directoryReads = 0;
  const completed = {
    ...session,
    sessionId: 'late-committed',
    connectionId: 'work',
    status: 'succeeded',
    interaction: null,
    result: {
      connectionId: 'work',
      verification: 'verified',
      identity: 'identified',
    },
  };
  await page.route('**/api/auth/sites', (route) => {
    directoryReads++;
    return route.fulfill({
      json: {
        items: [
          {
            ...site,
            accounts: [
              {
                ...account,
                credentials: [
                  {
                    ...account.credentials[0],
                    preview: 'late-committed-masked',
                  },
                ],
              },
              personal,
            ],
          },
        ],
      },
    });
  });
  await page.route('**/api/auth/connections/work/login', async (route) => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
      return route.fulfill({ json: completed });
    }
    return route.fulfill({
      status: 503,
      json: {
        error: 'REQUEST_FAILED',
        message: 'Fixture recovery unavailable.',
      },
    });
  });
  await page.route('**/api/auth/sessions/late-committed', (route) =>
    route.fulfill({ json: completed }),
  );
  try {
    await page.locator('[data-auth-login="work"]').click();
    await entered.promise;
    await page.locator('#close-login').click();
    release.resolve();
    await expect.poll(() => directoryReads).toBe(1);
    await expect(page.locator('#login-dialog')).not.toBeVisible();
    const dialog = await manage(page, 'work');
    await expect(dialog.locator('.account-detail-credentials code')).toHaveText(
      'late-committed-masked',
    );
  } finally {
    release.resolve();
  }
});

test('turning off external accounts closes a pending login while platform settings remain usable', async ({page})=>{
  await mock(page);
  await page.locator('[data-auth-login="work"]').click();
  await expect(page.locator('#login-dialog')).toBeVisible();
  let active=false;
  await page.route('**/api/applications',route=>route.fulfill({json:{
    revision:active?4:3,items:[
      {id:'accounts',state:active?'enabled':'disabled',title:'外部账号与连接',requires:[],views:active?['settings.accounts']:[]},
    ]}}));
  const refresh=()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await refresh();
  await expect(page.locator('#settings-tab-auth')).toBeHidden();
  await expect(page.locator('#login-dialog')).toBeHidden();
  await expect(page.locator('#application-manager')).toBeVisible();
  await expect(page.locator('#settings-tab-llm')).toBeEnabled();
  active=true;
  await refresh();
  await page.locator('#nav-settings').click();
  await expect(page.locator('#settings-tab-auth')).toBeVisible();
  await page.locator('#settings-tab-auth').click();
  await expect(page.locator('[data-auth-connection="work"]')).toBeVisible();
  await expect(page.locator('#login-dialog')).toBeHidden();
});
