import { browserProviderSchema } from '@omniweaver/collector-sdk/contracts';
import { bootstrap } from './bootstrap.ts';

const databaseUrl = process.env.DATABASE_URL;
const apiToken = process.env.API_TOKEN;
if (!databaseUrl || !apiToken || apiToken.length < 24) {
  console.error(
    'Set DATABASE_URL and API_TOKEN (at least 24 characters) in .env. See .env.example.',
  );
  process.exitCode = 1;
} else {
  try {
    const port = Number(process.env.PORT ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('INVALID_PORT');
    const dnsMode = process.env.NETWORK_DNS ?? 'system';
    if (dnsMode !== 'system' && dnsMode !== 'doh')
      throw new Error('INVALID_DNS_MODE');
    const doh =
      dnsMode === 'doh'
        ? {
            url: process.env.NETWORK_DOH_URL ?? '',
            bootstrapAddress: process.env.NETWORK_DOH_BOOTSTRAP ?? '',
          }
        : undefined;
    if (
      doh &&
      (!doh.url || !doh.bootstrapAddress)
    )
      throw new Error('INVALID_DOH_CONFIG');
    const provider = browserProviderSchema.optional().safeParse(
      process.env.BROWSER_PROVIDER || undefined,
    );
    if (!provider.success)
      throw new Error('INVALID_BROWSER_PROVIDER');
    const browserIdleMs = process.env.BROWSER_IDLE_MS
      ? Number(process.env.BROWSER_IDLE_MS)
      : undefined;
    if (
      browserIdleMs !== undefined &&
      (!Number.isInteger(browserIdleMs) || browserIdleMs < 0)
    )
      throw new Error('INVALID_BROWSER_IDLE_MS');
    const app = await bootstrap({
      databaseUrl,
      apiToken,
      secretsKey: process.env.SECRETS_KEY,
      proxyUrl: process.env.PROXY_URL,
      host: process.env.HOST ?? '127.0.0.1',
      port,
      publicBaseUrl: process.env.PUBLIC_BASE_URL,
      doh,
      assetsDir: process.env.ASSETS_DIR,
      browserCdpUrl: process.env.BROWSER_CDP_URL,
      browserCdpToken: process.env.BROWSER_CDP_TOKEN,
      browserProvider: provider.data,
      browserExecutable: process.env.BROWSER_EXECUTABLE,
      browserStealth: process.env.BROWSER_STEALTH === 'true',
      browserAllowPrivateNetwork:
        process.env.BROWSER_ALLOW_PRIVATE_NETWORK === 'true',
      browserIdleMs,
      browserDebug: process.env.BROWSER_DEBUG === 'true',
      browserHeadless: process.env.BROWSER_HEADLESS !== 'false',
    });
    console.log(`OmniWeaver collection API listening on port ${port}`);
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => process.exit(1), 20_000);
      deadline.unref();
      await app.close();
      clearTimeout(deadline);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    console.error(
      'Server startup failed:',
      error instanceof Error ? error.message : 'unknown error',
    );
    process.exitCode = 1;
  }
}
