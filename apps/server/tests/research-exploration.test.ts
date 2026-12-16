import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CollectionError } from '@omniweaver/collector-engine';
import {
  exploreChannels,
  groundChannel,
  groundChannelReview,
  equivalentLanguageChannel,
} from '../applications/research/host/exploration.ts';
import type { ResearchRun, CandidateInput } from '../src/research/contracts.ts';
import {
  channelReviewFixture,
  discoveryProgressFixture,
} from './research-fixtures.ts';
import { channelReview, researchPageInput } from '../src/research/contracts.ts';

async function exploreFixture(
  input: Omit<
    Parameters<typeof exploreChannels>[0],
    'reviewPrompt' | 'progressPrompt'
  >,
  progressReview = discoveryProgressFixture,
) {
  const publications = new Set<string>();
  return exploreChannels({
    ...input,
    reviewPrompt: 'review',
    progressPrompt: 'progress',
    llm: {
      chat: async (request) =>
        request.messages[0]?.content === 'progress'
          ? progressReview(request)
          : request.messages[0]?.content === 'review'
            ? channelReviewFixture(request)
            : input.llm.chat(request),
    },
    read: async (args, signal) => {
      if (publications.has(String(args.url)))
        return {
          ...page,
          url: String(args.url),
          text: 'Native monitoring publication body. Reproducible measurements and methodology.',
          via: 'http',
        };
      const raw = (await input.read(args, signal)) as typeof page;
      raw?.links?.forEach((link) => publications.add(link.href));
      return raw;
    },
  });
}

const channel = 'https://publisher.example/news';
const text =
  'Official Observatory publications. Annual monitoring 2025. Annual monitoring 2026.';
const page = {
  url: channel,
  title: 'Official Observatory',
  text,
  purpose: 'Verify the recurring publisher channel',
  at: new Date().toISOString(),
  links: [
    { href: channel + '/2025', text: 'Annual monitoring 2025' },
    { href: channel + '/2026', text: 'Annual monitoring 2026' },
  ],
};
const decision = {
  url: channel,
  name: 'Observatory · Reports',
  kind: 'channel' as const,
  verdict: 'accept' as const,
  reason: 'Official recurring monitoring reports',
  quotes: [{ pageUrl: channel, text: 'Official Observatory publications.' }],
  samples: page.links.map(({ href, text }) => ({ url: href, title: text })),
};
const run = (): ResearchRun => ({
  id: 'run',
  taskId: 'task',
  status: 'running',
  trigger: 'manual',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  summary: '',
  errorCode: null,
  sourceIds: [],
  toolCalls: 0,
  tokens: 0,
  usageEstimated: false,
  details: { steps: [] },
});

test('a failed format correction retains strictly valid routes and never executes malformed search requests', async () => {
  const record = run();
  let planned = 0,
    searchCalls = 0;
  await exploreFixture({
    objective: 'Find original reports',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 120000,
    llm: {
      chat: async (request) => {
        if (request.messages[0]?.content === 'plan')
          return {
            model: 'fixture',
            content:
              planned++ === 0
                ? JSON.stringify({
                    question: 'Plan',
                    searches: [
                      {
                        url: channel,
                        query: 'Reports',
                        purpose: 'Inspect native reports',
                      },
                      {
                        query: 'Must not execute',
                        purpose: 'Malformed placement',
                        arguments: { term: 'not admitted' },
                      },
                    ],
                  })
                : '{',
          };
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [decision],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      },
    },
    search: async () => {
      searchCalls++;
      throw Error('Must not execute invalid requests');
    },
    read: async () => page,
    save: async (candidate) => {
      record.details.findings = [
        {
          ...candidate,
          id: 'candidate',
          taskId: 'task',
          sourceId: null,
          sourceRunId: null,
          errorCode: null,
          updatedAt: new Date().toISOString(),
        },
      ];
    },
    progress: async () => {},
  });
  assert.equal(planned, 2);
  assert.equal(searchCalls, 0);
  assert.deepEqual(record.details.exploration?.accepted, [channel]);
  assert.equal(
    record.details.steps.find((step) => step.tool === 'research_plan_partial')
      ?.resultCount,
    1,
  );
});

for (const invalid of ['mixed-routes', 'invalid-json'])
  test(`planning repairs ${invalid} with an actionable typed correction before opening pages`, async () => {
    const record = run();
    let planned = 0,
      readCount = 0;
    await exploreFixture({
      objective: 'Find original reports',
      guidance: '',
      seeds: [],
      inventory: [],
      memory: {},
      run: record,
      planPrompt: 'plan',
      assessmentPrompt: 'assess',
      model: { endpoint: 'https://model.example', model: 'fixture' },
      signal: new AbortController().signal,
      deadline: Date.now() + 120000,
      llm: {
        chat: async (request) => {
          const data = JSON.parse(request.messages[1]!.content);
          if (request.messages[0]?.content === 'plan') {
            if (planned++ === 0)
              return {
                model: 'fixture',
                content:
                  invalid === 'invalid-json'
                    ? '{"question":'
                    : JSON.stringify({
                        question: 'Plan',
                        searches: [
                          {
                            query: 'Reports',
                            purpose: 'Find reports',
                            arguments: { term: 'reports' },
                          },
                        ],
                      }),
              };
            assert.equal(readCount, 0);
            assert.equal(
              data.formatCorrection.problem,
              invalid === 'invalid-json'
                ? 'invalid_json'
                : 'invalid_plan_fields',
            );
            return {
              model: 'fixture',
              content: JSON.stringify({
                question: 'Read the actual channel',
                searches: [
                  {
                    url: channel,
                    query: 'Reports',
                    purpose: 'Inspect native reports',
                  },
                ],
              }),
            };
          }
          return {
            model: 'fixture',
            content: JSON.stringify({
              decisions: [decision],
              reads: [],
              gaps: [],
              complete: true,
            }),
          };
        },
      },
      read: async () => {
        readCount++;
        return page;
      },
      save: async (candidate) => {
        record.details.findings = [
          {
            ...candidate,
            id: 'candidate',
            taskId: 'task',
            sourceId: null,
            sourceRunId: null,
            errorCode: null,
            updatedAt: new Date().toISOString(),
          },
        ];
      },
      progress: async () => {},
    });
    assert.equal(planned, 2);
    assert.equal(readCount, 1);
    assert.deepEqual(record.details.exploration?.accepted, [channel]);
  });

