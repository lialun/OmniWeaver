import { expect, test } from '@playwright/test';

test('configured Web hosts work while the API proxy rejects untrusted requests', async ({
  request,
  baseURL,
}) => {
  const port = new URL(baseURL!).port;
  const allowed = `workbench.fixture.example:${port}`;
  const page = await request.get('/', { headers: { host: allowed } });
  expect(page.status()).toBe(200);
  expect(await page.text()).toContain('<div id="app">');

  for (const headers of [
    { host: allowed },
    {
      host: allowed,
      'x-omniweaver-ui': '1',
      origin: 'http://untrusted.example',
    },
    { host: 'untrusted.example:' + port, 'x-omniweaver-ui': '1' },
    { host: allowed, 'x-omniweaver-ui': '1', 'sec-fetch-site': 'cross-site' },
  ]) {
    const response = await request.get('/api/overview', { headers });
    expect(response.status()).toBe(403);
  }
});

test('external login callbacks pass the local proxy while other cross-site API paths stay blocked', async ({
  request,
}) => {
  for (const kind of ['oauth2', 'custom']) {
    const path = `/api/auth/callback/${kind}/proxy-fixture/profile?state=invalid-fixture`;
    for (const method of ['GET', 'POST']) {
      const response = await request.fetch(path, {
        method,
        headers: {
          origin: 'https://login.fixture.example',
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(response.status()).not.toBe(403);
    }
    const malformed = await request.get(
      path.replace('/profile?', '/profile/extra?'),
      {
        headers: { 'sec-fetch-site': 'cross-site' },
      },
    );
    expect(malformed.status()).toBe(403);
    const wrongMethod = await request.put(path, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(wrongMethod.status()).toBe(403);
  }
});
