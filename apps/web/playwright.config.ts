import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
const port = Number(process.env.OMNIWEAVER_WEB_TEST_PORT ?? 4173);
export default defineConfig({
  testDir: './tests',
  outputDir: fileURLToPath(new URL(`../../node_modules/.cache/omniweaver-web-results-${port}`, import.meta.url)),
  fullyParallel: true,
  timeout: 20_000,
  use: { baseURL: `http://127.0.0.1:${port}`, headless: true },
  webServer: {
    env: {
      OMNIWEAVER_WEB_TEST_PORT: String(port),
      WEB_HOST: '127.0.0.1',
      WEB_ALLOWED_HOSTS: 'workbench.fixture.example',
    },
    // Test a fresh production build without HMR reloads or a shared dev process.
    command: `npm run build --workspace @omniweaver/web && npm run preview --workspace @omniweaver/web -- --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
