import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { ReportService } from '../../../src/report/service.ts';
export const reports = {
  list: { tools: ['report_endpoints_list'] },
  get: { tools: ['report_endpoints_get'] },
  save: { tools: ['report_endpoints_save'] },
  delete: { tools: ['report_endpoints_delete'] },
  sample: { tools: ['report_endpoints_sample'] },
  receipts: { tools: ['report_receipts_list'] },
  retry: { tools: ['report_receipts_retry'] },
  reprocess: { tools: ['report_receipts_reprocess'] },
  rotateToken: {
    hostOnly:
      'Authenticated workbench reveals credentials once; AI conversations never receive tokens.',
  },
  accept: {
    hostOnly:
      'Public bounded webhook applies the endpoint authentication mode before saving intake.',
  },
  recover: { hostOnly: 'Bootstrap recovers interrupted receipts.' },
  tick: { hostOnly: 'Host timer dispatches durable receipts.' },
  mediaBusy: {
    hostOnly:
      'Host media recovery preserves files while report parsing and delivery are active.',
  },
  close: { hostOnly: 'Host shutdown waits for the current receipt.' },
} satisfies Record<keyof ReportService, Exposure>;
