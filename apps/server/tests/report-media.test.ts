import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReport } from '@omniweaver/collector-engine';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { SdkError } from '@omniweaver/collector-sdk/host';

// Tests the capability bridge and output contract, not a provider protocol.
const code = `import type { ReportContext } from '@omniweaver/report-sdk';
export default async (ctx: ReportContext) => {
  const urls = ctx.body as string[];
  const image = await ctx.assets.download(urls[0]);
  const file = await ctx.assets.download(urls[1], { maxBytes: 1024 });
  return [{externalId: 'fixture', contentHtml: '<strong>Fixture</strong><img data-asset-id="' + image.assetId
    + '"><a data-asset-id="' + file.assetId + '">Attachment</a>', extra: {image, file}}];
};`;

test('dynamic report code can download managed resources and return rich HTML with local IDs', async () => {
  const requested: unknown[][] = [];
  const { items } = await parseReport(
    code,
    { body: ['https://example.com/image', 'https://example.com/file'] },
    fixtureExecute,
    {
      'assets.download': async (args) => {
        requested.push(args);
        return {
          assetId: (requested.length === 1 ? 'a' : 'b').repeat(64),
          sha256: (requested.length === 1 ? 'a' : 'b').repeat(64),
          bytes: 10,
          contentType: requested.length === 1 ? 'image/png' : 'application/pdf',
        };
      },
    },
  );
  assert.deepEqual(requested, [
    ['https://example.com/image'],
    ['https://example.com/file', { maxBytes: 1024 }],
  ]);
  assert.match(items[0].contentHtml!, /<strong>Fixture<\/strong>/);
  assert.match(items[0].contentHtml!, /<img data-asset-id="a{64}"/);
  assert.match(items[0].contentHtml!, /<a data-asset-id="b{64}"/);
});

test('report media errors reject the result and arbitrary guest errors cannot expose input', async () => {
  await assert.rejects(
    parseReport(code, { body: ['https://example.com/image'] }, fixtureExecute, {
      'assets.download': async () => {
        throw new SdkError('HTTP_STATUS_403');
      },
    }),
    /HTTP_STATUS_403/,
  );
  await assert.rejects(
    parseReport(
      'export default ({body}: any) => { throw new Error(String(body)); };',
      { body: 'private input must stay private' },
      fixtureExecute,
    ),
    (error: Error) => {
      assert.equal(error.message, 'REPORT_PARSE_FAILED');
      return true;
    },
  );
});

test('report guests can archive decoded attachments through the same byte capability', async () => {
  const { items } = await parseReport(
    `import type { ReportContext } from '@omniweaver/report-sdk';
    export default async (ctx: ReportContext) => {
      const file = await ctx.assets.put({base64:'YWJj',contentType:'application/pdf'});
      return [{externalId:'attachment',attachments:[{assetId:file.assetId}]}];
    };`,
    { body: {} }, fixtureExecute,
    { 'assets.put': async args => {
      assert.deepEqual(args, [{base64:'YWJj',contentType:'application/pdf'}]);
      return {assetId:'a'.repeat(64),sha256:'a'.repeat(64),bytes:3,contentType:'application/pdf'};
    } },
  );
  assert.equal(items[0].attachments?.[0].assetId, 'a'.repeat(64));
});
