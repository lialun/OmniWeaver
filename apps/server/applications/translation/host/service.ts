import type { BindingAdder } from '../../../src/applications/bindings/index.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { PlatformServices } from '../../../src/ai/tools/index.ts';
import { uuid } from '../../../src/ai/tools/common.ts';
import {
  translationInputTool,
  translationDetails,
  translationInputOptions,
  translationInputView,
  translationResult,
  translationSaveTool,
  translationSettingsInput,
  translationSettingsView,
  translationStatus,
  translationStatusTool,
  translationStatusesTool,
  translationVersions,
} from '../../../src/source/translation.ts';

export function registerTranslationTools(
  options: PlatformServices,
  add: BindingAdder,
) {
  add(
    'settings_translation_set',
    translationSettingsInput,
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'The settings schema and tool description specify the effect of this global option.',
    },
    async (input) => {
      if (!options.articleTranslations)
        throw new CollectionError('SETTINGS_UNAVAILABLE');
      return {
        articleTranslation: await options.articleTranslations.configure(input),
      };
    },
    z.object({ articleTranslation: translationSettingsView }),
  );
  add(
    translationStatusTool,
    z.strictObject({
      itemId: uuid,
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Read-only version-specific readiness, with no translation contents or credentials.',
    },
    async ({ itemId, contentHash }) => {
      if (!options.articleTranslations)
        throw new CollectionError('SETTINGS_UNAVAILABLE');
      return {
        status: await options.articleTranslations.status(itemId, contentHash),
      };
    },
    z.object({ status: translationStatus }),
  );
  add(
    translationStatusesTool,
    z.strictObject({
      items: translationVersions,
      includeDetails: z.boolean().optional(),
    }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Bounded read-only readiness and optional excerpts for supplied versions.',
    },
    async ({ items, includeDetails }) => {
      if (!options.articleTranslations)
        throw new CollectionError('SETTINGS_UNAVAILABLE');
      return {
        items: await options.articleTranslations.statuses(
          items,
          includeDetails,
        ),
      };
    },
    z.object({
      items: z.array(
        z.object({
          itemId: uuid,
          contentHash: z.string(),
          status: translationStatus,
          details: translationDetails.optional(),
        }),
      ),
    }),
  );
  add(
    translationInputTool,
    translationInputOptions.extend({ itemId: uuid }),
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Bound task input with host-enforced eligibility and source scope.',
    },
    async ({ itemId, ...inputOptions }, ctx) => {
      if (!options.articleTranslations)
        throw new CollectionError('SETTINGS_UNAVAILABLE');
      return options.articleTranslations.input(
        itemId,
        ctx?.taskRun,
        inputOptions,
      );
    },
    translationInputView,
  );
  add(
    translationSaveTool,
    translationResult,
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    { reason: 'Version-checked publication from the bound task scope.' },
    async (input, ctx) => {
      if (!options.articleTranslations)
        throw new CollectionError('SETTINGS_UNAVAILABLE');
      return options.articleTranslations.save(input, ctx?.taskRun);
    },
    z.object({ saved: z.boolean() }),
  );
}
