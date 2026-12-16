import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import {
  topicBinding,
  taskDefinitionSchema,
} from '../../../src/tasks/contracts.ts';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
export function registerEditorTools(
  options: PlatformServices,
  register: BindingAdder,
) {
  const add: BindingAdder = (
    name,
    input,
    annotations,
    effect,
    guidance,
    handler,
    output,
  ) =>
    register(
      name,
      input,
      annotations,
      effect,
      guidance,
      handler,
      output ?? z.object({}).passthrough(),
    );
  const tasks = () => {
    if (!options.tasks) throw new CollectionError('TASK_UNAVAILABLE');
    return options.tasks;
  };
  const guidance = { skills: ['omniweaver-overview'] };
  const read = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  };
  add(
    'tasks_validate',
    z.object({ definition: taskDefinitionSchema }).strict(),
    read,
    'read',
    guidance,
    async ({ definition }) => tasks().validate(definition),
  );
  add(
    'tasks_save',
    z
      .object({
        topic: topicBinding.optional(),
        taskId: z.uuid().toLowerCase().optional(),
        revision: z.number().int().positive().optional(),
        resumeFromRunId: z
          .uuid()
          .optional()
          .describe(
            'Restore the collection cursor from this task’s own historical collection run before saving. Retained events may be processed again; pruned events are not recovered. Wait for active runs to finish.',
          ),
        // MCP parses arguments before dispatch. Only the task service may
        // fill absent display fields, after any application preparation.
        definition: taskDefinitionSchema.extend({
          description: taskDefinitionSchema.shape.description
            .removeDefault()
            .optional()
            .describe(taskDefinitionSchema.shape.description.description!),
        }),
      })
      .strict(),
    { ...write, idempotentHint: false },
    'write',
    guidance,
    async ({ taskId, revision, definition, resumeFromRunId, topic }) => {
      const saved = await tasks().save(
        definition,
        taskId,
        revision,
        resumeFromRunId,
        undefined,
        topic,
      );
      return { taskId: saved.taskId, revision: saved.revision };
    },
  );
}
