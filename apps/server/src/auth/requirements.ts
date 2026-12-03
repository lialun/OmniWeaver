import type { AuthConnectionView } from '@omniweaver/collector-sdk/auth';
export interface AuthRequirementSource {
  id: string;
  name: string;
  auth?: { driverKey: string; connectionId?: string | null } | null;
}
/** Unbound source requirements are shown independently of reusable login connections. */
export function declaredAuth(
  sources: AuthRequirementSource[],
  connections: AuthConnectionView[],
) {
  const known = new Set(connections.map((item) => item.id));
  const missing = new Map<string, number>();
  for (const source of sources)
    if (
      source.auth &&
      (!source.auth.connectionId || !known.has(source.auth.connectionId))
    )
      missing.set(
        source.auth.driverKey,
        (missing.get(source.auth.driverKey) ?? 0) + 1,
      );
  return {
    requirements: [...missing].map(([driverKey, sourceCount]) => ({
      driverKey,
      sourceCount,
    })),
  };
}
