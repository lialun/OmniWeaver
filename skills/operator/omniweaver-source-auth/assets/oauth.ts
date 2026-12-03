import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';

export default async function oauthLogin(
  ctx: AuthContext,
): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    const started = await ctx.sdk.oauth2.begin({
      profile: 'provider',
      grant: 'authorization_code',
    });
    return {
      outcome: 'wait',
      state: {},
      interaction: {
        title: '授权登录',
        blocks: started.blocks,
        fields: [],
        actions: [],
      },
    };
  }
  if (ctx.event.type === 'protocol' && ctx.event.status === 'completed') {
    const result = await ctx.sdk.protocol.status(ctx.event.operation);
    if (result.status !== 'completed')
      return {
        outcome: 'fail',
        code: 'OAUTH_FAILED',
        message: '授权结果不可用',
      };
    return {
      outcome: 'complete',
      credentials: { oauth2: result.credentials },
      verification: {
        status: 'verified',
        evidence: result.evidence,
      },
    };
  }
  if (ctx.event.type === 'protocol')
    return {
      outcome: 'fail',
      code: ctx.event.errorCode ?? 'OAUTH_FAILED',
      message: '授权未完成',
    };
  return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受此事件' };
}
