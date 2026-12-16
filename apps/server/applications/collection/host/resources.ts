import type { PlatformServices } from '../../../src/ai/tools/index.ts';
export const sources = {
  host: 'sources',
  name: 'sources_get',
  field: 'id',
  create: 'sources_create',
  update: 'sources_update',
  input: (id: string) => ({ id, includeCode: true }),
  code: async (services: PlatformServices, id: string) =>
    (await services.sources.get(id, true))?.code,
};
export const adapters = {
  host: 'adapters',
  name: 'platform_adapters_get',
  field: 'key',
  input: (key: string) => ({ key }),
  code: async (services: PlatformServices, key: string) =>
    (await services.engine.store.getPlatformAdapter(key))?.code,
};
export const itemBodyResource = {
  name: 'items_get',
  template: 'omniweaver://items/{id}/body',
};
export const adapterPackageResource = {
  host: 'adapter-package',
  name: adapters.name,
  template: 'omniweaver://adapters/{id}/package',
};