test(
  'a stage deadline interrupts a retrying model even when its per-request timeout is ignored',
  { timeout: 6000 },
  async () => {
    const record = run();
    const controller = new AbortController();
    await assert.rejects(
      exploreFixture({
        objective: 'Inspect a recurring source',
        guidance: '',
        seeds: [],
        inventory: [],
        memory: {},
        run: record,
        planPrompt: 'plan',
        assessmentPrompt: 'assessment',
        signal: controller.signal,
        deadline: Date.now() + 2000,
        model: { endpoint: 'https://model.example', model: 'fixture' },
        llm: {
          chat: async (request) => {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 3500);
              request.signal!.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(request.signal!.reason);
                },
                { once: true },
              );
            });
            return {
              model: 'fixture',
              content: JSON.stringify({
                question: 'Inspect source',
                searches: [
                  {
                    url: channel,
                    query: 'Reports',
                    purpose: 'Read original reports',
                  },
                ],
              }),
            };
          },
        },
        read: async () => page,
        save: async () => {},
        progress: async () => {},
      }),
      { code: 'LLM_TIMEOUT' },
    );
    assert.equal(controller.signal.aborted, false);
    assert.equal(record.details.steps[0]?.errorCode, 'LLM_TIMEOUT');
  },
);

test('a broad first batch retains every channel before bounded deep reviews and follows actionable coordinator routes', async () => {
  const record = run();
  const urls = Array.from(
    { length: 8 },
    (_, i) => `https://publisher-${i}.example/news`,
  );
  const extra = 'https://independent.example/analysis';
  const saved = new Map<string, CandidateInput>();
  let active = 0,
    peak = 0,
    reviews = 0;
  const publicPage = (url: string) => ({
    ...page,
    url,
    links: [1, 2].map((i) => ({ href: url + '/' + i, text: 'Report ' + i })),
  });
  await exploreChannels({
    objective:
      'Build a broad directory of independent original monitoring sources',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    pass: 'initial',
    planPrompt: 'plan',
    assessmentPrompt: 'assessment',
    reviewPrompt: 'review',
    progressPrompt: 'progress',
    signal: new AbortController().signal,
    deadline: Date.now() + 20000,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    llm: {
      chat: async (request) => {
        const stage = request.messages[0]!.content,
          data = JSON.parse(request.messages[1]!.content);
        if (stage === 'plan')
          return {
            model: 'fixture',
            content: JSON.stringify({
              question: 'Explore independent publishers',
              searches: urls.map((url) => ({
                url,
                query: 'Original reporting',
                purpose: 'Inspect a distinct publisher',
              })),
            }),
          };
        if (stage === 'review') {
          // All six observed channels in the first read batch must already be durable.
          if (!reviews++)
            assert.ok(
              saved.size >= 6,
              'deep review must not hide the other observed channels',
            );
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((resolve) => setImmediate(resolve));
          active--;
          if (data.proposal.url === urls[0])
            throw new CollectionError('LLM_TIMEOUT');
          return channelReviewFixture(request);
        }
        if (stage === 'progress')
          return {
            model: 'fixture',
            content: JSON.stringify({
              complete: true,
              reason: 'Coverage is useful but an independent route remains',
              gaps: [],
              nextRoutes: record.details.pages?.some((p) => p.url === extra)
                ? []
                : [
                    {
                      url: extra,
                      query: 'Independent analysis',
                      purpose: 'Inspect another useful alternative',
                    },
                  ],
            }),
          };
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: data.evidence
              .filter(
                (p: { url: string }) => urls.includes(p.url) || p.url === extra,
              )
              .map((p: typeof page) => ({
                ...decision,
                url: p.url,
                name: new URL(p.url).host,
                quotes: [
                  {
                    pageUrl: p.url,
                    text: 'Official Observatory publications.',
                  },
                ],
                samples: p.links.map((l) => ({ url: l.href, title: l.text })),
              })),
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      },
    },
    read: async (args) =>
      urls.includes(String(args.url)) || args.url === extra
        ? publicPage(String(args.url))
        : {
            ...page,
            url: String(args.url),
            text: 'Substantive original measurements and reproducible methods.',
          },
    save: async (c) => {
      saved.set(c.url, c);
      record.details.findings = [...saved.values()].map((c) => ({
        ...c,
        id: c.url,
        taskId: 'task',
        sourceId: null,
        sourceRunId: null,
        errorCode: null,
        updatedAt: new Date().toISOString(),
      }));
    },
    progress: async () => {},
  });
  assert.equal(saved.size, 9);
  assert.equal(saved.get(urls[0]!)?.assessment?.verdict, 'unresolved');
  assert.equal(record.details.exploration?.accepted.length, 8);
  assert.equal(record.details.exploration?.complete, true);
  assert.ok(peak > 1 && peak <= 3, 'review concurrency remains bounded');
});

for (const stage of ['model', 'page', 'search', 'deadline'] as const)
  test(`interrupted ${stage} work retains its host reason without inventing an upstream failure or cooldown`, async () => {
    const record = run();
    const controller = new AbortController();
    const expected =
      stage === 'deadline' ? 'RESEARCH_TIMEOUT' : 'RESEARCH_CANCELLED';
    const stop = () => {
      controller.abort(
        stage === 'deadline'
          ? new CollectionError('RESEARCH_TIMEOUT')
          : undefined,
      );
      throw controller.signal.reason;
    };
    const query = {
      query: 'Official reports',
      purpose: 'Locate original reports',
      arguments: { term: 'reports' },
    };
    await assert.rejects(
      exploreFixture({
        objective: 'Find official reports',
        guidance: '',
        seeds: [],
        inventory: [],
        memory: {},
        run: record,
        planPrompt: 'plan',
        assessmentPrompt: 'assess',
        signal: controller.signal,
        deadline: Date.now() + 10000,
        model: { endpoint: 'https://model.example', model: 'fixture' },
        ...(stage === 'search'
          ? {
              searchProvider: {
                connectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                toolName: 'lookup',
                description: 'Public search',
                inputSchema: { type: 'object' },
              },
              search: async () => stop(),
            }
          : {}),
        llm: {
          async chat() {
            if (stage === 'model') stop();
            return {
              model: 'fixture',
              content: JSON.stringify({
                question: 'Inspect reports',
                searches:
                  stage === 'search'
                    ? []
                    : [
                        {
                          url: channel,
                          query: 'reports',
                          purpose: 'Inspect original reports',
                        },
                      ],
                ...(stage === 'search' ? { queries: [query] } : {}),
              }),
            };
          },
        },
        read: async () => stop(),
        save: async () => {},
        progress: async () => {},
      }),
      { code: expected },
    );
    assert.ok(record.details.steps.some((s) => s.errorCode === expected));
    assert.ok(!record.details.steps.some((s) => s.errorCode === '20'));
    assert.equal(
      record.details.exploration?.visits.some((v) => v.retryAt),
      false,
    );
    if (stage === 'search')
      assert.equal(
        record.details.exploration?.queries?.[0]?.errorCode,
        expected,
      );
  });

