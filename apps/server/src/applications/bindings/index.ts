import { registerAuthTools } from '../../../applications/accounts/host/service.ts';
import { registerSourcesTools } from '../../../applications/collection/host/service.ts';
import { registerSourceSettings } from '../../../applications/collection/host/collection-settings.ts';
import { registerTopicTools } from '../../../applications/topics/host/service.ts';
import { registerReportTools } from '../../../applications/report/host/service.ts';
import { registerRepairTools } from '../../../applications/repair/host/service.ts';
import { registerResearchTools } from '../../../applications/research/host/service.ts';
import { registerTranslationTools } from '../../../applications/translation/host/service.ts';
import { registerConversationTools } from '../../../applications/chat/host/service.ts';
import { registerModelTools } from '../../../applications/models/host/service.ts';
import { registerEditorTools } from '../../../applications/workflows/host/service.ts';
import { binding } from './grants.ts';
import type { z } from 'zod';
import { applicationId, type ApplicationId } from '../native.ts';
import type { PlatformServices, ToolArguments } from '../../ai/tools/index.ts';
export type BindingAdder = <Input extends z.ZodTypeAny>(
  name: string,
  ...args: ToolArguments<Input>
) => void;

export function registerBindings(options: PlatformServices, add: BindingAdder) {
  // Native application operations are checked at registration as well as
  // dispatch. An unclassified operation must never leak into an empty core.
  const applicationTools = {
    models: [registerModelTools],
    chat: [registerConversationTools],
    workflows: [registerEditorTools],
    accounts: [registerAuthTools],
    collection: [registerSourcesTools, registerSourceSettings],
    repair: [registerRepairTools],
    report: [registerReportTools],
    research: [registerResearchTools],
    translation: [registerTranslationTools],
    topics: [registerTopicTools],
  } satisfies Record<
    ApplicationId,
    Array<(options: PlatformServices, add: BindingAdder) => void>
  >;
  for (const owner of applicationId.options) {
    const register: BindingAdder = (name, ...args) => {
      if (binding(name)?.id !== owner)
        throw new Error('APPLICATION_TOOL_OWNER_MISMATCH: ' + name);
      add(name, ...args);
    };
    for (const attach of applicationTools[owner]) attach(options, register);
  }
}
