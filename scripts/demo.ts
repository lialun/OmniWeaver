import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rssTemplate } from '@omniweaver/collector-sdk/guest';
import { setup, feed } from '../apps/server/tests/helpers.ts';

const directory = await mkdtemp(join(tmpdir(), 'omniweaver-demo-'));
const app = await setup({
  directory,
  requestText: async (url) =>
    feed(url.includes('one') ? 'Source One' : 'Source Two'),
});
try {
  const sources = [];
  for (const name of ['one', 'two'])
    sources.push(
      await app.engine.saveSource({
        name: `RSS ${name}`,
        type: 'rss',
        code: rssTemplate,
        url: `https://${name}.example/feed`,
        config: {},
        enabled: false,
        intervalSeconds: 600,
      }),
    );
  for (const source of sources) {
    const first = await app.engine.runSource(source.id);
    const second = await app.engine.runSource(source.id);
    console.log(
      JSON.stringify(
        {
          mode: 'fixture (no live network)',
          source: source.name,
          statuses: [first.status, second.status],
          storedItems: (await app.store.listItems(source.id, 100, 0)).length,
          sameSdk: 'ctx.rss.read',
          codeHistory: false,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await app.db.close();
  await rm(directory, { recursive: true, force: true });
}
