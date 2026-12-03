import { auditAcrossThemes } from './accessibility-check';
import { openNavigation } from './navigation';
import { test, expect, type Page } from '@playwright/test';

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
    if (path === '/api/overview') result = { sources: [], serverTime: now };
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
  await expect(dialog.getByRole('alert')).toContainText('AUTH_SETUP_INVALID');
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
  await expect(dialog.getByRole('alert')).toContainText('应用配置暂时无法读取');
  await dialog.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(dialog.getByLabel('App ID / Client ID')).toHaveValue('existing');
  await expect(dialog.getByLabel('App ID / Client ID')).toBeFocused();
});

test('saved application settings recover a failed directory refresh without resubmitting secrets', async ({
  page,
}) => {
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
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  release();
  await expect(dialog.getByRole('alert')).toContainText('应用配置已保存');
  await expect(dialog.getByLabel('App Secret', { exact: true })).toHaveValue(
    '',
  );
  await expect(dialog.getByLabel('App ID / Client ID')).toBeDisabled();
  directoryReady = true;
  await dialog.getByRole('button', { name: '继续', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '填写 Token' })).toBeVisible();
  expect(puts).toBe(1);
});

test('site directory shows every account, verified names and masked credentials', async ({
  page,
}) => {
  await mock(page);
  const group = page.locator('[data-auth-site="github"]');
  await expect(group.getByRole('heading', { name: 'GitHub' })).toBeVisible();
  await expect(group.locator('.auth-account')).toHaveCount(2);
  const work = group.locator('[data-auth-connection="work"]');
  await expect(work).toContainText('alice');
  await expect(work).toContainText('备注：工作账号');
  await expect(work.locator('code')).toHaveText('ghp_****work');
  await expect(
    group.locator('[data-auth-connection="personal"]'),
  ).toContainText('个人账号');
  await expect(
    group.locator('[data-auth-connection="personal"] code'),
  ).toHaveText('ghp_****mine');
  await expect(
    group.locator('.auth-site-footer [data-auth-new]'),
  ).toBeVisible();
  await expect(group.locator('.auth-account [data-auth-new]')).toHaveCount(0);
  await expect(page.locator('#auth-summary')).toContainText(
    '1 个网站 · 2 条登录记录',
  );
  await expect(work.getByRole('button', { name: '删除账号' })).toHaveCount(0);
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
    body: { method: 'token' },
  });
  await expect(page.locator('[data-auth-connection="work"] code')).toHaveText(
    'ghp_****work',
  );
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
  await expect(row.locator('code')).toHaveText('ghp_****work');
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
          unavailableReason: '未配置授权应用',
        },
      ],
    },
  ]);
  await page.getByRole('button', { name: '新增登录' }).click();
  const dialog = page.locator('#login-method-dialog');
  await expect(dialog.getByText('未配置授权应用')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: /OAuth/ })).toBeDisabled();
  expect(writes).toEqual([]);
  await dialog.getByRole('radio', { name: '扫码登录', exact: true }).check();
  await dialog.getByRole('button', { name: '继续' }).click();
  await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
  expect(writes.find((write) => write.path.endsWith('/login'))?.body).toEqual({
    method: 'qr',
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
    name: '语言与翻译',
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
  ).toEqual({ enabled: true, autoRepair: false, repairRetentionDays: 45 });
  await page.getByRole('tab', { name: 'AI 模型', exact: true }).click();
  await expect(page.locator('#llm-name')).toHaveValue('unsaved-model');
  await expect(page.locator('#llm-key')).toHaveValue('fixture-key-draft');
  await expect(page.locator('#settings-tab-llm .settings-draft')).toBeVisible();
});

test('startup failures remain in context and can be retried', async ({
  page,
}) => {
  await mock(page);
  let attempts = 0;
  await page.route('**/api/auth/sites/github/login', (route) =>
    ++attempts === 1
      ? route.fulfill({
          status: 503,
          json: { error: { message: '暂时不可用' } },
        })
      : route.fulfill({ json: session }),
  );
  await page.getByRole('button', { name: '新增登录' }).click();
  await expect(
    page.getByRole('heading', { name: '暂时无法开始登录' }),
  ).toBeVisible();
  await page.getByRole('button', { name: '重试登录' }).click();
  await expect(page.getByLabel('Token', { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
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
      json: { error: { message: '服务暂时不可用' } },
    }),
  );
  const dialog = await manage(page, 'personal');
  await dialog.getByLabel('账号备注', { exact: true }).fill('待保存备注');
  await dialog.getByRole('button', { name: '保存备注' }).click();
  await expect(dialog.locator('[role=alert]')).toBeVisible();
  await expect(dialog.getByLabel('账号备注', { exact: true })).toHaveValue(
    '待保存备注',
  );
  await expect(dialog.getByRole('button', { name: '保存备注' })).toBeEnabled();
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

for (const width of [320, 390, 768, 1280, 1600]) {
  test(`account directory and dialogs fit a ${width}px viewport`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    const cookie = {
      ...personal,
      id: 'cookie',
      driverKey: 'xueqiu',
      label: '雪球',
      credentials: [
        {
          ...account.credentials[0],
          label: 'Cookie',
          kind: 'cookies',
          preview: '7720****7890',
        },
      ],
    };
    await mock(page, [
      site,
      { ...site, key: 'xueqiu', name: '雪球', accounts: [cookie] },
    ]);
    await expect(
      page.locator('[data-auth-connection="cookie"] code'),
    ).toHaveText('7720****7890');
    expect(
      await page
        .locator('body')
        .evaluate((el) => el.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.screenshot({
      path: `/tmp/omniweaver-ui-${width}.png`,
      fullPage: true,
    });
    const dialog = await manage(page);
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const box = await dialog.boundingBox();
    const contentHeight = await dialog
      .locator('#account-content')
      .evaluate((el) => el.scrollHeight);
    expect(box!.height).toBeLessThanOrEqual(contentHeight + 4);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `/tmp/omniweaver-ui-dialog-${width}.png` });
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
  await expect(row).toContainText('添加于');
  await expect(row.locator('code')).toHaveText('ghp_****mine');
  await expect(row.locator('[data-auth-login]')).toBeEnabled();
  const dialog = await manage(page, 'personal');
  await expect(dialog.locator('.auth-identity')).toHaveText('账号未识别');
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
  await expect(page.locator('.auth-site-footer [data-auth-setup]')).toHaveCount(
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
