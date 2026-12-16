import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { ResearchService } from './lifecycle.ts';
export const research = {
  delete: { tools: ['research_tasks_delete'] },
  getSearchProvider: { tools: ['research_search_provider'] },
  configureSearchProvider: { tools: ['research_search_configure'] },
  search: { tools: ['research_search'] },
  searchChannels: { tools: ['research_channels_search'] },
  openPage: { tools: ['research_open_page'] },
  list: { tools: ['research_tasks_list'] },
  draftGuidance: { tools: ['research_guidance_draft'] },
  draftTopicPlan: { tools: ['research_topic_plan'] },
  get: { tools: ['research_tasks_get'] },
  getPage: { tools: ['research_tasks_get'] },
  save: { tools: ['research_tasks_save'] },
  update: { tools: ['research_tasks_save'] },
  start: { tools: ['research_tasks_run'] },
  getRun: { tools: ['research_runs_get'] },
  cancel: { tools: ['research_runs_cancel'] },
  saveCandidate: { tools: ['research_candidates_save'] },
  recover: {
    hostOnly:
      'Bootstrap marks interrupted discovery runs before accepting requests.',
  },
  tick: { hostOnly: 'Host timer checks saved opt-in schedules.' },
  close: {
    hostOnly:
      'Host aborts active discovery and releases browser resources at shutdown.',
  },
} satisfies Record<keyof ResearchService, Exposure>;
