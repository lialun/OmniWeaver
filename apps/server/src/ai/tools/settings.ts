import {policyTrial,policyChange,policyId} from '../../policies/service.ts';
import { getPrivateNetworkAllowlist, setPrivateNetworkAllowlist } from '../../settings-network.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';

import {
  getPlatformLanguage,
  platformLanguageKey,
  type PlatformLanguage,
} from '../../persistence/settings.ts';
import {translationSettingsView} from '../../source/translation.ts';
import { noInput, proxyStatus } from './common.ts';
import type { PlatformServices, ToolAdder } from './index.ts';

export function registerSettingsTools(
  options: PlatformServices,
  add: ToolAdder,
) {
  function policies(id: string) {
    if (options.applications&&!options.applications.list().items.some(item=>item.policies.some(key=>key===id)))
      throw new CollectionError('APPLICATION_DISABLED');
    if (!options.policies) throw new CollectionError('POLICY_UNAVAILABLE');
    return options.policies;
  }
  const ruleRead = {
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
  };
  const ruleGuide = { skills: ['omniweaver-overview'] };
  add(
    'settings_policy_get',
    'Read account renewal, repair, research, collection, report retry and topic page template policy',
    'Read the host declarations for @omniweaver/policy, editable TypeScript, revision and samples. topics-page generates starter HTML and CSS for new management pages without rewriting saved pages. accounts-exchange chooses the token request encoding and code field before sign-in. accounts-renewal selects OAuth reuse, renewal or reauthorization without secret access. collection-catalog controls source health counts, search fields and ordering for the source summary and list. collection-retry chooses the next delay after a failed poll. report-retry selects a wait or stops automatic retries after a failed receipt attempt, repair controls automatic eligibility timing, research selects ready candidates and can hold individual sources for manual activation, repair-flow plans preflight, investigation and proposal handling, research-flow controls optional evidence reads and orders verification, discovery, continuation and authoring. Read omniweaver-overview references/business-services.md.',
    z.strictObject({ id: policyId }),
    ruleRead,
    'read',
    ruleGuide,
    ({ id }) => policies(id).get(id),
    z.object({}).passthrough(),
  );
  add(
    'settings_policy_preview',
    'Test an automation policy offline',
    'Run a proposed rule on synthetic facts in the configured executor. accounts-exchange returns encoding form or json and a non-conflicting codeField. accounts-renewal runs in the final 900 seconds. Never reuse expired credentials or refresh without a refresh token. collection-catalog returns one failing boolean per synthetic state, distinct searchable fields and order stored, name or failures. It never receives source data. collection-retry returns whole seconds from intervalSeconds to max(intervalSeconds,86400). report-retry returns 10–3600 whole seconds or stop to require manual retry. Repair returns boolean or an object with retryAfterMinutes for retry and/or changedCodeAfterMinutes for changedCodeMinutes. Each is an integer delay of 60..43200 minutes from the corresponding attempt. Both windows apply. Check all samples. Research returns a unique subset in verification order. Use a candidate ID or {id, holdAfterVerification:true} to verify without starting its schedule. Omit a candidate to defer verification. For research-flow select readTools from availableReads. An empty array denies optional reads including automatic samples. For repair-flow and research-flow exercise every stage in samples and inspect the exact decision. No network, credentials or writes.',
    z.strictObject({ trial: policyTrial }),
    ruleRead,
    'read',
    ruleGuide,
    ({ trial }, ctx) => policies(trial.id).preview(trial, ctx?.signal),
    z.object({}).passthrough(),
  );
  add(
    'settings_policy_change',
    'Change an automation policy',
    'Save the tested trial using its hash and current revision (null initially). Flow saves also verify all built-in stage samples. Rollback swaps the previous decision and reset selects the default. Applies to subsequent decisions. Existing report deadlines do not change. Never bypasses host controls.',
    z.strictObject({ operation: policyChange }),
    {
      readOnlyHint: false,
      openWorldHint: false,
      idempotentHint: false,
      destructiveHint: true,
    },
    'write',
    ruleGuide,
    ({ operation }, ctx) => policies(operation.action === 'save' ? operation.trial.id : operation.id).change(operation, ctx?.signal),
    z.object({}).passthrough(),
  );
  add('settings_private_network_set', 'Set internal IP allowlist',
    'Replace allowed internal IP ranges. Accepts exact IPv4/IPv6, CIDR, and trailing IPv4 wildcards such as 192.168.*.*. Empty denies internal addresses. Link-local/metadata remain blocked.',
    z.object({ rules: z.array(z.string()).max(100) }).strict(),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true }, 'write',
    { reason: 'Global host-enforced IP policy; input and tool description define behavior.' },
    async ({rules}) => ({ rules: await setPrivateNetworkAllowlist(options.settings, rules) }),
    z.object({ rules: z.array(z.string()) }));
  add(
    'settings_get',
    'Get settings',
    'Read language, automatic article translation, saved model profiles, the active profile ID and proxy settings. Model credentials and custom headers are omitted.',
    noInput,
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    'read',
    {
      reason:
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async () => {
      const state = await getPlatformLanguage(options.settings);
      return {
        privateNetworkAllowlist: await getPrivateNetworkAllowlist(options.settings),
        language: { code: state.language, explicit: state.explicit },
        articleTranslation: (options.applications?.enabled('translation') === false ? undefined : await options.articleTranslations?.getSettings()) ?? { enabled: false, taskId: null },
        llm: await options.llmSettings.get(),
        proxy: await proxyStatus(options.settings),
      };
    },
    z.object({
      privateNetworkAllowlist: z.array(z.string()),
      language: z.object({
        code: z.enum(['zh', 'en']),
        explicit: z.boolean(),
      }),
      articleTranslation: translationSettingsView,
      llm: z.any(),
      proxy: z.any(),
    }),
  );
  add(
    'settings_language_set',
    'Set platform language',
    "Save the user's chosen platform language for the web workbench, chat replies and automatic article translation. zh is Simplified Chinese, en is English; saving counts as an explicit user preference.",
    z.object({ language: z.enum(['zh', 'en']) }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async ({ language }) => {
      await options.settings.set(platformLanguageKey, language);
      return {
        language: {
          code: language,
          explicit: true,
        } as { code: PlatformLanguage; explicit: boolean },
      };
    },
    z.object({
      language: z.object({
        code: z.enum(['zh', 'en']),
        explicit: z.boolean(),
      }),
    }),
  );
  add(
    'settings_proxy_set',
    'Set proxy',
    'Set or clear the database proxy setting. null falls back to PROXY_URL.',
    z.object({ proxyUrl: z.string().max(4096).nullable() }).strict(),
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
    'write',
    {
      reason:
        'Single global settings operation; field validation and tool description define behavior.',
    },
    async ({ proxyUrl }) => {
      await options.settings.set('proxy_url', proxyUrl);
      return { proxy: await proxyStatus(options.settings) };
    },
    z.object({ proxy: z.any() }),
  );
}
