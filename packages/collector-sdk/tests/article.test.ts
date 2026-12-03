import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractArticle } from '../src/host/index.ts';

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
