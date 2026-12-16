import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';

export default async function tokenImport(
  ctx: AuthContext,
): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait',
      state: {},
      interaction: {
        title: '导入 Token',
        // Replace these fictional instructions/URL with the site's observed official flow;
        // allow the help-link origin in the installation's externalOrigins.
        blocks: [
          { type: 'text', text: '1. 打开官方令牌设置并登录。\n2. 按采集需要选择最小权限和有效期，创建令牌。\n3. 复制完整值，返回本页粘贴并验证。' },
          { type: 'link', href: 'https://example.com/settings/tokens', label: '打开官方令牌设置', purpose: 'help' },
        ],
        fields: [
          {
            name: 'token',
            label: 'Token',
            help: '只粘贴 Token 值，不包含 Bearer、引号或其他请求头。',
            control: 'password',
            sensitive: true,
            required: true,
            maxLength: 4096,
          },
        ],
        actions: [
          { id: 'verify', label: '保存并验证', submitFields: ['token'] },
        ],
      },
    };
  }
  const value =
    ctx.event.type === 'input' && ctx.event.actionId === 'verify'
      ? ctx.event.values.token
      : ctx.event.type === 'verify'
        ? ctx.event.credentials.access_token
        : undefined;
  if (!value || typeof value !== 'object' || typeof value.ref !== 'string')
    return {
      outcome: 'fail',
      code: 'INVALID_INPUT',
      message: '请通过登录表单提供 Token',
    };
  const candidate =
    ctx.event.type === 'input'
      ? await ctx.sdk.credentials.normalize(value, 'secret', 'access_token')
      : value;
  const bearer = await ctx.sdk.values.format(['Bearer ', candidate], 'text');
  const evidence = await ctx.sdk.credentials.verify(
    {
      grant: 'account',
      path: '/me',
      method: 'GET',
      headers: { authorization: bearer },
    },
    // Replace this predicate/path with the observed authentication check.
    {
      status: 200,
      pointer: '/authenticated',
      equals: true,
    },
  );
  return {
    outcome: 'complete',
    credentials: { access_token: candidate },
    verification: { status: 'verified', evidence },
  };
}
