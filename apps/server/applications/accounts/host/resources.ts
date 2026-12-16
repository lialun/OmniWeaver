import type { PlatformServices } from '../../../src/ai/tools/index.ts';
export const drivers = {
  host: 'auth-drivers',
  name: 'auth_drivers_get',
  field: 'key',
  input: (key: string) => ({ key }),
  code: async (services: PlatformServices, key: string) =>
    (await services.auth.driver(key))?.code,
};
