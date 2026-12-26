import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig(({ mode }) => {
  const env = loadEnv(
    mode,
    fileURLToPath(new URL('../../', import.meta.url)),
    '',
  );
  const host = env.WEB_HOST || '127.0.0.1';
  const allowedHosts = (env.WEB_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const target = `http://127.0.0.1:${env.PORT || '3000'}`;
  const proxy = {
    '/hooks': { target, changeOrigin: false },
    '/p': { target, changeOrigin: false },
    '/files': { target, changeOrigin: false },
    '/mcp': { target, changeOrigin: false },
    '/api': { target, changeOrigin: false },
  };
  return {
    build: {
      // Failed JS module preloads survive reload in WebKit; keep imports retryable.
      modulePreload: false,
    },
    server: { host, allowedHosts, port: 5173, strictPort: true, proxy },
    preview: { host, allowedHosts, port: 4173, strictPort: true, proxy },
  };
});
