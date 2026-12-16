import type { PlatformServices } from '../../../src/ai/tools/index.ts';
export const modelAdapters = {
  host: 'model-adapters',
  name: 'settings_llm_adapters',
  field: 'key',
  input: (key: string) => ({ key }),
  code: async (services: PlatformServices, key: string) => {
    const result = (await services.llmSettings.adapters(key)) as {
      definition: { code?: string };
    };
    return result.definition.code;
  },
};
