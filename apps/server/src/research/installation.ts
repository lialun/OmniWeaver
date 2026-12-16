import { repeat } from '../applications/automation.ts';
import type { applicationLifecycle } from '../applications/lifecycle.ts';
import type { ResearchService } from './host.ts';

export function installResearch({
  lifecycle,
  researchService,
}: {
  lifecycle: ReturnType<typeof applicationLifecycle>;
  researchService: () => Pick<ResearchService, 'recover' | 'tick'>;
}) {
  lifecycle.recovery.set('research', () => researchService().recover());
  lifecycle.register('runDiscovery', ({ intervalSeconds }) =>
    repeat(
      intervalSeconds * 1000,
      () => researchService().tick(),
      'Scheduled discovery could not start',
    ),
  );
}
