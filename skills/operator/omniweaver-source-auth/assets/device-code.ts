import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';

export default async function deviceLogin(
  ctx: AuthContext,
): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    const started = await ctx.sdk.oauth2.begin({
      profile: 'provider',
      grant: 'device_code',
    });
    return {
      outcome: 'wait',
      state: {},
      interaction: {
        title: '设备授权',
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
  return { outcome: 'fail', code: 'OAUTH_FAILED', message: '设备授权未完成' };
}
