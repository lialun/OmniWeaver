import { parseNetworkAllowlist } from '@omniweaver/collector-sdk/host';
import { CollectionError } from '@omniweaver/collector-engine';
import type { SettingsStore } from './persistence/settings.ts';
export async function getPrivateNetworkAllowlist(
  store?: SettingsStore,
): Promise<string[]> {
  const saved = await store?.get('private_network_allowlist');
  return saved ? parseNetworkAllowlist(JSON.parse(saved)) : [];
}
export async function setPrivateNetworkAllowlist(
  store: SettingsStore,
  values: unknown,
) {
  try {
    const rules = parseNetworkAllowlist(values);
    await store.set('private_network_allowlist', JSON.stringify(rules));
    return rules;
  } catch {
    throw new CollectionError('INVALID_NETWORK_ALLOWLIST');
  }
}
