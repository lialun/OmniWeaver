import type { AppContext } from '@omniweaver/sdk';
import { runStreamSupervisor } from './stream.ts';

export default async function streamDaemon(ctx: AppContext) {
  await runStreamSupervisor(ctx);
}