for (const failure of [
  'none',
  'rate-limit',
  'transient',
  'persistent',
  'assessment-format',
] as const)
  test(`structured search ${failure === 'none' ? 'leads require native reading and cannot qualify from snippets' : failure === 'rate-limit' ? 'rate limit preserves an independent first-party route' : failure === 'transient' ? 'transient failure leaves the next independent query available' : failure === 'assessment-format' ? 'repairs an invalid assessment once using unchanged search evidence' : 'stops after two consecutive failures without losing native routes'}`, async () => {
    const unavailable = failure === 'rate-limit' || failure === 'persistent';
    const record = run();
    let formatRepaired = false;
    let searches = 0;
    const requested: string[] = [];
    const previous = {
      version: 1 as const,
      visits: Array.from({ length: 40 }, (_, i) => ({
        url: 'https://historical.example/' + i,
        purpose: 'Prior observed route',
        outcome: 'read' as const,
        request: {
          url: 'https://historical.example/' + i,
          purpose: 'Prior observed route',
          provider: 'chrome',
          useProxy: true,
          transport: 'browser',
        },
      })),
      frontier: [],
      accepted: [],
      rejected: [],
      gaps: [],
      assessments: 1,
      modelCalls: 1,
    };
    const query = {
      query: 'Find recurring reports',
      purpose: 'Find official original reports',
      arguments: { term: 'original reports' },
    };
    await exploreFixture({
      objective: 'Find recurring original reports',
      guidance: '',
      seeds: [],
      inventory: [],
      memory: {},
      previous,
      run: record,
      async recall(query) {
        // Generated route vocabulary must not broaden the user's recall scope.
        assert.equal(query, 'Find recurring original reports');
        return [];
      },
      planPrompt: 'plan',
      assessmentPrompt: 'assess',
      signal: new AbortController().signal,
      deadline:
        Date.now() + (failure === 'assessment-format' ? 120_000 : 10000),
      model: { endpoint: 'https://model.example', model: 'fixture' },
      searchLimit: 3,
      searchProvider: {
        connectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        toolName: 'lookup',
        description: 'Search public pages',
        inputSchema: { type: 'object' },
      },
      async search(input) {
        searches++;
        if (failure === 'rate-limit')
          throw new CollectionError('HTTP_STATUS_429');
        if (
          failure === 'persistent' ||
          (failure === 'transient' && searches === 1)
        )
          throw new CollectionError('TASK_MCP_FAILED');
        return {
          ...input,
          provider: {
            connectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            toolName: 'lookup',
          },
          content: [{ type: 'text', text }],
          links: [channel],
          truncated: false,
        };
      },
      llm: {
        async chat(request) {
          if (request.messages[0]?.content === 'plan') {
            const facts = JSON.parse(request.messages[1]!.content);
            assert.equal(facts.previous.visits.length, 16);
            assert.equal(facts.previous.visits[0].request.provider, 'chrome');
            assert.equal(facts.previous.visits[0].request.useProxy, true);
            assert.equal(facts.previous.visits[0].request.url, undefined);
            return {
              model: 'fixture',
              content: JSON.stringify({
                question: 'Locate reports',
                ...(unavailable
                  ? {
                      searches: [
                        {
                          url: channel,
                          query: 'Direct channel',
                          purpose: 'Independent first-party route',
                        },
                      ],
                    }
                  : {}),
                queries: [
                  query,
                  { ...query, query: 'Duplicate label' },
                  ...(['transient', 'persistent'].includes(failure)
                    ? [
                        {
                          ...query,
                          arguments: { term: 'independent original research' },
                        },
                        {
                          ...query,
                          arguments: { term: 'third publisher route' },
                        },
                      ]
                    : []),
                ],
              }),
            };
          }
          const data = JSON.parse(request.messages[1]!.content);
          if (failure === 'assessment-format' && data.formatCorrection) {
            assert.equal(
              data.formatCorrection.fields[0].path,
              'decisions.0.kind',
            );
            formatRepaired = true;
          }
          if (unavailable) assert.equal(data.searchTool, null);
          const original = data.evidence.some(
            (p: { url: string }) => p.url === channel,
          );
          if (!original) {
            assert.ok(data.searchResults.length);
          }
          return {
            model: 'fixture',
            ...(failure === 'assessment-format' && !formatRepaired
              ? { finishReason: 'length' as const }
              : {}),
            content: JSON.stringify({
              decisions: [
                ...(failure === 'none'
                  ? [{ ...decision, url: 'https://unobserved.example/news' }]
                  : []),
                {
                  ...decision,
                  kind:
                    failure === 'assessment-format' && !formatRepaired
                      ? 'invalid-channel-kind'
                      : decision.kind,
                },
              ],
              reads: original
                ? []
                : [
                    {
                      url: channel,
                      query: 'Native channel',
                      purpose: 'Verify original publisher',
                    },
                  ],
              queries: [{ ...query, query: 'Repeated query' }],
              gaps: [],
              complete: original,
            }),
          };
        },
      },
      async read(args) {
        requested.push(String(args.url));
        return page;
      },
      async save(candidate) {
        record.details.findings = [
          {
            ...candidate,
            id: 'candidate',
            taskId: 'task',
            sourceId: null,
            sourceRunId: null,
            errorCode: null,
            updatedAt: new Date().toISOString(),
          },
        ];
      },
      async progress() {},
    });
    assert.equal(
      searches,
      failure === 'transient' || failure === 'persistent' ? 2 : 1,
    );
    assert.ok(requested.includes(channel));
    assert.equal(previous.visits.length, 40);
    if (failure === 'assessment-format') {
      assert.equal(formatRepaired, true);
      assert.ok(
        record.details.steps.some(
          (s) =>
            s.errorCode === 'RESEARCH_OUTPUT_INVALID' &&
            s.target === 'OUTPUT_LIMIT',
        ),
      );
    }
    assert.deepEqual(record.details.exploration?.accepted, [channel]);
    assert.equal(record.details.searches?.length, unavailable ? 0 : 1);
    if (failure === 'none') {
      assert.ok(
        record.details.steps.some(
          (s) => s.tool === 'research_evidence_rejected',
        ),
      );
    }
    if (!unavailable) {
      const pageIndex = record.details.steps.findIndex(
        (s) => s.tool === 'research_open_page',
      );
      const assessmentIndex = record.details.steps.findIndex(
        (s) => s.tool === 'research_assessment',
      );
      assert.ok(
        pageIndex >= 0 && pageIndex < assessmentIndex,
        'search links must be read before channel assessment',
      );
    }
  });

