import type { AuthStore } from '../persistence/auth-store.ts';
import type { createSiteIcons } from '../site/icon.ts';

/** Host-only presentation: public site icons never use account credentials. */
export function createAuthSiteIconResolver(
  store: AuthStore,
  icons: Pick<ReturnType<typeof createSiteIcons>, 'get' | 'collect'>,
) {
  return async (key: string) => {
    const connections = (await store.listConnections()).filter(
      (item) => item.driverKey === key,
    );
    const config = (await store.siteTemplate(key)) ?? connections[0];
    if (!config) return undefined;
    const hostOf = (url: string) => {
      try {
        return new URL(url).hostname.replace(/^(www|api)\./, '');
      } catch {
        return '';
      }
    };
    const hosts = [
      ...config.credentialTargets.flatMap((target) => target.useAt),
      ...config.policy.browserOrigins,
    ]
      .map(hostOf)
      .filter(Boolean);
    const sources = (
      await Promise.all(connections.map((item) => store.members(item.id)))
    )
      .flat()
      .filter((source) => {
        const host = hostOf(source.url);
        return hosts.some(
          (allowed) =>
            host === allowed ||
            host.endsWith('.' + allowed) ||
            allowed.endsWith('.' + host),
        );
      });
    // Reuse an icon already collected by any source before making a public request.
    for (const source of sources) {
      const saved = await icons.get(source);
      if (saved) return saved;
    }
    const candidate =
      sources[0]?.url ??
      config.policy.browserOrigins[0] ??
      (config.policy.cookieDomains[0]
        ? `https://${config.policy.cookieDomains[0].replace(/^\./, '')}`
        : undefined) ??
      config.policy.network[0]?.origin ??
      config.credentialTargets[0]?.useAt[0];
    if (!candidate) return undefined;
    try {
      const url = new URL(candidate);
      if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        return undefined;
      if (url.hostname.startsWith('api.')) url.hostname = url.hostname.slice(4);
      // Drop source paths, queries and fragments. Icon requests carry no login state.
      return await icons.collect({
        url: `${url.origin}/`,
        useProxy: config.useProxy,
      });
    } catch {
      return undefined;
    }
  };
}
