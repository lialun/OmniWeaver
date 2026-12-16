import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { RepairService } from './lifecycle.ts';
export const repair = {
  close: {
    hostOnly:
      'Host shutdown aborts repairs and persists terminal evidence before database/browser teardown.',
  },
  pruneExpiredSnapshots: {
    hostOnly: 'Scheduled expiration of terminal in-memory repair snapshots.',
  },
  list: { tools: ['repairs_list'] },
  get: { tools: ['repairs_get'] },
  start: { tools: ['sources_repair'] },
  repair: {
    hostOnly: 'Synchronous host convenience; AI uses repairId polling.',
  },
  maybeRepair: {
    hostOnly:
      'Automatic trigger evaluates failure eligibility after collection.',
  },
} satisfies Record<keyof RepairService, Exposure>;
