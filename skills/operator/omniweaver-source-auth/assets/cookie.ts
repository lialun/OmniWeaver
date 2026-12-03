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
        blocks: [{ type: 'text', text: '导入已有会话，仅保存到当前账号；保存后仍需验证。' }],
        fields: [
          {
            name: 'cookies',
            label: 'Cookie',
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
