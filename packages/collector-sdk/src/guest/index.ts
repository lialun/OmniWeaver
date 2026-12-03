/** This factory is trusted platform code, not user-editable source. */
export const contextFactory = `(input, call) => {
  const withOptions = (values, options) =>
    options === undefined ? values : [...values, options];
  const page = id => Object.freeze({
    goto: (url, options) => call('browser.command', ['goto', id, Object.assign({ url }, options)]),
    click: (selector, options) => call('browser.command', ['click', id, Object.assign({ selector }, options)]),
    fill: (selector, value, options) => call('browser.command', ['fill', id, Object.assign({ selector, value }, options)]),
    press: key => call('browser.command', ['press', id, { key }]),
    scroll: (options = {}) => call('browser.command', ['scroll', id, options]),
    waitFor: options => call('browser.command', ['waitFor', id, options]),
    extract: options => call('browser.command', ['extract', id, options]),
    evaluate: expression => call('browser.command', ['evaluate', id, { expression }]),
    evaluateInFrame: options => call('browser.command', ['frameEvaluate', id, options]),
    network: (options = {}) => call('browser.command', ['network', id, options]),
    download: options => call('browser.command', ['download', id, options]),
    screenshot: (options = {}) => call('browser.command', ['screenshot', id, options]),
    close: () => call('browser.command', ['close', id])
  });
  return Object.freeze({
    sourceUrl: input.sourceUrl,
    mode: input.mode === 'preview' ? 'preview' : 'run',
    config: Object.freeze(input.config),
    items: Object.freeze({
      commit: item => call('items.commit', [item]).then(() => undefined)
    }),
    fail: (code, message) => {
      throw new Error('COLLECTOR_ERROR:' + code + ':' + (message || ''));
    },
    history: Object.freeze({
      lookup: externalIds => call('history.lookup', [externalIds]),
      excluded: externalIds => call('history.excluded', [externalIds]),
      recent: (options = {}) => call('history.recent', [options])
    }),
    http: Object.freeze({
      request: options => call('http.request', [options])
    }),
    rss: Object.freeze({
      read: (url, options) => call('rss.read', withOptions([url], options))
    }),
    article: Object.freeze({
      read: (url, options) => call('article.read', withOptions([url], options))
    }),
    html: Object.freeze({
      query: (html, options) => call('html.query', [html, options])
    }),
    assets: Object.freeze({
      download: (url, options) => call('assets.download', withOptions([url], options)),
      put: input => call('assets.put', [input])
    }),
    browser: Object.freeze({
      open: async (options = {}) => {
        const result = await call('browser.command', ['open', null, options]);
        return page(result.sessionId);
      }
    }),
    sleep: ms => call('sleep', [ms]).then(() => undefined),
    log: (...values) => call('log', values).then(() => undefined),
    crypto: Object.freeze({
      digest: (algorithm, text) => call('crypto.digest', [algorithm, text])
    })
  });
}`;

export const rssTemplate = `import type { CollectorContext, CollectedItem } from '@omniweaver/collector-sdk';

export default async function collect(ctx: CollectorContext): Promise<CollectedItem[]> {
  return ctx.rss.read(ctx.sourceUrl);
}
`;
