import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import { topic, topicSaveInput, topicSummary } from '../../topics/service.ts';
import type { PlatformServices, ToolAdder } from './index.ts';

export function registerTopicTools(options: PlatformServices, add: ToolAdder) {
  const service = () => {
    if (!options.topics) throw new CollectionError('TOPICS_UNAVAILABLE');
    return options.topics;
  };
  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const guidance = { skills: ['omniweaver-overview'] };
  add(
    'topics_delete',
    'Delete a workbench topic',
    'Permanently delete the topic and its links at the current revision. Linked workflows, discoveries, sources and tables remain; inspect exclusive ownership and delete authorized related artifacts separately.',
    z.object({ id: z.uuid(), revision: z.number().int().positive() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: false,
    },
    'write',
    guidance,
    async ({ id, revision }) => service().delete(id, revision),
  );
  add(
    'topics_list',
    'List workbench topics',
    'List workbench topics and their task IDs. Use research_tasks_list for source discovery runs.',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ items: await service().list() }),
    z.object({ items: z.array(topicSummary) }),
  );
  add(
    'topics_get',
    'Read a workbench topic',
    'Read a topic revision, linked discovery and processing tasks, and configured views over logical tables.',
    z.object({ id: z.uuid() }).strict(),
    read,
    'read',
    guidance,
    async ({ id }) => ({ topic: await service().get(id) }),
    z.object({ topic }),
  );
  add(
    'topics_save',
    'Save a workbench topic',
    'Create a topic or replace its definition at the current revision. Link independent discoveries by researchTaskIds, create and link additional discovery tasks atomically with newResearchTasks, and configure workflows and table-backed views. The legacy researchTaskId field represents the first linked discovery. A newly created enabled discovery is eligible for scheduled execution. Saving never runs a task inline.',
    topicSaveInput,
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: false,
    },
    'write',
    guidance,
    async (input) => ({ topic: await service().save(input) }),
    z.object({ topic }),
  );
}
