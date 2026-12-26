import { bootstrap } from './bootstrap.ts';

const databaseUrl = process.env.DATABASE_URL;
const apiToken = process.env.API_TOKEN?.trim() || undefined;
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);

if (!databaseUrl) {
  console.error('DATABASE_URL is required.');
  process.exit(1);
}

const app = await bootstrap({
  databaseUrl,
  apiToken,
  secretsKey: process.env.SECRETS_KEY,
  proxyUrl: process.env.PROXY_URL,
  localEmbeddingUrl: process.env.LOCAL_EMBEDDING_URL,
  publicBaseUrl: process.env.PUBLIC_BASE_URL,
  webAllowedHosts: process.env.WEB_ALLOWED_HOSTS,
  host,
  port,
});

console.log(`OmniWeaver listening on http://${host}:${port}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close().catch((err) => console.error('Shutdown error:', err));
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
