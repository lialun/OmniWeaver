import { defineConfig, loadEnv } from 'vite';
import type { Plugin, Connect } from 'vite';
import { fileURLToPath } from 'node:url';

// Dev/preview only: credentials stay in the proxy, never in client JS.
function localApiGuard(hostnames: string[]): Plugin {
  const guard = (port: number): Connect.NextHandleFunction => {
    const hosts = new Set(hostnames.map((host) => `${host}:${port}`));
    return (req, res, next) => {
      if (!req.url?.startsWith('/api/')) {
        next();
        return;
      }
      const host = (req.headers.host ?? '').toLowerCase();
      if (
        !hosts.has(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        req.headers['sec-fetch-site'] === 'cross-site' ||
        req.headers['x-omniweaver-ui'] !== '1'
      ) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      next();
    };
  };
  return {
    name: 'local-api-guard',
    configureServer(server) {
      server.middlewares.use(guard(server.config.server.port ?? 5173));
    },
    configurePreviewServer(server) {
      server.middlewares.use(guard(server.config.preview.port ?? 4173));
    },
  };
}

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
  const hostnames = [
    ...new Set([
      '127.0.0.1',
      'localhost',
      '[::1]',
      ...(!['0.0.0.0', '::'].includes(host)
        ? [host.includes(':') ? `[${host}]` : host]
        : []),
      ...allowedHosts.map((value) =>
        value.includes(':') && !value.startsWith('[') ? `[${value}]` : value,
      ),
    ]),
  ];
  const proxy = {
    '/hooks': {
      target: `http://127.0.0.1:${env.PORT || '3000'}`,
      changeOrigin: false,
    },
    '/p': {
      target: `http://127.0.0.1:${env.PORT || '3000'}`,
      changeOrigin: false,
    },
    '/files': {
      target: `http://127.0.0.1:${env.PORT || '3000'}`,
      changeOrigin: false,
      headers: { authorization: `Bearer ${env.API_TOKEN || ''}` },
    },
    '/api': {
      target: `http://127.0.0.1:${env.PORT || '3000'}`,
      changeOrigin: false,
      headers: { authorization: `Bearer ${env.API_TOKEN || ''}` },
    },
  };
  return {
    build: {
      // Failed JS module preloads survive reload in WebKit; keep imports retryable.
      modulePreload: false,
    },
    plugins: [localApiGuard(hostnames)],
    server: { host, allowedHosts, port: 5173, strictPort: true, proxy },
    preview: { host, allowedHosts, port: 4173, strictPort: true, proxy },
  };
});