for (const retry of [false, true, 'format'] as const)
  test(`channel review ${retry === 'format' ? 'repairs invalid fields once without reopening publications' : retry ? 'gets one bounded timeout retry' : 'timeout preserves follow-up routes and isolates the failed candidate'}`, async () => {
    const record = run();
    const alternative = { ...page, url: 'https://alternative.example/reports' };
    const reads: string[] = [];
    let reviews = 0;
    await exploreChannels({
      objective: 'Find useful recurring reports',
      guidance: '',
      seeds: [],
      inventory: [
        {
          id: 'sibling',
          name: 'Publisher · Other reports',
          url: 'https://publisher.example/other',
        },
        {
          id: 'other',
          name: 'Other publisher',
          url: 'https://unrelated.example/reports',
        },
      ],
      memory: {},
      run: record,
      planPrompt: 'plan',
      assessmentPrompt: 'assess',
      reviewPrompt: 'review',
      progressPrompt: 'progress',
      signal: new AbortController().signal,
      deadline: Date.now() + (retry ? 120_000 : 10_000),
      model: { endpoint: 'https://model.example', model: 'fixture' },
      llm: {
        async chat(request) {
          const stage = request.messages[0]?.content;
          if (stage === 'review') {
            const data = JSON.parse(request.messages[1]!.content);
            assert.equal(data.existingChannelNames.length, 2);
            assert.equal(
              data.existing.length,
              data.proposal.url === channel ? 1 : 0,
            );
            assert.ok(
              !JSON.stringify(data.existing).includes('unrelated.example'),
            );
            if (++reviews === 1) {
              if (retry === 'format') {
                const response = await channelReviewFixture(request);
                return {
                  ...response,
                  content: JSON.stringify({
                    ...JSON.parse(response.content),
                    priority: 'invalid-private-output',
                  }),
                };
              }
              throw new CollectionError('LLM_TIMEOUT');
            }
            if (retry === 'format') {
              const correction = JSON.parse(
                request.messages[1]!.content,
              ).formatCorrection;
              assert.equal(correction.code, 'RESEARCH_OUTPUT_INVALID');
              assert.equal(correction.fields[0].path, 'priority');
            }
            return channelReviewFixture(request);
          }
          if (stage === 'progress') return discoveryProgressFixture(request);
          const data = JSON.parse(request.messages[1]!.content);
          return {
            model: 'fixture',
            content: JSON.stringify(
              stage === 'plan'
                ? {
                    question: 'Check reports',
                    searches: [
                      {
                        url: channel,
                        query: 'reports',
                        purpose: 'Check original reports',
                      },
                    ],
                  }
                : {
                    decisions: [
                      {
                        ...decision,
                        url: data.evidence[0].url,
                        quotes: [
                          {
                            pageUrl: data.evidence[0].url,
                            text: 'Official Observatory publications.',
                          },
                        ],
                      },
                    ],
                    reads:
                      data.evidence[0].url === channel
                        ? [
                            {
                              url: alternative.url,
                              query: 'alternative',
                              purpose: 'Check another publisher',
                            },
                          ]
                        : [],
                    gaps: [],
                    complete: true,
                  },
            ),
          };
        },
      },
      async read(args) {
        reads.push(String(args.url));
        return args.url === channel
          ? page
          : args.url === alternative.url
            ? alternative
            : {
                ...page,
                url: String(args.url),
                text: 'Native publication methodology and independent monitoring results.',
                via: 'http',
              };
      },
      async save(candidate) {
        record.details.findings = (record.details.findings ?? []).filter(
          (f) => f.url !== candidate.url,
        );
        record.details.findings.push({
          ...candidate,
          id: candidate.url,
          taskId: 'task',
          sourceId: null,
          sourceRunId: null,
          errorCode: null,
          updatedAt: new Date().toISOString(),
        });
      },
      async progress() {},
    });
    assert.equal(reviews, 2);
    if (retry === 'format') {
      assert.equal(reads.length, 3);
      assert.equal(
        JSON.stringify(record).includes('invalid-private-output'),
        false,
      );
      assert.ok(
        record.details.steps
          .filter((s) => s.tool === 'research_channel_review')
          .every((s) => (s.durationMs ?? 0) < 90000),
      );
    }
    assert.ok(
      record.details.exploration?.accepted.includes(
        retry ? channel : alternative.url,
      ),
    );
    if (!retry) {
      assert.ok(reads.includes(alternative.url));
      assert.equal(
        record.details.findings?.find((f) => f.url === channel)?.assessment
          ?.verdict,
        'unresolved',
      );
    }
  });

test('quality admission requires both native bodies and every grounded criterion, not a green model verdict', () => {
  const candidate = groundChannel(decision, [page])!;
  const bodies = decision.samples.map((sample) => ({
    ...page,
    url: sample.url,
    text: 'Native report methodology and independently measured monitoring results.',
  }));
  const quotes = bodies.map((body) => ({ url: body.url, quote: body.text }));
  const review = channelReview.parse({
    verdict: 'pass',
    priority: 'high',
    reason: 'Distinct original reports',
    checks: ['relevance', 'identity', 'currency', 'contribution'].map(
      (criterion) => ({
        criterion,
        verdict: 'pass',
        reason: 'Observed criterion',
        evidence: [quotes[0]],
      }),
    ),
    samples: quotes,
  });
  const urls = bodies.map((body) => body.url);
  assert.equal(
    groundChannelReview(candidate, review, [page, ...bodies], urls).assessment
      ?.verdict,
    'qualified',
  );
  assert.equal(
    groundChannelReview(candidate, review, [page, bodies[0]!], urls).assessment
      ?.verdict,
    'unresolved',
  );
  assert.equal(
    groundChannelReview(
      candidate,
      {
        ...review,
        samples: [
          quotes[0]!,
          { ...quotes[1]!, quote: 'Invented current publication body.' },
        ],
      },
      [page, ...bodies],
      urls,
    ).assessment?.verdict,
    'unresolved',
  );
  assert.equal(
    groundChannelReview(
      candidate,
      {
        ...review,
        checks: review.checks.map((check) => ({
          ...check,
          evidence: [
            { url: channel, quote: 'Invented publisher institutional role.' },
          ],
        })),
      },
      [page, ...bodies],
      urls,
    ).assessment?.verdict,
    'unresolved',
  );
  assert.equal(
    groundChannelReview(
      candidate,
      { ...review, verdict: 'unknown' },
      [page, ...bodies],
      urls,
    ).assessment?.verdict,
    'unresolved',
  );
  assert.equal(
    groundChannelReview(
      candidate,
      { ...review, verdict: 'fail' },
      [page, ...bodies],
      urls,
    ).status,
    'rejected',
  );
  assert.equal(
    channelReview.safeParse({
      ...review,
      checks: review.checks.map((check) => ({
        ...check,
        criterion: 'identity',
      })),
    }).success,
    false,
  );
  assert.equal(
    channelReview.safeParse({
      ...review,
      checks: review.checks.map((check) => ({ ...check, verdict: 'unknown' })),
    }).success,
    false,
  );
});

test('retained leads and deferred drafts leave room for independent routes', async () => {
  const record = run();
  const stale = 'https://old.example/news';
  const fresh = [1, 2, 3].map(
    (i) => 'https://search' + i + '.example/?q=reports',
  );
  const requested: string[] = [];
  let plans = 0;
  await exploreChannels({
    objective: 'Discover additional independent publishers',
    guidance: '',
    seeds: [
      stale,
      ...[1, 2, 3, 4, 5].map((i) => 'https://retained' + i + '.example/news'),
    ],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    reviewPrompt: 'review',
    progressPrompt: 'progress',
    previous: {
      version: 1,
      visits: [],
      frontier: [],
      accepted: [],
      rejected: [],
      gaps: [],
      assessments: 0,
      modelCalls: 0,
      deferred: [
        {
          url: stale,
          at: new Date().toISOString(),
          retryAt: new Date(Date.now() + 60000).toISOString(),
          errorCode: 'RESEARCH_AUTHORING_INCOMPLETE',
        },
      ],
    },
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async (request) => {
        if (request.messages[0]?.content === 'plan') {
          plans++;
          return {
            model: 'fixture',
            content: JSON.stringify({
              question: 'Fresh publishers',
              searches: fresh.map((url) => ({
                url,
                query: 'Original reports',
                purpose: 'Independent discovery',
              })),
            }),
          };
        }
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [],
            reads: [],
            gaps: ['Need original channels'],
            complete: false,
          }),
        };
      },
    },
    read: async (args) => {
      requested.push(String(args.url));
      return { ...page, url: String(args.url), via: 'http' };
    },
    save: async () => assert.fail('No channel was reviewed'),
    progress: async () => {},
  });
  assert.equal(plans, 1);
  assert.ok(fresh.every((url) => requested.includes(url)));
  assert.ok(!requested.includes(stale));
  assert.equal(record.details.exploration?.accepted.length, 0);
});

