import { bootstrap } from './bootstrap.ts';

const databaseUrl = process.env.DATABASE_URL;
const apiToken = process.env.API_TOKEN;
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);

if (!databaseUrl) {
  console.error('DATABASE_URL is required.');
  process.exit(1);
}
if (!apiToken) {
  console.error('API_TOKEN is required.');
  process.exit(1);
}

const app = await bootstrap({
  databaseUrl,
  apiToken,
  secretsKey: process.env.SECRETS_KEY,
  proxyUrl: process.env.PROXY_URL,
  localEmbeddingUrl: process.env.LOCAL_EMBEDDING_URL,
  host,
  port,
});

console.log(`OmniWeaver minimal base API listening on http://${host}:${port}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close().catch((err) => console.error('Shutdown error:', err));
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
