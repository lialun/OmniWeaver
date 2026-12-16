import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';

export default async function cookieImport(
  ctx: AuthContext,
): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait',
      state: {},
      interaction: {
        title: '导入 Cookie',
        // Replace this fictional official entry with the researched site and
        // allow its help-link origin in the installation's externalOrigins.
        blocks: [
          { type: 'text', text: '1. 打开官网，在浏览器中登录要使用的账号。\n2. 在同一标签页打开开发者工具 → 网络（Network），刷新并选择该网站自己的请求。\n3. 在请求标头（Request Headers）中复制 Cookie 的值，返回本页粘贴。\n\n导入仅保存到当前账号；保存后仍需验证。' },
          { type: 'link', href: 'https://example.com/login', label: '打开官网并登录', purpose: 'help' },
        ],
        fields: [
          {
            name: 'cookies',
            label: 'Cookie',
            help: '粘贴该站点 Cookie 请求头的值，或浏览器 Cookie JSON 数组，不包含其他请求标头。',
            control: 'textarea',
            sensitive: true,
            required: true,
            maxLength: 64 * 1024,
          },
        ],
        actions: [
          { id: 'save', label: '保存 Cookie', submitFields: ['cookies'] },
        ],
      },
    };
  }
  if (ctx.event.type !== 'input' || ctx.event.actionId !== 'save')
    return {
      outcome: 'fail',
      code: 'UNEXPECTED_EVENT',
      message: '不接受此事件',
    };
  const value = ctx.event.values.cookies;
  if (!value || typeof value !== 'object' || typeof value.ref !== 'string')
    return { outcome: 'fail', code: 'INVALID_INPUT', message: '请提供 Cookie' };
  const candidate = await ctx.sdk.credentials.normalize(
    value,
    'browser_cookies_json',
    'cookies',
  );
  return {
    outcome: 'complete',
    credentials: { cookies: candidate },
    verification: { status: 'unverified' },
  };
}
