import { createHmac } from 'node:crypto';
import type { AuthComputation } from '@omniweaver/collector-sdk/auth';

/**
 * Generic HMAC-SHA256 computation, not a provider's login algorithm.
 * Select the actual algorithm/input/output from upstream evidence before use.
 * Approved secret input is resolved only inside the isolated compute job;
 * output is sealed by the host. No host IO or network connector is granted.
 */
const computation: AuthComputation = (ctx) => {
  const input = ctx.input;
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('INVALID_INPUT');
  const { key, message } = input;
  if (typeof key !== 'string' || typeof message !== 'string')
    throw new Error('INVALID_INPUT');
  return { digest: createHmac('sha256', key).update(message).digest('hex') };
};
export default computation;
