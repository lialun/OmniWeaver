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
        blocks: [{ type: 'text', text: 'Token 只用于已配置的来源。' }],
        fields: [
          {
            name: 'token',
            label: 'Token',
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
