import { defineConfig, loadEnv } from 'vite';
import type { Plugin, Connect } from 'vite';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';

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
      const asset =
        req.method === 'GET' &&
        /^\/api\/(?:assets\/(?:[a-f0-9]{64}|temporary\/[0-9a-f-]{36})|sources\/[0-9a-f-]{36}\/icon|auth\/sites\/[a-z0-9][a-z0-9_-]{0,127}\/icon)$/.test(
          req.url.split('?')[0],
        );
      const callback =
        ['GET', 'POST'].includes(req.method ?? '') &&
        /^\/api\/auth\/callback\/(?:oauth2\/[a-z0-9][a-z0-9_-]{0,127}\/[a-z0-9][a-z0-9_-]{0,127}|custom\/[a-z0-9][a-z0-9_-]{0,127}\/[a-z0-9][a-z0-9_.-]{0,127})$/.test(
          req.url.split('?')[0],
        );
      if (
        !hosts.has(host) ||
        (!callback &&
          ((req.headers.origin && req.headers.origin !== `http://${host}`) ||
            req.headers['sec-fetch-site'] === 'cross-site' ||
            (!asset && req.headers['x-omniweaver-ui'] !== '1')))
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
export default defineConfig(({ mode, command }) => {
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
    '/report': {
      target: `http://127.0.0.1:${env.PORT || '3000'}`,
      changeOrigin: false,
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
      ...(process.env.OMNIWEAVER_WEB_TEST_PORT
        ? {
            outDir: fileURLToPath(
              new URL(
                `../../node_modules/.cache/omniweaver-web-${Number(process.env.OMNIWEAVER_WEB_TEST_PORT)}`,
                import.meta.url,
              ),
            ),
            emptyOutDir: true,
          }
        : {}),
    },
    // Advertise only the configured report listener, never the local management origin or secrets.
    define: {
      'import.meta.env.REPORT_INGRESS_ORIGIN': JSON.stringify(
        command === 'serve' &&
          isIP(env.REPORT_PROXY_HOST ?? '') &&
          !['0.0.0.0', '::'].includes(env.REPORT_PROXY_HOST)
          ? `http://${env.REPORT_PROXY_HOST.includes(':') ? '[' + env.REPORT_PROXY_HOST + ']' : env.REPORT_PROXY_HOST}:${env.REPORT_PROXY_PORT || 3001}`
          : '',
      ),
    },
    plugins: [localApiGuard(hostnames)],
    server: { host, allowedHosts, port: 5173, strictPort: true, proxy },
    preview: { host, allowedHosts, port: 4173, strictPort: true, proxy },
  };
});
