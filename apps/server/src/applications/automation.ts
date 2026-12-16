import { z } from 'zod';
import { CollectionError } from '@omniweaver/collector-engine';
import type { ApplicationId } from './packages.ts';

// These are host operations, not arbitrary URLs, module paths or tool names.
// The interval is how often the host checks for work. Individual owners
// still control due times, quotas, retry budgets and item eligibility.
export const automation = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('pollSources'),
    intervalSeconds: z.number().int().min(1).max(300),
  }),
  z.strictObject({
    operation: z.literal('deliverReports'),
    intervalSeconds: z.number().int().min(1).max(300),
  }),
  z.strictObject({
    operation: z.literal('runDiscovery'),
    intervalSeconds: z.number().int().min(5).max(3600),
  }),
  z.strictObject({ operation: z.literal('observeFailure') }),
]);
export type Automation = z.infer<typeof automation>;

// Installed releases from before declarations used these exact bindings.
const previous: Partial<Record<ApplicationId, Automation>> = {
  collection: { operation: 'pollSources', intervalSeconds: 1 },
  report: { operation: 'deliverReports', intervalSeconds: 1 },
  research: { operation: 'runDiscovery', intervalSeconds: 30 },
  repair: { operation: 'observeFailure' },
};
export function declaredAutomation(
  id: ApplicationId,
  value: Automation | null | undefined,
) {
  if (value === undefined)
    return previous[id] ? ({ ...previous[id] } as Automation) : null;
  if (value && value.operation !== previous[id]?.operation)
    throw new CollectionError('APPLICATION_MANIFEST_INVALID');
  return value;
}

export function repeat(
  intervalMs: number,
  tick: () => Promise<unknown>,
  error: string,
) {
  let active: Promise<void> | undefined;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || active) return;
    active = Promise.resolve()
      .then(() => (stopped ? undefined : tick()))
      .then(
        () => {},
        () => console.error(error),
      )
      .finally(() => {
        active = undefined;
      });
  }, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await active;
  };
}
