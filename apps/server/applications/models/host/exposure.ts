import type { Exposure } from '../../../src/ai/tools/exposure.ts';
import type { LlmSettings } from '../../../src/ai/llm/settings.ts';
export const llm = {
  embed: { tools: ['text_model_embed'] },
  embeddingInfo: { tools: ['text_model_embedding_info'] },
  adapters: { tools: ['settings_llm_adapters'] },
  validateAdapter: { tools: ['settings_llm_adapter_validate'] },
  changeAdapter: { tools: ['settings_llm_adapter_change'] },
  guardProfileReference: {
    hostOnly:
      'Serialize durable model selections with connection deletion under the existing settings mutation owner; the save callback is trusted host code.',
  },
  get: { tools: ['settings_get'] },
  getPrivate: {
    hostOnly: 'Includes the model API key; only the host can read it.',
  },
  update: { tools: ['settings_llm_set'] },
  manage: { tools: ['settings_llm_profiles'] },
  test: { tools: ['settings_llm_test'] },
  discover: { tools: ['settings_llm_models'] },
} satisfies Record<keyof LlmSettings, Exposure>;
