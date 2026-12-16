import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { TopicService } from '../../../src/topics/service.ts';
export const topics = {
  directory: { tools: ['topics_directory'] },
  delete: { tools: ['topics_delete'] },
  list: { tools: ['topics_list'] },
  get: { tools: ['topics_get'] },
  save: { tools: ['topics_save'] },
} satisfies Record<keyof TopicService, Exposure>;
