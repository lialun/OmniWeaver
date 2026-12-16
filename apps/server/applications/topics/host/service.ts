import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import {
  directoryInput,
  templateInput,
  pageTemplate,
} from '../../../src/topics/workbench.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  topic,
  topicSaveInput,
  topicSummary,
} from '../../../src/topics/service.ts';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';

export function registerTopicTools(
  options: PlatformServices,
  add: BindingAdder,
) {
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
    'topics_directory',
    directoryInput,
    read,
    'read',
    guidance,
    async (input) => service().directory(input),
    z.object({}).passthrough(),
  );
  add(
    'topics_page_template',
    templateInput,
    read,
    'read',
    guidance,
    async (input, ctx) => {
      const key = 'topics-page';
      // Packages before 1.1 have no template module.
      if (
        options.applications
          ? !options.applications
              .list()
              .items.some((item) => item.policies.includes(key))
          : !options.policies
      )
        return pageTemplate(input);
      if (!options.policies) throw new CollectionError('POLICY_UNAVAILABLE');
      const render = await options.policies.snapshot(key);
      const { name, html, css } = await render(input, ctx?.signal);
      return {
        name,
        page: { entry: input.section, html, css },
        fields: ['id', 'name', 'enabled', 'status', 'startedAt', 'updatedAt'],
        recovery: '#' + input.section,
      };
    },
    z.object({}).passthrough(),
  );
  add(
    'topics_delete',
    z
      .object({
        id: z.uuid().toLowerCase(),
        revision: z.number().int().positive(),
      })
      .strict(),
    {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
      idempotentHint: false,
    },
    'write',
    guidance,
    async ({ id, revision }) => service().delete(id, revision),
    z.object({ deleted: z.literal(true) }),
  );
  add(
    'topics_list',
    z.object({}).strict(),
    read,
    'read',
    guidance,
    async () => ({ items: await service().list() }),
    z.object({ items: z.array(topicSummary) }),
  );
  add(
    'topics_get',
    z.object({ id: z.uuid().toLowerCase() }).strict(),
    read,
    'read',
    guidance,
    async ({ id }) => ({ topic: await service().get(id) }),
    z.object({ topic }),
  );
  add(
    'topics_save',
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
