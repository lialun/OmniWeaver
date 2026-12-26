import type { AppContext } from '@omniweaver/sdk';
import { cleanup_expired } from './index.ts';

export default async function runRetention(ctx: AppContext) {
  return cleanup_expired(ctx, {});
}
