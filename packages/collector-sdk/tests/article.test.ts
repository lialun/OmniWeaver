import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollectorCapabilities, extractArticle } from '../src/host/index.ts';

test('article extraction replaces malformed HTML text without emitting unpersistable characters', () => {
  const html = `<html><head><title>Report\0 title</title></head><body><article>
    <h1>Research report</h1><p>Publisher&#0;&#x00;’s results show real progress. 研究结果😀.</p>
    <p>${'The report explains the method and its limitations in detail. '.repeat(12)}</p>
  </article></body></html>`;
  const article = extractArticle(html, 'https://example.com/research');
  assert.ok(article);
  for (const value of [
    article.title,
    article.author,
    article.content,
    article.contentHtml,
  ]) {
    if (value === undefined) continue;
    assert.doesNotMatch(value, /\0/);
    assert.equal(value.isWellFormed(), true);
  }
  assert.match(article.content, /Publisher\ufffd\ufffd’s results/);
  assert.match(article.content, /研究结果😀/);
});

test('article extraction returns readable text and HTML while dropping chrome', () => {
  const html = `<!doctype html><html><head><title>Article title</title></head><body>
    <nav>Navigation</nav>
    <article>
      <h1>Article title</h1>
      <p>${'This is the first paragraph with enough words to pass the readability threshold. '.repeat(
        4,
      )}</p>
      <p>${'This is the second paragraph with more useful details for the reader. '.repeat(
        4,
      )}</p>
    </article>
    <footer>Footer</footer>
  </body></html>`;
  const article = extractArticle(html, 'https://example.com/post');
  assert.ok(article);
  assert.match(article.content, /first paragraph/);
  assert.match(article.contentHtml ?? '', /second paragraph/);
  assert.equal(article.url, 'https://example.com/post');
});

test('public full-text reads reject declared paywalls without blocking unrelated markup', async () => {
  const url = 'https://example.com/article';
  let markup: unknown;
  const request = async () => ({
    status: 200,
    url,
    headers: { 'content-type': 'text/html' },
    setCookies: [],
    body: Buffer.from(`<html><head><title>Article title</title>
      <script type="application/ld+json">${JSON.stringify(markup)}</script>
      </head><body><article><h1>Article title</h1>
      <p>${'A detailed paragraph from the visible page. '.repeat(12)}</p>
      </article></body></html>`),
  });
  const read = createCollectorCapabilities({ request })['article.read'];
  const signal = new AbortController().signal;
  const options = { requirePublicFullText: true };
  const article = { '@type': 'NewsArticle', mainEntityOfPage: { '@id': url } };
  markup = { '@graph': [{ ...article, isAccessibleForFree: false }] };
  await assert.rejects(read([url, options], signal), /ARTICLE_AUTH_REQUIRED/);
  assert.ok(await read([url], signal));

  markup = { ...article, hasPart: { '@type': 'WebPageElement', isAccessibleForFree: false } };
  await assert.rejects(read([url, options], signal), /ARTICLE_AUTH_REQUIRED/);

  markup = { '@graph': [
    { ...article, isAccessibleForFree: true },
    { '@type': 'NewsArticle', url: 'https://example.com/related', isAccessibleForFree: false },
    { '@type': 'Product', isAccessibleForFree: false },
  ] };
  assert.ok(await read([url, options], signal));
});
