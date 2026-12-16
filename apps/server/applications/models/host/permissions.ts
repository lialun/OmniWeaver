// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {},
  groups: {
    tables: ['text_model_embedding_info', 'text_model_embed'],
    settings: [
      'settings_llm_adapters',
      'settings_llm_adapter_validate',
      'settings_llm_adapter_change',
      'settings_model_context',
      'settings_llm_set',
      'settings_llm_profiles',
      'settings_llm_test',
      'settings_llm_models',
    ],
  },
};
export const embeddingOperations = [
  'settings_llm_profiles',
  'text_model_embedding_info',
  'text_model_embed',
];
// Keep historical grants frozen when adding new workflow capabilities.
export const legacyWorkflowTools = [
  'settings_model_context',
  'text_model_embedding_info',
  'text_model_embed',
];
export const workflowTools = {
  settings_model_context: { owner: 'models' },
  text_model_embed: { owner: 'models' },
  text_model_embedding_info: { owner: 'models' },
} as const;

export const errors = [
  {
    code: 'LLM_ADAPTER_CHANGED',
    message:
      'Read settings_llm_adapters again and compare the current code and affected profiles before reapplying an edit.',
    recoverable: true,
  },
  {
    code: 'LLM_ADAPTER_IN_USE',
    message:
      'Rebind affected profiles and default protocols before deleting an adapter.',
    recoverable: true,
  },
  {
    code: 'LLM_ADAPTER_INVALID',
    message:
      'Run settings_llm_adapter_validate with representative synthetic inputs. Verify the path, canonical result and streaming frames.',
    recoverable: true,
  },
  {
    code: 'EMBEDDING_VECTOR_INVALID',
    message:
      'Check the configured dimensions and the adapter output. Never mix vector spaces.',
    recoverable: true,
  },
];