test('an uncertain channel can qualify later when additional observed evidence resolves it', async () => {
  const record = run();
  const saved: CandidateInput[] = [];
  let calls = 0;
  await exploreFixture({
    objective: 'Find original monitoring channels',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async () => ({
        model: 'fixture',
        content: JSON.stringify(
          calls++ === 0
            ? {
                question: 'Monitor native releases',
                searches: [
                  {
                    url: channel,
                    query: 'Native releases',
                    purpose: 'Verify publisher',
                  },
                ],
              }
            : calls === 2
              ? {
                  decisions: [{ ...decision, verdict: 'uncertain' }],
                  reads: [
                    {
                      url: channel + '/about',
                      query: 'Publisher identity',
                      purpose: 'Resolve publisher uncertainty',
                    },
                  ],
                  gaps: ['Publisher identity unresolved'],
                  complete: false,
                }
              : { decisions: [decision], reads: [], gaps: [], complete: true },
        ),
      }),
    },
    read: async (args) => ({ ...page, url: String(args.url) }),
    save: async (candidate) => {
      saved.push(candidate);
    },
    progress: async () => {},
  });
  assert.equal(saved[0]?.assessment?.verdict, 'unresolved');
  assert.equal(saved.at(-1)?.assessment?.verdict, 'qualified');
  assert.deepEqual(record.details.exploration?.accepted, [channel]);
});

test('exploration can replace an unhelpful HTTP representation with a browser read of the same channel', async () => {
  let calls = 0;
  const transports: unknown[] = [];
  const record = run();
  const saved: CandidateInput[] = [];
  await exploreFixture({
    objective: 'Find original monitoring channels',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async () => ({
        model: 'fixture',
        content: JSON.stringify(
          calls++ === 0
            ? {
                question: 'Find native reports',
                searches: [
                  {
                    url: channel,
                    query: 'Native reports',
                    purpose: 'Inspect channel',
                  },
                ],
              }
            : calls === 2
              ? {
                  decisions: [],
                  reads: [
                    {
                      url: channel,
                      query: 'Render original publications',
                      purpose:
                        'Static navigation lacked the dynamic publication list',
                      transport: 'browser',
                      selector: 'main',
                      includeHtml: true,
                    },
                  ],
                  gaps: ['Need native publication evidence'],
                  complete: false,
                }
              : { decisions: [decision], reads: [], gaps: [], complete: true },
        ),
      }),
    },
    read: async (args) => {
      researchPageInput.parse(args);
      transports.push(args.transport);
      return args.transport === 'http'
        ? {
            ...page,
            via: 'http',
            text: 'Navigation only. No publication content.',
            links: [
              { href: channel + '/about', text: 'About' },
              { href: channel + '/contact', text: 'Contact' },
            ],
          }
        : { ...page, via: 'browser' };
    },
    save: async (candidate) => {
      saved.push(candidate);
    },
    progress: async () => {},
  });
  assert.deepEqual(transports, ['http', 'browser']);
  assert.equal(saved.at(-1)?.assessment?.verdict, 'qualified');
  assert.equal(record.details.exploration?.accepted.length, 1);
});

test('exploration preserves complete text-resource slices and permits the next slice without browser fallback', async () => {
  const resourceUrl = 'https://publisher.example/public-list.js';
  const record = run();
  const offsets: number[] = [];
  let calls = 0;
  const hash = 'a'.repeat(64);
  await exploreChannels({
    objective: 'Inspect public publication metadata',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    reviewPrompt: 'review',
    progressPrompt: 'progress',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async (request) => {
        if (calls++ === 0)
          return {
            model: 'fixture',
            content: JSON.stringify({
              question: 'Inspect an observed public text resource',
              searches: [
                {
                  url: resourceUrl,
                  query: 'Publication metadata',
                  purpose: 'Inspect inert metadata',
                  format: 'text',
                },
              ],
            }),
          };
        const evidence = JSON.parse(request.messages[1]!.content).evidence;
        if (calls === 2) {
          assert.equal(evidence[0].text.length, 16000);
          assert.equal(evidence[0].resource.nextOffset, 16000);
          return {
            model: 'fixture',
            content: JSON.stringify({
              decisions: [],
              reads: [
                {
                  url: resourceUrl,
                  query: 'Remaining publication metadata',
                  purpose: 'Continue the same resource version',
                  format: 'text',
                  offset: 16000,
                  contentHash: hash,
                },
              ],
              gaps: ['Need remaining metadata'],
              complete: false,
            }),
          };
        }
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [],
            reads: [],
            gaps: ['Not a native channel'],
            complete: false,
          }),
        };
      },
    },
    read: async (args) => {
      const native = researchPageInput.parse(args);
      assert.equal(native.transport, undefined);
      offsets.push(native.offset);
      return {
        url: resourceUrl,
        title: 'Metadata',
        via: 'http',
        text: 'x'.repeat(16000),
        links: [],
        resource: {
          offset: native.offset,
          totalChars: 32000,
          nextOffset: native.offset ? null : 16000,
          contentHash: hash,
        },
      };
    },
    save: async () => assert.fail('Raw metadata cannot qualify a channel'),
    progress: async () => {},
  });
  assert.deepEqual(offsets, [0, 16000]);
});

