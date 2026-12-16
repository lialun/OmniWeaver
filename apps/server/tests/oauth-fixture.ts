export const oauthDriver = `import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';
export default async function auth(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    const started = await ctx.sdk.oauth2.begin({ profile: 'demo', grant: 'authorization_code' });
    return {
      outcome: 'wait', state: {},
      interaction: {
        title: 'OAuth', blocks: started.blocks, fields: [],
        actions: [{ id: 'cancel', label: '取消', submitFields: [] }],
      },
    };
  }
  if (ctx.event.type === 'protocol' && ctx.event.status === 'completed') {
    const status = await ctx.sdk.protocol.status(ctx.event.operation);
    if (status.status !== 'completed') return { outcome: 'fail', code: 'OAUTH_FAILED', message: 'bad status' };
    return {
      outcome: 'complete',
      credentials: { oauth2: ctx.event.result! },
      verification: { status: 'verified', evidence: status.evidence },
    };
  }
  return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受' };
}`;
