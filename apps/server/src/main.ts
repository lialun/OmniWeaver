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
  const lifetime = new AbortController();
  const stopped = new Error('SERVICE_STOPPED');
  let stopping = false;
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
    if (doh && (!doh.url || !doh.bootstrapAddress))
      throw new Error('INVALID_DOH_CONFIG');
    const provider = browserProviderSchema
      .optional()
      .safeParse(process.env.BROWSER_PROVIDER || undefined);
    if (!provider.success) throw new Error('INVALID_BROWSER_PROVIDER');
    const browserIdleMs = process.env.BROWSER_IDLE_MS
      ? Number(process.env.BROWSER_IDLE_MS)
      : undefined;
    if (
      browserIdleMs !== undefined &&
      (!Number.isInteger(browserIdleMs) || browserIdleMs < 0)
    )
      throw new Error('INVALID_BROWSER_IDLE_MS');
    let starting: ReturnType<typeof bootstrap>;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => process.exit(1), 20_000);
      deadline.unref();
      lifetime.abort(stopped);
      try {
        const app = await starting;
        await app.close();
      } catch (error) {
        if (error !== stopped) {
          console.error('Server shutdown failed');
          process.exitCode = 1;
        }
      } finally {
        clearTimeout(deadline);
      }
    };
    // Register before the first asynchronous startup operation. Bootstrap owns
    // the same cancellation signal during assembly and normal serving.
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    starting = bootstrap({
      applicationPreset: process.env.APPLICATION_PRESET,
      signal: lifetime.signal,
      databaseUrl,
      apiToken,
      secretsKey: process.env.SECRETS_KEY,
      proxyUrl: process.env.PROXY_URL,
      host: process.env.HOST ?? '127.0.0.1',
      port,
      publicBaseUrl: process.env.PUBLIC_BASE_URL,
      doh,
      assetsDir: process.env.ASSETS_DIR,
      localEmbedding: process.env.LOCAL_EMBEDDING === 'true',
      lowMemory: process.env.LOW_MEMORY_MODE === 'true',
      browserCdpUrl: process.env.BROWSER_CDP_URL,
      browserEgressUrl: process.env.BROWSER_EGRESS_URL,
      browserCdpToken: process.env.BROWSER_CDP_TOKEN,
      browserProvider: provider.data,
      browserExecutable: process.env.BROWSER_EXECUTABLE,
      browserStealth: process.env.BROWSER_STEALTH === 'true',
      browserIdleMs,
      browserDebug: process.env.BROWSER_DEBUG === 'true',
      browserHeadless: process.env.BROWSER_HEADLESS !== 'false',
    });
    const app = await starting;
    if (stopping) await app.close();
    else console.log(`OmniWeaver collection API listening on port ${port}`);
  } catch (error) {
    if (error === stopped) {
      // An intentional shutdown during startup is not a failed boot.
    } else {
      const code =
        error instanceof Error &&
        /^(?:INVALID_[A-Z_]+|BROWSER_EGRESS_CONFIG_INVALID|SERVICE_SHUTDOWN_FAILED)$/.test(
          error.message,
        )
          ? error.message
          : error instanceof Error &&
              error.message.startsWith('DATABASE_SCHEMA_MISSING:')
            ? 'DATABASE_SCHEMA_MISSING; run npm run db:schema'
            : 'STARTUP_FAILED';
      console.error('Server startup failed:', code);
      process.exitCode = 1;
    }
  }
}