test('global progress review can finish a fulfilled objective instead of obeying an invented worker gap', async () => {
  const record = run();
  const visited: string[] = [];
  let calls = 0;
  await exploreFixture(
    {
      objective: 'Find one original monitoring channel',
      guidance: '',
      seeds: [],
      inventory: [],
      memory: {},
      run: record,
      planPrompt: 'plan',
      assessmentPrompt: 'assess',
      model: { endpoint: 'https://model.example', model: 'fixture' },
      signal: new AbortController().signal,
      deadline: Date.now() + 10000,
      llm: {
        chat: async () => ({
          model: 'fixture',
          content: JSON.stringify(
            calls++ === 0
              ? {
                  question: 'Find one original channel',
                  searches: [
                    {
                      url: channel,
                      query: 'Native reports',
                      purpose: 'Verify a native channel',
                    },
                  ],
                }
              : {
                  decisions: [decision],
                  reads: [
                    {
                      url: 'https://extra.example/news',
                      query: 'Second publisher',
                      purpose: 'Invented extra requirement',
                    },
                  ],
                  gaps: ['Need two publishers'],
                  complete: false,
                },
          ),
        }),
      },
      read: async (args) => {
        visited.push(String(args.url));
        return page;
      },
      save: async (candidate) => {
        record.details.findings = [
          {
            ...candidate,
            id: 'one',
            taskId: 'task',
            sourceId: null,
            sourceRunId: null,
            errorCode: null,
            updatedAt: new Date().toISOString(),
          },
        ];
      },
      progress: async () => {},
    },
    (request) => {
      const data = JSON.parse(request.messages[1]!.content);
      assert.equal(data.qualified.length, 1);
      assert.deepEqual(data.proposedGaps, ['Need two publishers']);
      return {
        model: 'fixture',
        content: JSON.stringify({
          complete: true,
          reason:
            'The single requested channel is verified; the second publisher is not required',
          gaps: [],
          nextRoutes: [],
        }),
      };
    },
  );
  assert.equal(record.details.exploration?.complete, true);
  assert.ok(!visited.includes('https://extra.example/news'));
});

test('two sample URLs that redirect to one publication cannot establish two native releases', async () => {
  const record = run();
  const saved: CandidateInput[] = [];
  let calls = 0;
  await exploreChannels({
    objective: 'Find a recurring monitoring channel',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    reviewPrompt: 'review',
    progressPrompt: 'progress',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async (request) => {
        assert.notEqual(request.messages[0]?.content, 'review');
        return {
          model: 'fixture',
          content: JSON.stringify(
            calls++ === 0
              ? {
                  question: 'Find recurring reports',
                  searches: [
                    {
                      url: channel,
                      query: 'Native releases',
                      purpose: 'Inspect the channel',
                    },
                  ],
                }
              : { decisions: [decision], reads: [], gaps: [], complete: true },
          ),
        };
      },
    },
    read: async (args) =>
      args.url === channel
        ? page
        : {
            ...page,
            url: channel + '/one-landing',
            text: 'The same single publication body',
            via: 'http',
          },
    save: async (candidate) => {
      saved.push(candidate);
    },
    progress: async () => {},
  });
  assert.equal(saved.at(-1)?.assessment?.verdict, 'unresolved');
  assert.equal(record.details.exploration?.accepted.length, 0);
});

test('channel admission rejects invented quotes, unrelated sample titles and single articles', () => {
  assert.equal(
    groundChannel(decision, [page])?.assessment?.verdict,
    'unresolved',
  );
  assert.equal(
    groundChannel({ ...decision, kind: 'article' }, [page]),
    undefined,
  );
  assert.equal(
    groundChannel(
      {
        ...decision,
        quotes: [{ pageUrl: channel, text: 'Invented official confirmation.' }],
      },
      [page],
    ),
    undefined,
  );
  assert.equal(
    groundChannel({ ...decision, samples: decision.samples.slice(0, 1) }, [
      page,
    ]),
    undefined,
  );
  assert.equal(
    groundChannel(
      {
        ...decision,
        samples: decision.samples.map((sample) => ({
          ...sample,
          title: 'Not an observed publication',
        })),
      },
      [page],
    ),
    undefined,
  );
  assert.equal(
    groundChannel({ ...decision, url: channel + '/2026' }, [page]),
    undefined,
  );
});

test('a new channel with one publication requires grounded ongoing-publication evidence', () => {
  const mechanism =
    'Subscribe to our feed for future monthly research releases.';
  const observed = {
    ...page,
    text: page.text + ' ' + mechanism,
    links: page.links.slice(0, 1),
  };
  const single = { ...decision, samples: decision.samples.slice(0, 1) };
  assert.equal(groundChannel(single, [observed]), undefined);
  assert.equal(
    groundChannel(
      {
        ...single,
        updateMechanism: 'Invented recurring feed and future releases.',
      },
      [observed],
    ),
    undefined,
  );
  assert.equal(
    groundChannel({ ...single, updateMechanism: mechanism }, [observed])
      ?.assessment?.updateMechanism,
    mechanism,
  );
  assert.equal(
    groundChannel({ ...single, kind: 'article', updateMechanism: mechanism }, [
      observed,
    ]),
    undefined,
  );
});

test('independent reads overlap and a hung branch cannot erase a qualified checkpoint', async () => {
  const record = run();
  const saved: CandidateInput[] = [];
  let reading = 0;
  let maxReading = 0;
  let modelCalls = 0;
  const events: string[] = [];
  const result = await exploreFixture({
    objective: 'Find original monitoring publications',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assessment',
    signal: new AbortController().signal,
    deadline: Date.now() + 10_000,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    llm: {
      async chat() {
        modelCalls++;
        if (modelCalls === 1)
          return {
            model: 'fixture',
            content: JSON.stringify({
              question: 'Find independent original publishers',
              searches: [channel, 'https://blocked.example/news'].map(
                (url) => ({
                  url,
                  query: 'Publications',
                  purpose: 'Confirm ongoing publication',
                }),
              ),
            }),
          };
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [decision],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      },
    },
    async read(input) {
      reading++;
      maxReading = Math.max(reading, maxReading);
      await new Promise((resolve) => setTimeout(resolve, 12));
      reading--;
      if (input.url !== channel)
        throw Object.assign(new Error('Denied'), { code: 'NETWORK_DENIED' });
      return page;
    },
    async save(candidate) {
      saved.push(candidate);
      events.push('checkpoint');
    },
    async progress() {
      events.push('progress');
    },
  });
  assert.equal(maxReading, 2);
  assert.equal(saved.length, 2);
  assert.equal(saved[0]?.assessment?.samples.length, 2);
  assert.equal(
    record.details.exploration?.visits.filter(
      (visit) => visit.outcome === 'failed',
    ).length,
    1,
  );
  assert.equal(record.details.exploration?.accepted.length, 1);
  assert.equal(result.errorCode, undefined);
  assert.ok(events.indexOf('checkpoint') < events.lastIndexOf('progress'));
});

test('a later assessment failure preserves accepted channels and a resumable frontier', async () => {
  const record = run();
  const saved: CandidateInput[] = [];
  let calls = 0;
  const result = await exploreFixture({
    objective: 'Two independent publishers',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assessment',
    signal: new AbortController().signal,
    deadline: Date.now() + 30_000,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    llm: {
      async chat() {
        calls++;
        if (calls === 1)
          return {
            model: 'fixture',
            content: JSON.stringify({
              question: 'Find publishers',
              searches: [
                { url: channel, query: 'Reports', purpose: 'Check reports' },
              ],
            }),
          };
        if (calls === 3)
          throw Object.assign(new Error('Model failed'), {
            code: 'LLM_TIMEOUT',
          });
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [decision],
            complete: false,
            gaps: ['Need a second publisher'],
            reads: [
              {
                url: 'https://search.example/?q=monitoring',
                query: 'Another publisher',
                purpose: 'Independent route',
              },
              {
                url: 'https://unobserved.example/',
                query: 'Invented publisher',
                purpose: 'Unobserved route',
              },
            ],
          }),
        };
      },
    },
    async read(input) {
      return input.url === channel
        ? page
        : {
            ...page,
            url: String(input.url),
            text: 'Public search results',
            links: [],
          };
    },
    async save(candidate) {
      saved.push(candidate);
    },
    async progress() {},
  });
  assert.equal(saved.length, 2);
  assert.equal(result.errorCode, 'LLM_TIMEOUT');
  assert.ok(record.details.exploration?.accepted.includes(channel));
  assert.ok(!saved.some((candidate) => candidate.url.includes('unobserved')));
});

