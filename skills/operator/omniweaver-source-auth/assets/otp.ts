import type { AuthContext, AuthOutput } from '@omniweaver/collector-sdk/auth';

export default async function otpLogin(ctx: AuthContext): Promise<AuthOutput> {
  if (ctx.event.type === 'begin') {
    return {
      outcome: 'wait',
      state: { step: 'phone' },
      interaction: {
        title: '验证码登录',
        blocks: [{ type: 'text', text: '输入手机号后发送验证码。' }],
        fields: [
          {
            name: 'phone',
            label: '手机号',
            control: 'text',
            sensitive: true,
            required: true,
            inputMode: 'tel',
            autocomplete: 'username',
            maxLength: 32,
          },
        ],
        actions: [{ id: 'send', label: '发送验证码', submitFields: ['phone'] }],
      },
    };
  }
  if (ctx.event.type === 'input' && ctx.event.actionId === 'send') {
    // Implement the observed send request with a declared grant. Only after
    // success return a new interaction with sensitive OTP/challenge references.
    // A resend action must obey the real cooldown and not reuse stale answers.
    return {
      outcome: 'fail',
      code: 'TEMPLATE_NOT_IMPLEMENTED',
      message: '请先实现站点的验证码发送与校验流程',
    };
  }
  return { outcome: 'fail', code: 'UNEXPECTED_EVENT', message: '不接受此事件' };
}
