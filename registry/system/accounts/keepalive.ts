import type { AppContext } from '@omniweaver/sdk';
import { run_keepalive } from './index.ts';

export default async function onCronKeepalive(ctx: AppContext) {
  return run_keepalive(ctx, { force: false });
}
