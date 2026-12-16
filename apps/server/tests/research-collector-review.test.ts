import { reviewResearchContent } from '../src/ai/research-content-review.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import { setup } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewCollector } from '../src/ai/research-collector-review.ts';
import { sourceInputSchema } from '@omniweaver/collector-engine';
import type { ResearchRun } from '../src/research/contracts.ts';
const definition = sourceInputSchema.parse({
  name: 'Example channel',
  url: 'https://publisher.example/news',
  type: 'web' as const,
  code: 'export default async function () { return []; }',
  config: {},
  enabled: true,
  intervalSeconds: 3600,
});
const record = () =>
  ({
    id: 'run',
    taskId: 'task',
    status: 'running',
    trigger: 'manual',
    summary: '',
    errorCode: null,
    sourceIds: [],
    tokens: 0,
    toolCalls: 0,
    usageEstimated: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    details: { steps: [], findings: [{ url: definition.url }] },
  }) as unknown as ResearchRun;
for (const verdict of ['pass', 'fail', 'unknown'] as const)
  test(`collector review ${verdict} is independent, structured and preserves the reason`, async () => {
    const run = record();
    let calls = 0;
    const review = () =>
      reviewCollector({
        definition,
        objective: 'Find recurring original publications',
        prompt: 'Review code',
        standard: 'Preserve all unseen entries in the declared window.',
        run,
        model: { endpoint: 'https://model.example', model: 'fixture' },
        signal: AbortSignal.timeout(1000),
        deadline: Date.now() + 2000,
        progress: async () => {},
        llm: {
          async chat(request) {
            calls++;
            assert.equal(request.toolChoice, 'required');
            assert.equal(request.tools?.length, 1);
            assert.ok(
              !request.messages.some((m) =>
                m.content.includes('original native page'),
              ),
            );
            return {
              model: 'fixture',
              content: '',
              usage: { inputTokens: 20, outputTokens: 10 },
              toolCalls: [
                {
                  id: 'result',
                  type: 'function',
                  function: {
                    name: 'record_collector_review',
                    arguments: JSON.stringify({
                      verdict,
                      reason: 'Actual collection-window evidence',
                    }),
                  },
                },
              ],
            };
          },
        },
      });
    if (verdict === 'pass') await review();
    else
      await assert.rejects(review(), { code: 'RESEARCH_COLLECTOR_UNVERIFIED' });
    assert.equal(calls, 1);
    assert.equal(run.details.findings?.[0]?.codeReview?.verdict, verdict);
    assert.equal(run.tokens, 30);
  });
test('an invalid collector review cannot become a pass or leak a raw model reply', async () => {
  const run = record();
  await assert.rejects(
    reviewCollector({
      definition,
      objective: 'Original channels',
      prompt: 'Review',
      standard: 'Source standard',
      run,
      model: { endpoint: 'https://model.example', model: 'fixture' },
      signal: AbortSignal.timeout(1000),
      deadline: Date.now() + 2000,
      progress: async () => {},
      llm: {
        async chat() {
          return { model: 'fixture', content: 'untrusted upstream response' };
        },
      },
    }),
    { code: 'RESEARCH_COLLECTOR_REVIEW_INVALID' },
  );
  assert.equal(run.details.findings?.[0]?.codeReview, undefined);
  assert.ok(!JSON.stringify(run).includes('untrusted upstream response'));
});

test('an empty output-limited review retries only formatting with the same code inside one review deadline', async () => {
  const run = record();
  let calls = 0;
  const result = await reviewCollector({
    definition,
    objective: 'Original channels',
    prompt: 'Review',
    standard: 'Source standard',
    run,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 2000,
    progress: async () => {},
    llm: {
      async chat(request) {
        assert.ok(request.timeoutMs! <= 2000);
        assert.deepEqual(
          JSON.parse(request.messages[1]!.content).definition,
          definition,
        );
        return ++calls === 1
          ? {
              model: 'fixture',
              content: '',
              finishReason: 'length',
              usage: { inputTokens: 20, outputTokens: 10 },
            }
          : {
              model: 'fixture',
              content: JSON.stringify({
                verdict: 'pass',
                reason: 'No concrete violation',
              }),
              usage: { inputTokens: 20, outputTokens: 10 },
            };
      },
    },
  });
  assert.equal(result.verdict, 'pass');
  assert.equal(calls, 2);
  assert.equal(run.tokens, 60);
  assert.equal(
    run.details.steps.find((s) => s.tool === 'collector_review_format_error')
      ?.target,
    'OUTPUT_LIMIT',
  );
});


test('content review sends complete Unicode characters and truthful head/tail offsets to the model', async () => {
  const app = await setup();
  const content =
    's'.repeat(17999) + '😀' + 's'.repeat(1998) + '😃' + 's'.repeat(5999);
  const run: ResearchRun = {
    id: 'review-fixture',
    taskId: 'task-fixture',
    trigger: 'manual',
    status: 'running',
    summary: '',
    errorCode: null,
    toolCalls: 0,
    tokens: 0,
    usageEstimated: false,
    sourceIds: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
    details: { steps: [] },
  };
  const settings = createLlmSettings(app.settingsStore, {
    chat: async () => {
      throw Error('No setup inference is authorized');
    },
  });
  try {
    await settings.update({
      enabled: true,
      endpoint: 'https://model.example',
      model: 'fixture',
      apiKey: 'review-fixture-only-key',
    });
    let calls = 0;
    await reviewResearchContent({
      prompt: 'Compare only the provided fixture evidence.',
      objective: 'Preserve characters.',
      run,
      sample: {
        externalId: 'fixture',
        url: 'https://fixture.example/collected',
        content,
        contentHtml: 'h'.repeat(5999) + '😀tail',
      },
      original: {
        url: 'https://fixture.example/original',
        title: 'Fixture',
        text: 'o'.repeat(9999) + '😀tail',
        html: 'h'.repeat(15999) + '😀tail',
        links: [],
      },
      settings: await settings.getPrivate(),
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
      progress: async () => {},
      llm: {
        chat: async (request) => {
          calls++;
          const evidence = JSON.parse(request.messages[1]!.content);
          assert.equal(evidence.collected.text.isWellFormed(), true);
          assert.equal(evidence.collected.text.length, 17999);
          assert.equal(evidence.collected.textTail.offset, 20001);
          assert.equal(evidence.collected.textTail.text, content.slice(20001));
          assert.equal(evidence.collected.html.isWellFormed(), true);
          assert.equal(evidence.original.text.isWellFormed(), true);
          assert.equal(evidence.original.html.isWellFormed(), true);
          return {
            model: 'fixture',
            content: JSON.stringify({
              verdict: 'pass',
              reason: 'Fixture transfer only, not semantic acceptance.',
            }),
          };
        },
      },
    });
    assert.equal(calls, 1);
    assert.equal(content.length, 26000);
  } finally {
    await app.db.close();
  }
});
