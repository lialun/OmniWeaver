import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemSchema, publicUrlSchema } from '../src/contracts/index.ts';
import { z } from 'zod';
import { authOutputSchema, authRefreshSchema } from '../src/auth/index.ts';

test('published renewal schemas compile when embedded and agree with host validation', () => {
  const published = z.fromJSONSchema(JSON.parse(JSON.stringify(authOutputSchema)));
  for (const refresh of [
    {
      data: { ref: 'business-reference', nested: [null, true, 12] },
      notBefore: '2099-01-01T08:00:00+08:00',
    },
    { data: null, notBefore: '2020-01-01T00:00:00Z' },
    { data: [], notBefore: 'invalid' },
    { notBefore: '2099-01-01T00:00:00Z' },
    { data: {}, notBefore: 123 },
    { data: {}, notBefore: '2099-01-01T00:00:00Z', unknown: true },
    null,
  ]) {
    assert.equal(
      published.safeParse({
        outcome: 'complete',
        credentials: {},
        verification: { status: 'unverified' },
        refresh,
      }).success,
      authRefreshSchema.safeParse(refresh).success,
    );
  }
});

test('collected items reject text that PostgreSQL cannot persist, including nested JSON keys', () => {
  for (const invalid of ['before\0after', '\ud800', '\udfff']) {
    for (const fields of [
      { externalId: invalid, content: 'body' },
      { externalId: 'entry', content: invalid },
      { externalId: 'entry', extra: { nested: [invalid] } },
      { externalId: 'entry', extra: { [invalid]: 'value' } },
      { externalId: 'entry', message: { replyTo: { content: invalid } } },
      {
        externalId: 'entry',
        attachments: [{ assetId: 'a'.repeat(64), name: invalid }],
      },
    ]) {
      const parsed = itemSchema.safeParse(fields);
      assert.equal(parsed.success, false);
    }
  }
  const valid = {
    externalId: 'entry-😀',
    content: '研究结果 😀\n第二行\t说明',
    extra: { detail: ['é', '𠮷'] },
  };
  assert.deepEqual(itemSchema.parse(valid), valid);
});

test('public URLs accept normal HTTP(S) values', () => {
  assert.equal(
    publicUrlSchema.parse('https://example.com/feed?x=1'),
    'https://example.com/feed?x=1',
  );
  assert.equal(
    publicUrlSchema.parse('https://例子.测试/路径'),
    'https://例子.测试/路径',
  );
});

test('IDN parser differences never escape URL validation as a TypeError', () => {
  // This IDN is rejected by Node 24 and accepted by newer URL parsers. Both
  // paths must stay inside schema validation rather than throw from refine.
  assert.doesNotThrow(() =>
    publicUrlSchema.safeParse(
      'https://xn--69f31l4t57c0mag4b613h.xn--7uh4898msjaso/🆆🆃🅵/',
    ),
  );
  assert.equal(publicUrlSchema.safeParse('https://[invalid]/').success, false);
});

test('credentials and non-HTTP protocols are rejected', () => {
  assert.equal(
    publicUrlSchema.safeParse('https://u:p@example.com').success,
    false,
  );
  assert.equal(publicUrlSchema.safeParse('ftp://example.com').success, false);
});