test('independent assessment groups checkpoint a useful publisher before a slower group completes', async () => {
  const record = run();
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let savedBeforeSlowCompleted = false;
  let slowCompleted = false;
  const routes = [
    channel,
    'https://second.example/news',
    'https://third.example/news',
    'https://fourth.example/news',
  ];
  await exploreFixture({
    objective: 'Find official independent publications',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assessment',
    signal: new AbortController().signal,
    deadline: Date.now() + 10_000,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    llm: {
      async chat(request) {
        if (request.messages[0]?.content === 'plan')
          return {
            model: 'fixture',
            content: JSON.stringify({
              question: 'Read four independent directions',
              searches: routes.map((url) => ({
                url,
                query: 'Publications',
                purpose: 'Verify updates',
              })),
            }),
          };
        const evidence = JSON.parse(request.messages[1]!.content)
          .evidence as Array<{ url: string }>;
        if (evidence.some((item) => item.url === channel))
          return {
            model: 'fixture',
            content: JSON.stringify({
              decisions: [decision],
              reads: [],
              gaps: [],
              complete: true,
            }),
          };
        await blocked;
        slowCompleted = true;
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      },
    },
    async read(input) {
      return { ...page, url: String(input.url) };
    },
    async save() {
      savedBeforeSlowCompleted ||= !slowCompleted;
      release();
    },
    async progress() {},
  });
  assert.equal(savedBeforeSlowCompleted, true);
  assert.equal(slowCompleted, true);
});

