import { CollectionError } from '@omniweaver/collector-engine';
import { repeat } from '../applications/automation.ts';
import type { Applications } from '../applications/catalog.ts';
import type { applicationLifecycle } from '../applications/lifecycle.ts';
import type { ReportService } from './service.ts';

export function installReport({
  lifecycle,
  applications,
  reports,
  lowMemory,
}: {
  lifecycle: ReturnType<typeof applicationLifecycle>;
  applications: Pick<Applications, 'enabled'>;
  reports: () => Pick<ReportService, 'recover' | 'tick' | 'get'>;
  lowMemory?: boolean;
}) {
  lifecycle.recovery.set('report', () => reports().recover());
  lifecycle.register('deliverReports', ({ intervalSeconds }) =>
    repeat(
      Math.max(lowMemory ? 5000 : 1000, intervalSeconds * 1000),
      () => reports().tick(),
      'Report processing failed',
    ),
  );
  return {
    async reportEndpointExists(id: string) {
      if (!applications.enabled('report'))
        throw new CollectionError('APPLICATION_DISABLED');
      return Boolean(await reports().get(id));
    },
  };
}