test('resuming an exploration uses its unfinished frontier and respects recorded retry times', async () => {
  const record = run();
  const later = new Date(Date.now() + 60_000).toISOString();
  let plannerCalls = 0;
  const readUrls: string[] = [];
  await exploreFixture({
    objective: 'Continue official publications',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assessment',
    previous: {
      version: 1,
      visits: [
        {
          url: 'https://blocked.example/news',
          purpose: 'Expired older failure',
          outcome: 'failed',
          errorCode: 'HTTP_TIMEOUT',
          retryAt: new Date(Date.now() - 60_000).toISOString(),
        },
        {
          url: 'https://blocked.example/news',
          purpose: 'Old limit',
          outcome: 'failed',
          errorCode: 'HTTP_STATUS_429',
          retryAt: later,
        },
      ],
      frontier: [
        {
          url: 'https://blocked.example/news',
          query: 'Wait',
          purpose: 'Old rate limit',
        },
        { url: channel, query: 'Continue', purpose: 'Unfinished publisher' },
      ],
      accepted: [],
      rejected: [],
      gaps: ['Need a channel'],
      assessments: 0,
      modelCalls: 1,
    },
    resume: true,
    signal: new AbortController().signal,
    deadline: Date.now() + 10_000,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    llm: {
      async chat(request) {
        if (request.messages[0]?.content === 'plan') plannerCalls++;
        return {
          model: 'fixture',
          content: JSON.stringify({
            decisions: [decision],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      },
    },
    async read(input) {
      readUrls.push(String(input.url));
      return page;
    },
    async save() {},
    async progress() {},
  });
  assert.equal(plannerCalls, 0);
  assert.deepEqual(readUrls, [channel]);
  assert.ok(
    record.details.steps.some(
      (step) => step.tool === 'research_route_deferred',
    ),
  );
  assert.deepEqual(record.details.exploration?.accepted, [channel]);
});

test('language entries merge only with matching channel paths and overlapping publication evidence', () => {
  const original = groundChannel(decision, [page])!;
  const publications = [
    'An independent reproducible training result',
    'A practical serving systems implementation',
  ];
  const samples = publications.map((title, index) => ({
    title,
    url: channel + '/' + index,
  }));
  const en = {
    ...original,
    url: 'https://publisher.example/en/research',
    assessment: { ...original.assessment!, samples },
  };
  const zh = { ...en, url: 'https://publisher.example/zh/research' };
  assert.equal(equivalentLanguageChannel(en, zh), true);
  assert.equal(
    equivalentLanguageChannel(en, {
      ...zh,
      url: 'https://publisher.example/zh/news',
    }),
    false,
  );
  assert.equal(
    equivalentLanguageChannel(en, {
      ...zh,
      assessment: { ...zh.assessment, samples: samples.slice(0, 1) },
    }),
    false,
  );
  assert.equal(
    equivalentLanguageChannel(en, {
      ...zh,
      url: 'https://other.example/zh/research',
    }),
    false,
  );
});

test('language aliases keep both entries but count one channel in the saved result and summary', async () => {
  const record = run();
  const urls = [
    'https://publisher.example/en/research',
    'https://publisher.example/zh/research',
  ];
  let calls = 0;
  const observed = urls.map((url) => ({
    ...page,
    url,
    links: [1, 2].map((id) => ({
      href: url + '/' + id,
      text: 'Original systems research publication ' + id,
    })),
  }));
  const decisions = observed.map((p) => ({
    ...decision,
    url: p.url,
    samples: p.links.map(({ href, text }) => ({ url: href, title: text })),
    quotes: [{ pageUrl: p.url, text: 'Official Observatory publications.' }],
  }));
  const result = await exploreFixture({
    objective: 'Find recurring research channels',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    signal: AbortSignal.timeout(2000),
    deadline: Date.now() + 10_000,
    model: { endpoint: 'https://model.example', model: 'fixture' },
    llm: {
      async chat() {
        return {
          model: 'fixture',
          content: JSON.stringify(
            calls++ === 0
              ? {
                  question: 'Find research',
                  searches: urls.map((url) => ({
                    url,
                    query: 'Research',
                    purpose: 'Check recurring channel',
                  })),
                }
              : { decisions, reads: [], gaps: [], complete: true },
          ),
        };
      },
    },
    read: async (args) => observed.find((p) => p.url === args.url),
    save: async (candidate) => {
      record.details.findings = (record.details.findings ?? []).filter(
        (finding) => finding.url !== candidate.url,
      );
      record.details.findings.push({
        ...candidate,
        id: 'candidate-' + record.details.findings!.length,
        taskId: 'task',
        sourceId: null,
        sourceRunId: null,
        errorCode: null,
        updatedAt: new Date().toISOString(),
      });
    },
    progress: async () => {},
  });
  assert.equal(record.details.findings?.length, 2);
  assert.equal(record.details.exploration?.accepted.length, 1);
  assert.match(result.summary, /已核实 1 个/);
  assert.equal(record.details.findings?.[1]?.assessment?.equivalentTo, urls[0]);
});

test('an unfinished proof retains the observed channel as a lead without qualifying invented samples', async () => {
  const record = run();
  const saved: CandidateInput[] = [];
  let plans = 0;
  const result = await exploreFixture({
    objective: 'Find a broad set of independent information channels',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async () => ({
        model: 'fixture',
        content: JSON.stringify(
          plans++ === 0
            ? {
                question: 'Find independent channels',
                searches: [
                  {
                    url: channel,
                    query: 'channels',
                    purpose: 'Observe publisher',
                  },
                ],
              }
            : {
                decisions: [
                  {
                    ...decision,
                    samples: [
                      { url: channel + '/invented', title: 'Invented title' },
                    ],
                  },
                ],
                reads: [],
                gaps: ['Samples need verification'],
                complete: false,
              },
        ),
      }),
    },
    read: async () => page,
    save: async (candidate) => {
      saved.push(candidate);
    },
    progress: async () => {},
  });
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.status, 'pending');
  assert.equal(saved[0]!.assessment!.verdict, 'unresolved');
  assert.deepEqual(saved[0]!.assessment!.samples, []);
  assert.match(saved[0]!.reason, /尚未核实/);
  assert.equal(record.details.exploration!.accepted.length, 0);
  assert.ok(
    record.details.steps.some((s) => s.tool === 'research_evidence_rejected'),
  );
  assert.ok(result.errorCode);
});

test('all grounded channels survive before the first slow body review starts', async () => {
  const record = run();
  const urls = [channel, 'https://independent.example/reports'];
  const observed = urls.map((url) => ({
    ...page,
    url,
    links: page.links.map((l, i) => ({ ...l, href: url + '/' + (2025 + i) })),
  }));
  let plans = 0,
    reviews = 0;
  await exploreChannels({
    objective: 'Monitor independent reporting and research',
    guidance: '',
    seeds: [],
    inventory: [],
    memory: {},
    run: record,
    planPrompt: 'plan',
    assessmentPrompt: 'assess',
    reviewPrompt: 'review',
    progressPrompt: 'progress',
    model: { endpoint: 'https://model.example', model: 'fixture' },
    signal: new AbortController().signal,
    deadline: Date.now() + 10000,
    llm: {
      chat: async (request) => {
        const stage = request.messages[0]!.content;
        if (stage === 'review') {
          assert.equal(record.details.findings!.length, 2);
          if (!reviews++)
            assert.ok(
              record.details.findings!.every(
                (f) => f.assessment?.verdict === 'unresolved',
              ),
            );
          return channelReviewFixture(request);
        }
        if (stage === 'progress') return discoveryProgressFixture(request);
        return {
          model: 'fixture',
          content: JSON.stringify(
            plans++ === 0
              ? {
                  question: 'Find complementary publishers',
                  searches: urls.map((url) => ({
                    url,
                    query: 'channel',
                    purpose: 'Check native publications',
                  })),
                }
              : {
                  decisions: observed.map((p) => ({
                    ...decision,
                    url: p.url,
                    quotes: [
                      {
                        pageUrl: p.url,
                        text: 'Official Observatory publications.',
                      },
                    ],
                    samples: p.links.map((l) => ({
                      url: l.href,
                      title: l.text,
                    })),
                  })),
                  reads: [],
                  gaps: [],
                  complete: true,
                },
          ),
        };
      },
    },
    read: async (args) =>
      observed.find((p) => p.url === args.url) ?? {
        ...page,
        url: String(args.url),
        text: 'Native publication methodology and independent measurements.',
      },
    save: async (candidate) => {
      record.details.findings = (record.details.findings ?? []).filter(
        (f) => f.url !== candidate.url,
      );
      record.details.findings.push({
        ...candidate,
        id: candidate.url,
        taskId: 'task',
        sourceId: null,
        sourceRunId: null,
        errorCode: null,
        updatedAt: new Date().toISOString(),
      });
    },
    progress: async () => {},
  });
  assert.equal(reviews, 2);
  assert.equal(record.details.exploration!.accepted.length, 2);
});

test('coverage review keeps broad exploration running after the first qualified channel', async () => {
  const record = run();
  const alternative = 'https://analysis.example/letters';
  const makePage = (url: string) => ({
    ...page,
    url,
    links: page.links.map((l, i) => ({ ...l, href: url + '/' + (2025 + i) })),
  });
  let plans = 0,
    checks = 0;
  const visited: string[] = [];
  await exploreFixture(
    {
      objective: 'Find independent reporting and analyst commentary',
      guidance: '',
      seeds: [],
      inventory: [],
      memory: {},
      run: record,
      planPrompt: 'plan',
      assessmentPrompt: 'assess',
      model: { endpoint: 'https://model.example', model: 'fixture' },
      signal: new AbortController().signal,
      deadline: Date.now() + 10000,
      llm: {
        chat: async (request) => {
          const d = JSON.parse(request.messages[1]!.content);
          return {
            model: 'fixture',
            content: JSON.stringify(
              plans++ === 0
                ? {
                    question: 'Find reporting and commentary',
                    searches: [
                      {
                        url: channel,
                        query: 'reporting',
                        purpose: 'Check reporting',
                      },
                    ],
                  }
                : {
                    decisions: d.evidence.map((p: typeof page) => ({
                      ...decision,
                      url: p.url,
                      quotes: [
                        {
                          pageUrl: p.url,
                          text: 'Official Observatory publications.',
                        },
                      ],
                      samples: p.links.map((l) => ({
                        url: l.href,
                        title: l.text,
                      })),
                    })),
                    reads: [],
                    gaps: [],
                    complete: true,
                  },
            ),
          };
        },
      },
      read: async (args) => {
        visited.push(String(args.url));
        return makePage(String(args.url));
      },
      save: async (candidate) => {
        record.details.findings = (record.details.findings ?? []).filter(
          (f) => f.url !== candidate.url,
        );
        record.details.findings.push({
          ...candidate,
          id: candidate.url,
          taskId: 'task',
          sourceId: null,
          sourceRunId: null,
          errorCode: null,
          updatedAt: new Date().toISOString(),
        });
      },
      progress: async () => {},
    },
    (request) => {
      const data = JSON.parse(request.messages[1]!.content);
      checks++;
      return {
        model: 'fixture',
        content: JSON.stringify({
          complete: data.qualified.length === 2,
          reason: 'The two requested functions are judged together',
          gaps:
            data.qualified.length === 2
              ? []
              : ['Commentary remains unexplored'],
          nextRoutes:
            data.qualified.length === 2
              ? []
              : [
                  {
                    url: alternative,
                    query: 'commentary',
                    purpose: 'Check independent analysis',
                  },
                ],
        }),
      };
    },
  );
  assert.equal(checks, 2);
  assert.ok(visited.includes(alternative));
  assert.equal(record.details.exploration!.accepted.length, 2);
});
