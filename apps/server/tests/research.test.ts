import {fixturePolicy} from './helpers.ts';
import {createPolicies} from '../src/policies/service.ts';
import {fixtureExecute} from '@omniweaver/runtime/testing';
import { test } from 'node:test';
import {
  channelReviewFixture,
  discoveryProgressFixture,
} from './research-fixtures.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
import { setup } from './helpers.ts';
import { createResearchStore } from '../src/persistence/research-store.ts';
import { createTableService } from '../src/tables/service.ts';
import { authorSources, discoverSources } from '../applications/research/host/agent.ts';
import { createResearchService } from '../applications/research/host/lifecycle.ts';
import { candidateInput, researchUrl,researchTaskInput } from '../src/research/contracts.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { createSourceService } from '../src/source/service.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type OmniToolRegistry,
  type PlatformServices,
} from '../src/ai/tools/index.ts';
import type {
  LlmClient,
  LlmChatRequest,
  LlmChatResponse,
} from '../src/ai/llm/client.ts';
import type { ResearchTask } from '../src/research/contracts.ts';

const taskDefinition = (task: ResearchTask) => ({
  name: task.name,
  objective: task.objective,
  guidance: task.guidance,
  mode: task.mode,
  modelProfileId: task.modelProfileId,
  seedUrls: task.seedUrls,
  sourceIds: task.sourceIds,
  contextTables: task.contextTables,
  enabled: task.enabled,
  intervalSeconds: task.intervalSeconds,
  budget: task.budget,
});

const definition = (body = true) => ({
  name: 'Example · Essays',
  url: 'https://example.com/essays',
  type: 'web',
  enabled: true,
  intervalSeconds: 86400,
  code: `export default async function () { return [1,2,3].map(i=>({externalId:String(i),title:'Essay '+i,url:'https://example.com/essays/'+i${body ? ",content:'Original full article body '+i" : ''}})); }`,
});
const entry = (body = true) => ({
  url: 'https://example.com/essays',
  name: 'Example · Essays',
  discoveredFrom: 'Independent search and a publisher link',
  reason: 'Observed ongoing opportunity theses',
  evidence: [
    {
      url: 'https://example.com/essays',
      observation: 'Three unfiltered essays inspected',
    },
  ],
  status: 'ready',
  contentKind: 'article',
  definition: definition(body),
});
const done = {
  model: 'fixture',
  content: JSON.stringify({
    summary: 'Checked candidate',
    nextActions: ['Find a complementary independent source'],
  }),
  usage: { inputTokens: 10, outputTokens: 10 },
};

test('first discovery keeps a wider default after an empty attempt and narrows only after evidenced coverage', async () => {
  const observed: Array<{ pass: string; remainingSearches: number }> = [];
  let admit = false;
  const app = await harness(
    async () => ({
      ...done,
      content: JSON.stringify({
        decisions: admit
          ? [
              {
                url: 'https://publisher.example/news',
                name: 'Original reports',
                kind: 'channel',
                verdict: 'accept',
                reason: 'Observed recurring publications',
                quotes: [
                  {
                    pageUrl: 'https://publisher.example/news',
                    text: 'Ongoing original publications',
                  },
                ],
                samples: [1, 2].map((i) => ({
                  url: 'https://publisher.example/news/' + i,
                  title: 'Report ' + i,
                })),
              },
            ]
          : [],
        reads: [],
        gaps: [],
        complete: admit,
      }),
    }),
    async (request) => {
      const data = JSON.parse(request.messages[1]!.content);
      observed.push({
        pass: data.pass,
        remainingSearches: data.remainingSearches,
      });
      return {
        ...done,
        content: JSON.stringify({
          question: 'Inspect original channels',
          searches: [
            {
              url: 'https://publisher.example/news',
              query: 'Original publications',
              purpose: 'Inspect original channel',
            },
          ],
        }),
      };
    },
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<main>Ongoing original publications<a href="/news/1">Report 1</a><a href="/news/2">Report 2</a></main>',
      ),
    }),
    undefined,
    discoverSources,
  );
  try {
    await app.service.update(app.task.id, { mode: 'find' }, (await app.store.get(app.task.id))!.revision);
    for (let i = 0; i < 2; i++)
      await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(observed, [
      { pass: 'initial', remainingSearches: 12 },
      { pass: 'initial', remainingSearches: 12 },
    ]);
    // An association by itself cannot establish complete task coverage.
    const source = await app.sources.create(definition());
    const saved = (await app.service.get(app.task.id)).task;
    await app.service.save(
      { ...taskDefinition(saved), sourceIds: [source.id] },
      saved.id, (await app.store.get(saved.id))!.revision,
    );
    await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(observed.at(-1), {
      pass: 'initial',
      remainingSearches: 12,
    });
    admit = true;
    const completed = await app.settle(
      (await app.service.start(app.task.id)).id,
    );
    assert.equal(completed.details.exploration?.coverage?.complete, true);
    await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(observed.at(-1), {
      pass: 'incremental',
      remainingSearches: 6,
    });
    await app.service.save(
      {
        ...taskDefinition((await app.service.get(saved.id)).task),
        budget: { timeoutSeconds: 600, newSources: 0, searches: 3 },
      },
      saved.id, (await app.store.get(saved.id))!.revision,
    );
    await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(observed.at(-1), {
      pass: 'incremental',
      remainingSearches: 3,
    });
  } finally {
    await app.service.close();
    await app.db.close();
  }
});
const toolResponse = (name: string, args: unknown): LlmChatResponse => ({
  ...done,
  content: '',
  toolCalls: [
    {
      id: randomUUID(),
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
async function harness(
  chat: (request: LlmChatRequest) => Promise<LlmChatResponse>,
  planning?: (request: LlmChatRequest) => Promise<LlmChatResponse>,
  publicRequest: Parameters<
    typeof createResearchService
  >[0]['publicRequest'] = async () => {
    throw new CollectionError('HTTP_UNAVAILABLE');
  },
  reviewing?: (request: LlmChatRequest) => Promise<LlmChatResponse>,
  discovery = authorSources,
  collectorReview?: (request: LlmChatRequest) => Promise<LlmChatResponse>,
  progressReview?: (request: LlmChatRequest) => Promise<LlmChatResponse>,
) {
  const app = await setup();
  const store = createResearchStore(app.db);
  const tables = createTableService(app.db);
  const llm: LlmClient = {
    chat: (request) =>
      request.messages[0]?.content.includes('# Review discovery progress')
        ? (progressReview?.(request) ??
          Promise.resolve(discoveryProgressFixture(request)))
        : request.messages[0]?.content.includes(
              '# Verify a channel against its actual publications',
            )
          ? Promise.resolve(channelReviewFixture(request))
          : request.messages[0]?.content.includes(
                '# Check collector coverage and failure semantics',
              )
            ? (collectorReview?.(request) ??
              Promise.resolve({
                ...done,
                content: JSON.stringify({
                  verdict: 'pass',
                  reason: 'Fixture code review',
                }),
                usage: { inputTokens: 0, outputTokens: 0 },
              }))
            : request.messages[0]?.content.includes(
                  '# Check collected content against its original',
                )
              ? (reviewing?.(request) ??
                Promise.resolve({
                  ...done,
                  content: JSON.stringify({
                    verdict: 'pass',
                    reason: 'Fixture comparison',
                  }),
                  usage: { inputTokens: 0, outputTokens: 0 },
                }))
              : request.messages[0]?.content.includes(
                    '# Plan a source discovery pass',
                  )
                ? (planning?.(request) ??
                  Promise.resolve({
                    ...done,
                    content: JSON.stringify({
                      question: 'Find ongoing original channels',
                      searches: [
                        {
                          query: 'original channels',
                          url: 'https://example.com/search?q=channels',
                          purpose: 'Find independent publishers',
                        },
                      ],
                    }),
                  }))
                : chat(request),
  };
  const settings = createLlmSettings(
    app.settingsStore,
    llm,
    undefined,
    undefined,
    (id) => store.modelProfileInUse(id),
  );
  await settings.update({
    enabled: true,
    endpoint: 'https://model.example/v1',
    model: 'fixture',
  });
  const sources = createSourceService({
    engine: app.engine,
    locks: createLockManager(),
  });
  let tools: OmniToolRegistry;
  const cleanups: string[] = [];
  const policies = createPolicies(app.settingsStore,fixtureExecute,fixturePolicy);
  const service = createResearchService({
    policies,
    // These regressions isolate the collector-authoring loop and host commits.
    discover: discovery,
    store,
    sources,
    tables,
    llm,
    settings,
    publicRequest,
    tools: () => tools,
    cleanup: async (id) => {
      cleanups.push(id);
    },
  });
  tools = createPlatformTools({
    policies,
    engine: app.engine,
    research: service,
    sources,
    tables,
    browser: {
      available: true,
      closeClient: async () => {},
      open: async () => ({
        sessionId: randomUUID(),
        url: 'https://example.com/search?q=channels',
        title: 'Search',
        expiresAt: new Date().toISOString(),
      }),
      command: async (_sessionId: string, _clientId: string, action: string) =>
        action === 'network'
          ? [
              {
                url: 'https://example.com/api/essays',
                method: 'GET',
                status: 200,
              },
            ]
          : {
              url: 'https://example.com/essays',
              title: 'Example · Essays',
              text: 'Original publisher channel',
              links: [{ text: 'Essays', href: 'https://example.com/essays' }],
            },
      close: async () => ({ closed: true as const }),
    },
  } as unknown as PlatformServices);
  const task = await service.save({
    name: 'Continuing startup opportunities',
    objective: 'Find startup theses and unsolved problems',
  });
  async function settle(id: string) {
    for (let n = 0; n < 3000; n++) {
      const run = await service.getRun(id);
      if (run.status !== 'running') return run;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('fixture did not finish');
  }
  return {
    ...app,
    store,
    sources,
    service,
    task,
    tools,
    tables,
    cleanups,
    settings,
    settle,
  };
}

test('a saved research model selection protects its connection from deletion', async () => {
  const app = await harness(async () => done);
  try {
    const created = await app.settings.manage({
      action: 'save',
      name: 'Pinned research fixture',
      endpoint: 'https://model.example/v1',
      model: 'fixture',
    });
    const profileId = created.savedProfileId!;
    await app.service.save(
      { ...taskDefinition(app.task), modelProfileId: profileId },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    await assert.rejects(
      app.settings.manage({ action: 'delete', id: profileId }),
      { code: 'LLM_PROFILE_IN_USE' },
    );
    await app.service.update(app.task.id, { modelProfileId: null }, (await app.store.get(app.task.id))!.revision);
    await app.settings.manage({ action: 'delete', id: profileId });
    assert.equal(
      (await app.settings.get()).profiles.some(
        (profile) => profile.id === profileId,
      ),
      false,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

for (const first of ['binding', 'deletion'] as const)
  test(`research model reference commits serialize when ${first} starts first`, async () => {
    const app = await harness(async () => done);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let binding: Promise<unknown> | undefined;
    let deletion: Promise<unknown> | undefined;
    try {
      const created = await app.settings.manage({
        action: 'save',
        name: 'Concurrent pin fixture',
        endpoint: 'https://model.example/v1',
        model: 'fixture',
      });
      const profileId = created.savedProfileId!;
      if (first === 'binding') {
        const save = app.store.save;
        app.store.save = async (...args) => {
          entered.resolve();
          await release.promise;
          return save(...args);
        };
        binding = app.service.save(
          { ...taskDefinition(app.task), modelProfileId: profileId },
          app.task.id, app.task.revision,
        );
        await entered.promise;
        let finished = false;
        deletion = app.settings
          .manage({ action: 'delete', id: profileId })
          .then(
            (value) => {
              finished = true;
              return { value };
            },
            (error) => {
              finished = true;
              return { error };
            },
          );
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(finished, false);
        release.resolve();
        await binding;
        const result = (await deletion) as { error?: { code?: string } };
        assert.equal(result.error?.code, 'LLM_PROFILE_IN_USE');
        assert.equal(
          (await app.store.get(app.task.id))?.modelProfileId,
          profileId,
        );
      } else {
        const referenced = app.store.modelProfileInUse;
        app.store.modelProfileInUse = async (id) => {
          entered.resolve();
          await release.promise;
          return referenced(id);
        };
        deletion = app.settings.manage({ action: 'delete', id: profileId });
        await entered.promise;
        binding = app.service
          .save(
            { ...taskDefinition(app.task), modelProfileId: profileId },
            app.task.id, app.task.revision,
          )
          .then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
        release.resolve();
        await deletion;
        const result = (await binding) as { error?: { code?: string } };
        assert.equal(result.error?.code, 'LLM_PROFILE_NOT_FOUND');
        assert.equal((await app.store.get(app.task.id))?.modelProfileId, null);
      }
    } finally {
      release.resolve();
      await binding;
      await deletion;
      await app.service.close();
      await app.db.close();
    }
  });

test('a research definition write prevents a pass from reading its previous version', async () => {
  const app = await harness(async () => done);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const save = app.store.save;
  app.store.save = async (...args) => {
    entered.resolve();
    await release.promise;
    return save(...args);
  };
  let writing: Promise<unknown> | undefined;
  try {
    writing = app.service.save(
      { ...taskDefinition(app.task), objective: 'Updated fixture objective' },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    await entered.promise;
    await assert.rejects(app.service.start(app.task.id), {
      code: 'RESEARCH_BUSY',
    });
    release.resolve();
    await writing;
    assert.equal(
      (await app.store.get(app.task.id))?.objective,
      'Updated fixture objective',
    );
  } finally {
    release.resolve();
    await writing;
    await app.service.close();
    await app.db.close();
  }
});

test('shutdown during research execution preparation retains the interruption cause', async () => {
  let calls = 0;
  const app = await harness(async () => {
    calls++;
    return done;
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const get = app.settings.getPrivate;
  let reads = 0;
  app.settings.getPrivate = async (...args) => {
    if (++reads === 2) {
      entered.resolve();
      await release.promise;
      throw new CollectionError('RESEARCH_LLM_DISABLED');
    }
    return get(...args);
  };
  let closing: Promise<void> | undefined;
  try {
    const run = await app.service.start(app.task.id);
    await entered.promise;
    closing = app.service.close();
    release.resolve();
    await closing;
    const saved = await app.service.getRun(run.id);
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.errorCode, 'RESEARCH_INTERRUPTED');
    assert.equal(calls, 0);
  } finally {
    release.resolve();
    await closing;
    await app.service.close();
    await app.db.close();
  }
});

test('discovery shutdown drains its scheduler lookup and prevents overlapping scans', async () => {
  const app = await harness(async () => done);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  app.store.nextDue = async () => {
    calls++;
    entered.resolve();
    await release.promise;
    return undefined;
  };
  let tick: Promise<void> | undefined,
    second: Promise<void> | undefined,
    closing: Promise<void> | undefined;
  try {
    tick = app.service.tick();
    await entered.promise;
    second = app.service.tick();
    let closed = false;
    closing = app.service.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      closed,
      false,
      'a scheduler lookup remains owned until it settles',
    );
    assert.equal(calls, 1, 'a pending lookup cannot admit a second scan');
    release.resolve();
    await tick;
    await second;
    await closing;
    await app.service.tick();
    assert.equal(calls, 1);
  } finally {
    release.resolve();
    await tick;
    await second;
    await closing;
    await app.service.close();
    await app.db.close();
  }
});

test('discovery shutdown drains model admission and prevents a late run from starting', async () => {
  const app = await harness(async () => done);
  const original = app.settings.getPrivate;
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending: Promise<unknown> | undefined, closing: Promise<void> | undefined;
  try {
    app.settings.getPrivate = async (...args) => {
      entered();
      await gate;
      return original(...args);
    };
    pending = app.service.start(app.task.id);
    void pending.catch(() => {});
    await ready;
    await assert.rejects(app.service.start(app.task.id), {
      code: 'RESEARCH_BUSY',
    });
    await assert.rejects(app.service.delete(app.task.id,app.task.revision), {
      code: 'RESEARCH_BUSY',
    });
    let closed = false;
    closing = app.service.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      closed,
      false,
      'close must wait for preparation before the database can be closed',
    );
    release();
    await assert.rejects(pending, { code: 'RESEARCH_BUSY' });
    await closing;
    assert.equal((await app.store.runs(app.task.id)).length, 0);
    await assert.rejects(app.service.start(app.task.id), {
      code: 'RESEARCH_BUSY',
    });
  } finally {
    release();
    await Promise.allSettled([pending, closing]);
    app.settings.getPrivate = original;
    await app.service.close();
    await app.db.close();
  }
});

test('shutdown during discovery persistence retains interrupted evidence without executing the pass', async () => {
  let modelCalls = 0;
  const app = await harness(async () => {
    modelCalls++;
    return done;
  });
  const originalStart = app.store.start;
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending: Promise<unknown> | undefined, closing: Promise<void> | undefined;
  try {
    app.store.start = async (...args) => {
      const run = await originalStart(...args);
      entered();
      await gate;
      return run;
    };
    pending = app.service.start(app.task.id);
    void pending.catch(() => {});
    await ready;
    closing = app.service.close();
    release();
    await Promise.all([pending, closing]);
    const runs = await app.store.runs(app.task.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'interrupted');
    assert.equal(runs[0].errorCode, 'RESEARCH_INTERRUPTED');
    assert.equal(modelCalls, 0);
    assert.deepEqual(app.cleanups, []);
  } finally {
    release();
    await Promise.allSettled([pending, closing]);
    app.store.start = originalStart;
    await app.service.close();
    await app.db.close();
  }
});

test('a malformed model plan is corrected before any external research executes', async () => {
  let attempts = 0;
  const app = await harness(
    async () => done,
    async (request) => {
      if (attempts++ === 0)
        return { ...done, content: '', finishReason: 'length' as const };
      assert.match(request.messages.at(-1)!.content, /could not be parsed/);
      return {
        ...done,
        content: JSON.stringify({
          question: 'Find original sources',
          searches: [
            {
              query: 'original channels',
              url: 'https://example.com/search?q=channels',
              purpose: 'Locate channels',
            },
          ],
        }),
      };
    },
  );
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(attempts, 2);
    assert.equal(run.details.pages?.length, 1);
    assert.equal(
      run.details.pages?.[0]?.requests?.[0]?.url,
      'https://example.com/api/essays',
    );
    assert.deepEqual(
      run.details.steps.slice(0, 2).map((step) => step.tool),
      ['model_empty_response', 'research_open_page'],
    );
    assert.equal(run.details.steps[0]?.target, 'length');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a discovery task pins its selected model for planning, authoring and checks without changing the default', async () => {
  const observed: string[] = [];
  let calls = 0;
  const app = await harness(
    async (request) => {
      observed.push(request.model);
      if (calls++ === 0) {
        await app.settings.update({ model: 'new-default' });
        return toolResponse('research_candidates_save', { input: entry() });
      }
      return done;
    },
    async (request) => {
      observed.push(request.model);
      return {
        ...done,
        content: JSON.stringify({
          question: 'Native releases',
          searches: [
            {
              query: 'Original reports',
              url: 'https://example.com/essays',
              purpose: 'Inspect native releases',
            },
          ],
        }),
      };
    },
    undefined,
    async (request) => {
      observed.push(request.model);
      return {
        ...done,
        content: JSON.stringify({
          verdict: 'pass',
          reason: 'Native content verified',
        }),
      };
    },
    authorSources,
    async (request) => {
      observed.push(request.model);
      return {
        ...done,
        content: JSON.stringify({
          verdict: 'pass',
          reason: 'Coverage verified',
        }),
      };
    },
  );
  try {
    const saved = await app.settings.manage({
      action: 'save',
      name: 'Research quality',
      endpoint: 'https://model.example/v1',
      model: 'quality-model',
    });
    const selected = saved.savedProfileId!;
    assert.equal((await app.settings.get()).model, 'fixture');
    await app.service.update(app.task.id, { modelProfileId: selected }, (await app.store.get(app.task.id))!.revision);
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded', JSON.stringify(run.details.steps));
    assert.equal(run.details.model, 'quality-model');
    assert.ok(observed.length >= 4);
    assert.ok(
      observed.every((model) => model === 'quality-model'),
      JSON.stringify(observed),
    );
    assert.equal((await app.settings.get()).model, 'new-default');
    await assert.rejects(
      app.service.update(app.task.id, { modelProfileId: randomUUID() }, (await app.store.get(app.task.id))!.revision),
      { code: 'LLM_PROFILE_NOT_FOUND' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('approved guidance and prior experience reach the model with obsolete usage limits ignored', async () => {
  const requests: LlmChatRequest[] = [];
  const app = await harness(async (request) => {
    requests.push(request);
    return done;
  });
  try {
    const previousSummary =
      'A narrow official channel provided useful original evidence; inspect channel scope before selecting.';
    await app.store.memory(app.task.id, previousSummary, [
      'Inspect a complementary publisher',
    ]);
    const feedback =
      'When selecting sources, prioritize direct descriptions of unmet customer needs. Keep selected feeds unfiltered.';
    const saved = (await app.tools.invoke('research_tasks_save', {
      taskId: app.task.id,revision:app.task.revision,
      input: {
        ...taskDefinition(app.task),
        guidance: feedback,
        seedUrls: ['https://example.com/research'],
        budget: { ...app.task.budget, tokens: 4000 },
      },
    })) as ResearchTask;
    assert.equal(saved.guidance, feedback);
    assert.equal(
      (await createResearchStore(app.db).get(app.task.id))!.guidance,
      feedback,
    );
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.deepEqual(saved.budget, { timeoutSeconds: 600, newSources: 2 });
    const context = JSON.parse(
      requests[0]!.messages.find((m) => m.role === 'user')!.content,
    );
    assert.equal(context.task.guidance, feedback);
    assert.equal(context.previous.summary, previousSummary);
    const read = (await app.tools.invoke('research_tasks_get', {
      taskId: app.task.id,
    })) as { task: ResearchTask };
    assert.equal(read.task.guidance, feedback);
    assert.deepEqual(read.task.seedUrls, ['https://example.com/research']);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('feedback can be saved during a run and is read on its next pass; budget changes remain busy', async () => {
  let resume!: () => void;
  let began!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    began = resolve;
  });
  const requests: LlmChatRequest[] = [];
  const app = await harness(async (request) => {
    requests.push(request);
    if (requests.length === 1) {
      began();
      await gate;
    }
    return done;
  });
  try {
    const first = await app.service.start(app.task.id);
    await ready;
    const input = {
      ...taskDefinition(app.task),
      guidance: 'Select channels with original problem evidence.',
    };
    await app.tools.invoke('research_tasks_save', {
      taskId: app.task.id,revision:app.task.revision,
      patch: { guidance: input.guidance },
    });
    await assert.rejects(
      app.service.save(
        { ...input, budget: { ...input.budget, newSources: 0 } },
        app.task.id, (await app.store.get(app.task.id))!.revision,
      ),
      { code: 'RESEARCH_BUSY' },
    );
    assert.equal(
      JSON.parse(requests[0]!.messages[1]!.content).task.guidance,
      '',
    );
    resume();
    assert.equal((await app.settle(first.id)).details.guidance, '');
    assert.equal(
      (await app.service.get(app.task.id)).task.guidance,
      input.guidance,
    );
    const queued = await app.service.saveCandidate(app.task.id, entry());
    const second = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(second.details.guidance, input.guidance);
    assert.equal(
      JSON.parse(requests[1]!.messages[1]!.content).task.guidance,
      input.guidance,
    );
    assert.equal(
      second.sourceIds.length,
      1,
      'A newly approved draft already matches the current brief',
    );
    assert.equal(
      (await app.service.get(app.task.id)).candidates.find(
        (c) => c.id === queued.id,
      )?.status,
      'integrated',
    );
  } finally {
    resume();
    await app.service.close();
    await app.db.close();
  }
});

test('the research workbench reads authenticated history and candidate evidence and patches only selected fields', async () => {
  const requests: LlmChatRequest[] = [];
  const app = await harness(async (request) => {
    requests.push(request);
    if (request.messages[0]?.content.includes('Discuss and draft')) {
      const first =
        request.messages.at(-1)?.content ===
        'Find useful business information.';
      return {
        ...done,
        content: JSON.stringify({
          reply: first
            ? 'Which decisions should it support?'
            : 'Check these priorities.',
          draft: first
            ? null
            : {
                name: 'Customer needs',
                objective: 'Track first-hand purchasing problems.',
                guidance: 'Prioritize ongoing lists of buyer requests.',
              },
        }),
      };
    }
    return done;
  });
  const token = 'test-only-token-not-for-real-deployment';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    dependencies: { research: app.service } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/research`;
  const request = (path: string, method = 'GET', value?: unknown) =>
    fetch(root + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
  try {
    const path = `/tasks/${app.task.id}`;
    assert.equal((await fetch(root + '/tasks')).status, 401);
    assert.equal((await request(path + '?runOffset=-1')).status, 400);
    await app.service.saveCandidate(app.task.id, entry());
    for (let i = 0; i < 11; i++) {
      const saved = await app.store.start(app.task.id, 'manual');
      await app.store.progress({
        ...saved,
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
      });
    }
    const old = await (await request(path + '?runOffset=10')).json();
    assert.equal(old.runs.length, 1);
    assert.equal(old.moreRuns, false);
    assert.equal('definition' in old.candidates[0], false);
    assert.equal(old.candidates[0].evidence.length, 1);
    await createTableService(app.db).save({
      id: 'discovery_context',
      title: 'Source feedback',
      schema: { type: 'object', properties: { title: { type: 'string' } } },
    });
    await app.service.update(app.task.id, {
      contextTables: ['discovery_context'],
    }, (await app.store.get(app.task.id))!.revision);
    const listed = await (await request('/tasks')).json();
    assert.equal(listed.items[0].lastRun.status, 'succeeded');
    assert.deepEqual(listed.items[0].contextTables, ['discovery_context']);
    const guidance =
      'Look for a continuing list of first-hand demand evidence.';
    const reviewed=listed.items[0].revision;
    assert.equal((await request(path,'PATCH',{guidance})).status,400);
    const saved=await request(path,'PATCH',{revision:reviewed,guidance});
    assert.equal(saved.status,200);
    assert.equal((await request(path,'PATCH',{revision:reviewed,enabled:false})).status,409);
    assert.equal((await request(path,'DELETE',{revision:reviewed})).status,409);
    const paused = await (
      await request(path, 'PATCH', { revision:reviewed+1,enabled: false })
    ).json();
    assert.equal(paused.guidance, guidance);
    assert.equal(paused.objective, app.task.objective);
    assert.equal(
      (await request(path, 'PATCH', { name: 'unrelated edit' })).status,
      400,
    );
    // Review and reapprove the draft under the updated guidance.
    await app.service.saveCandidate(app.task.id, entry());
    const started = await request(path + '/run', 'POST');
    assert.equal(started.status, 202);
    const run = await app.settle((await started.json()).id);
    assert.equal(run.details.guidance, guidance);
    const viewed = await (await request(`/runs/${run.id}`)).json();
    assert.equal(viewed.sourceIds.length, 1);
    const finding = viewed.details.findings[0];
    assert.equal(finding.status, 'integrated');
    assert.equal(finding.itemCount, 3);
    assert.deepEqual(
      finding.items.map((item: { id: string }) => item.id).sort(),
      (await app.sources.items(viewed.sourceIds[0]))
        .map((item) => item.id)
        .sort(),
    );
    assert.ok(
      viewed.details.steps.some(
        (step: { tool: string }) => step.tool === 'source_verified',
      ),
    );
    const messages = [
      { role: 'user', content: 'Find useful business information.' },
    ];
    const first = await request('/guidance', 'POST', { messages });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).draft, null);
    const feedback = [
      { role: 'user', content: 'Focus on early procurement announcements.' },
    ];
    const revision = await request('/guidance', 'POST', {
      taskId: app.task.id,
      runId: run.id,
      messages: feedback,
    });
    assert.equal(revision.status, 200);
    const draft = (await revision.json()).draft;
    assert.equal(draft.name, app.task.name);
    assert.equal(draft.guidance, 'Prioritize ongoing lists of buyer requests.');
    assert.equal((await app.service.get(app.task.id)).task.guidance, guidance);
    const modelContext = JSON.parse(
      requests.at(-1)!.messages[1]!.content,
    ).savedContext;
    assert.equal(modelContext.run.guidance, guidance);
    assert.ok(modelContext.run.findings[0].items.includes('Essay 1'));
    const proposal = await request('/guidance', 'POST', { messages: feedback });
    assert.equal((await app.service.list()).length, 1);
    const create = await request(
      '/tasks',
      'POST',
      (await proposal.json()).draft,
    );
    assert.equal(create.status, 201);
    const created = (await create.json()) as ResearchTask;
    assert.equal(created.enabled, false);
    assert.equal((await app.service.get(created.id)).runs.length, 0);
  } finally {
    await app.service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.db.close();
  }
});

test('review follow-ups keep only the current candidate failure and disappear after verification', async () => {
  let repaired = false;
  const app = await harness(async (request) => {
    if (repaired)
      assert.deepEqual(
        JSON.parse(request.messages[1]!.content).previous.nextActions,
        ['Find a complementary independent source'],
      );
    return done;
  });
  try {
    const candidate = await app.service.saveCandidate(
      app.task.id,
      entry(false),
    );
    await app.settle((await app.service.start(app.task.id)).id);
    const first = (await app.service.get(app.task.id)).task.nextActions.filter(
      (action) => action.startsWith('Review candidate '),
    );
    assert.equal(first.length, 1);
    await app.service.saveCandidate(app.task.id, {
      ...entry(),
      definition: {
        ...definition(),
        code: 'export default async function () { return []; }',
      },
    });
    await app.settle((await app.service.start(app.task.id)).id);
    const failed = await app.store.candidate(app.task.id, entry().url);
    const second = (await app.service.get(app.task.id)).task.nextActions.filter(
      (action) => action.startsWith('Review candidate '),
    );
    assert.deepEqual(second, [
      `Review candidate ${candidate.id}: ${failed!.errorCode}`,
    ]);
    assert.notEqual(second[0], first[0]);
    await app.service.saveCandidate(app.task.id, entry());
    repaired = true;
    const verified = await app.settle(
      (await app.service.start(app.task.id)).id,
    );
    assert.equal(verified.sourceIds.length, 1);
    const memory = (await app.service.get(app.task.id)).task;
    assert.deepEqual(memory.nextActions, [
      'Find a complementary independent source',
    ]);
    assert.equal((await app.store.runs(app.task.id, 10)).length, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an uncorrectable later conclusion preserves accumulated experience and next actions for resumption', async () => {
  let step = 0;
  const learned = {
    ...done,
    content: JSON.stringify({
      summary: 'Observed a useful discovery path and its limits.',
      nextActions: ['Validate a new channel from its original list'],
    }),
  };
  const requests: LlmChatRequest[] = [];
  const app = await harness(async (request) => {
    requests.push(request);
    return [1, 2].includes(step++)
      ? { model: 'fixture', content: 'invalid JSON' }
      : learned;
  });
  try {
    await app.settle((await app.service.start(app.task.id)).id);
    const memory = (await app.service.get(app.task.id)).task;
    const failed = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(failed.errorCode, 'RESEARCH_OUTPUT_INVALID');
    const retained = (await app.service.get(app.task.id)).task;
    assert.equal(retained.summary, memory.summary);
    assert.deepEqual(retained.nextActions, memory.nextActions);
    await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(
      JSON.parse(requests[3]!.messages[1]!.content).previous.summary,
      memory.summary,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a partial pass with verified writes replaces stale zero-progress memory and exposes committed facts to the next plan', async () => {
  let phase = 'initial',
    step = 0;
  const planning: LlmChatRequest[] = [];
  const app = await harness(
    async () => {
      if (phase === 'initial')
        return {
          ...done,
          content: JSON.stringify({
            summary: 'No new channel verified in the earlier pass.',
            nextActions: [],
          }),
        };
      if (phase === 'partial') {
        if (step++ === 0)
          return toolResponse('research_open_page', {
            url: entry().url,
            purpose: 'Inspect the publisher channel',
          });
        if (step === 2)
          return toolResponse('research_candidates_save', { input: entry() });
        throw new CollectionError('LLM_NETWORK_FAILED');
      }
      return done;
    },
    async (request) => {
      planning.push(request);
      return {
        ...done,
        content: JSON.stringify({
          question: 'Inspect a channel',
          searches: [
            {
              query: 'channels',
              url: 'https://example.com/search',
              purpose: 'Independent search',
            },
          ],
        }),
      };
    },
  );
  try {
    await app.settle((await app.service.start(app.task.id)).id);
    phase = 'partial';
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'partial');
    assert.equal(run.errorCode, 'LLM_NETWORK_FAILED');
    assert.equal(run.sourceIds.length, 1);
    const memory = (await app.service.get(app.task.id)).task;
    assert.equal(memory.summary, run.summary);
    assert.match(memory.summary, /verified/);
    assert.ok(
      !memory.summary.includes('No new channel verified in the earlier pass.'),
    );
    // Current exploration records URL identity, not the legacy purpose prefix.
    run.details.exploration = {
      version: 1,
      visits: [
        {
          url: 'https://example.com/search',
          purpose: 'Independent search',
          outcome: 'read',
          responseUrl: 'https://example.com/results',
        },
      ],
      frontier: [],
      accepted: [],
      rejected: [],
      gaps: [],
      assessments: 1,
      modelCalls: 1,
      queries: [
        {
          input: {
            query: 'Independent publisher',
            purpose: 'New direction',
            arguments: { term: 'original' },
          },
          errorCode: 'TASK_MCP_FAILED',
        },
      ],
    };
    run.details.pages = [
      {
        url: 'https://example.com/results',
        purpose: 'Independent search',
        at: new Date().toISOString(),
        title: 'Search results',
        text: 'Original publication leads',
        links: [],
      },
    ];
    await app.store.progress(run);
    // Existing installations can still have the old last-success-only memory.
    await app.store.memory(app.task.id, 'Legacy stale summary', []);
    phase = 'resume';
    await app.settle((await app.service.start(app.task.id)).id);
    const previous = JSON.parse(planning.at(-1)!.messages[1]!.content).previous;
    assert.equal(previous.summary, memory.summary);
    assert.deepEqual(previous.recentRuns[0].sourceIds, run.sourceIds);
    assert.equal(previous.recentRuns[0].id, run.id);
    assert.equal(previous.recentRuns[0].routes[0].pageRead, true);
    assert.deepEqual(previous.recentRuns[0].searches[0], {
      query: 'Independent publisher',
      purpose: 'New direction',
      errorCode: 'TASK_MCP_FAILED',
      leadCount: 0,
      qualifiedChannels: [],
    });
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

for (const timedOutRequest of [false, true])
  test(
    'discovery reserves closeout time before ' +
      (timedOutRequest
        ? 'a model timeout exhausts the run'
        : 'dispatching another tool'),
    async (t) => {
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      let closeouts = 0,
        authorCalls = 0;
      const app = await harness(async (request) => {
        if (request.toolChoice === 'none') {
          closeouts++;
          assert.ok(request.timeoutMs! > 0 && request.timeoutMs! <= 3000);
          assert.equal(request.maxTokens, 4096);
          assert.equal(request.responseFormat, 'json_object');
          return done;
        }
        authorCalls++;
        now += 27_100;
        if (timedOutRequest) throw new CollectionError('LLM_TIMEOUT');
        return toolResponse('research_open_page', {
          url: 'https://late.example/channel',
          purpose: 'Must not start after the work deadline',
        });
      });
      try {
        await app.service.save(
          {
            ...taskDefinition(app.task),
            budget: { timeoutSeconds: 30, newSources: 1 },
          },
          app.task.id, (await app.store.get(app.task.id))!.revision,
        );
        const run = await app.settle((await app.service.start(app.task.id)).id);
        assert.equal(run.status, 'partial');
        assert.equal(run.errorCode, 'RESEARCH_TIMEOUT');
        assert.equal(run.summary, 'Checked candidate');
        assert.equal(authorCalls, 1);
        assert.equal(closeouts, 1);
        assert.ok(
          !run.details.pages?.some((p) => p.url.includes('late.example')),
        );
      } finally {
        await app.service.close();
        await app.db.close();
      }
    },
  );

test('research corrects a malformed conclusion once without reopening tools or losing provider state', async () => {
  let calls = 0;
  const app = await harness(async (request) => {
    calls++;
    if (calls === 1)
      return {
        model: 'fixture',
        content: 'Observed results without JSON',
        reasoningContent: 'private-continuation',
      };
    assert.equal(request.toolChoice, 'none');
    assert.equal(request.tools, undefined);
    assert.equal(request.responseFormat, 'json_object');
    assert.equal(
      request.messages.at(-2)?.reasoning_content,
      'private-continuation',
    );
    assert.match(request.messages.at(-1)!.content, /Correct only its format/);
    assert.equal(
      JSON.parse(request.messages[1]!.content).existingSourcesTotal,
      0,
    );
    return done;
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.errorCode, null);
    assert.equal(run.summary, 'Checked candidate');
    assert.equal(calls, 2);
    assert.equal(
      run.details.steps.filter((s) => s.tool === 'conclusion_format_correction')
        .length,
      1,
    );
    assert.doesNotMatch(JSON.stringify(run), /private-continuation/);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('saved topics without the additive guidance field remain readable', async () => {
  const app = await harness(async () => done);
  try {
    await app.db.query(
      "UPDATE research_tasks SET definition=definition-'guidance' WHERE id=$1",
      [app.task.id],
    );
    assert.equal((await app.service.get(app.task.id)).task.guidance, '');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery checkpoints, verifies all article bodies, persists, repeats and enables; later passes reuse the source', async () => {
  const app = await harness(async () => done);
  try {
    await app.service.saveCandidate(app.task.id, entry());
    const run = await app.service.start(app.task.id);
    const result = await app.settle(run.id);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.sourceIds.length, 1);
    const sourceId = result.sourceIds[0]!;
    assert.equal(
      (await app.sources.get(sourceId))!.enabled,
      true,
      JSON.stringify((await app.service.get(app.task.id)).candidates),
    );
    const items = await app.sources.items(sourceId, 100, 0);
    assert.equal(items.length, 3);
    assert.ok(items.every((i) => i.content));
    assert.equal((await app.sources.runs(sourceId)).length, 2);
    assert.equal(
      (await app.service.get(app.task.id)).candidates[0]!.status,
      'integrated',
    );
    const second = await app.service.start(app.task.id);
    await app.settle(second.id);
    assert.equal((await app.sources.list()).length, 1);
    assert.equal((await app.sources.runs(sourceId)).length, 2);
    assert.equal(app.cleanups.length, 2);
    assert.ok((await app.service.get(app.task.id)).task.nextActions.length);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('missing article bodies fail before creation and remain visible in the candidate ledger', async () => {
  const app = await harness(async () => done);
  try {
    await app.service.saveCandidate(app.task.id, entry(false));
    const result = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.status, 'partial');
    assert.equal((await app.sources.list()).length, 0);
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.errorCode, 'RESEARCH_BODY_MISSING');
    assert.match(result.summary, /RESEARCH_BODY_MISSING/);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('automatic discovery denies direct source writes and closes after unchanged failures', async () => {
  let step = 0;
  const app = await harness(async (request) =>
    request.toolChoice === 'none'
      ? done
      : {
          model: 'fixture',
          content: '',
          usage: { inputTokens: 1, outputTokens: 1 },
          toolCalls: [
            {
              id: String(step++),
              type: 'function',
              function: {
                name: 'sources_delete',
                arguments: JSON.stringify({ id: randomUUID() }),
              },
            },
          ],
        },
  );
  try {
    await app.service.save(
      {
        name: app.task.name,
        objective: app.task.objective,
        budget: { ...app.task.budget, toolCalls: 1 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.errorCode, 'RESEARCH_NO_PROGRESS');
    assert.ok(
      run.details.steps
        .filter((step) => step.tool !== 'research_open_page')
        .every((step) => step.errorCode === 'RESEARCH_TOOL_DENIED'),
    );
    assert.equal((await app.sources.list()).length, 0);
    assert.equal(app.cleanups.length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('candidate URL dedup preserves real scopes/fragments, schedules survive and interrupted runs recover', async () => {
  const app = await harness(async () => done);
  try {
    const first = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      url: 'https://example.com/essays?utm_source=seed',
    });
    const second = await app.service.saveCandidate(app.task.id, entry());
    assert.equal(first.id, second.id);
    assert.notEqual(
      researchUrl('https://example.com/rfs#a'),
      researchUrl('https://example.com/rfs#b'),
    );
    assert.notEqual(
      researchUrl('https://example.com/?category=a'),
      researchUrl('https://example.com/?category=b'),
    );
    const interrupted = await app.store.start(app.task.id, 'manual');
    await app.service.recover();
    assert.equal(
      (await app.service.getRun(interrupted.id)).status,
      'interrupted',
    );
    await app.service.save(
      {
        name: app.task.name,
        objective: app.task.objective,
        enabled: true,
        budget: { ...app.task.budget, newSources: 0 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    await app.service.tick();
    const current = (await app.service.get(app.task.id)).runs[0]!;
    assert.equal(current.trigger, 'scheduled');
    await app.settle(current.id);
    assert.equal((await app.sources.list()).length, 0);
    assert.ok(
      Date.parse((await app.service.get(app.task.id)).task.nextRunAt) >
        Date.now(),
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('scheduled discovery finds an older due task beyond the latest 100 saved directions', async () => {
  let modelCalls = 0;
  const app = await harness(async () => {
    modelCalls++;
    return done;
  });
  try {
    await app.service.save(
      {
        name: app.task.name,
        objective: app.task.objective,
        enabled: true,
        budget: { ...app.task.budget, newSources: 0 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const future = await app.service.save({
      name: 'Future discovery',
      objective: 'A direction that is not due yet',
      enabled: true,
    });
    const futureRun = await app.store.start(future.id, 'scheduled');
    await app.store.progress({
      ...futureRun,
      status: 'succeeded',
      finishedAt: new Date().toISOString(),
    });
    for (let i = 0; i < 99; i++)
      await app.service.save({
        name: `Later interest ${i}`,
        objective: `A saved direction without a schedule ${i}`,
      });
    await app.db.query(
      "UPDATE research_tasks SET created_at=clock_timestamp()-interval '1 day' WHERE id=$1",
      [app.task.id],
    );
    const visible = await app.service.list();
    assert.equal(visible.length, 100);
    assert.equal(
      visible.some((task) => task.id === app.task.id),
      false,
    );

    await app.service.tick();
    const scheduled = (await app.service.get(app.task.id)).runs[0];
    assert.ok(
      scheduled,
      'the due task must run even when absent from the display list',
    );
    assert.equal(scheduled.trigger, 'scheduled');
    assert.equal((await app.settle(scheduled.id)).status, 'succeeded');
    assert.equal((await app.service.get(future.id)).runs.length, 1);
    await app.service.tick();
    assert.equal(modelCalls, 1, 'disabled and future directions must not run');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('model checkpoints survive malformed output; anonymous access and task scope are validated', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    const previewTool = request.tools?.find(
      (tool) => tool.function.name === 'sources_preview',
    );
    if (previewTool) {
      assert.deepEqual(previewTool.function.parameters.required, ['input']);
      assert.deepEqual(
        Object.keys(previewTool.function.parameters.properties as object),
        ['input'],
      );
    }
    if (step++ === 0)
      return {
        model: 'fixture',
        content: '',
        toolCalls: [
          {
            id: 'checkpoint',
            type: 'function',
            function: {
              name: 'research_candidates_save',
              arguments: JSON.stringify({
                taskId,
                input: { ...entry(), status: 'pending', definition: undefined },
              }),
            },
          },
          {
            id: 'cross-task',
            type: 'function',
            function: {
              name: 'research_candidates_save',
              arguments: JSON.stringify({
                taskId: randomUUID(),
                input: entry(),
              }),
            },
          },
          {
            id: 'unobserved-source',
            type: 'function',
            function: {
              name: 'research_candidates_save',
              arguments: JSON.stringify({
                taskId,
                input: {
                  ...entry(),
                  url: 'https://unobserved.example/channel',
                  status: 'pending',
                  definition: undefined,
                },
              }),
            },
          },
          {
            id: 'private-browser',
            type: 'function',
            function: {
              name: 'browser_session_open',
              arguments: JSON.stringify({ sourceId: randomUUID() }),
            },
          },
        ],
      };
    assert.match(JSON.stringify(request.messages), /RESEARCH_SCOPE_DENIED/);
    assert.match(
      JSON.stringify(request.messages),
      /RESEARCH_EVIDENCE_REQUIRED/,
    );
    return { model: 'fixture', content: 'not JSON' };
  });
  taskId = app.task.id;
  try {
    const result = await app.settle((await app.service.start(taskId)).id);
    assert.equal(result.errorCode, 'RESEARCH_OUTPUT_INVALID');
    assert.equal((await app.service.get(taskId)).candidates.length, 1);
    assert.equal(
      (await app.service.get(taskId)).candidates[0]!.status,
      'pending',
    );
    assert.equal(result.usageEstimated, true);
    await assert.rejects(
      app.service.saveCandidate(taskId, {
        ...entry(),
        definition: {
          ...definition(),
          auth: { driverKey: 'example', connectionId: 'private' },
        },
      }),
      { code: 'RESEARCH_ACCESS_REQUIRED' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('created sources remain disabled and committed IDs survive a formal collection failure', async () => {
  const app = await harness(async () => done);
  try {
    await app.service.saveCandidate(app.task.id, entry());
    app.sources.run = async () => {
      throw new Error('private upstream response must not enter records');
    };
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'partial');
    assert.equal(run.sourceIds.length, 1);
    assert.equal((await app.sources.get(run.sourceIds[0]!))!.enabled, false);
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.sourceId, run.sourceIds[0]);
    assert.equal(candidate.status, 'failed');
    assert.doesNotMatch(JSON.stringify(run), /private upstream/);
    await app.service.saveCandidate(app.task.id, {
      ...entry(),
      name: 'Attempted overwrite',
    });
    const retained = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(retained.status, 'failed');
    assert.equal(retained.name, entry().name);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('capacity exhaustion retains a ready disabled source for verification in the next pass', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await harness(async () => done);
  const originalRun = app.sources.run.bind(app.sources);
  try {
    await app.service.saveCandidate(app.task.id, entry());
    app.sources.run = async () => {
      t.mock.timers.tick(121000);
      throw new CollectionError('EXECUTION_LIMIT');
    };
    const first = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(first.status, 'partial');
    assert.equal(first.sourceIds.length, 1);
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.status, 'ready');
    assert.equal(candidate.errorCode, 'EXECUTION_LIMIT');
    assert.equal((await app.sources.get(first.sourceIds[0]!))!.enabled, false);
    assert.ok(
      first.details.steps.some(
        (step) => step.tool === 'source_verification_waiting',
      ),
    );
    app.sources.run = originalRun;
    const second = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(second.status, 'succeeded');
    assert.deepEqual(second.sourceIds, first.sourceIds);
    assert.equal((await app.sources.list()).length, 1);
    assert.equal(
      (await app.service.get(app.task.id)).candidates[0]!.status,
      'integrated',
    );
    assert.equal((await app.sources.get(first.sourceIds[0]!))!.enabled, true);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('source verification retries temporary capacity without duplicating a source and retains real failure codes', async () => {
  const app = await harness(async () => done);
  const originalRun = app.sources.run.bind(app.sources);
  const originalPreview = app.sources.preview.bind(app.sources);
  let previews = 0;
  app.sources.preview = async (...args) => {
    if (++previews <= 3) throw new CollectionError('EXECUTION_LIMIT');
    return originalPreview(...args);
  };
  let calls = 0;
  app.sources.run = async (id, signal) => {
    calls++;
    if (calls <= 3) throw new CollectionError('EXECUTION_LIMIT');
    if (calls >= 5 && calls <= 8)
      return {
        id: randomUUID(),
        sourceId: id,
        codeHash: '',
        status: 'failed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        itemCount: 0,
        error: 'EXECUTION_LIMIT',
        logs: '',
      };
    return originalRun(id, signal);
  };
  try {
    await app.service.saveCandidate(app.task.id, entry());
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(calls, 9);
    assert.equal(
      run.details.steps.filter((step) => step.tool === 'source_capacity_wait')
        .length,
      2,
    );
    assert.equal(previews, 4);
    assert.equal((await app.sources.list()).length, 1);
    assert.equal(run.details.findings?.[0]?.status, 'integrated');
    assert.equal((await app.sources.get(run.sourceIds[0]!))?.enabled, true);
    const blocked = entry();
    blocked.url = 'https://example.com/second';
    blocked.definition.url = blocked.url;
    await app.service.saveCandidate(app.task.id, blocked);
    app.sources.run = async (id) => ({
      id: randomUUID(),
      sourceId: id,
      codeHash: '',
      status: 'failed',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      itemCount: 0,
      error: 'HTTP_BODY_LIMIT: private upstream response',
      logs: '',
    });
    const failed = await app.settle((await app.service.start(app.task.id)).id);
    const finding = failed.details.findings?.find(
      (finding) => finding.url === blocked.url,
    );
    assert.equal(finding?.errorCode, 'HTTP_BODY_LIMIT');
    assert.ok(finding?.sourceRunId);
    assert.doesNotMatch(JSON.stringify(failed), /private upstream response/);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery planning retains an old unresolved channel behind recent integrated candidates', async () => {
  let plannedCandidates: Array<{ name: string; status: string }> = [];
  const app = await harness(async (request) => {
    const payload = request.messages.find(
      (message) => message.role === 'user',
    )?.content;
    if (typeof payload === 'string') {
      const context = JSON.parse(payload);
      if (context.previous?.candidates)
        plannedCandidates = context.previous.candidates;
    }
    return done;
  });
  try {
    const unresolved = await app.store.saveCandidate(app.task.id, {
      ...entry(),
      url: 'https://example.com/unresolved',
      name: 'Unresolved channel',
      status: 'pending',
      contentKind: 'article',
      definition: undefined,
    });
    for (let index = 0; index < 24; index++) {
      const saved = await app.store.saveCandidate(app.task.id, {
        ...entry(),
        url: `https://example.com/known-${index}`,
        status: 'pending',
        contentKind: 'article',
        definition: undefined,
      });
      await app.store.markCandidate(saved.id, { status: 'integrated' });
    }
    assert.equal(
      (await app.store.candidates(app.task.id, 20)).some(
        (candidate) => candidate.id === unresolved.id,
      ),
      false,
    );
    await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(plannedCandidates[0]?.name, 'Unresolved channel');
    assert.equal(plannedCandidates[0]?.status, 'pending');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('public page investigation falls back after a browser timeout while retaining the HTTP policy', async () => {
  let denied = false;
  let expectedProxy = false;
  const opened: unknown[] = [];
  const app = await harness(
    async () => done,
    undefined,
    async (url, options, signal, useProxy) => {
      if (denied) throw new CollectionError('NETWORK_DENIED');
      assert.equal(url, 'https://example.com/channel');
      assert.deepEqual(options, { method: 'GET' });
      assert.equal(signal.aborted, false);
      assert.equal(useProxy, expectedProxy);
      return {
        status: 200,
        url,
        headers: { 'content-type': 'text/html' },
        setCookies: [],
        body: Buffer.from(`<title>Research updates</title><link rel="alternate" type="application/rss+xml" href="/feed.xml"><main><p>${'A public research observation. '.repeat(8)}</p>
        <a href="/article">Original publication</a><input value="private-form-value"><script>untrustedScript()</script></main>`),
      };
    },
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, input, context) => {
    if (name === 'browser_session_open') {
      opened.push(input);
      throw new CollectionError('BROWSER_TIMEOUT');
    }
    return invoke(name, input, context);
  };
  try {
    const page = await app.service.openPage(
      {
        url: 'https://example.com/channel',
        purpose: 'Inspect publication',
        includeHtml: true,
      },
      'fixture',
    );
    assert.equal(page.title, 'Research updates');
    assert.deepEqual(page.links, [
      {
        text: 'Feed: application/rss+xml',
        href: 'https://example.com/feed.xml',
      },
      { text: 'Original publication', href: 'https://example.com/article' },
    ]);
    assert.equal(page.requests?.[0]?.method, 'GET');
    assert.equal(page.via, 'http');
    assert.doesNotMatch(
      page.html ?? '',
      /private-form-value|untrustedScript|<input|<script/,
    );
    expectedProxy = true;
    const proxied = await app.service.openPage(
      {
        url: 'https://example.com/channel',
        purpose: 'Compare the configured proxy route',
        provider: 'chrome',
        useProxy: true,
      },
      'fixture',
    );
    assert.equal(proxied.useProxy, true);
    assert.equal(proxied.via, 'http');
    assert.deepEqual(opened[1], {
      url: 'https://example.com/channel',
      provider: 'chrome',
      useProxy: true,
    });
    expectedProxy = false;
    denied = true;
    await assert.rejects(
      app.service.openPage(
        { url: 'https://example.com/channel', purpose: 'Inspect publication' },
        'fixture',
      ),
      { code: 'NETWORK_DENIED' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('HTTP and browser observations have separate caches while identical transports reuse evidence', async () => {
  let calls = 0;
  const reads: string[] = [];
  const app = await harness(async () =>
    calls++ === 0
      ? {
          ...done,
          content: '',
          toolCalls: [undefined, 'http', 'browser', 'http'].map(
            (transport, i) => ({
              id: String(i),
              type: 'function',
              function: {
                name: 'research_open_page',
                arguments: JSON.stringify({
                  url: 'https://example.com/essays',
                  purpose: 'Compare actual representations',
                  ...(transport && { transport }),
                }),
              },
            }),
          ),
        }
      : done,
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name !== 'research_open_page') return invoke(name, args, ctx);
    if ((args as { url: string }).url === 'https://example.com/essays')
      reads.push(
        String((args as { transport?: string }).transport ?? 'browser'),
      );
    return {
      url: 'https://example.com/essays',
      title: 'Original essays',
      text: 'Native article channel and publication bodies.',
      links: [],
      via: reads.at(-1),
    };
  };
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(reads, ['browser', 'http']);
    assert.deepEqual(
      run.details.steps
        .filter((step) => step.tool === 'research_open_page')
        .slice(-4)
        .map((step) => Boolean(step.reused)),
      [false, false, true, true],
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('public channel recall retrieves matching verified facts without leaking other tasks or granting source access', async () => {
  const app = await harness(async () => done);
  try {
    const fixture = channelReviewFixture({
      messages: [
        { role: 'system', content: '' },
        {
          role: 'user',
          content: JSON.stringify({
            requestedSamples: ['https://example.com/essays/1'],
            evidence: [
              {
                url: 'https://example.com/essays/1',
                text: 'Native multilingual monitoring report. 俄罗斯石油统计原始发布。',
              },
            ],
          }),
        },
      ],
    } as LlmChatRequest);
    const review = JSON.parse(fixture.content);
    const { definition: _code, ...proposal } = entry();
    await app.service.saveCandidate(app.task.id, {
      ...proposal,
      status: 'pending',
      reason: 'PRIVATE-TASK-NOTE',
      assessment: {
        verdict: 'qualified',
        checkedAt: new Date().toISOString(),
        samples: [
          {
            url: 'https://example.com/essays/1',
            title: 'Monitoring report 俄罗斯石油统计',
          },
        ],
        review,
      },
    });
    const result = await app.tools.invoke('research_channels_search', {
      query: '俄罗斯石油',
      limit: 5,
    });
    assert.equal((result as { items: unknown[] }).items.length, 1);
    assert.ok(!JSON.stringify(result).includes('PRIVATE-TASK-NOTE'));
    assert.ok(!JSON.stringify(result).includes('taskId'));
    assert.ok(!JSON.stringify(result).includes('sourceId'));
    assert.deepEqual(
      await app.service.searchChannels({ query: 'unrelated astronomy' }),
      { items: [] },
    );
    await app.service.saveCandidate(app.task.id, {
      ...proposal,
      status: 'pending',
      assessment: {
        verdict: 'unresolved',
        checkedAt: new Date().toISOString(),
        samples: [],
      },
    });
    assert.deepEqual(
      await app.service.searchChannels({ query: '俄罗斯石油' }),
      { items: [] },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('reassessing the same associated channel updates evidence without changing source code or identity', async () => {
  const app = await harness(async () => done);
  try {
    const source = await app.sources.create({
      ...definition(),
      enabled: false,
    });
    const first = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      status: 'pending',
    });
    await app.service.update(app.task.id, {
      guidance: 'Recheck current relevance before using this channel',
    }, (await app.store.get(app.task.id))!.revision);
    const second = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      status: 'pending',
      definition: {
        ...definition(),
        code:
          definition().code + '\n// must not overwrite an associated collector',
      },
      reason: 'Current evidence remains unresolved',
      assessment: {
        verdict: 'unresolved',
        checkedAt: new Date().toISOString(),
        samples: [],
      },
    });
    assert.equal(second.sourceId, source.id);
    assert.equal(second.reason, 'Current evidence remains unresolved');
    assert.equal(second.assessment?.verdict, 'unresolved');
    assert.notEqual(second.taskFingerprint, first.taskFingerprint);
    assert.equal(second.definition?.code, definition().code);
    assert.equal(
      (await app.sources.get(source.id, true))?.code,
      definition().code,
    );
    assert.equal((await app.sources.get(source.id))?.enabled, false);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('changing an objective invalidates a ready draft before any source can be created', async () => {
  const app = await harness(
    async () => done,
    undefined,
    undefined,
    undefined,
    async (input) => {
      assert.deepEqual(input.run.sourceIds, []);
      assert.equal((await app.sources.list()).length, 0);
      return {
        summary: 'New objective requires fresh evidence',
        nextActions: [],
      };
    },
  );
  try {
    const candidate = await app.service.saveCandidate(app.task.id, entry());
    await app.service.save(
      {
        ...taskDefinition(app.task),
        objective: 'Find official monitoring releases; exclude essays',
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal((await app.sources.list()).length, 0);
    assert.equal(
      (await app.store.candidate(app.task.id, candidate.url))?.status,
      'pending',
    );
    assert.notEqual(candidate.taskFingerprint, run.details.taskFingerprint);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('exact candidate lookup restores both drafts after current reviews reorder their ledger rows', async () => {
  const channels = [
    'https://example.com/essays',
    'https://other.example/essays',
  ];
  const restored: string[] = [];
  const app = await harness(
    async (request) => {
      if (
        request.messages[0]?.content.includes(
          '# Evaluate observed source channels',
        )
      )
        return {
          ...done,
          content: JSON.stringify({
            decisions: channels.map((url) => ({
              url,
              name: new URL(url).host,
              kind: 'channel',
              verdict: 'accept',
              reason: 'Original publications',
              quotes: [
                { pageUrl: url, text: 'Original publisher channel and essays' },
              ],
              samples: [1, 2].map((i) => ({
                url: url + '/' + i,
                title: 'Essay ' + i,
              })),
            })),
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      const data = JSON.parse(request.messages[1]!.content);
      assert.ok(
        data.previous.retainedDraft.code.includes(
          'DRAFT_FOR_' + new URL(data.authoringTarget).host,
        ),
      );
      restored.push(data.authoringTarget);
      return { ...done, content: '', finishReason: 'stop' };
    },
    async () => ({
      ...done,
      content: JSON.stringify({
        question: 'Check original channels',
        searches: channels.map((url) => ({
          url,
          query: 'Essays',
          purpose: 'Verify original publications',
        })),
      }),
    }),
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main>',
      ),
    }),
    undefined,
    discoverSources,
  );
  try {
    for (const url of channels)
      await app.service.saveCandidate(app.task.id, {
        ...entry(),
        url,
        name: new URL(url).host,
        status: 'pending',
        definition: {
          ...definition(),
          url,
          code: definition().code + '\n// DRAFT_FOR_' + new URL(url).host,
        },
      });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'partial');
    assert.deepEqual([...new Set(restored)].sort(), [...channels].sort());
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an exploration 429 blocks other paths during authoring and persists across the next pass', async () => {
  const requests: string[] = [];
  let authorStep = 0;
  const app = await harness(
    async (request) => {
      if (
        request.messages[0]?.content.includes(
          '# Evaluate observed source channels',
        )
      )
        return {
          ...done,
          content: JSON.stringify({
            decisions: [
              {
                url: 'https://example.com/essays',
                name: 'Original essays',
                kind: 'channel',
                verdict: 'accept',
                reason: 'Recurring original essays',
                quotes: [
                  {
                    pageUrl: 'https://example.com/essays',
                    text: 'Original publisher channel and essays',
                  },
                ],
                samples: [1, 2].map((i) => ({
                  url: 'https://example.com/essays/' + i,
                  title: 'Essay ' + i,
                })),
              },
            ],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      if (authorStep++ === 0)
        return toolResponse('research_open_page', {
          url: 'https://limited.example/other',
          purpose: 'Read an additional native reference',
          transport: 'http',
        });
      return done;
    },
    async () => ({
      ...done,
      content: JSON.stringify({
        question: 'Check two independent publishers',
        searches: [
          'https://example.com/essays',
          'https://limited.example/news',
        ].map((url) => ({
          url,
          query: 'Original reports',
          purpose: 'Check publisher releases',
        })),
      }),
    }),
    async (url) => {
      requests.push(url);
      return {
        url,
        status: url.includes('limited.example') ? 429 : 200,
        headers: { 'content-type': 'text/html' },
        setCookies: [],
        body: Buffer.from(
          '<main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main>',
        ),
      };
    },
    undefined,
    discoverSources,
  );
  try {
    const first = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(
      first.details.steps.find(
        (step) => step.target === 'https://limited.example/other',
      )?.errorCode,
      'RESEARCH_RATE_LIMITED',
    );
    assert.equal(
      requests.filter((url) => url.includes('limited.example')).length,
      1,
    );
    assert.equal(
      first.details.rateLimits?.[0]?.origin,
      'https://limited.example',
    );
    await app.service.update(app.task.id, { mode: 'find' }, (await app.store.get(app.task.id))!.revision);
    const second = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(
      requests.filter((url) => url.includes('limited.example')).length,
      1,
    );
    assert.equal(
      second.details.rateLimits?.[0]?.retryAt,
      first.details.rateLimits?.[0]?.retryAt,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('browser and proxy choices remain distinct cached investigation routes', async () => {
  let step = 0;
  let opened = 0;
  const app = await harness(async () => {
    if (step++ === 0)
      return {
        ...done,
        content: '',
        toolCalls: [
          {
            id: 'direct',
            type: 'function',
            function: {
              name: 'research_open_page',
              arguments: JSON.stringify({
                url: 'https://example.com/essays',
                purpose: 'Read direct',
              }),
            },
          },
          {
            id: 'proxy',
            type: 'function',
            function: {
              name: 'research_open_page',
              arguments: JSON.stringify({
                url: 'https://example.com/essays',
                purpose: 'Compare browser and route',
                provider: 'chrome',
                useProxy: true,
              }),
            },
          },
          {
            id: 'cached',
            type: 'function',
            function: {
              name: 'research_open_page',
              arguments: JSON.stringify({
                url: 'https://example.com/essays',
                purpose: 'Reuse the same route',
                provider: 'chrome',
                useProxy: true,
              }),
            },
          },
        ],
      };
    return done;
  });
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'browser_session_open') opened++;
    return invoke(name, args, ctx);
  };
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(opened, 3);
    assert.equal(run.details.pages?.length, 2);
    assert.equal(
      run.details.pages?.find((p) => p.provider === 'chrome')?.useProxy,
      true,
    );
    assert.equal(run.details.steps.at(-1)?.reused, true);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery can inspect installed shared protocols without granting adapter writes', async () => {
  let step = 0;
  const app = await harness(async (request) => {
    const authoring = request.messages.find((message) =>
      message.content.startsWith('Collector authoring reference,'),
    )!;
    const reference = JSON.parse(
      authoring.content.slice(authoring.content.indexOf('\n') + 1),
    );
    assert.match(reference.errorReference, /HTTP_STATUS_429/);
    assert.match(reference.errorReference, /HTTP_FAILED/);
    assert.deepEqual(reference.availableAdapters, [
      {
        key: 'example-profiles',
        name: 'Public profiles',
        description: 'readProfile(ctx, { profileUrl })',
      },
    ]);
    assert.equal(
      JSON.stringify(reference.availableAdapters).includes(
        'export async function',
      ),
      false,
    );
    const names = request.tools?.map((t) => t.function.name) ?? [];
    assert.equal(names.includes('platform_adapters_save'), false);
    if (step++ === 0) return toolResponse('platform_adapters_list', {});
    const result = JSON.parse(
      request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
    );
    if (step === 2) {
      assert.equal(result.items[0].key, 'example-profiles');
      return toolResponse('platform_adapters_get', { key: 'example-profiles' });
    }
    assert.match(result.code, /readProfile/);
    return done;
  });
  try {
    await app.engine.store.savePlatformAdapter('example-profiles', {
      name: 'Public profiles',
      description: 'readProfile(ctx, { profileUrl })',
      code: 'export async function readProfile(ctx: unknown) { return []; }',
    });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(run.details.availableAdapters, ['example-profiles']);
    assert.ok(
      run.details.steps.some(
        (s) => s.tool === 'platform_adapters_get' && !s.errorCode,
      ),
    );
    assert.equal(run.sourceIds.length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('browser research prioritizes declared feeds and main-content links over duplicate navigation labels', async () => {
  const app = await harness(async () => done);
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'browser_snapshot')
      return {
        url: 'https://example.com/channel',
        title: 'Publisher',
        text: 'Original public content',
        links: [
          { text: '', href: 'https://example.com/feed.xml' },
          { text: 'Navigation', href: 'https://example.com/about' },
        ],
      };
    if (name === 'browser_evaluate')
      return {
        links: [
          {
            text: 'Feed: application/rss+xml',
            href: 'https://example.com/feed.xml',
          },
          { text: 'Original article', href: 'https://example.com/article' },
        ],
      };
    return invoke(name, args, ctx);
  };
  try {
    const page = await app.service.openPage(
      { url: 'https://example.com/channel', purpose: 'Find channels' },
      'fixture',
    );
    assert.deepEqual(page.links, [
      {
        text: 'Feed: application/rss+xml',
        href: 'https://example.com/feed.xml',
      },
      { text: 'Original article', href: 'https://example.com/article' },
      { text: 'Navigation', href: 'https://example.com/about' },
    ]);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('new source cap leaves remaining candidates ready, while an existing paused source is reused without writes', async () => {
  const app = await harness(async () => done);
  try {
    const existing = await app.sources.create({
      ...definition(),
      enabled: false,
    });
    await app.service.saveCandidate(app.task.id, entry());
    const reused = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(reused.sourceIds.length, 0);
    assert.equal((await app.sources.get(existing.id))!.enabled, false);
    assert.equal((await app.sources.runs(existing.id)).length, 0);
    await app.service.save(
      {
        name: app.task.name,
        objective: app.task.objective,
        budget: { ...app.task.budget, newSources: 1 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    for (const suffix of ['a', 'b']) {
      const url = `https://example.com/${suffix}`;
      await app.service.saveCandidate(app.task.id, {
        ...entry(),
        url,
        definition: { ...definition(), url },
      });
    }
    const result = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.sourceIds.length, 1);
    assert.equal(
      (await app.service.get(app.task.id)).candidates.filter(
        (c) => c.status === 'ready',
      ).length,
      1,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('homepage and channel URL variants link an existing channel before authoring and reach planning as inventory', async () => {
  let taskId = '';
  let step = 0;
  let existingId = '';
  const candidate = {
    ...entry(),
    name: 'Example Wire',
    status: 'pending',
    definition: undefined,
  };
  const app = await harness(
    async (request) => {
      if (step++ === 0)
        return {
          ...done,
          content: '',
          toolCalls: [
            {
              id: 'existing',
              type: 'function',
              function: {
                name: 'research_candidates_save',
                arguments: JSON.stringify({ taskId, input: candidate }),
              },
            },
          ],
        };
      const state = JSON.parse(request.messages.at(-1)!.content);
      assert.ok(
        state.existingSources.some(
          (source: { id: string }) => source.id === existingId,
        ),
      );
      return done;
    },
    async (request) => {
      const inventory = JSON.parse(
        request.messages[1]!.content,
      ).existingSources;
      assert.equal(inventory.length, 3);
      assert.ok(
        inventory.some((source: { id: string }) => source.id === existingId),
      );
      return {
        ...done,
        content: JSON.stringify({
          question: 'Find a complementary channel',
          searches: [
            {
              query: 'original channels',
              url: 'https://example.com/search?q=channels',
              purpose: 'Find complementary coverage',
            },
          ],
        }),
      };
    },
  );
  taskId = app.task.id;
  try {
    for (const channel of ['Wire', 'Depth', 'Trending']) {
      const source = await app.sources.create({
        ...definition(),
        name: 'Example · ' + channel,
        url: 'https://example.com',
        enabled: false,
      });
      if (channel === 'Wire') existingId = source.id;
    }
    const linked = await app.service.saveCandidate(taskId, candidate);
    assert.equal(linked.status, 'integrated');
    assert.equal(linked.sourceId, existingId);
    assert.equal(linked.name, 'Example · Wire');
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { ...app.task.budget, newSources: 0 },
      },
      taskId, (await app.store.get(taskId))!.revision,
    );
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 0);
    assert.equal(run.details.findings?.[0]?.sourceId, existingId);
    assert.equal(run.details.findings?.[0]?.itemsOrigin, 'existing');
    assert.equal((await app.sources.list()).length, 3);
    assert.equal((await app.sources.get(existingId))?.enabled, false);
    assert.equal((await app.sources.runs(existingId)).length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a shared homepage and identical names on distinct scoped channels do not merge unrelated sources', async () => {
  const app = await harness(async () => done);
  try {
    for (const name of ['Example · Wire', 'Example · Depth'])
      await app.sources.create({
        ...definition(),
        name,
        url: 'https://example.com',
      });
    const ambiguous = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      name: 'Example · Alerts',
      url: 'https://example.com',
      status: 'pending',
      definition: undefined,
    });
    assert.equal(ambiguous.sourceId, null);
    const source = await app.sources.create({
      ...definition(),
      name: 'Example · Reports',
      url: 'https://example.net/reports',
    });
    const separate = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      name: source.name,
      url: 'https://example.net/other-reports',
      status: 'pending',
      definition: undefined,
    });
    assert.equal(separate.sourceId, null);
    const exact = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      name: 'Renamed Reports',
      url: source.url,
      status: 'pending',
      definition: undefined,
    });
    assert.equal(exact.sourceId, source.id);
    await app.sources.create({
      ...definition(),
      name: 'Example · Wire',
      url: 'https://example.com',
    });
    await assert.rejects(
      app.service.saveCandidate(app.task.id, {
        ...entry(),
        name: 'Example Wire',
        url: 'https://example.com/wire',
        definition: { ...definition(), url: 'https://example.com/wire' },
      }),
      { code: 'RESEARCH_SOURCE_AMBIGUOUS' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('cancellation propagates to the model and releases resources before the run finishes', async () => {
  let began!: () => void;
  const ready = new Promise<void>((resolve) => {
    began = resolve;
  });
  const app = await harness(async (request) => {
    began();
    await new Promise((_, reject) =>
      request.signal!.addEventListener(
        'abort',
        () => reject(new Error('aborted')),
        { once: true },
      ),
    );
    return done;
  });
  try {
    const run = await app.service.start(app.task.id);
    await ready;
    await assert.rejects(app.service.start(app.task.id), {
      code: 'RESEARCH_BUSY',
    });
    assert.equal(
      (await app.service.cancel(run.id)).cancellationRequested,
      true,
    );
    const result = await app.settle(run.id);
    assert.equal(result.errorCode, 'RESEARCH_CANCELLED');
    assert.equal(app.cleanups.length, 1);
    assert.equal(
      (await app.service.cancel(run.id)).cancellationRequested,
      false,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('planned searches run first, scoped reads are available, and repeated pages close without a usage ceiling', async () => {
  const requests: LlmChatRequest[] = [];
  const app = await harness(async (request) => {
    requests.push(request);
    if (request.toolChoice === 'none') return done;
    return {
      ...done,
      content: '',
      usage: { inputTokens: 150_000, outputTokens: 2 },
      toolCalls: [
        {
          id: String(requests.length),
          type: 'function',
          function: {
            name: 'research_open_page',
            arguments: JSON.stringify({
              url: 'https://example.com/essays',
              purpose: String(requests.length),
            }),
          },
        },
      ],
    };
  });
  try {
    await app.service.save(
      {
        name: app.task.name,
        objective: app.task.objective,
        budget: { ...app.task.budget, tokens: 4000 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const result = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.errorCode, 'RESEARCH_NO_PROGRESS');
    assert.equal(result.toolCalls, 3);
    assert.ok(result.tokens >= 300_000);
    assert.deepEqual(
      result.details.steps.map(({ reused }) => reused),
      [undefined, true, true],
    );
    assert.equal(result.details.steps[0]!.resultCount, 1);
    assert.equal(result.details.pages?.length, 1);
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests[0]!.tools?.map((tool) => tool.function.name).sort(),
      [
        'items_list',
        'platform_adapters_get',
        'platform_adapters_list',
        'research_candidates_save',
        'research_open_page',
        'research_tasks_get',
        'sources_preview',
        'table_rows_list',
      ],
    );
    assert.equal(
      JSON.parse(requests[0]!.messages[1]!.content).observedPages[0].title,
      'Example · Essays',
    );
    assert.match(
      requests[1]!.messages.at(-1)!.content,
      /different evidence path/,
    );
    assert.equal(requests[2]!.toolChoice, 'none');
    assert.equal(
      (await app.service.get(app.task.id)).task.nextActions[0],
      'Find a complementary independent source',
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a ready checkpoint is collected before the next model step, without waiting for research to finish', async () => {
  let taskId = '';
  let step = 0;
  let check = async () => {};
  const app = await harness(async () => {
    if (step++ === 0)
      return {
        model: 'fixture',
        content: '',
        toolCalls: [
          {
            id: 'ready',
            type: 'function',
            function: {
              name: 'research_candidates_save',
              arguments: JSON.stringify({ taskId, input: entry() }),
            },
          },
        ],
      };
    await check();
    return done;
  });
  taskId = app.task.id;
  let observed = false;
  check = async () => {
    const source = (await app.sources.list())[0]!;
    assert.equal((await app.sources.items(source.id)).length, 3);
    assert.equal(source.enabled, true);
    assert.equal((await app.service.get(taskId)).runs[0]!.status, 'running');
    observed = true;
  };
  try {
    assert.equal(
      (await app.settle((await app.service.start(taskId)).id)).status,
      'succeeded',
    );
    assert.equal(observed, true);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a failed collector preview preserves an observed candidate and its diagnostic for the next model turn', async () => {
  let step = 0;
  const app = await harness(async (request) => {
    if (step++ === 0)
      return {
        ...done,
        content: '',
        toolCalls: [
          {
            id: 'preview',
            type: 'function',
            function: {
              name: 'sources_preview',
              arguments: JSON.stringify({
                input: {
                  ...definition(),
                  code: 'export default async function () { throw new Error("test-only"); }',
                },
              }),
            },
          },
        ],
      };
    const evidence = JSON.parse(request.messages.at(-1)!.content).savedEvidence;
    assert.equal(evidence.candidates[0].status, 'failed');
    assert.ok(evidence.candidates[0].errorCode);
    return done;
  });
  try {
    const result = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.status, 'partial');
    assert.equal(result.details.findings?.[0]?.name, definition().name);
    assert.equal(result.details.findings?.[0]?.status, 'failed');
    assert.equal((await app.sources.list()).length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('overlapping ledger pages cannot manufacture discovery progress', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    const current = step++;
    if (current < 3)
      return toolResponse('research_tasks_get', {
        taskId,
        limit: current === 0 ? 2 : 1,
        offset: current === 1 ? 1 : 0,
      });
    if (current === 3) {
      const state = JSON.parse(request.messages.at(-1)!.content);
      assert.equal(state.continuationReview?.reason, 'stagnation');
    }
    return done;
  });
  taskId = app.task.id;
  try {
    for (let i = 0; i < 2; i++)
      await app.service.saveCandidate(taskId, {
        ...entry(),
        url: `https://example.com/pending-${i}`,
        name: `Pending ${i}`,
        status: 'pending',
        definition: undefined,
      });
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(
      run.details.steps.filter(
        (s) => s.tool === 'continuation_review' && s.target === 'stagnation',
      ).length,
      1,
    );
    assert.equal(run.sourceIds.length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('collector execution diagnostics distinguish a valid definition from argument errors', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('sources_preview', {
        input: {
          ...definition(),
          code: `import type {CollectorContext} from '@omniweaver/collector-sdk';
        export default async function(ctx:CollectorContext) {
          return ctx.fail('SOURCE_SCHEMA_CHANGED', 'Expected article-list entries; observed none.');
        }`,
        },
      });
    if (step === 2) {
      const feedback = JSON.parse(
        request.messages.find((m) => m.role === 'tool')!.content,
      );
      assert.equal(feedback.error, 'SOURCE_SCHEMA_CHANGED');
      assert.equal(
        feedback.diagnostic,
        'Expected article-list entries; observed none.',
      );
      assert.match(feedback.nextAction, /passed input validation/);
      assert.doesNotMatch(
        feedback.nextAction,
        /Use sources_preview with input containing/,
      );
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    }
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.findings?.[0]?.status, 'integrated');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('compiler feedback lets discovery correct a collector and integrate it in the same pass', async () => {
  let step = 0;
  let taskId = '';
  const broken = {
    ...definition(),
    code:
      'export default async function () { const count: number = "wrong"; return []; }\n/*' +
      'collector investigation '.repeat(180) +
      '*/',
  };
  const app = await harness(async (request) => {
    if (step++ === 0)
      return {
        ...done,
        content: '',
        toolCalls: [
          {
            id: 'bad-preview',
            type: 'function',
            function: {
              name: 'sources_preview',
              arguments: JSON.stringify({ input: broken }),
            },
          },
        ],
      };
    if (step === 2) {
      const feedback = JSON.parse(
        request.messages.find((message) => message.role === 'tool')!.content,
      );
      assert.equal(feedback.error, 'TYPE_ERROR');
      assert.match(feedback.diagnostic, /not assignable/);
      assert.match(
        feedback.nextAction,
        /Correct the previous complete collector/,
      );
      const authored = request.messages.find((message) =>
        message.tool_calls?.some((call) => call.id === 'bad-preview'),
      )!;
      assert.equal(
        JSON.parse(authored.tool_calls![0]!.function.arguments).input.code,
        broken.code,
      );
      const evidence = JSON.parse(
        request.messages.at(-1)!.content,
      ).savedEvidence;
      assert.equal(evidence.candidates[0].errorCode, 'TYPE_ERROR');
      assert.equal(
        (await app.store.candidate(taskId, definition().url))?.definition?.code,
        broken.code,
      );
      return {
        ...done,
        content: '',
        toolCalls: [
          {
            id: 'corrected',
            type: 'function',
            function: {
              name: 'research_candidates_save',
              arguments: JSON.stringify({ taskId, input: entry() }),
            },
          },
        ],
      };
    }
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.findings?.[0]?.status, 'integrated');
    assert.equal((await app.sources.get(run.sourceIds[0]!))?.enabled, true);
    assert.equal((await app.sources.items(run.sourceIds[0]!)).length, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('compiler checkpoint survives history eviction and restores research tools after correction', async () => {
  let step = 0;
  let taskId = '';
  const broken = {
    ...definition(),
    code: 'export default async function () { const n: number = "bad"; return []; }',
  };
  const app = await harness(async (request) => {
    step++;
    const state = JSON.parse(request.messages.at(-1)!.content);
    const names = request.tools?.map((tool) => tool.function.name) ?? [];
    if (step === 1) return toolResponse('sources_preview', { input: broken });
    if (step <= 9) {
      assert.equal(state.collectorCheckpoint.definition.code, broken.code);
      assert.match(
        state.collectorCheckpoint.feedback.diagnostic,
        /not assignable/,
      );
      assert.equal(names.includes('research_open_page'), false);
      assert.equal(names.includes('sources_preview'), true);
      if (step < 9)
        return toolResponse('research_tasks_get', {
          taskId,
          limit: 1,
          offset: step - 2,
        });
      assert.equal(
        request.messages.some((m) =>
          m.tool_calls?.some((c) => c.function.name === 'sources_preview'),
        ),
        false,
      );
      return toolResponse('sources_preview', { input: definition() });
    }
    assert.equal(names.includes('research_open_page'), true);
    if (step === 10) {
      assert.equal(state.collectorCheckpoint.typeError, false);
      assert.equal(state.collectorCheckpoint.feedback.itemCount, 3);
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    }
    assert.equal(state.collectorCheckpoint, undefined);
    return done;
  });
  taskId = app.task.id;
  try {
    for (let i = 0; i < 7; i++)
      await app.service.saveCandidate(taskId, {
        ...entry(),
        url: `https://example.com/pending/${i}`,
        status: 'pending',
      });
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(
      run.details.findings?.find((c) => c.url === definition().url)?.status,
      'integrated',
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('parking a compiler failure with its full draft releases authoring focus without losing the draft', async () => {
  let step = 0;
  const broken = {
    ...definition(),
    code: 'export default async function () { const n: number = "bad"; return []; }',
  };
  const app = await harness(async (request) => {
    const state = JSON.parse(request.messages.at(-1)!.content);
    const names = request.tools?.map((tool) => tool.function.name) ?? [];
    if (step++ === 0) return toolResponse('sources_preview', { input: broken });
    if (step === 2) {
      assert.equal(state.collectorCheckpoint.typeError, true);
      assert.equal(names.includes('research_open_page'), false);
      return toolResponse('research_candidates_save', {
        input: { ...entry(), status: 'pending', definition: broken },
      });
    }
    assert.equal(state.collectorCheckpoint, undefined);
    assert.equal(names.includes('research_open_page'), true);
    if (step === 3)
      return toolResponse('research_open_page', {
        url: 'https://independent.example/essays',
        purpose: 'Investigate another channel',
      });
    return done;
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 0);
    assert.equal(
      (await app.store.candidate(app.task.id, broken.url))?.definition?.code,
      broken.code,
    );
    assert.ok(
      run.details.steps.some(
        (s) =>
          s.tool === 'research_open_page' &&
          s.target?.includes('independent.example'),
      ),
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('closing a partial pass retains authoritative collection and repeat evidence', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    if (request.messages[0]?.content.startsWith('Close the research pass.')) {
      const evidence = JSON.parse(request.messages[1]!.content).hostFindings[0];
      assert.equal(evidence.status, 'integrated');
      assert.equal(evidence.verification.persistedItems, 3);
      assert.equal(evidence.verification.identityStable, true);
      assert.notEqual(
        evidence.verification.collectionRunId,
        evidence.verification.repeatRunId,
      );
      return done;
    }
    if (step++ === 0)
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    return toolResponse('sources_create', definition());
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.errorCode, 'RESEARCH_NO_PROGRESS');
    const proof = run.details.findings![0]!.verification!;
    const runs = await app.sources.runs(run.sourceIds[0]!);
    assert.deepEqual(
      new Set([proof.collectionRunId, proof.repeatRunId]),
      new Set(runs.map((r) => r.id)),
    );
    assert.equal(proof.previewItems, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('large preview bodies remain bounded structured evidence with counts for every sampled article', async () => {
  let step = 0;
  const app = await harness(async (request) => {
    if (step++ === 0)
      return {
        ...done,
        content: '',
        toolCalls: [
          {
            id: 'large-preview',
            type: 'function',
            function: {
              name: 'sources_preview',
              arguments: JSON.stringify({ input: definition() }),
            },
          },
        ],
      };
    const feedback = JSON.parse(
      request.messages.find((message) => message.role === 'tool')!.content,
    );
    assert.equal(feedback.itemCount, 5);
    assert.equal(feedback.items.length, 3);
    assert.equal(feedback.samplesTruncated, true);
    assert.equal(feedback.items[2].externalId, '3');
    assert.equal(feedback.items[2].textCharacters, 20000);
    assert.equal(feedback.items[2].managedResources, 1);
    assert.deepEqual(feedback.coverage, {
      items: 5,
      textBodies: 5,
      richBodies: 3,
      textOnlyBodies: 2,
      managedResourceRefs: 3,
    });
    assert.ok(JSON.stringify(feedback).length < 10000);
    return done;
  });
  app.sources.preview = async () => ({
    items: [1, 2, 3, 4, 5].map((i) => ({
      externalId: String(i),
      title: 'Article ' + i,
      url: 'https://example.com/' + i,
      content: 'a'.repeat(20000),
      ...(i <= 3
        ? {
            contentHtml:
              '<img data-asset-id="' +
              'a'.repeat(64) +
              '">' +
              '<p>Text</p>'.repeat(1000),
          }
        : {}),
    })),
    logs: [],
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(step, 3);
    assert.equal(run.details.findings![0]!.previewCoverage!.richBodies, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('changing preview log timestamps does not keep an empty investigation running', async () => {
  let attempts = 0;
  const app = await harness(async (request) => {
    if (request.toolChoice === 'none') return done;
    attempts++;
    return {
      ...done,
      content: '',
      toolCalls: [
        {
          id: String(attempts),
          type: 'function',
          function: {
            name: 'sources_preview',
            arguments: JSON.stringify({
              input: {
                ...definition(),
                code: 'export default async function (ctx) { await ctx.log(Date.now()); return []; }',
              },
            }),
          },
        },
      ],
    };
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.errorCode, 'RESEARCH_NO_PROGRESS');
    assert.equal(attempts, 5);
    assert.equal(
      run.details.steps.filter(
        (step) =>
          step.tool === 'continuation_review' && step.target === 'stagnation',
      ).length,
      1,
    );
    assert.equal(run.details.findings?.length, 1);
    assert.equal(run.sourceIds.length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('feedback tables seed planning and article citations feed scoped discovery while unrelated data stays denied', async () => {
  let step = 0;
  let sourceId = '';
  let taskId = '';
  const app = await harness(
    async (request) => {
      switch (step++) {
        case 0:
          return toolResponse('table_rows_list', {
            tableId: 'source_feedback',
            orderBy: { field: 'quality', direction: 'desc' },
          });
        case 1: {
          const result = JSON.parse(
            request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
          );
          assert.equal(result.items[0].value.quality, 96);
          assert.ok(
            result.observedLinks.includes('https://adjacent.example/research'),
          );
          return toolResponse('items_list', { sourceId, includeContent: true });
        }
        case 2: {
          const result = JSON.parse(
            request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
          );
          assert.ok(
            result.observedLinks.includes('https://citation.example/essays'),
          );
          return toolResponse('research_candidates_save', {
            taskId,
            input: {
              ...entry(),
              url: 'https://citation.example/essays',
              name: 'Citation channel',
              status: 'pending',
              definition: undefined,
            },
          });
        }
        case 3:
          return {
            ...done,
            content: '',
            toolCalls: [
              ...toolResponse('table_rows_list', {
                tableId: 'unrelated_private',
              }).toolCalls!,
              ...toolResponse('items_list', { sourceId: randomUUID() })
                .toolCalls!,
              ...toolResponse('research_tasks_get', { taskId: randomUUID() })
                .toolCalls!,
            ],
          };
        default:
          return done;
      }
    },
    async (request) => {
      const input = JSON.parse(request.messages[1]!.content);
      assert.equal(input.contextEvidence.length, 1);
      assert.equal(input.contextEvidence[0].target, 'source_feedback');
      assert.equal(input.contextEvidence[0].sample.items[0].value.quality, 96);
      assert.ok(
        input.contextEvidence[0].links.includes(
          'https://adjacent.example/research',
        ),
      );
      return {
        ...done,
        content: JSON.stringify({
          question: 'Follow quality evidence and independent channels',
          searches: [
            {
              query: 'original channels',
              url: 'https://example.com/search?q=channels',
              purpose: 'Independent exploration alongside feedback',
            },
          ],
        }),
      };
    },
  );
  taskId = app.task.id;
  try {
    await app.tables.save({
      id: 'source_feedback',
      title: 'Quality evidence',
      schema: {
        type: 'object',
        properties: { quality: { type: 'number' }, url: { type: 'string' } },
      },
    });
    await app.tables.putRow('source_feedback', 'one', {
      quality: 96,
      url: 'https://adjacent.example/research',
    });
    const source = await app.sources.create({
      ...definition(),
      enabled: false,
      code: `export default async()=>[{externalId:'one',title:'Original',url:'https://example.com/one',content:'Original body',contentHtml:'<p>Original</p><a href="https://citation.example/essays">Reference</a>'}];`,
    });
    sourceId = source.id;
    await app.sources.run(sourceId);
    await app.service.save(
      {
        ...taskDefinition(app.task),
        sourceIds: [sourceId],
        contextTables: ['source_feedback'],
        budget: { ...app.task.budget, newSources: 0 },
      },
      taskId, (await app.store.get(taskId))!.revision,
    );
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded', JSON.stringify(run));
    assert.equal(run.details.contextEvidence?.length, 3);
    assert.equal(
      run.details.steps.filter((s) => s.errorCode === 'RESEARCH_SCOPE_DENIED')
        .length,
      3,
    );
    assert.ok(
      (await app.service.get(taskId)).candidates.some(
        (c) => c.url === 'https://citation.example/essays',
      ),
    );
    await assert.rejects(
      app.service.update(taskId, { contextTables: ['missing_table'] }, (await app.store.get(taskId))!.revision),
      { code: 'TABLE_NOT_FOUND' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('unavailable configured evidence stops discovery before model planning or external searches', async () => {
  let modelCalls = 0;
  const app = await harness(
    async () => {
      modelCalls++;
      return done;
    },
    async () => {
      modelCalls++;
      return done;
    },
  );
  try {
    await app.tables.save({
      id: 'source_feedback',
      title: 'Feedback',
      schema: { type: 'object', properties: { quality: { type: 'number' } } },
    });
    await app.service.update(app.task.id, {
      contextTables: ['source_feedback'],
    }, (await app.store.get(app.task.id))!.revision);
    const invoke = app.tools.invoke.bind(app.tools);
    app.tools.invoke = async (name, args, context) => {
      if (name === 'table_rows_list')
        throw new CollectionError('TABLE_NOT_FOUND');
      return invoke(name, args, context);
    };
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'partial');
    assert.equal(run.errorCode, 'TABLE_NOT_FOUND');
    assert.equal(modelCalls, 0);
    assert.equal(run.details.pages?.length, 0);
    assert.equal(run.details.steps[0]?.target, 'source_feedback');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an early conclusion continues through paginated candidates and verifies the next channel', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    switch (step++) {
      case 0:
        return done;
      case 1: {
        assert.ok(
          JSON.parse(request.messages.at(-1)!.content).continuationReview,
        );
        return toolResponse('research_tasks_get', {
          taskId,
          offset: 20,
          limit: 20,
        });
      }
      case 2: {
        const ledger = JSON.parse(
          request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
        );
        assert.equal(ledger.candidates.length, 1);
        assert.equal(ledger.candidates[0].name, 'Example · Essays');
        assert.equal(ledger.nextOffset, null);
        return toolResponse('research_candidates_save', {
          taskId,
          input: entry(),
        });
      }
      default:
        return done;
    }
  });
  taskId = app.task.id;
  try {
    await app.service.saveCandidate(taskId, {
      ...entry(),
      status: 'pending',
      definition: undefined,
    });
    for (let i = 0; i < 20; i++)
      await app.service.saveCandidate(taskId, {
        ...entry(),
        url: `https://pending.example/${i}`,
        name: `Unresolved ${i}`,
        status: 'pending',
        definition: undefined,
      });
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { ...app.task.budget, newSources: 1 },
      },
      taskId, (await app.store.get(taskId))!.revision,
    );
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 1);
    assert.equal(
      run.details.steps.filter((s) => s.tool === 'continuation_review').length,
      1,
    );
    assert.equal((await app.sources.get(run.sourceIds[0]!))?.enabled, true);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

for (const malformed of [false, true])
  test(
    'an empty frontier gets an independent exploration review' +
      (malformed
        ? ' after correcting malformed output'
        : ' before early conclusion'),
    async () => {
      let formatCorrected = false;
      let step = 0;
      const next = {
        ...entry(),
        url: 'https://independent.example/essays',
        definition: {
          ...definition(),
          url: 'https://independent.example/essays',
        },
      };
      const app = await harness(async (request) => {
        if (request.toolChoice === 'none') {
          assert.equal(malformed, true);
          assert.equal(request.tools, undefined);
          formatCorrected = true;
          return done;
        }
        switch (step++) {
          case 0:
            return toolResponse('research_open_page', {
              url: 'https://blocked.example/channel',
              purpose: 'Inspect another channel',
            });
          case 1:
            return malformed
              ? { ...done, content: 'Observed channel evidence without JSON' }
              : done;
          case 2: {
            const review = JSON.parse(
              request.messages.at(-1)!.content,
            ).continuationReview;
            assert.equal(review.strategy, 'expand_frontier');
            assert.deepEqual(review.unfinished, []);
            return toolResponse('research_open_page', {
              url: next.url,
              purpose: 'Follow an independent public channel',
            });
          }
          case 3:
            return toolResponse('research_candidates_save', { input: next });
          default:
            return done;
        }
      });
      const invoke = app.tools.invoke.bind(app.tools);
      app.tools.invoke = async (name, args, ctx) =>
        name === 'research_open_page'
          ? {
              url: String((args as { url: string }).url),
              title: 'Observed channel',
              text: 'Public channel evidence',
              links: [],
            }
          : invoke(name, args, ctx);
      try {
        await app.service.save(
          {
            ...taskDefinition(app.task),
            budget: { timeoutSeconds: 120, newSources: 1 },
          },
          app.task.id, (await app.store.get(app.task.id))!.revision,
        );
        const run = await app.settle((await app.service.start(app.task.id)).id);
        assert.equal(run.status, 'succeeded');
        assert.equal(run.sourceIds.length, 1);
        assert.equal(formatCorrected, malformed);
        assert.equal(
          run.details.steps.filter((s) => s.tool === 'continuation_review')
            .length,
          1,
        );
        assert.equal((await app.sources.items(run.sourceIds[0]!)).length, 3);
      } finally {
        await app.service.close();
        await app.db.close();
      }
    },
  );

test('empty-frontier exploration is bounded and respects a zero integration budget', async () => {
  for (const newSources of [0, 1]) {
    let turns = 0;
    const app = await harness(async () =>
      turns++ === 0
        ? toolResponse('research_open_page', {
            url: 'https://blocked.example/channel',
            purpose: 'Inspect the last known path',
          })
        : done,
    );
    const invoke = app.tools.invoke.bind(app.tools);
    app.tools.invoke = async (name, args, ctx) =>
      name === 'research_open_page'
        ? {
            url: String((args as { url: string }).url),
            title: 'Observed channel',
            text: 'Public channel evidence',
            links: [],
          }
        : invoke(name, args, ctx);
    try {
      await app.service.save(
        {
          ...taskDefinition(app.task),
          budget: { timeoutSeconds: 120, newSources },
        },
        app.task.id, (await app.store.get(app.task.id))!.revision,
      );
      const run = await app.settle((await app.service.start(app.task.id)).id);
      assert.equal(run.status, 'succeeded');
      assert.equal(run.sourceIds.length, 0);
      assert.equal(turns, newSources === 0 ? 2 : 3);
      assert.equal(
        run.details.steps.filter((s) => s.tool === 'continuation_review')
          .length,
        newSources === 0 ? 0 : 1,
      );
    } finally {
      await app.service.close();
      await app.db.close();
    }
  }
});

test('a later pass can follow articles of a previously verified channel without manually rebinding it', async () => {
  let sourceId = '';
  let reads = 0;
  let plannedSamples = 0;
  const app = await harness(
    async (request) => {
      if (!sourceId) return done;
      if (reads++ === 0)
        return toolResponse('items_list', { sourceId, includeContent: true });
      const result = JSON.parse(
        request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
      );
      assert.equal(result.items.length, 3);
      return done;
    },
    async (request) => {
      if (sourceId) {
        const planning = JSON.parse(request.messages.at(-1)!.content);
        const evidence = planning.contextEvidence.find(
          (row: { target: string }) => row.target === sourceId,
        );
        assert.equal(evidence.tool, 'items_list');
        assert.equal(evidence.sample.items.length, 2);
        assert.ok(evidence.links.includes('https://neighbor.example/essays'));
        plannedSamples++;
      }
      return {
        ...done,
        content: JSON.stringify({
          question: 'Follow observed publications',
          searches: [
            {
              query: 'original essays',
              url: 'https://example.com/search',
              purpose: 'Inspect independent channels',
            },
          ],
        }),
      };
    },
  );
  try {
    const candidate = entry();
    candidate.definition.code = candidate.definition.code.replace(
      "content:'Original full article body '+i",
      "content:'Original full article body '+i,contentHtml:'<p>'+ 'x'.repeat(4000)+'</p><a href=\"https://neighbor.example/essays\">Observed citation</a>'",
    );
    await app.service.saveCandidate(app.task.id, candidate);
    const first = await app.settle((await app.service.start(app.task.id)).id);
    sourceId = first.sourceIds[0]!;
    assert.deepEqual((await app.service.get(app.task.id)).task.sourceIds, []);
    for (let pass = 0; pass < 4; pass++) {
      reads = 0;
      const next = await app.settle((await app.service.start(app.task.id)).id);
      assert.equal(next.status, 'succeeded');
      assert.equal(next.details.contextEvidence?.[0]?.target, sourceId);
      assert.equal(next.sourceIds.length, 0);
    }
    assert.equal(plannedSamples, 4);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('the current host inventory permits exact channel reuse without re-opening it or granting unobserved ready sources', async () => {
  let sourceId = '';
  let taskId = '';
  let step = 0;
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_candidates_save', {
        taskId,
        input: {
          ...entry(),
          name: 'Known channel',
          url: 'https://existing.example/notes',
          status: 'pending',
          definition: undefined,
        },
      });
    const result = JSON.parse(
      request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
    );
    assert.equal(result.sourceId, sourceId);
    assert.equal(result.alreadyCollected, false);
    return done;
  });
  taskId = app.task.id;
  try {
    const source = await app.sources.create({
      ...definition(),
      name: 'Known channel',
      url: 'https://existing.example/notes',
      enabled: false,
    });
    sourceId = source.id;
    const inventory = app.sources.list.bind(app.sources);
    app.sources.list = async () => {
      const sources = await inventory();
      return [
        { ...sources[0]!, id: randomUUID(), type: 'report', url: '' },
        ...sources,
      ];
    };
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 0);
    assert.equal((await app.sources.get(sourceId))?.enabled, false);
    assert.equal(run.details.findings?.[0]?.itemsOrigin, 'existing');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

for (const failureCode of ['BROWSER_TIMEOUT', 'RESEARCH_SELECTOR_NOT_FOUND'])
  test(
    'repeated ' +
      failureCode +
      ' reuses failure evidence instead of spending the pass on the same request',
    async () => {
      let requests = 0;
      let turns = 0;
      const app = await harness(async (request) =>
        request.toolChoice === 'none'
          ? done
          : toolResponse('research_open_page', {
              url: 'https://failing.example/news',
              purpose: `Attempt ${turns++}`,
            }),
      );
      const invoke = app.tools.invoke.bind(app.tools);
      app.tools.invoke = async (name, args, ctx) => {
        if (
          name === 'research_open_page' &&
          (args as { url?: string }).url === 'https://failing.example/news'
        ) {
          requests++;
          throw new CollectionError(failureCode);
        }
        return invoke(name, args, ctx);
      };
      try {
        const run = await app.settle((await app.service.start(app.task.id)).id);
        assert.equal(run.errorCode, 'RESEARCH_NO_PROGRESS');
        assert.equal(requests, 2);
        assert.equal(turns, 3);
        assert.equal(run.details.steps.at(-1)?.reused, true);
        assert.equal(run.details.steps.at(-1)?.errorCode, failureCode);
      } finally {
        await app.service.close();
        await app.db.close();
      }
    },
  );

test('invalid candidate fields return actionable schema diagnostics and can be corrected in the same pass', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_candidates_save', {
        taskId,
        input: { ...entry(), contentKind: 'document' },
      });
    if (step === 2) {
      const result = JSON.parse(
        request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
      );
      assert.equal(result.error, 'INVALID_ARGUMENT');
      assert.ok(
        result.invalidFields.some(
          (issue: { path: string }) => issue.path === 'contentKind',
        ),
      );
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    }
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 1);
    assert.ok(
      run.details.steps.some((s) => s.errorCode === 'INVALID_ARGUMENT'),
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a verified source supplies an observed citation that leads to another verified source in the same pass', async () => {
  let step = 0;
  let taskId = '';
  let firstSource = '';
  const first = entry();
  first.definition.code = first.definition.code.replace(
    "content:'Original full article body '+i",
    "content:'Original full article body '+i,contentHtml:'<p>Original article</p><a href=\"https://complement.example/essays\">Reference</a>'",
  );
  const second = {
    ...entry(),
    name: 'Complementary channel',
    url: 'https://complement.example/essays',
    definition: {
      ...definition(),
      name: 'Complementary channel',
      url: 'https://complement.example/essays',
      code: definition().code.replaceAll(
        'https://example.com/essays',
        'https://complement.example/essays',
      ),
    },
  };
  const app = await harness(async (request) => {
    switch (step++) {
      case 0:
        return toolResponse('research_candidates_save', {
          taskId,
          input: first,
        });
      case 1: {
        const result = JSON.parse(
          request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
        );
        firstSource = result.sourceId;
        assert.ok(firstSource);
        return toolResponse('items_list', {
          sourceId: firstSource,
          includeContent: true,
        });
      }
      case 2: {
        const result = JSON.parse(
          request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
        );
        assert.ok(result.observedLinks.includes(second.url));
        return toolResponse('research_candidates_save', {
          taskId,
          input: { ...second, status: 'pending', definition: undefined },
        });
      }
      case 3:
        return toolResponse('research_open_page', {
          url: second.url,
          purpose: 'Verify the channel cited by the first source',
        });
      case 4:
        return toolResponse('research_candidates_save', {
          taskId,
          input: second,
        });
      default:
        return done;
    }
  });
  taskId = app.task.id;
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'research_open_page' &&
    (args as { url?: string }).url === second.url
      ? {
          url: second.url,
          title: second.name,
          text: 'Observed independent publisher with full original publications',
          links: [],
        }
      : invoke(name, args, ctx);
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 2);
    assert.equal(run.details.contextEvidence?.[0]?.target, firstSource);
    for (const id of run.sourceIds) {
      assert.equal((await app.sources.get(id))?.enabled, true);
      assert.equal((await app.sources.runs(id)).length, 2);
    }
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery resumes a complete saved draft while larger ledger pages remain compact', async () => {
  let taskId = '';
  let step = 0;
  const draft = {
    ...definition(),
    code:
      definition().code +
      '\n/*' +
      'retained authoring context '.repeat(850) +
      '*/',
  };
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_tasks_get', { taskId, limit: 1 });
    const result = JSON.parse(
      request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
    );
    if (step === 2) {
      assert.equal(result.candidates[0].hasDraft, true);
      assert.equal(result.candidates[0].definition.code, draft.code);
      return toolResponse('research_tasks_get', { taskId, limit: 20 });
    }
    assert.equal(result.candidates[0].hasDraft, true);
    assert.equal(result.candidates[0].definition, undefined);
    return done;
  });
  taskId = app.task.id;
  try {
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { ...app.task.budget, newSources: 0 },
      },
      taskId, (await app.store.get(taskId))!.revision,
    );
    await app.service.saveCandidate(taskId, {
      ...entry(),
      status: 'pending',
      definition: draft,
    });
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('candidate evidence checkpoints preserve unfinished drafts and allow explicit replacement', async () => {
  const app = await harness(async () => done);
  try {
    const first = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      status: 'pending',
    });
    const { definition: _definition, ...observation } = entry();
    await app.store.markCandidate(first.id, {
      status: 'failed',
      errorCode: 'TYPE_ERROR',
    });
    const checkpoint = await app.service.saveCandidate(app.task.id, {
      ...observation,
      status: 'pending',
      reason: 'New channel evidence, same unfinished collector',
    });
    assert.equal(checkpoint.id, first.id);
    assert.equal(
      checkpoint.reason,
      'New channel evidence, same unfinished collector',
    );
    assert.deepEqual(checkpoint.definition, first.definition);
    const replacement = {
      ...definition(),
      code: definition().code + '\n// corrected',
    };
    const corrected = await app.service.saveCandidate(app.task.id, {
      ...observation,
      status: 'pending',
      definition: replacement,
    });
    assert.equal(corrected.definition?.code, replacement.code);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('explicit existing-source links reconcile maintenance without rewriting or rebinding sources', async () => {
  const app = await harness(async () => done);
  try {
    const source = await app.sources.create({
      ...definition(),
      enabled: false,
    });
    const other = await app.sources.create({
      ...definition(),
      name: 'Separate channel',
      url: 'https://other.example/essays',
      enabled: false,
    });
    const input = {
      ...entry(),
      url: 'https://example.com/website',
      existingSourceId: source.id,
      status: 'pending',
    };
    const first = await app.service.saveCandidate(app.task.id, input);
    assert.equal(first.status, 'integrated');
    assert.equal(first.sourceId, source.id);
    assert.equal((await app.sources.runs(source.id)).length, 0);
    assert.equal((await app.sources.get(source.id))!.enabled, false);
    await app.store.markCandidate(first.id, {
      status: 'failed',
      errorCode: 'CALL_LIMIT',
    });
    const reconciled = await app.service.saveCandidate(app.task.id, {
      ...input,
      definition: { ...definition(), code: 'export default async () => [];' },
      reason: 'Maintenance verified this same source',
    });
    assert.equal(reconciled.status, 'integrated');
    assert.equal(reconciled.errorCode, null);
    assert.equal(reconciled.sourceRunId, null);
    assert.equal(reconciled.definition!.code, first.definition!.code);
    assert.equal(
      (await app.sources.get(source.id, true))!.code,
      definition().code,
    );
    await assert.rejects(
      app.service.saveCandidate(app.task.id, {
        ...input,
        existingSourceId: other.id,
      }),
      (error: unknown) =>
        error instanceof CollectionError && error.code === 'INPUT_CONFLICT',
    );
    await assert.rejects(
      app.store.saveCandidate(
        app.task.id,
        candidateInput.parse({ ...input, existingSourceId: other.id }),
        other.id,
      ),
      (error: unknown) =>
        error instanceof CollectionError && error.code === 'INPUT_CONFLICT',
    );
    assert.equal(
      (await app.store.candidate(app.task.id, input.url))!.sourceId,
      source.id,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('background explicit links stay in approved scope and empty existing sources are not collected samples', async () => {
  let step = 0;
  let taskId = '';
  let approved = '';
  let privateId = '';
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_candidates_save', {
        taskId,
        input: {
          ...entry(),
          definition: undefined,
          existingSourceId: privateId,
        },
      });
    const result = JSON.parse(
      request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
    );
    if (step === 2) {
      assert.equal(result.error, 'RESEARCH_SCOPE_DENIED');
      return toolResponse('research_candidates_save', {
        taskId,
        input: {
          ...entry(),
          definition: undefined,
          existingSourceId: approved,
        },
      });
    }
    assert.equal(result.sourceId, approved);
    assert.equal(result.alreadyCollected, false);
    return done;
  });
  taskId = app.task.id;
  try {
    approved = (
      await app.sources.create({
        ...definition(),
        url: 'https://example.com/feed',
        enabled: false,
      })
    ).id;
    privateId = (
      await app.sources.create({
        ...definition(),
        url: 'https://private.example/feed',
        enabled: false,
      })
    ).id;
    await app.service.save(
      { ...taskDefinition(app.task), sourceIds: [approved] },
      taskId, (await app.store.get(taskId))!.revision,
    );
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 0);
    assert.equal(run.details.findings?.[0]?.sourceId, approved);
    assert.equal((await app.sources.runs(approved)).length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('host verification paginates persisted articles beyond the first 100 rows', async () => {
  const app = await harness(async () => done);
  try {
    const candidate = entry();
    candidate.definition.code = candidate.definition.code.replace(
      '[1,2,3]',
      'Array.from({length:151},(_,i)=>i+1)',
    );
    await app.service.saveCandidate(app.task.id, candidate);
    const result = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.status, 'succeeded');
    assert.equal(
      (await app.sources.items(result.sourceIds[0]!, 100, 100)).length,
      51,
    );
    assert.match(result.summary, /151 persisted samples/);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('different publisher entry IDs may share one page URL without being treated as duplicate insertions', async () => {
  const app = await harness(async () => done);
  try {
    const candidate = entry();
    candidate.definition.code = candidate.definition.code.replace(
      "'https://example.com/essays/'+i",
      "'https://example.com/essays'",
    );
    await app.service.saveCandidate(app.task.id, candidate);
    const result = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.status, 'succeeded');
    assert.equal((await app.sources.items(result.sourceIds[0]!)).length, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an explicit investigation selector must match and returns its scoped text', async () => {
  const app = await harness(async () => done);
  const invoke = app.tools.invoke.bind(app.tools);
  let matched = false;
  app.tools.invoke = async (name, args, ctx) =>
    name === 'browser_evaluate'
      ? {
          matched,
          text: 'Selected publication body',
          html: '<article>Selected publication body</article>',
          links: [],
        }
      : invoke(name, args, ctx);
  try {
    await assert.rejects(
      app.service.openPage(
        {
          url: 'https://example.com/essays',
          purpose: 'Inspect body',
          selector: '.missing',
        },
        'fixture',
      ),
      { code: 'RESEARCH_SELECTOR_NOT_FOUND' },
    );
    matched = true;
    const page = await app.service.openPage(
      {
        url: 'https://example.com/essays',
        purpose: 'Inspect body',
        selector: 'article',
        includeHtml: true,
      },
      'fixture',
    );
    assert.equal(page.text, 'Selected publication body');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('public text resources paginate without a browser, preserve Unicode and versions, and omit response credentials', async () => {
  const prefix = 'globalThis.untrustedResourceExecuted = true;\n/*';
  let body =
    prefix +
    ' '.repeat((3 - (prefix.length % 3)) % 3) +
    'a😀'.repeat(25000) +
    '*/';
  let reads = 0;
  const app = await harness(
    async () => done,
    undefined,
    async (url, options, signal, useProxy) => {
      reads++;
      assert.equal(options.method, 'GET');
      assert.equal(options.maxBytes, 2 * 1024 * 1024);
      assert.equal(options.timeoutMs, 30000);
      assert.equal(options.headers, undefined);
      assert.equal(useProxy, true);
      assert.equal(signal.aborted, false);
      return {
        status: 200,
        url,
        headers: {
          'content-type': 'application/javascript',
          'set-cookie': 'PRIVATE_HEADER_SENTINEL',
        },
        setCookies: ['PRIVATE_COOKIE_SENTINEL'],
        body: Buffer.from(body),
      };
    },
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name.startsWith('browser_'))
      throw Error('RAW_RESOURCE_MUST_NOT_OPEN_BROWSER');
    return invoke(name, args, ctx);
  };
  try {
    let offset: number | null = 0,
      hash: string | undefined,
      complete = '';
    while (offset !== null) {
      const page = await app.service.openPage(
        {
          url: 'https://example.com/entry.js',
          purpose: 'Inspect a public script as data',
          format: 'text',
          offset,
          limit: 32000,
          contentHash: hash,
          useProxy: true,
        },
        'fixture',
      );
      assert.equal(page.resource!.offset, offset);
      assert.equal(page.resource!.totalChars, body.length);
      assert.equal(page.requests![0].contentType, 'application/javascript');
      assert.doesNotMatch(page.text, /[\uD800-\uDBFF]$/u);
      assert.doesNotMatch(
        JSON.stringify(page),
        /PRIVATE_HEADER_SENTINEL|PRIVATE_COOKIE_SENTINEL/,
      );
      hash = page.resource!.contentHash;
      complete += page.text;
      offset = page.resource!.nextOffset;
    }
    assert.equal(complete, body);
    assert.equal(reads, 3);
    assert.equal(Object.hasOwn(globalThis, 'untrustedResourceExecuted'), false);
    body += '\n';
    await assert.rejects(
      app.service.openPage(
        {
          url: 'https://example.com/entry.js',
          purpose: 'Continue reading',
          format: 'text',
          offset: 32000,
          contentHash: hash,
          useProxy: true,
        },
        'fixture',
      ),
      { code: 'RESEARCH_RESOURCE_CHANGED' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('text-resource reads preserve access policy and rate limits, reject binary and write arguments, and have no browser fallback', async () => {
  let mode = 'ok',
    reads = 0;
  const app = await harness(
    async () => done,
    undefined,
    async (url) => {
      reads++;
      if (mode === 'denied') throw new CollectionError('NETWORK_DENIED');
      return {
        status: mode === 'rate' ? 429 : 200,
        url,
        headers: {
          'content-type': mode === 'binary' ? 'image/png' : 'application/json',
        },
        setCookies: [],
        body: Buffer.from('PRIVATE_UPSTREAM_SENTINEL'),
      };
    },
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name.startsWith('browser_'))
      throw Error('RAW_RESOURCE_MUST_NOT_FALL_BACK');
    return invoke(name, args, ctx);
  };
  const input = {
    url: 'https://example.com/data',
    purpose: 'Inspect public data',
    format: 'text',
  };
  try {
    for (const [value, code] of [
      ['denied', 'NETWORK_DENIED'],
      ['rate', 'HTTP_STATUS_429'],
      ['binary', 'RESEARCH_RESOURCE_UNSUPPORTED'],
    ]) {
      mode = value;
      await assert.rejects(
        app.service.openPage(input, 'fixture'),
        (error: unknown) => {
          assert.ok(error instanceof CollectionError);
          assert.equal(error.code, code);
          assert.doesNotMatch(error.message, /PRIVATE_UPSTREAM_SENTINEL/);
          return true;
        },
      );
    }
    const before = reads;
    for (const invalid of [
      { ...input, method: 'POST' },
      { ...input, headers: { authorization: 'forbidden' } },
      { ...input, selector: 'main' },
      { url: input.url, purpose: input.purpose, offset: 4 },
    ])
      await assert.rejects(app.service.openPage(invalid, 'fixture'), {
        code: 'INVALID_ARGUMENT',
      });
    assert.equal(reads, before);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('research delivers a complete bounded text-resource slice to the model after tool-result compaction', async () => {
  let step = 0;
  const body = 'x'.repeat(18000) + ' IMPORTANT_NATIVE_TAIL';
  const app = await harness(
    async (request) => {
      if (step++ === 0)
        return toolResponse('research_open_page', {
          url: 'https://example.com/data.json',
          purpose: 'Read the observed native resource',
          format: 'text',
          limit: 20000,
        });
      const response = JSON.parse(
        request.messages.filter((message) => message.role === 'tool').at(-1)!
          .content,
      );
      assert.equal(response.text, body);
      assert.equal(response.resource.totalChars, body.length);
      assert.equal(response.resource.nextOffset, null);
      return done;
    },
    undefined,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': 'application/json' },
      setCookies: [],
      body: Buffer.from(body),
    }),
  );
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(step, 2);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('research retains distinct text-resource slices and their exact replay parameters without reopening an unchanged slice', async () => {
  let step = 0,
    reads = 0,
    hash: string | undefined;
  const url = 'https://example.com/entry.js';
  const app = await harness(
    async () => {
      if (step < 3) {
        const offset = step++ * 5;
        return toolResponse('research_open_page', {
          url,
          purpose: 'Inspect the next native data segment',
          format: 'text',
          offset,
          limit: 5,
          ...(offset && { contentHash: hash }),
        });
      }
      if (step++ === 3)
        return toolResponse('research_open_page', {
          url,
          purpose: 'Reuse the original slice',
          format: 'text',
          offset: 0,
          limit: 5,
        });
      return done;
    },
    undefined,
    async (target) => {
      reads++;
      return {
        status: 200,
        url: target,
        headers: { 'content-type': 'application/javascript' },
        setCookies: [],
        body: Buffer.from('SAME!SAME!TAIL!'),
      };
    },
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    const result = await invoke(name, args, ctx);
    if (
      name === 'research_open_page' &&
      (args as { format?: string }).format === 'text'
    )
      hash = (result as { resource: { contentHash: string } }).resource
        .contentHash;
    return result;
  };
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    const parts = (run.details.pages ?? []).filter((page) => page.url === url);
    assert.deepEqual(
      parts.map((page) => page.resource?.offset),
      [0, 5, 10],
    );
    assert.equal(parts.at(-1)?.text, 'TAIL!');
    assert.equal(reads, 3);
    assert.ok(
      run.details.steps.some(
        (step) =>
          step.tool === 'research_open_page' &&
          step.target === url &&
          step.reused,
      ),
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('research network evidence retains an early JSON endpoint and main response among asset traffic without forwarding bodies or headers', async () => {
  const app = await harness(async () => done);
  const records = [
    {
      url: 'https://example.com/essays',
      method: 'GET',
      status: 200,
      contentType: 'text/html',
    },
    {
      url: 'https://example.com/api/essays',
      method: 'GET',
      status: 200,
      contentType: 'application/json',
      body: 'PRIVATE_BODY_SENTINEL',
      headers: { cookie: 'PRIVATE_HEADER_SENTINEL' },
    },
    ...Array.from({ length: 98 }, (_, n) => ({
      url: 'https://assets.example/image-' + n,
      method: 'GET',
      status: 200,
      contentType: 'image/png',
    })),
  ];
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'browser_network_requests'
      ? records.slice(-Number((args as { limit: number }).limit))
      : invoke(name, args, ctx);
  try {
    const page = await app.service.openPage(
      {
        url: 'https://example.com/essays',
        purpose: 'Find the public list request',
      },
      'fixture',
    );
    assert.equal(page.networkRecordsObserved, 100);
    assert.equal(page.networkMayBeTruncated, true);
    assert.equal(page.requests!.length, 30);
    assert.equal(page.requests![0].url, 'https://example.com/essays');
    assert.equal(page.requests![1].url, 'https://example.com/api/essays');
    assert.equal(page.requests![1].contentType, 'application/json');
    assert.doesNotMatch(
      JSON.stringify(page),
      /PRIVATE_BODY_SENTINEL|PRIVATE_HEADER_SENTINEL/,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an HTTP fallback rate limit retains its classification instead of the preceding browser timeout', async () => {
  const app = await harness(
    async () => done,
    undefined,
    async (url) => ({
      status: 429,
      url,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from('PRIVATE_UPSTREAM_SENTINEL'),
    }),
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'browser_session_open')
      throw new CollectionError('BROWSER_TIMEOUT');
    return invoke(name, args, ctx);
  };
  try {
    await assert.rejects(
      app.service.openPage(
        { url: 'https://example.com/essays', purpose: 'Inspect publisher' },
        'fixture',
      ),
      { code: 'HTTP_STATUS_429' },
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('HTTP investigation fallback never substitutes the whole page for a missing explicit selector', async () => {
  const app = await harness(
    async () => done,
    undefined,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<title>Publication</title><body><nav>Navigation</nav><article><p>Selected publication body</p></article></body>',
      ),
    }),
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'browser_session_open')
      throw new CollectionError('BROWSER_TIMEOUT');
    return invoke(name, args, ctx);
  };
  try {
    await assert.rejects(
      app.service.openPage(
        {
          url: 'https://example.com/essays',
          purpose: 'Inspect body',
          selector: '.missing',
        },
        'fixture',
      ),
      { code: 'RESEARCH_SELECTOR_NOT_FOUND' },
    );
    const page = await app.service.openPage(
      {
        url: 'https://example.com/essays',
        purpose: 'Inspect body',
        selector: 'article',
      },
      'fixture',
    );
    assert.equal(page.text, 'Selected publication body');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('the discovery state retains exact inspected selectors and routes independently of chat excerpts', async () => {
  let step = 0;
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_open_page', {
        url: 'https://example.com/essays',
        purpose: 'Inspect body',
        selector: 'article',
        includeHtml: true,
        provider: 'chrome',
        useProxy: true,
      });
    const state = JSON.parse(request.messages.at(-1)!.content);
    const inspected = state.inspectedPages.find(
      (x: { request: { selector?: string } }) =>
        x.request.selector === 'article',
    );
    assert.equal(inspected.request.provider, 'chrome');
    assert.equal(inspected.request.useProxy, true);
    assert.equal(inspected.request.includeHtml, true);
    assert.equal(
      inspected.htmlChars,
      '<article>Original body</article>'.length,
    );
    return done;
  });
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'browser_evaluate'
      ? {
          matched: true,
          text: 'Original body',
          html: '<article>Original body</article>',
          links: [],
        }
      : invoke(name, args, ctx);
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('HTTP investigation preserves content inside forms, exposes ancestor structure and marks truncated HTML', async () => {
  let html =
    '<title>Publication</title><main><form class="search-results"><input value="private-form-value"><svg><path d="' +
    'x'.repeat(40000) +
    '"></path></svg><article class="result-card"><a href="/story">Publication title</a><p>Original publication body with enough factual context for the anonymous public-page fallback to inspect.</p></article></form></main>';
  const app = await harness(
    async () => done,
    undefined,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(html),
    }),
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'browser_session_open')
      throw new CollectionError('BROWSER_TIMEOUT');
    return invoke(name, args, ctx);
  };
  try {
    const page = await app.service.openPage(
      {
        url: 'https://example.com/search',
        purpose: 'Inspect result structure',
        includeHtml: true,
      },
      'fixture',
    );
    assert.match(page.html!, /<form class="search-results">/);
    assert.doesNotMatch(page.html!, /private-form-value|<svg/);
    assert.equal(page.htmlTruncated, false);
    assert.equal(page.htmlTotalChars, page.html!.length);
    const title = await app.service.openPage(
      {
        url: 'https://example.com/search',
        purpose: 'Find result parent',
        selector: 'a[href="/story"]',
        includeHtml: true,
      },
      'fixture',
    );
    assert.equal(title.text, 'Publication title');
    assert.equal(title.links[0]?.href, 'https://example.com/story');
    assert.deepEqual(title.ancestors?.[0], {
      tag: 'article',
      id: '',
      classes: ['result-card'],
    });
    html =
      '<title>Publication</title><main><article>' +
      'Body '.repeat(8000) +
      '</article></main>';
    const large = await app.service.openPage(
      {
        url: 'https://example.com/search',
        purpose: 'Inspect large region',
        selector: 'article',
        includeHtml: true,
      },
      'fixture',
    );
    assert.equal(large.html!.length, 32000);
    assert.equal(large.htmlTruncated, true);
    assert.ok(large.htmlTotalChars! > large.html!.length);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('stagnation review switches to an unfinished channel and completes host verification within the same pass', async () => {
  let taskId = '',
    stage = 'stalled',
    stalledReads = 0;
  const second = {
    ...entry(),
    url: 'https://example.com/second',
    name: 'Second channel',
    definition: { ...definition(), url: 'https://example.com/second' },
  };
  const app = await harness(async (request) => {
    if (request.toolChoice === 'none') return done;
    const state = JSON.parse(request.messages.at(-1)!.content);
    if (state.continuationReview?.reason === 'stagnation') {
      stage = 'opened';
      return toolResponse('research_open_page', {
        url: second.url,
        purpose: 'Switch to another observed channel',
      });
    }
    if (stage === 'opened') {
      stage = 'saved';
      return toolResponse('research_candidates_save', {
        taskId,
        input: second,
      });
    }
    if (stage === 'saved') return done;
    return toolResponse('research_open_page', {
      url: 'https://stalled.example/channel',
      purpose: 'Inspect the current path',
    });
  });
  taskId = app.task.id;
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'research_open_page') {
      const url = String((args as { url: string }).url);
      if (url.includes('stalled.example')) stalledReads++;
      return {
        url,
        title: 'Observed channel',
        text: 'Public channel body',
        links: [],
      };
    }
    return invoke(name, args, ctx);
  };
  try {
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { timeoutSeconds: 120, newSources: 1 },
      },
      taskId, (await app.store.get(taskId))!.revision,
    );
    for (const candidate of [
      {
        ...entry(),
        url: 'https://stalled.example/channel',
        status: 'pending',
        definition: undefined,
      },
      { ...second, status: 'pending' },
    ])
      await app.service.saveCandidate(taskId, candidate);
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 1);
    assert.equal(
      stalledReads,
      1,
      'unchanged cached evidence is not fetched again',
    );
    assert.equal(
      run.details.steps.filter(
        (x) => x.tool === 'continuation_review' && x.target === 'stagnation',
      ).length,
      1,
    );
    assert.equal((await app.sources.items(run.sourceIds[0]!)).length, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('stagnation recovery and independent expansion are bounded and retain an unchanged unfinished candidate', async () => {
  let turns = 0,
    reads = 0;
  const app = await harness(async (request) =>
    request.toolChoice === 'none'
      ? done
      : toolResponse('research_open_page', {
          url: 'https://stalled.example/channel',
          purpose: 'Repeated path ' + turns++,
        }),
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (
      name === 'research_open_page' &&
      String((args as { url: string }).url).includes('stalled.example')
    ) {
      reads++;
      return {
        url: 'https://stalled.example/channel',
        title: 'Channel',
        text: 'Unchanged public body',
        links: [],
      };
    }
    return invoke(name, args, ctx);
  };
  try {
    const candidate = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      url: 'https://stalled.example/channel',
      status: 'pending',
      definition: undefined,
    });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.errorCode, 'RESEARCH_NO_PROGRESS');
    assert.equal(turns, 7);
    assert.equal(reads, 1);
    assert.equal(
      run.details.steps.filter(
        (x) => x.tool === 'continuation_review' && x.target === 'stagnation',
      ).length,
      1,
    );
    assert.equal(
      run.details.steps.filter(
        (x) =>
          x.tool === 'continuation_review' &&
          x.target === 'independent_frontier',
      ).length,
      1,
    );
    assert.equal(
      (await app.store.candidates(app.task.id, 100)).find(
        (x) => x.id === candidate.id,
      )?.status,
      'pending',
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a stalled pending ledger receives one independent expansion instead of preventing another channel', async () => {
  let stage = 'stalled',
    expansions = 0;
  const next = {
    ...entry(),
    url: 'https://independent.example/essays',
    definition: { ...definition(), url: 'https://independent.example/essays' },
  };
  const app = await harness(async (request) => {
    if (request.toolChoice === 'none') return done;
    const state = JSON.parse(request.messages.at(-1)!.content);
    if (state.continuationReview?.strategy === 'expand_frontier') {
      expansions++;
      assert.ok(state.continuationReview.unfinished.length > 0);
      stage = 'opened';
      return toolResponse('research_open_page', {
        url: next.url,
        purpose: 'Follow a new independent publisher',
      });
    }
    if (stage === 'opened') {
      stage = 'saved';
      return toolResponse('research_candidates_save', { input: next });
    }
    if (stage === 'saved') return done;
    return toolResponse('research_open_page', {
      url: 'https://stalled.example/channel',
      purpose: 'Inspect an unchanged blocked path',
    });
  });
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'research_open_page'
      ? {
          url: String((args as { url: string }).url),
          title: 'Observed channel',
          text: 'Public channel evidence',
          links: [],
        }
      : invoke(name, args, ctx);
  try {
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { timeoutSeconds: 120, newSources: 1 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const blocked = await app.service.saveCandidate(app.task.id, {
      ...entry(),
      url: 'https://stalled.example/channel',
      status: 'pending',
      definition: undefined,
    });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 1);
    assert.equal(expansions, 1);
    assert.equal(
      (await app.store.candidates(app.task.id, 100)).find(
        (c) => c.id === blocked.id,
      )?.status,
      'pending',
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('ready-candidate verification returns compiler feedback for correction in the same pass', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_candidates_save', {
        taskId,
        input: {
          ...entry(),
          definition: {
            ...definition(),
            code: 'export default async function () { const value: number = "invalid"; return []; }',
          },
        },
      });
    if (step === 2) {
      const feedback = JSON.parse(
        request.messages.find((message) => message.role === 'tool')!.content,
      );
      assert.equal(feedback.errorCode, 'TYPE_ERROR');
      assert.match(feedback.diagnostic, /not assignable/);
      assert.equal(feedback.status, 'failed');
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    }
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    const finding = run.details.findings![0]!;
    assert.equal(finding.status, 'integrated');
    assert.equal(finding.diagnostic, undefined);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('repeat failures expose the failed run and correction previews reproduce unfinished work with scoped history', async () => {
  let step = 0;
  let taskId = '';
  let failedRunId = '';
  const broken = {
    ...definition(),
    code: `import type { CollectorContext } from '@omniweaver/collector-sdk';
      export default async function(ctx:CollectorContext) {
        const existing = await ctx.history.lookup(['1','2','3']);
        if(existing.length) return ctx.fail('SOURCE_MEDIA_INCOMPLETE','第六篇图片地址缺失：https://media.example/figure.svg');
        return [1,2,3].map(i=>({externalId:String(i),title:'Essay '+i,url:'https://example.com/essays/'+i,content:'Original full article body '+i}));
      }`,
  };
  const app = await harness(async (request) => {
    step++;
    if (step === 1)
      return toolResponse('research_candidates_save', {
        taskId,
        input: { ...entry(), definition: broken },
      });
    const feedback = JSON.parse(
      request.messages.findLast((m) => m.role === 'tool')!.content,
    );
    if (step === 2) {
      assert.equal(feedback.errorCode, 'SOURCE_MEDIA_INCOMPLETE');
      assert.equal(feedback.status, 'failed');
      failedRunId = feedback.sourceRunId;
      const run = await app.engine.store.getRun(failedRunId);
      assert.equal(run?.status, 'failed');
      assert.match(
        feedback.diagnostic,
        new RegExp(
          `Repeat collection run ${failedRunId} failed after committing 0 items`,
        ),
      );
      assert.match(
        feedback.diagnostic,
        /第六篇图片地址缺失：https:\/\/media\.example\/figure\.svg/,
      );
      return toolResponse('sources_preview', { input: broken });
    }
    if (step === 3) {
      assert.equal(feedback.error, 'SOURCE_MEDIA_INCOMPLETE');
      assert.match(feedback.diagnostic, /第六篇图片地址缺失/);
      return toolResponse('sources_preview', { input: definition() });
    }
    if (step === 4)
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    return done;
  });
  taskId = app.task.id;
  const preview = app.sources.preview.bind(app.sources);
  const previewIds: Array<string | undefined> = [];
  app.sources.preview = async (input, signal, id) => {
    previewIds.push(id);
    return preview(input, signal, id);
  };
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.ok(failedRunId, JSON.stringify({ step, run }));
    assert.equal(previewIds[0], undefined);
    assert.equal(previewIds[1], run.sourceIds[0]);
    assert.equal(previewIds[2], run.sourceIds[0]);
    assert.equal(run.details.findings![0]!.status, 'integrated');
    assert.equal(run.details.findings![0]!.diagnostic, undefined);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('host verification identifies a malformed item beyond the displayed sample and accepts correction', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('research_candidates_save', {
        taskId,
        input: {
          ...entry(),
          definition: {
            ...definition(),
            code: `export default async function () { return [1,2,3,4].map(i=>({externalId:String(i),title:i===4?'':'Essay '+i,url:'https://example.com/essays/'+i,content:'Original full article body '+i})); }`,
          },
        },
      });
    if (step === 2) {
      const feedback = JSON.parse(
        request.messages.find((message) => message.role === 'tool')!.content,
      );
      assert.equal(feedback.errorCode, 'RESEARCH_ITEMS_INVALID');
      assert.equal(feedback.diagnostic, 'items[3].title is missing or empty.');
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    }
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.findings![0]!.status, 'integrated');
    assert.equal(run.details.findings![0]!.diagnostic, undefined);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery rejects unmanaged article images before registration rather than trusting a successful extraction', async () => {
  for (const image of [
    'src="data:image/svg+xml;base64,PHN2Zy8+"',
    'src="https://media.example/figure.png"',
    'data-asset-id="invalid"',
  ]) {
    let step = 0;
    let taskId = '';
    let observed = false;
    const app = await harness(async (request) => {
      step++;
      if (step === 1)
        return toolResponse('sources_preview', {
          input: {
            ...definition(),
            code: `export default async()=>[{externalId:'1',title:'Article',url:'https://example.com/essays/1',content:'Original article body',contentHtml:${JSON.stringify('<p>Original article body</p><img ' + image + '>')}}];`,
          },
        });
      if (step === 2) {
        const feedback = JSON.parse(
          request.messages.findLast((m) => m.role === 'tool')!.content,
        );
        assert.equal(feedback.error, 'RESEARCH_MEDIA_INCOMPLETE');
        assert.match(
          feedback.diagnostic,
          /img\[0\].*managed data-asset-id.*assets.put/,
        );
        observed = true;
        return toolResponse('research_candidates_save', {
          taskId,
          input: { ...entry(), status: 'pending', definition: undefined },
        });
      }
      return done;
    });
    taskId = app.task.id;
    try {
      const run = await app.settle((await app.service.start(taskId)).id);
      assert.ok(observed);
      assert.equal(run.sourceIds.length, 0);
      assert.equal((await app.sources.list()).length, 0);
    } finally {
      await app.service.close();
      await app.db.close();
    }
  }
});

test('discovery preview validates every item before returning its shortened sample', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    if (step++ === 0)
      return toolResponse('sources_preview', {
        input: {
          ...definition(),
          code: `export default async function () { return [1,2,3,4].map(i=>({externalId:String(i),title:i===4?'':'Essay '+i,url:'https://example.com/essays/'+i,content:'Original full article body '+i})); }`,
        },
      });
    if (step === 2) {
      const feedback = JSON.parse(
        request.messages.find((message) => message.role === 'tool')!.content,
      );
      assert.equal(feedback.error, 'RESEARCH_ITEMS_INVALID');
      assert.equal(feedback.diagnostic, 'items[3].title is missing or empty.');
      return toolResponse('research_candidates_save', {
        taskId,
        input: entry(),
      });
    }
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.findings![0]!.status, 'integrated');
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('failed channel verification is bounded across preview and ready paths while another channel and the next pass can proceed', async () => {
  let step = 0,
    badPreviews = 0,
    secondPass = false;
  const other = definition();
  other.url = 'https://independent.example/essays';
  other.code = other.code.replaceAll('example.com', 'independent.example');
  const app = await harness(async (request) => {
    if (secondPass) return done;
    if (step++ < 3)
      return toolResponse('sources_preview', { input: definition() });
    if (step === 4)
      return toolResponse('research_candidates_save', { input: entry() });
    if (step === 5) {
      const feedback = JSON.parse(
        request.messages.filter((message) => message.role === 'tool').at(-1)!
          .content,
      );
      assert.equal(feedback.errorCode, 'RESEARCH_CANDIDATE_DEFERRED');
      const state = JSON.parse(request.messages.at(-1)!.content);
      assert.equal(state.collectorCheckpoint, undefined);
      return toolResponse('research_open_page', {
        url: other.url,
        purpose: 'Investigate an independent channel after the failed draft',
      });
    }
    if (step === 6)
      return toolResponse('research_candidates_save', {
        input: { ...entry(), url: other.url, definition: other },
      });
    return done;
  });
  const preview = app.sources.preview.bind(app.sources);
  app.sources.preview = async (input, signal) => {
    if (
      input &&
      typeof input === 'object' &&
      'url' in input &&
      input.url === definition().url
    ) {
      badPreviews++;
      if (!secondPass)
        throw new CollectionError(
          'SOURCE_SCHEMA_CHANGED',
          `Observed missing list region ${badPreviews}`,
        );
    }
    return preview(input, signal);
  };
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'research_open_page' && (args as { url: string }).url === other.url
      ? {
          url: other.url,
          title: 'Independent essays',
          text: 'Observed ongoing independent channel',
          links: [],
          via: 'browser',
        }
      : invoke(name, args, ctx);
  try {
    const first = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(badPreviews, 3);
    assert.equal(first.sourceIds.length, 1, JSON.stringify(first));
    assert.ok(
      first.details.findings!.some(
        (finding) => finding.errorCode === 'RESEARCH_CANDIDATE_DEFERRED',
      ),
    );
    assert.ok(
      (await app.store.candidate(app.task.id, definition().url))?.definition,
    );
    secondPass = true;
    await app.service.saveCandidate(app.task.id, entry());
    const next = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(badPreviews, 4);
    assert.equal(next.sourceIds.length, 1, JSON.stringify(next));
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a flattened preview gets field diagnostics and can be corrected without widening discovery scope', async () => {
  let step = 0;
  let feedback:
    | {
        error: string;
        invalidFields: { path: string }[];
        nextAction: string;
      }
    | undefined;
  const app = await harness(async (request) => {
    if (step++ === 0) return toolResponse('sources_preview', definition());
    if (step === 2) {
      feedback = JSON.parse(
        request.messages.filter((message) => message.role === 'tool').at(-1)!
          .content,
      );
      assert.equal((await app.sources.list()).length, 0);
      return toolResponse('sources_preview', { input: definition() });
    }
    if (step === 3)
      return toolResponse('research_candidates_save', { input: entry() });
    return done;
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 1, JSON.stringify(run));
    assert.equal(feedback?.error, 'INVALID_ARGUMENT');
    assert.ok(
      feedback?.invalidFields.some((field) => field.path === 'input'),
      JSON.stringify(feedback),
    );
    assert.match(feedback!.nextAction, /input: complete SourceInput/);
    assert.equal(run.details.findings![0]!.status, 'integrated');
    assert.equal(
      run.details.steps.filter((step) => step.errorCode === 'INVALID_ARGUMENT')
        .length,
      1,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('background research binds task scope without asking the model to repeat its ID', async () => {
  let step = 0;
  let taskId = '';
  const app = await harness(async (request) => {
    for (const name of ['research_candidates_save', 'research_tasks_get']) {
      const schema = request.tools!.find((tool) => tool.function.name === name)!
        .function.parameters;
      assert.equal(Object.hasOwn(schema.properties as object, 'taskId'), false);
      assert.equal((schema.required as string[]).includes('taskId'), false);
    }
    if (step++ === 0)
      return toolResponse('research_candidates_save', { input: entry() });
    if (step === 2) {
      const feedback = JSON.parse(
        request.messages.find((message) => message.role === 'tool')!.content,
      );
      assert.equal(feedback.taskId, taskId);
      assert.equal(feedback.status, 'integrated');
      return toolResponse('research_tasks_get', { limit: 1 });
    }
    const feedback = JSON.parse(
      request.messages.filter((message) => message.role === 'tool').at(-1)!
        .content,
    );
    assert.equal(feedback.candidates[0].url, definition().url);
    return done;
  });
  taskId = app.task.id;
  try {
    const run = await app.settle((await app.service.start(taskId)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(
      run.details.steps.some((step) => step.errorCode),
      false,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('ready-candidate verification does not expose a diagnostic from an arbitrary exception', async () => {
  for (const failure of [
    new Error('TYPE_ERROR: private upstream payload must remain hidden'),
    new CollectionError(
      'RESEARCH_ITEMS_INVALID',
      'private upstream payload must remain hidden',
    ),
  ]) {
    let step = 0;
    let taskId = '';
    const app = await harness(async () =>
      step++ === 0
        ? toolResponse('research_candidates_save', { taskId, input: entry() })
        : done,
    );
    taskId = app.task.id;
    app.sources.preview = async () => {
      throw failure;
    };
    try {
      const run = await app.settle((await app.service.start(taskId)).id);
      assert.equal(run.details.findings![0]!.status, 'failed');
      assert.equal(run.details.findings![0]!.diagnostic, undefined);
      assert.doesNotMatch(JSON.stringify(run), /private upstream payload/);
    } finally {
      await app.service.close();
      await app.db.close();
    }
  }
});

for (const initial of ['preview', 'ready'] as const) {
  test(`a ${initial} 429 stops same-origin discovery requests and ready commits until its cooldown expires`, async () => {
    const rateCode =
      initial === 'preview' ? 'HTTP_STATUS_429' : 'SOURCE_RATE_LIMITED';
    let step = 0;
    let previews = 0;
    const pages: string[] = [];
    const app = await harness(async (request) => {
      switch (step++) {
        case 0:
          return initial === 'preview'
            ? toolResponse('sources_preview', { input: definition() })
            : toolResponse('research_candidates_save', { input: entry() });
        case 1:
          assert.ok(JSON.stringify(request.messages).includes(rateCode));
          return toolResponse('sources_preview', {
            input: { ...definition(), code: definition().code + '\n// edited' },
          });
        case 2:
          assert.match(
            JSON.stringify(request.messages),
            /RESEARCH_RATE_LIMITED/,
          );
          return toolResponse('research_open_page', {
            url: 'https://example.com/another-path',
            purpose: 'Try another path on the rate-limited publisher',
            useProxy: true,
          });
        case 3:
          return toolResponse('research_candidates_save', { input: entry() });
        case 4:
          return toolResponse('research_candidates_save', {
            input: {
              ...entry(),
              status: 'pending',
              reason: '429; reassess later',
            },
          });
        case 5:
          return toolResponse('research_open_page', {
            url: 'https://independent.example/essays',
            purpose: 'Investigate a different publisher',
          });
        default:
          return done;
      }
    });
    app.sources.preview = async () => {
      previews++;
      throw new CollectionError(rateCode);
    };
    const invoke = app.tools.invoke.bind(app.tools);
    app.tools.invoke = async (name, args, ctx) => {
      if (name !== 'research_open_page') return invoke(name, args, ctx);
      const { url } = args as { url: string };
      pages.push(url);
      return {
        url: url.includes('/search') ? 'https://example.com/essays' : url,
        title: 'Publisher',
        text: 'Observed channel',
        links: [{ href: 'https://example.com/essays', text: 'Essays' }],
      };
    };
    try {
      for (let pass = 1; pass <= 2; pass++) {
        step = 0;
        const run = await app.settle((await app.service.start(app.task.id)).id);
        assert.equal(previews, pass);
        assert.equal(run.sourceIds.length, 0);
        assert.equal(
          run.details.steps.filter(
            (s) => s.errorCode === 'RESEARCH_RATE_LIMITED',
          ).length,
          3,
        );
        assert.ok(pages.includes('https://independent.example/essays'));
        assert.ok(!pages.includes('https://example.com/another-path'));
        assert.equal(
          (await app.store.candidate(app.task.id, entry().url))?.status,
          'pending',
        );
        if (pass === 1) {
          run.details.rateLimits = run.details.rateLimits?.map((limit) => ({
            ...limit,
            retryAt: new Date(Date.now() - 1000).toISOString(),
          }));
          await app.store.progress(run);
        }
      }
    } finally {
      await app.service.close();
      await app.db.close();
    }
  });
}

test('original-content review blocks creation, caches unchanged evidence, and accepts a corrected collector', async () => {
  let step = 0,
    reviews = 0;
  const corrected = definition();
  corrected.code = corrected.code.replace(
    "title:'Essay '+i,",
    "title:'Essay '+i,publishedAt:'2026-11-27T00:00:00.000Z',",
  );
  const app = await harness(
    async (request) => {
      if (step++ < 2)
        return toolResponse('sources_preview', { input: definition() });
      if (step === 3) {
        const response = JSON.parse(
          request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
        );
        assert.equal(response.error, 'RESEARCH_CONTENT_UNVERIFIED');
        assert.equal(response.contentReview.verdict, 'fail');
        assert.equal((await app.sources.list()).length, 0);
        return toolResponse('research_candidates_save', {
          input: { ...entry(), definition: corrected },
        });
      }
      return done;
    },
    undefined,
    undefined,
    async (request) => {
      reviews++;
      assert.equal(request.responseFormat, 'json_object');
      assert.equal(request.toolChoice, 'none');
      const input = JSON.parse(request.messages[1]!.content);
      return {
        ...done,
        content: JSON.stringify({
          verdict: input.collected.publishedAt ? 'pass' : 'fail',
          reason: input.collected.publishedAt
            ? 'Native date retained'
            : 'Native publication date was omitted',
        }),
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  );
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(reviews, 2);
    assert.equal(run.status, 'succeeded');
    assert.ok(
      run.details.steps.some(
        (step) => step.errorCode === 'RESEARCH_CONTENT_UNVERIFIED',
      ),
    );
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.findings![0]!.contentReview!.verdict, 'pass');
    assert.equal(run.details.findings![0]!.status, 'integrated');
    assert.ok(
      (await app.sources.items(run.sourceIds[0]!)).every(
        (item) => item.publishedAt,
      ),
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an empty independent review retries its format on the same evidence without changing the collector', async () => {
  let reviews = 0;
  const app = await harness(
    async () => done,
    undefined,
    undefined,
    async (request) => {
      reviews++;
      assert.equal(request.toolChoice, 'none');
      assert.equal(request.responseFormat, 'json_object');
      if (reviews === 1) return { ...done, content: '' };
      assert.equal(request.messages.length, 3);
      assert.match(
        request.messages.at(-1)!.content,
        /Reuse exactly the evidence/,
      );
      return {
        ...done,
        content: JSON.stringify({
          verdict: 'pass',
          reason: 'Native content matches',
        }),
      };
    },
  );
  try {
    await app.service.saveCandidate(app.task.id, entry());
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(reviews, 2);
    assert.equal(run.sourceIds.length, 1);
    assert.ok(
      run.details.steps.some(
        (step) =>
          step.tool === 'source_content_review_format_retry' &&
          step.target === 'EMPTY_RESPONSE',
      ),
    );
    assert.equal(
      (await app.sources.get(run.sourceIds[0]!, true))?.code,
      definition().code,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an invalid independent review retains the draft without creating a source or storing raw review text', async () => {
  const marker = 'private-review-payload-do-not-store';
  const app = await harness(
    async () => done,
    undefined,
    undefined,
    async () => ({ ...done, content: marker }),
  );
  try {
    await app.service.saveCandidate(app.task.id, entry());
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 0);
    assert.equal(run.details.findings![0]!.contentReview!.verdict, 'unknown');
    assert.equal(
      run.details.findings![0]!.errorCode,
      'RESEARCH_CONTENT_UNVERIFIED',
    );
    assert.ok(
      (await app.store.candidate(app.task.id, entry().url))!.definition,
    );
    assert.ok(!JSON.stringify(run).includes(marker));
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('structured-source verification does not demand article fidelity or invoke an article review', async () => {
  let reviews = 0;
  const app = await harness(
    async () => done,
    undefined,
    undefined,
    async () => {
      reviews++;
      throw Error('Article review must not run');
    },
  );
  try {
    await app.service.saveCandidate(app.task.id, {
      ...entry(false),
      contentKind: 'structured',
    });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 1);
    assert.equal(reviews, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a rate-limited main-page response blocks its origin without treating third-party 429 assets as a publisher limit', async () => {
  let step = 0;
  const opened: string[] = [];
  const app = await harness(async () => {
    if (step++ < 3)
      return toolResponse('research_open_page', {
        url:
          step === 1
            ? 'https://example.com/other'
            : `https://independent.example/page-${step}`,
        purpose: 'Inspect publisher evidence',
      });
    return done;
  });
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name !== 'research_open_page') return invoke(name, args, ctx);
    const { url } = args as { url: string };
    opened.push(url);
    return {
      url,
      title: 'Publisher',
      text: 'Observed public content',
      links: [],
      requests: [
        {
          url: url.includes('example.com')
            ? new URL(url).origin + new URL(url).pathname
            : 'https://asset.example/logo.png',
          status: 429,
        },
      ],
    };
  };
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(opened.length, 3);
    assert.ok(!opened.includes('https://example.com/other'));
    assert.ok(opened.includes('https://independent.example/page-2'));
    assert.ok(opened.includes('https://independent.example/page-3'));
    assert.equal(
      run.details.steps.filter((s) => s.errorCode === 'HTTP_STATUS_429').length,
      1,
    );
    assert.equal(
      run.details.steps.filter((s) => s.errorCode === 'RESEARCH_RATE_LIMITED')
        .length,
      1,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('original-content review distinguishes bounded excerpts from stored long-body truncation', async () => {
  let reviews = 0;
  const app = await harness(
    async () => done,
    undefined,
    undefined,
    async (request) => {
      reviews++;
      const input = JSON.parse(request.messages[1]!.content);
      assert.equal(input.collected.textCharacters, 30008);
      assert.equal(input.collected.text.length, 18000);
      assert.equal(input.collected.textTruncated, true);
      assert.equal(input.collected.textTail.offset, 24008);
      assert.ok(input.collected.textTail.text.endsWith(' END'));
      assert.equal(input.collected.htmlTruncated, true);
      assert.equal(input.original.textMayBeTruncated, true);
      assert.equal(input.original.htmlTruncated, true);
      assert.match(
        request.messages[0]!.content,
        /display limits, not collector defects/,
      );
      return {
        ...done,
        content: JSON.stringify({
          verdict: 'pass',
          reason: 'Visible regions match; host excerpts are bounded',
        }),
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'research_open_page'
      ? {
          url: (args as { url: string }).url,
          title: 'Essay',
          text: 'Original '.repeat(1500),
          html: '<p>' + 'Original '.repeat(2000) + '</p>',
          links: [],
          htmlTruncated: false,
        }
      : invoke(name, args, ctx);
  try {
    const source = definition();
    source.code =
      "export default async function(){return [{externalId:'long',url:'https://example.com/essays/long',title:'Essay',content:'HEAD'+'body '.repeat(6000)+' END',contentHtml:'<p>'+'body '.repeat(6000)+'</p>'}]}";
    await app.service.saveCandidate(app.task.id, {
      ...entry(),
      definition: source,
    });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(reviews, 1);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.findings![0]!.contentReview!.verdict, 'pass');
    assert.equal(
      (await app.sources.items(run.sourceIds[0]!))[0]!.content!.length,
      30008,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('failed previews followed by a model failure retain useful task memory and the current candidate blocker', async () => {
  let step = 0;
  const app = await harness(async () => {
    if (step++ === 0)
      return toolResponse('sources_preview', { input: definition() });
    throw new CollectionError('LLM_NETWORK_FAILED');
  });
  app.sources.preview = async () => {
    throw new CollectionError('SOURCE_BODY_MISSING');
  };
  try {
    const lesson =
      'Native release links are useful; keep an independent search route.';
    await app.store.memory(app.task.id, lesson, [
      'Follow the original citation',
    ]);
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.errorCode, 'LLM_NETWORK_FAILED');
    assert.equal(run.sourceIds.length, 0);
    assert.equal(run.details.findings![0]!.status, 'failed');
    const saved = (await app.service.get(app.task.id)).task;
    assert.equal(saved.summary, lesson);
    assert.ok(
      saved.nextActions.some((action) =>
        action.includes('SOURCE_BODY_MISSING'),
      ),
    );
    assert.ok(
      (await app.store.candidate(app.task.id, entry().url))!.definition,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('verification reports the complete persisted source after repeat collection discovers another article', async () => {
  const app = await harness(async () => done);
  try {
    const candidate = entry();
    candidate.definition.code = `import type {CollectorContext} from '@omniweaver/collector-sdk';export default async function(ctx:CollectorContext){const known=await ctx.history.lookup(['1']);const id=known.length?'2':'1';return [{externalId:id,url:'https://example.com/essays/'+id,title:'Essay '+id,content:'Original complete article '+id}]}`;
    await app.service.saveCandidate(app.task.id, candidate);
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.details.findings![0]!.verification!.persistedItems, 2);
    assert.equal(
      run.details.findings![0]!.verification!.persistedCoverage!.items,
      2,
    );
    assert.equal(run.details.findings![0]!.itemCount, 2);
    assert.equal((await app.sources.items(run.sourceIds[0]!)).length, 2);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a discovery pass corrects its own quarantined collector after a formal failure without spending another source slot', async () => {
  let turn = 0;
  let createdId: string | undefined;
  const broken = definition();
  broken.code = broken.code.replace(
    'function () {',
    "function (ctx: { mode: string }) { if (ctx.mode === 'run') throw new Error('Observed formal extraction defect');",
  );
  const app = await harness(async () => {
    if (turn++ === 0)
      return toolResponse('research_candidates_save', {
        input: { ...entry(), definition: broken },
      });
    if (turn === 2) {
      const candidate = await app.store.candidate(app.task.id, entry().url);
      assert.equal(candidate?.status, 'failed');
      createdId = candidate!.sourceId!;
      assert.equal((await app.sources.get(createdId))?.enabled, false);
      return done; // The host must continue correction even with no new-source slots.
    }
    if (turn === 3)
      return toolResponse('sources_preview', { input: definition() });
    if (turn === 4) {
      const candidate = await app.store.candidate(app.task.id, entry().url);
      assert.equal(candidate?.definition?.code, definition().code);
      return toolResponse('research_candidates_save', { input: entry() });
    }
    // Successful sources remain immutable to later candidate proposals.
    if (turn === 5) {
      const result = await app.service.saveCandidate(app.task.id, {
        ...entry(),
        definition: broken,
      });
      assert.equal(result.status, 'integrated');
      assert.equal(result.definition?.code, definition().code);
      return done;
    }
    return done;
  });
  try {
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { ...app.task.budget, newSources: 1 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 1, JSON.stringify(run));
    assert.equal(run.sourceIds[0], createdId);
    assert.ok(run.details.steps.some((s) => s.tool === 'continuation_review'));
    const candidate = await app.store.candidate(app.task.id, entry().url);
    assert.equal(candidate?.status, 'integrated');
    assert.equal(candidate?.definition?.code, definition().code);
    assert.equal((await app.sources.get(createdId!))?.code, definition().code);
    assert.equal((await app.sources.get(createdId!))?.enabled, true);
    assert.equal((await app.sources.items(createdId!)).length, 3);
    assert.equal((await app.sources.list()).length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a persisted-content rejection can be repaired in the same pass while preserving collected identities', async () => {
  let turn = 0;
  let storedIds: string[] = [];
  const corrected = definition();
  corrected.code = corrected.code.replace(
    "title:'Essay '+i,",
    "title:'Essay '+i,publishedAt:'2026-11-27T00:00:00.000Z',",
  );
  const broken = {
    ...corrected,
    code: corrected.code
      .replace('function () {', 'function (ctx: { mode: string }) {')
      .replace(
        "publishedAt:'2026-11-27T00:00:00.000Z'",
        "publishedAt:ctx.mode==='preview'?'2026-11-27T00:00:00.000Z':undefined",
      ),
  };
  const app = await harness(
    async (request) => {
      if (turn++ === 0)
        return toolResponse('research_candidates_save', {
          input: { ...entry(), definition: broken },
        });
      if (turn === 2) {
        const c = await app.store.candidate(app.task.id, entry().url);
        assert.equal(c?.errorCode, 'RESEARCH_CONTENT_UNVERIFIED');
        storedIds = (await app.sources.items(c!.sourceId!))
          .map((i) => i.id)
          .sort();
        assert.equal(storedIds.length, 3);
        return toolResponse('research_tasks_get', { limit: 1 });
      }
      if (turn === 3) {
        const feedback = JSON.parse(
          request.messages.filter((m) => m.role === 'tool').at(-1)!.content,
        );
        assert.equal(feedback.candidates[0].hasDraft, true);
        assert.equal(feedback.candidates[0].definition.code, broken.code);
        return toolResponse('research_candidates_save', {
          input: { ...entry(), definition: corrected },
        });
      }
      return done;
    },
    undefined,
    undefined,
    async (request) => ({
      ...done,
      content: JSON.stringify({
        verdict: JSON.parse(request.messages[1]!.content).collected.publishedAt
          ? 'pass'
          : 'fail',
        reason: 'Native publication date must be retained',
      }),
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  );
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 1, JSON.stringify(run));
    const c = await app.store.candidate(app.task.id, entry().url);
    assert.equal(c?.status, 'integrated');
    const items = await app.sources.items(c!.sourceId!);
    assert.deepEqual(items.map((i) => i.id).sort(), storedIds);
    assert.ok(items.every((i) => i.publishedAt));
    assert.equal((await app.sources.get(c!.sourceId!))?.enabled, true);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('an empty truncated authoring response resumes with tools and verifies a source instead of forcing a conclusion', async () => {
  let turns = 0;
  const app = await harness(async (request) => {
    turns++;
    if (turns === 1) return { ...done, content: '', finishReason: 'length' };
    if (turns === 2) {
      assert.ok(
        request.tools?.some(
          (t) => t.function.name === 'research_candidates_save',
        ),
      );
      assert.equal(request.maxTokens, 8192);
      assert.match(JSON.stringify(request.messages), /No action was executed/);
      return toolResponse('research_candidates_save', { input: entry() });
    }
    return done;
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 1);
    assert.equal(
      run.details.steps.filter((s) => s.tool === 'model_output_recovery')
        .length,
      1,
    );
    assert.equal(
      run.details.steps.filter((s) => s.tool === 'conclusion_format_correction')
        .length,
      0,
    );
    assert.equal((await app.sources.list()).length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('empty-output recovery is limited to one tool-enabled continuation per pass', async () => {
  let authoringCalls = 0,
    closeoutCalls = 0;
  const app = await harness(async (request) => {
    if (request.tools?.length) {
      authoringCalls++;
      return { ...done, content: '', finishReason: 'length' };
    }
    closeoutCalls++;
    return done;
  });
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(authoringCalls, 2);
    assert.equal(closeoutCalls, 1);
    assert.equal(
      run.details.steps.filter((s) => s.tool === 'model_output_recovery')
        .length,
      1,
    );
    assert.equal(run.sourceIds.length, 0);
    assert.equal((await app.sources.list()).length, 0);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('manual discovery preserves an overdue schedule and a scheduled claim skips elapsed ticks', async () => {
  const app = await harness(async () => done);
  try {
    const task = await app.service.save(
      {
        ...taskDefinition(app.task),
        enabled: true,
        intervalSeconds: 3600,
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const overdue = new Date(Date.now() - 10_900_000).toISOString();
    await app.db.query('UPDATE research_tasks SET next_run_at=$2 WHERE id=$1', [
      task.id,
      overdue,
    ]);

    await app.settle((await app.service.start(task.id)).id);
    assert.equal((await app.service.get(task.id)).task.nextRunAt, overdue);
    await app.service.tick();
    const scheduled = (await app.service.get(task.id)).runs[0]!;
    assert.equal(scheduled.trigger, 'scheduled');
    await app.settle(scheduled.id);
    const after = (await app.service.get(task.id)).task.nextRunAt;
    assert.equal(Date.parse(after) - Date.parse(overdue), 14_400_000);
    await app.service.tick();
    assert.equal((await app.service.get(task.id)).runs.length, 2);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('find-only discovery checkpoints observed channels and blocks collector work despite saved ready drafts', async () => {
  let step = 0;
  const { definition: _draft, ...candidate } = entry();
  const app = await harness(async (request) => {
    assert.ok(
      !request.tools?.some((tool) => tool.function.name === 'sources_preview'),
    );
    if (step++ === 0)
      return toolResponse('sources_preview', { input: definition() });
    if (step === 2)
      return toolResponse('research_open_page', {
        url: candidate.url,
        purpose: 'Inspect the official channel',
      });
    if (step === 3)
      return toolResponse('research_candidates_save', {
        input: { ...candidate, status: 'pending' },
      });
    return done;
  });
  try {
    const task = await app.service.save(
      {
        ...taskDefinition(app.task),
        mode: 'find',
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    await app.service.saveCandidate(task.id, {
      ...entry(),
      url: 'https://ready.example/essays',
    });
    const run = await app.settle((await app.service.start(task.id)).id);
    assert.equal(run.details.mode, 'find');
    assert.equal(run.status, 'succeeded');
    assert.equal(
      run.details.findings?.find((finding) => finding.url === candidate.url)
        ?.status,
      'pending',
    );
    assert.equal(
      run.details.steps.find((record) => record.tool === 'sources_preview')
        ?.errorCode,
      'RESEARCH_TOOL_DENIED',
    );
    assert.deepEqual(await app.sources.list(), []);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('topic discovery plan proposes editable drafts without writes or invented task links', async () => {
  let existingId = '';
  let calls = 0;
  const app = await harness(async (request) => {
    if (++calls === 1) return { ...done, content: '{"drafts":[]}' };
    assert.match(
      request.messages.at(-1)!.content,
      /previous proposal was invalid at reuse/,
    );
    return {
      ...done,
      content: JSON.stringify({
        reuse: [existingId, existingId, randomUUID()],
        drafts: [
          {
            name: 'Native releases',
            objective: 'Find product release channels',
            mode: 'find',
            enabled: true,
          },
        ],
      }),
    };
  });
  existingId = app.task.id;
  try {
    const plan = await app.service.draftTopicPlan({
      name: 'Technology',
      objective: 'Watch direct product announcements',
    });
    assert.deepEqual(plan.reuse, [existingId]);
    assert.equal(plan.drafts[0]?.mode, 'find');
    assert.equal(plan.drafts[0]?.enabled, false);
    assert.equal((await app.service.list()).length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('automatic topic planning reuses scheduled tasks and explicitly schedules new drafts', async () => {
  let pausedId = '';
  const app = await harness(async (request) => {
    const payload = JSON.parse(request.messages[1]!.content);
    assert.equal(payload.topic.scheduled, true);
    assert.ok(
      !payload.availableTasks.some(
        (task: { id: string }) => task.id === pausedId,
      ),
    );
    return {
      ...done,
      content: JSON.stringify({
        reuse: [pausedId],
        drafts: [
          {
            name: 'Direct releases',
            objective: 'Discover direct release channels',
            mode: 'collect',
            intervalSeconds: 86400,
          },
        ],
      }),
    };
  });
  pausedId = app.task.id;
  try {
    const plan = await app.service.draftTopicPlan({
      name: 'Official releases',
      objective: 'Follow original announcements',
      scheduled: true,
    });
    assert.deepEqual(plan.reuse, []);
    assert.equal(plan.drafts[0]?.enabled, true);
    assert.equal(plan.drafts[0]?.intervalSeconds, 86400);
    assert.equal((await app.service.get(pausedId)).task.enabled, false);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('feedback sampling advances between passes and a verbose first row cannot hide the remaining source names', async () => {
  const snapshots: string[] = [];
  const offsets: number[] = [];
  const app = await harness(
    async () => ({
      ...done,
      content: JSON.stringify({
        decisions: [],
        reads: [],
        gaps: [],
        complete: true,
      }),
    }),
    async (request) => {
      const memory = JSON.parse(request.messages[1]!.content).memory;
      assert.equal(memory.previous.exploration, undefined);
      snapshots.push(JSON.stringify(memory));
      return {
        ...done,
        content: JSON.stringify({
          question: 'Read original reports',
          searches: [
            {
              query: 'reports',
              url: 'https://reports.example/releases',
              purpose: 'Verify original releases',
            },
          ],
        }),
      };
    },
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<main>Official reports<a href="/one">Report one</a><a href="/two">Report two</a></main>',
      ),
    }),
    undefined,
    discoverSources,
  );
  try {
    await app.tables.save({
      id: 'source_feedback',
      title: 'Source feedback',
      schema: { type: 'object' },
      description: '',
    });
    for (let i = 0; i < 7; i++)
      await app.tables.putRow('source_feedback', 'row-' + i, {
        evidence: [{ text: 'x'.repeat(18000) }],
        sourceName: 'publisher-marker-' + i,
      });
    await app.service.update(app.task.id, {
      mode: 'find',
      contextTables: ['source_feedback'],
    }, (await app.store.get(app.task.id))!.revision);
    const invoke = app.tools.invoke.bind(app.tools);
    app.tools.invoke = async (name, args, ctx) => {
      if (name === 'table_rows_list')
        offsets.push(Number((args as { offset: number }).offset));
      return invoke(name, args, ctx);
    };
    for (let i = 0; i < 3; i++)
      await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(offsets, [0, 6, 0]);
    for (let i = 0; i < 6; i++)
      assert.ok(snapshots[0]!.includes('publisher-marker-' + i));
    assert.ok(snapshots[1]!.includes('publisher-marker-6'));
    assert.ok(!snapshots[1]!.includes('publisher-marker-0'));
    assert.ok(snapshots[0]!.length < 14000);
    await app.tables.deleteRow('source_feedback', 'row-6');
    await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(offsets, [0, 6, 0, 6, 0]);
    assert.ok(snapshots[3]!.includes('publisher-marker-0'));
    // An operator can narrow automated evidence reads without changing the
    // underlying table grants or editing the research service.
    const id = 'research-flow';
    const {code,sample}=await app.tools.invoke('settings_policy_get',{id}) as {code:string;sample:unknown};
    const trial={id,sample,code:code.replace('tableSampleRows: 6','tableSampleRows: 1')};
    const {hash}=await app.tools.invoke('settings_policy_preview',{trial}) as {hash:string};
    await app.tools.invoke('settings_policy_change',{operation:{action:'save',trial,expectedHash:hash,expectedRevision:null}});
    for(let i=0;i<2;i++)await app.settle((await app.service.start(app.task.id)).id);
    assert.deepEqual(offsets.slice(-2),[0,1]);
    assert.ok(snapshots[4].includes('publisher-marker-0'));
    assert.ok(!snapshots[4].includes('publisher-marker-1'));
    assert.ok(snapshots[5].includes('publisher-marker-1'));
    await assert.rejects(app.tools.invoke('settings_policy_preview',{trial:{id,sample,code:code.replace('tableSampleRows: 6','tableSampleRows: 7')}}),{code:'POLICY_INVALID'});
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('staged exploration follows further scoped feedback beyond its initial sample and denies unrelated tables', async () => {
  const channel = 'https://adjacent.example/research';
  let phase = 0;
  const fetched: string[] = [];
  const app = await harness(
    async (request) => {
      const data = JSON.parse(request.messages[1]!.content);
      if (phase++ === 0)
        return {
          ...done,
          content: JSON.stringify({
            decisions: [],
            reads: [],
            gaps: ['Need a later feedback row'],
            complete: false,
            contextReads: [
              {
                tool: 'table_rows_list',
                arguments: { tableId: 'source_feedback', offset: 20, limit: 1 },
              },
              {
                tool: 'table_rows_list',
                arguments: { tableId: 'unrelated_private', limit: 1 },
              },
            ],
          }),
        };
      if (phase === 2) {
        assert.ok(JSON.stringify(data.contextEvidence).includes(channel));
        assert.ok(
          JSON.stringify(data.contextResults).includes('RESEARCH_SCOPE_DENIED'),
        );
        return {
          ...done,
          content: JSON.stringify({
            decisions: [],
            reads: [
              {
                url: channel,
                query: 'Follow native original reference',
                purpose: 'Verify a feedback citation',
              },
            ],
            gaps: ['Read the native channel'],
            complete: false,
          }),
        };
      }
      return {
        ...done,
        content: JSON.stringify({
          decisions: [
            {
              url: channel,
              name: 'Adjacent research',
              kind: 'channel',
              verdict: 'accept',
              reason: 'Original monitoring reports',
              quotes: [
                {
                  pageUrl: channel,
                  text: 'Original publisher channel and essays',
                },
              ],
              samples: [1, 2].map((i) => ({
                url: channel + '/' + i,
                title: 'Essay ' + i,
              })),
            },
          ],
          reads: [],
          gaps: [],
          complete: true,
        }),
      };
    },
    undefined,
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<main>Original publisher channel and essays<a href="/research/1">Essay 1</a><a href="/research/2">Essay 2</a></main>',
      ),
    }),
    undefined,
    discoverSources,
  );
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name === 'table_rows_list')
      fetched.push(String((args as { tableId: string }).tableId));
    return invoke(name, args, ctx);
  };
  try {
    await app.tables.save({
      id: 'source_feedback',
      title: 'Feedback evidence',
      schema: { type: 'object', properties: { url: { type: 'string' } } },
    });
    for (let i = 1; i <= 21; i++)
      await app.tables.putRow('source_feedback', String(i).padStart(2, '0'), {
        url: i === 21 ? channel : 'https://known.example/' + i,
      });
    await app.service.update(app.task.id, {
      mode: 'find',
      contextTables: ['source_feedback'],
    }, (await app.store.get(app.task.id))!.revision);
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded', JSON.stringify(run.details.steps));
    assert.deepEqual(fetched, ['source_feedback', 'source_feedback']);
    assert.equal(run.details.findings?.[0]?.assessment?.verdict, 'qualified');
    assert.equal(phase, 3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a fulfilled discovery objective does not reopen an unused frontier just to spend a source ceiling', async () => {
  const channel = 'https://example.com/essays';
  const requests: string[] = [];
  const app = await harness(
    async (request) => {
      assert.ok(
        request.messages[0]?.content.includes(
          '# Evaluate observed source channels',
        ),
      );
      return {
        ...done,
        content: JSON.stringify({
          decisions: [
            {
              url: channel,
              name: 'Example · Essays',
              kind: 'channel',
              verdict: 'accept',
              reason: 'The requested original channel is available',
              quotes: [
                {
                  pageUrl: channel,
                  text: 'Original publisher channel and essays',
                },
              ],
              samples: [1, 2].map((i) => ({
                url: channel + '/' + i,
                title: 'Essay ' + i,
              })),
            },
          ],
          reads: [
            {
              url: 'https://unneeded.example/news',
              query: 'More publishers',
              purpose: 'Optional additional direction',
            },
          ],
          gaps: [],
          complete: true,
        }),
      };
    },
    async () => ({
      ...done,
      content: JSON.stringify({
        question: 'Locate the requested original channel',
        searches: [
          {
            url: channel,
            query: 'Original reports',
            purpose: 'Verify an existing publisher',
          },
        ],
      }),
    }),
    async (url) => {
      requests.push(url);
      return {
        url,
        status: 200,
        headers: { 'content-type': 'text/html' },
        setCookies: [],
        body: Buffer.from(
          '<main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main>',
        ),
      };
    },
    undefined,
    discoverSources,
  );
  try {
    await app.sources.create({ ...definition(), enabled: false });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded', JSON.stringify(run.details.steps));
    assert.equal(run.sourceIds.length, 0);
    assert.ok(!requests.includes('https://unneeded.example/news'));
    assert.equal(run.details.exploration?.complete, true);
    assert.equal((await app.sources.list()).length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('default staged discovery persists qualified channels through the public host entry point', async () => {
  const channel = 'https://example.com/essays';
  const app = await harness(
    async () => ({
      ...done,
      content: JSON.stringify({
        decisions: [
          {
            url: channel,
            name: 'Example · Essays',
            kind: 'channel',
            verdict: 'accept',
            reason: 'Ongoing original publications',
            quotes: [
              {
                pageUrl: channel,
                text: 'Original publisher channel and essays',
              },
            ],
            samples: [1, 2].map((id) => ({
              url: channel + '/' + id,
              title: 'Essay ' + id,
            })),
          },
        ],
        reads: [],
        gaps: [],
        complete: true,
      }),
    }),
    async () => ({
      ...done,
      content: JSON.stringify({
        question: 'Find original publications',
        searches: [
          { url: channel, query: 'Essays', purpose: 'Verify a publisher' },
        ],
      }),
    }),
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><head><title>Essays</title></head><body><main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main></body></html>',
      ),
    }),
    undefined,
    discoverSources,
  );
  try {
    await app.service.update(app.task.id, { mode: 'find' }, (await app.store.get(app.task.id))!.revision);
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(
      run.details.exploration?.accepted.length,
      1,
      JSON.stringify({
        pages: run.details.pages,
        state: run.details.exploration,
        steps: run.details.steps,
      }),
    );
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.assessment?.verdict, 'qualified');
    assert.equal(candidate.assessment?.samples.length, 2);
    assert.equal((await app.sources.list()).length, 0);
    assert.equal(app.cleanups.length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('staged collect discovery ranks channels before authoring and verifies actual persistence', async () => {
  let authorStep = 0;
  let planningCalls = 0;
  const channel = 'https://example.com/essays';
  const otherChannel = 'https://example.net/essays';
  const app = await harness(
    async (request) => {
      if (
        request.messages[0]?.content.includes(
          '# Evaluate observed source channels',
        )
      )
        return {
          ...done,
          content: JSON.stringify({
            decisions: JSON.parse(request.messages[1]!.content).evidence.map(
              ({ url }: { url: string }) => ({
                url,
                name: 'Example · Essays',
                kind: 'channel',
                verdict: 'accept',
                reason: 'Ongoing original publications',
                quotes: [
                  {
                    pageUrl: url,
                    text: 'Original publisher channel and essays',
                  },
                ],
                samples: [1, 2].map((id) => ({
                  url: url + '/' + id,
                  title: 'Essay ' + id,
                })),
              }),
            ),
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      assert.match(
        request.messages[0]!.content,
        /# Implement an assessed source channel/,
      );
      assert.ok(
        !request.tools?.some((tool) =>
          ['items_list', 'table_rows_list'].includes(tool.function.name),
        ),
      );
      if (authorStep++ < 3)
        return toolResponse('research_open_page', {
          url: channel + '/' + authorStep,
          purpose: 'Inspect representative native content',
          transport: 'http',
        });
      if (authorStep === 4) {
        assert.ok(
          !request.tools?.some(
            (tool) => tool.function.name === 'research_open_page',
          ),
        );
        assert.equal(request.toolChoice, 'required');
        // A model can emit a stale parallel page call after the host narrows
        // tools. This is an inspection limit, never three execution failures.
        return toolResponse('research_open_page', {
          url: channel + '/four',
          purpose: 'Inspect another page',
        });
      }
      if (authorStep === 5) {
        const feedback = JSON.parse(
          request.messages.findLast((m) => m.role === 'tool')!.content,
        );
        assert.equal(feedback.error, 'RESEARCH_AUTHORING_READ_LIMIT');
        assert.match(
          feedback.nextAction,
          /Preview and ready submission remain allowed/,
        );
        return toolResponse('sources_preview', { input: definition() });
      }
      if (authorStep === 6) {
        assert.ok(
          request.tools?.some(
            (tool) => tool.function.name === 'research_open_page',
          ),
        );
        const { definition: _definition, ...proposal } = entry();
        return toolResponse('research_candidates_save', { input: proposal });
      }
      return done;
    },
    async () => {
      planningCalls++;
      return {
        ...done,
        content: JSON.stringify({
          question: 'Find original publications',
          searches: [otherChannel].map((url) => ({
            url,
            query: 'Essays',
            purpose: 'Verify a publisher',
          })),
        }),
      };
    },
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><body><main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main></body></html>',
      ),
    }),
    undefined,
    discoverSources,
    undefined,
    async (request) => ({
      ...done,
      content: JSON.stringify({
        complete: false,
        reason: 'Select the stronger channel for this pass',
        gaps: ['Additional directions remain'],
        nextRoutes: JSON.parse(request.messages[1]!.content).qualified.some(
          (entry: { url: string }) => entry.url === channel,
        )
          ? []
          : [
              {
                url: channel,
                query: 'Independent analysis',
                purpose: 'Expand the still-uncovered information function',
              },
            ],
        priority: [channel, otherChannel],
      }),
    }),
  );
  let independentReads = 0;
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, context) => {
    const pageArgs = args as { purpose?: string; transport?: string };
    if (
      name === 'research_open_page' &&
      pageArgs.purpose === '独立核对采集样本的原生标题、正文、日期与图片'
    ) {
      independentReads++;
      // The anonymous HTTP route worked during discovery; an unnecessary
      // browser route is denied in this environment. Neither route is allowed
      // to bypass its own policy or reuse the collector output as evidence.
      if (pageArgs.transport !== 'http')
        throw new CollectionError('NETWORK_DENIED');
    }
    return invoke(name, args, context);
  };
  try {
    await app.service.save(
      {
        ...taskDefinition(app.task),
        budget: { ...app.task.budget, newSources: 1 },
      },
      app.task.id, (await app.store.get(app.task.id))!.revision,
    );
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'partial', JSON.stringify(run.details.steps));
    assert.equal(run.errorCode, 'RESEARCH_INCOMPLETE');
    assert.equal(
      planningCalls,
      1,
      'Assessed authoring must not plan discovery again',
    );
    assert.equal(run.details.exploration?.accepted.length, 2);
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.status, 'integrated');
    assert.equal(
      (await app.service.get(app.task.id)).candidates.find(
        (c) => c.url === otherChannel,
      )?.status,
      'pending',
    );
    assert.equal(
      authorStep,
      6,
      'An unattempted channel beyond the creation cap is retained; unmet coverage remains explicit',
    );
    assert.equal((await app.sources.list()).length, 1);
    assert.equal((await app.sources.items(candidate.sourceId!, 10)).length, 3);
    assert.ok(independentReads > 0);
    assert.equal(
      run.details.findings?.find((finding) => finding.url === channel)
        ?.verification?.identityStable,
      true,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

for (const format of ['rss', 'atom'] as const)
  test(`HTTP channel investigation exposes ${format} publication metadata before long bodies without opening a browser`, async () => {
    const url = 'https://example.com/feed';
    const app = await harness(
      async () => done,
      undefined,
      async () => ({
        url,
        status: 200,
        headers: { 'content-type': `application/${format}+xml` },
        setCookies: [],
        body: Buffer.from(
          format === 'rss'
            ? `<rss><channel><title>Official updates</title><description>Recurring official research publications with a stable update mechanism</description><item><title>First research result</title><link>https://example.com/first</link><description><![CDATA[${'Long native publication body. '.repeat(2000)}]]></description></item><item><title>Second research result</title><pubDate>Fri, 20 Nov 2026 12:00:00 GMT</pubDate><link>https://example.com/second</link></item></channel></rss>`
            : `<feed xmlns="http://www.w3.org/2005/Atom"><title>Official updates</title><subtitle>Recurring official research publications with a stable update mechanism</subtitle><entry><title>First research result</title><link href="https://example.com/first"/><content><![CDATA[${'Long native publication body. '.repeat(2000)}]]></content></entry><entry><title>Second research result</title><published>2026-11-20T12:00:00Z</published><link href="https://example.com/second"/></entry></feed>`,
        ),
      }),
    );
    const invoke = app.tools.invoke.bind(app.tools);
    app.tools.invoke = async (name, ...args) => {
      assert.notEqual(name, 'browser_session_open');
      return invoke(name, ...args);
    };
    try {
      const page = await app.service.openPage(
        { url, purpose: 'Inspect recurring feed', transport: 'http' },
        'owner',
      );
      assert.equal(page.via, 'http');
      assert.deepEqual(
        page.links.map(({ text }) => text),
        ['First research result', 'Second research result'],
      );
      assert.ok(page.text.includes('Official updates'));
      assert.ok(page.text.slice(0, 7000).includes('Second research result'));
      assert.ok(
        page.text
          .slice(0, 7000)
          .includes(
            format === 'rss' ? 'Fri, 20 Nov 2026' : '2026-11-20T12:00:00Z',
          ),
      );
    } finally {
      await app.service.close();
      await app.db.close();
    }
  });

test('HTTP discovery honors a publisher document base before qualifying sample URLs', async () => {
  const url = 'https://example.com/analysis/country/one';
  const app = await harness(
    async () => done,
    undefined,
    async () => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><head><base href="/publications/"><title>Country reports</title></head><body><main><h1>Official country monitoring</h1><a href="annual-2025.pdf">Annual report 2025</a><a href="annual-2026.pdf">Annual report 2026</a><p>This is the recurring publication index for native public reports.</p></main></body></html>',
      ),
    }),
  );
  try {
    const page = await app.service.openPage(
      { url, purpose: 'Check official sample URLs', transport: 'http' },
      'owner',
    );
    assert.deepEqual(
      page.links.map(({ href }) => href),
      [
        'https://example.com/publications/annual-2025.pdf',
        'https://example.com/publications/annual-2026.pdf',
      ],
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('channel link evidence retains native card titles when anchors only say read more', async () => {
  const url = 'https://example.com/research';
  const app = await harness(
    async () => done,
    undefined,
    async () => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><body><main><h1>Research updates</h1><article><h2>New compiler research release</h2><p>Original research, published this week</p><a href="/compiler">Read more</a></article><article><h2>New serving systems publication</h2><p>Original systems work</p><a href="/serving">Read more</a></article></main></body></html>',
      ),
    }),
  );
  try {
    const page = await app.service.openPage(
      { url, purpose: 'Check publication card labels', transport: 'http' },
      'owner',
    );
    assert.deepEqual(
      page.links.map(({ text }) => text),
      [
        'New compiler research release Read more',
        'New serving systems publication Read more',
      ],
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('staged authoring without a tool action remains partial and preserves its grounded channel', async () => {
  const channel = 'https://example.com/essays';
  let authorCalls = 0;
  let planningCalls = 0;
  let resume = false;
  let resumedStep = 0;
  const app = await harness(
    async (request) => {
      if (
        request.messages[0]?.content.includes(
          '# Evaluate observed source channels',
        )
      )
        return {
          ...done,
          content: JSON.stringify({
            decisions: [
              {
                url: channel,
                name: 'Example · Essays',
                kind: 'channel',
                verdict: 'accept',
                reason: 'Recurring original publications',
                quotes: [
                  {
                    pageUrl: channel,
                    text: 'Original publisher channel and essays',
                  },
                ],
                samples: [1, 2].map((id) => ({
                  url: channel + '/' + id,
                  title: 'Essay ' + id,
                })),
              },
            ],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      authorCalls++;
      assert.equal(request.toolChoice, 'required');
      if (resume) {
        const initial = JSON.parse(request.messages[1]!.content);
        assert.equal(initial.previous.retainedDraft.code, definition().code);
        if (resumedStep++ === 0)
          return toolResponse('sources_preview', { input: definition(false) });
        const { definition: _definition, ...proposal } = entry();
        if (resumedStep === 2 || resumedStep === 4)
          return toolResponse('research_candidates_save', { input: proposal });
        assert.ok(
          request.messages.some(
            (message) =>
              message.role === 'tool' &&
              message.content.includes('ready requires a collector definition'),
          ),
          'A failed preview cannot authorize promotion of its retained draft',
        );
        return toolResponse('sources_preview', { input: definition() });
      }
      return { ...done, content: '', finishReason: 'length' };
    },
    async () => {
      planningCalls++;
      return {
        ...done,
        content: JSON.stringify({
          question: 'Original channels',
          searches: [
            {
              url: channel,
              query: 'Essays',
              purpose: 'Check recurring publications',
            },
          ],
        }),
      };
    },
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main></html>',
      ),
    }),
    undefined,
    discoverSources,
  );
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(
      authorCalls,
      2,
      'One bounded recovery; no extra conclusion model call',
    );
    assert.equal(run.status, 'partial');
    assert.equal(run.errorCode, 'RESEARCH_OUTPUT_INVALID');
    assert.ok(
      run.details.steps.some(
        (step) =>
          step.tool === 'source_authoring_deferred' &&
          step.errorCode === 'RESEARCH_OUTPUT_INVALID',
      ),
    );
    assert.equal((await app.sources.list()).length, 0);
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.assessment?.verdict, 'qualified');
    assert.equal(candidate.status, 'pending');
    await app.service.saveCandidate(app.task.id, {
      ...entry(),
      status: 'pending',
      evidence: candidate.evidence,
      assessment: candidate.assessment,
    });
    resume = true;
    const resumed = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(
      resumed.status,
      'succeeded',
      JSON.stringify(resumed.details.steps),
    );
    assert.equal(
      planningCalls,
      2,
      'Retained drafts do not bypass fresh exploration or current quality review',
    );
    assert.equal(resumedStep, 4);
    assert.equal((await app.sources.list()).length, 1);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('independent code rejection retains its draft and prevents source creation despite a valid content preview', async () => {
  const channel = 'https://example.com/essays';
  let authorStep = 0;
  let reviews = 0;
  const app = await harness(
    async (request) => {
      if (
        request.messages[0]?.content.includes(
          '# Evaluate observed source channels',
        )
      )
        return {
          ...done,
          content: JSON.stringify({
            decisions: [
              {
                url: channel,
                name: 'Example · Essays',
                kind: 'channel',
                verdict: 'accept',
                reason: 'Recurring original publications',
                quotes: [
                  {
                    pageUrl: channel,
                    text: 'Original publisher channel and essays',
                  },
                ],
                samples: [1, 2].map((id) => ({
                  url: channel + '/' + id,
                  title: 'Essay ' + id,
                })),
              },
            ],
            reads: [],
            gaps: [],
            complete: true,
          }),
        };
      if (authorStep++ < 2)
        return toolResponse('sources_preview', { input: definition() });
      assert.ok(
        request.messages.some(
          (message) =>
            message.role === 'tool' &&
            message.content.includes('Declared window is not fully covered'),
        ),
      );
      return toolResponse('research_candidates_save', {
        input: { ...entry(), status: 'pending' },
      });
    },
    async () => ({
      ...done,
      content: JSON.stringify({
        question: 'Original channels',
        searches: [
          {
            url: channel,
            query: 'Essays',
            purpose: 'Check recurring publications',
          },
        ],
      }),
    }),
    async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><main>Original publisher channel and essays<a href="/essays/1">Essay 1</a><a href="/essays/2">Essay 2</a></main></html>',
      ),
    }),
    undefined,
    discoverSources,
    async () => {
      reviews++;
      return {
        ...done,
        content: JSON.stringify({
          verdict: 'fail',
          reason: 'Declared window is not fully covered',
        }),
      };
    },
  );
  let previews = 0;
  const preview = app.sources.preview.bind(app.sources);
  app.sources.preview = async (...args) => {
    previews++;
    return preview(...args);
  };
  try {
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'partial');
    assert.equal(reviews, 1);
    assert.equal(
      previews,
      1,
      'An unchanged rejected definition is not executed or reviewed again in the same pass',
    );
    assert.equal((await app.sources.list()).length, 0);
    assert.equal(run.details.findings?.[0]?.codeReview?.verdict, 'fail');
    const candidate = (await app.service.get(app.task.id)).candidates[0]!;
    assert.equal(candidate.status, 'pending');
    assert.equal(candidate.definition?.code, definition().code);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('HTTP channel evidence prioritizes publications beyond a long navigation menu', async () => {
  const url = 'https://example.com/publications';
  const app = await harness(
    async () => done,
    undefined,
    async () => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from(
        '<html><body><nav>' +
          Array.from(
            { length: 160 },
            (_, i) => `<a href="/menu/${i}">Menu ${i}</a>`,
          ).join('') +
          '</nav><section><article><a href="/release-one">First original publication with a complete native headline</a></article><article><a href="/release-two">Second original publication with a complete native headline</a></article></section></body></html>',
      ),
    }),
  );
  try {
    const page = await app.service.openPage(
      {
        url,
        purpose: 'Read native publication links beyond navigation',
        transport: 'http',
      },
      'owner',
    );
    assert.equal(page.links.length, 100);
    assert.deepEqual(
      page.links.slice(0, 2).map(({ href }) => href),
      ['https://example.com/release-one', 'https://example.com/release-two'],
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery deletion protects shared topic references and active runs, then removes its own history', async () => {
  const app = await harness(async () => done);
  try {
    const { createTopicService } = await import('../src/topics/service.ts');
    const topics = createTopicService(app.db);
    const a = await topics.save({
      definition: { name: 'First topic', researchTaskIds: [app.task.id] },
    });
    const b = await topics.save({
      definition: { name: 'Second topic', researchTaskIds: [app.task.id] },
    });
    await assert.rejects(app.service.delete(app.task.id,app.task.revision), {
      code: 'RESEARCH_TASK_REFERENCED',
    });
    await topics.delete(a.id, a.revision);
    await assert.rejects(app.service.delete(app.task.id,app.task.revision), {
      code: 'RESEARCH_TASK_REFERENCED',
    });
    await topics.delete(b.id, b.revision);
    const run = await app.store.start(app.task.id, 'manual');
    await assert.rejects(app.service.delete(app.task.id,app.task.revision), {
      code: 'RESEARCH_BUSY',
    });
    await app.db.query(
      "INSERT INTO research_candidates(id,task_id,url,details,status) VALUES($1,$2,$3,$4::jsonb,'pending')",
      [
        randomUUID(),
        app.task.id,
        'https://example.com/notes',
        JSON.stringify({ name: 'Example notes' }),
      ],
    );
    await app.store.progress({
      ...run,
      status: 'interrupted',
      finishedAt: new Date().toISOString(),
    });
    const other = await app.service.save({
      name: 'Independent discovery',
      objective: 'Keep this task',
    });
    await app.tools.invoke('research_tasks_delete', { taskId: app.task.id,revision:app.task.revision });
    await assert.rejects(app.service.get(app.task.id), {
      code: 'RESEARCH_TASK_NOT_FOUND',
    });
    assert.ok(await app.store.get(other.id));
    for (const table of ['research_runs', 'research_candidates'])
      assert.equal(
        (
          await app.db.query(`SELECT * FROM ${table} WHERE task_id=$1`, [
            app.task.id,
          ])
        ).rows.length,
        0,
      );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('lightweight research pages keep complete run evidence in its explicit read without loading it into history', async () => {
  const app = await harness(async () => done);
  const token = 'fixture-research-history-projection-token';
  const server = createApiServer({
    engine: app.engine,
    apiToken: token,
    dependencies: { research: app.service } as ApiDependencies,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/research`;
  const request = (path: string) =>
    fetch(root + path, { headers: { authorization: `Bearer ${token}` } });
  const evidence = 'Complete original evidence — '.repeat(4096);
  const ids = Array.from({ length: 12 }, () => randomUUID());
  try {
    for (const [index, id] of ids.entries())
      await app.db.query(
        `INSERT INTO research_runs(id,task_id,trigger,status,summary,details,started_at,finished_at)
       VALUES($1,$2,'manual','interrupted',$3,$4::jsonb,$5,$5)`,
        [
          id,
          app.task.id,
          'Run ' + index,
          JSON.stringify({
            steps: [],
            pages: [
              {
                url: 'https://evidence.example/original',
                title: 'Original source',
                text: evidence,
                purpose: 'Verify full content',
                at: '2026-12-04T00:00:00Z',
                links: [],
              },
            ],
          }),
          new Date(Date.UTC(2026, 11, 4, 0, 0, index)).toISOString(),
        ],
      );
    const full = await app.service.get(app.task.id);
    const page = await app.service.getPage(app.task.id);
    assert.equal(page.moreRuns, true);
    assert.deepEqual(
      page.runs,
      full.runs.map(({ details: _details, ...summary }) => summary),
    );
    assert.equal(page.runs.length, 10);
    assert.ok(JSON.stringify(page).length < JSON.stringify(full).length / 20);
    const older = await app.service.getPage(app.task.id, 20, 0, 10);
    assert.equal(older.runs.length, 2);
    assert.equal(older.moreRuns, false);
    const httpPage = await (
      await request('/tasks/' + app.task.id + '?history=summary')
    ).json();
    assert.ok(
      httpPage.runs.every((run: object) => !Object.hasOwn(run, 'details')),
    );
    const ordinary = await (await request('/tasks/' + app.task.id)).json();
    assert.equal(ordinary.runs[0].details.pages[0].text, evidence);
    const selected = await (await request('/runs/' + ids[0])).json();
    assert.equal(selected.details.pages[0].text, evidence);
    assert.equal(selected.taskId, app.task.id);
    assert.equal(
      (await request('/tasks/' + app.task.id + '?history=discard')).status,
      400,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.service.close();
    await app.db.close();
  }
});

test('discovery keeps running until next-pass memory has committed', { timeout: 30000 }, async (t) => {
  const app = await harness(async () => done);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    await app.service.close();
    await app.db.close();
  });
  // A preparation failure can close the run before the memory hook is reached.
  // Surface its terminal status rather than waiting forever for an impossible event.
  const persist = app.store.progress.bind(app.store);
  app.store.progress = async record => {
    await persist(record);
    if (record.status !== 'running')
      entered.reject(Error('Run finished before memory commit: ' + (record.errorCode ?? record.status)));
  };
  const memory = app.store.memory.bind(app.store);
  app.store.memory = async (...args) => {
    entered.resolve();
    await release.promise;
    return memory(...args);
  };
  const started = await app.service.start(app.task.id);
  await entered.promise;
  assert.equal((await app.store.getRun(started.id))?.status, 'running');
  assert.equal((await app.service.getRun(started.id)).status, 'running');
  release.resolve();
  assert.equal((await app.settle(started.id)).status, 'succeeded');
});

test('finished discovery reads drain owned terminal persistence before a new pass', { timeout: 30000 }, async (t) => {
  const app = await harness(async () => done);
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  let pending: Promise<unknown> | undefined;
  t.after(async () => {
    release.resolve();
    await Promise.allSettled(pending ? [pending] : []);
    await app.service.close();
    await app.db.close();
  });
  const progress = app.store.progress.bind(app.store);
  app.store.progress = async (record) => {
    await progress(record);
    if (record.status !== 'running') {
      committed.resolve();
      await release.promise;
    }
  };
  const get = app.store.getRun.bind(app.store);
  app.store.getRun = async (...args) => {
    const record = await get(...args);
    observed.resolve();
    return record;
  };
  const started = await app.service.start(app.task.id);
  await committed.promise;
  let returned = false;
  pending = app.service.getRun(started.id.toUpperCase()).then((run) => {
    returned = true;
    return run;
  });
  await observed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(returned, false);
  release.resolve();
  await pending;
  assert.equal((await app.service.getRun(started.id)).status, 'succeeded');
  assert.notEqual((await app.service.start(app.task.id)).id, started.id);
});

test('failed next-pass persistence cannot first publish discovery success', async (t) => {
  const app = await harness(async () => done);
  t.after(async () => {
    await app.service.close();
    await app.db.close();
  });
  const terminalStatuses: string[] = [];
  const progress = app.store.progress.bind(app.store);
  app.store.progress = async (record) => {
    if (record.status !== 'running') terminalStatuses.push(record.status);
    return progress(record);
  };
  app.store.memory = async () => {
    throw new Error('private-fixture-memory-outage');
  };
  const started = await app.service.start(app.task.id);
  const run = await app.settle(started.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.errorCode, 'RESEARCH_FAILED');
  assert.deepEqual(terminalStatuses, ['failed']);
});

test('public HTTP page evidence preserves complete Unicode characters in durable runs', async () => {
  const body = 'x'.repeat(15999) + '😀';
  const app = await harness(
    async () => done,
    undefined,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': 'text/html' },
      setCookies: [],
      body: Buffer.from('<main>' + body + '</main>'),
    }),
  );
  try {
    const page = await app.service.openPage(
      {
        url: 'https://example.com/page',
        purpose: 'Inspect original public evidence',
        transport: 'http',
        includeHtml: true,
      },
      'fixture',
    );
    const run = await app.store.start(app.task.id, 'manual');
    run.details.pages = [
      {
        ...page,
        purpose: 'Inspect original public evidence',
        at: new Date().toISOString(),
      },
    ];
    await app.store.progress(run);
    assert.ok(page.text.isWellFormed());
    assert.equal(
      (await app.store.getRun(run.id))?.details.pages?.[0].text,
      'x'.repeat(15999),
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('public text pages retain exact source text and reject cursors inside a character', async () => {
  const app = await harness(
    async () => done,
    undefined,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': 'text/plain' },
      setCookies: [],
      body: Buffer.from('😀α😀tail'),
    }),
  );
  try {
    const input = {
      url: 'https://example.com/raw',
      purpose: 'Read original text',
      format: 'text',
      limit: 2,
    };
    let offset: number | null = 0,
      contentHash: string | undefined;
    let complete = '';
    while (offset !== null) {
      const page = await app.service.openPage(
        { ...input, offset, contentHash },
        'fixture',
      );
      assert.equal(page.resource!.offset, offset);
      assert.ok(page.text.isWellFormed());
      complete += page.text;
      contentHash = page.resource!.contentHash;
      offset = page.resource!.nextOffset;
    }
    assert.equal(complete, '😀α😀tail');
    for (const offset of [1, 4])
      await assert.rejects(
        app.service.openPage({ ...input, offset, contentHash }, 'fixture'),
        { code: 'INVALID_ARGUMENT' },
      );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('browser research excerpts preserve Unicode before storing run evidence', async () => {
  const app = await harness(async () => done);
  const original = 'x'.repeat(11999) + '😀';
  const complete = '<article>' + 'h'.repeat(31990) + '😀</article>';
  const root = {
    innerText: original,
    textContent: original,
    matches: () => false,
    querySelectorAll: () => [],
    parentElement: null,
    cloneNode: () => ({ querySelectorAll: () => [], outerHTML: complete }),
  };
  const { runInNewContext } = await import('node:vm');
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) =>
    name === 'browser_evaluate'
      ? runInNewContext((args as { expression: string }).expression, {
          document: {
            querySelector: () => root,
            querySelectorAll: () => [],
            body: root,
          },
          location: { href: 'https://example.com/page' },
          URL,
        })
      : invoke(name, args, ctx);
  try {
    const page = await app.service.openPage(
      {
        url: 'https://example.com/page',
        purpose: 'Inspect anonymous browser evidence',
        includeHtml: true,
      },
      'fixture',
    );
    const run = await app.store.start(app.task.id, 'manual');
    run.details.pages = [
      {
        ...page,
        purpose: 'Inspect anonymous browser evidence',
        at: new Date().toISOString(),
      },
    ];
    await app.store.progress(run);
    assert.equal(page.text, 'x'.repeat(11999));
    assert.equal(page.html, '<article>' + 'h'.repeat(31990));
    assert.ok(page.text.isWellFormed());
    assert.ok(page.html!.isWellFormed());
    assert.equal(page.htmlTotalChars, complete.length);
    assert.equal(page.htmlTruncated, true);
    assert.equal(
      (await app.store.getRun(run.id))?.details.pages?.[0].html,
      page.html,
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('HTTP HTML and feed excerpts preserve Unicode through intermediate budgets', async () => {
  let body = '<main>' + 'h'.repeat(31993) + '😀</main>';
  let contentType = 'text/html';
  const app = await harness(
    async () => done,
    undefined,
    async (url) => ({
      status: 200,
      url,
      headers: { 'content-type': contentType },
      setCookies: [],
      body: Buffer.from(body),
    }),
  );
  try {
    const run = await app.store.start(app.task.id, 'manual');
    for (const variant of ['html', 'feed'] as const) {
      if (variant === 'feed') {
        contentType = 'application/rss+xml';
        body =
          '<rss><channel><title>' +
          't'.repeat(1199) +
          '😀</title><item><title>Entry</title><link>https://example.com/entry</link></item></channel></rss>';
      }
      const page = await app.service.openPage(
        {
          url: 'https://example.com/region',
          purpose: 'Inspect bounded publication evidence',
          transport: 'http',
          includeHtml: true,
        },
        'fixture',
      );
      run.details.pages = [
        {
          ...page,
          purpose: 'Inspect bounded publication evidence',
          at: new Date().toISOString(),
        },
      ];
      await app.store.progress(run);
      assert.ok(page.text.isWellFormed());
      assert.ok(page.html!.isWellFormed());
      if (variant === 'html')
        assert.equal(page.html, '<main>' + 'h'.repeat(31993));
      else assert.ok(page.text.includes('😀'));
    }
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a published research policy can defer verification, reset preserves the ready candidate and the next run verifies it', async () => {
  const app = await harness(async () => done);
  try {
    await app.service.saveCandidate(app.task.id, entry());
    const { sample } = (await app.tools.invoke('settings_policy_get', {
      id: 'research',
    })) as { sample: unknown };
    const trial = {
      id: 'research',
      sample,
      code: 'export default function decide():string[]{return []}',
    };
    const { hash } = (await app.tools.invoke('settings_policy_preview', {
      trial,
    })) as { hash: string };
    const { revision } = (await app.tools.invoke('settings_policy_change', {
      operation: {
        action: 'save',
        trial,
        expectedHash: hash,
        expectedRevision: null,
      },
    })) as { revision: string };
    const first = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(first.sourceIds.length, 0);
    assert.equal(
      (await app.service.get(app.task.id)).candidates[0].status,
      'ready',
    );
    await app.tools.invoke('settings_policy_change', {
      operation: {
        action: 'reset',
        id: 'research',
        expectedRevision: revision,
      },
    });
    const next = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(next.sourceIds.length, 1);
    assert.equal(
      (await app.service.get(app.task.id)).candidates[0].status,
      'integrated',
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a research policy deferring the first full page cannot hide a later eligible channel', async () => {
  const app = await harness(async () => done);
  try {
    for (let i = 0; i < 5; i++) {
      const candidate = entry();
      const url = 'https://example.com/deferred-' + i;
      await app.service.saveCandidate(app.task.id, {
        ...candidate,
        name: 'Deferred ' + i,
        url,
        definition: { ...candidate.definition, url },
      });
    }
    await app.service.saveCandidate(app.task.id, entry());
    const { sample } = (await app.tools.invoke('settings_policy_get', {
      id: 'research',
    })) as { sample: unknown };
    const trial = {
      id: 'research',
      sample,
      code: "import type {Input} from '@omniweaver/policy';export default (input:Input)=>input.candidates.filter(c=>!c.name.startsWith('Deferred')).map(c=>c.id)",
    };
    const { hash } = (await app.tools.invoke('settings_policy_preview', {
      trial,
    })) as { hash: string };
    await app.tools.invoke('settings_policy_change', {
      operation: {
        action: 'save',
        trial,
        expectedHash: hash,
        expectedRevision: null,
      },
    });
    const first = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(first.sourceIds.length, 1);
    assert.equal(
      (await app.store.candidate(app.task.id, entry().url))?.status,
      'integrated',
    );
    assert.equal((await app.store.ready(app.task.id)).length, 5);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('a verification-only discovery flow consumes a saved candidate without starting discovery or changing permissions', async () => {
  let planned = 0;
  const app = await harness(async () => {
    planned++;
    return done;
  });
  try {
    await app.service.saveCandidate(app.task.id, entry());
    const id = 'research-flow';
    const { code, sample } = (await app.tools.invoke('settings_policy_get', {
      id,
    })) as { code: string; sample: unknown };
    const trial = {
      id,
      sample,
      code: code.replace("['verify', 'discover', 'verify']", "['verify']"),
    };
    const { hash, decision } = (await app.tools.invoke(
      'settings_policy_preview',
      { trial },
    )) as { hash: string; decision: { steps: string[] } };
    assert.deepEqual(decision.steps, ['verify']);
    const { revision } = (await app.tools.invoke('settings_policy_change', {
      operation: {
        action: 'save',
        trial,
        expectedHash: hash,
        expectedRevision: null,
      },
    })) as { revision: string };
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.sourceIds.length, 1);
    assert.equal(run.details.flow?.revision, revision);
    assert.deepEqual(run.details.flow?.started, ['verify']);
    assert.equal(planned, 0);
    assert.equal(
      (await app.service.get(app.task.id)).candidates[0].status,
      'integrated',
    );
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('discovery cannot enable a collector edited by an owner after verification started',async()=>{
  const app=await harness(async()=>done);
  const run=app.sources.run.bind(app.sources);
  let count=0;
  app.sources.run=async(id,signal)=>{
    const result=await run(id,signal);
    if(++count===2)await app.sources.update(id,{name:'Owner replacement',enabled:false});
    return result;
  };
  try{
    await app.service.saveCandidate(app.task.id,entry());
    const result=await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(count,2);
    const saved=await app.sources.get(result.sourceIds[0]!);
    assert.equal(saved?.name,'Owner replacement');
    assert.equal(saved?.enabled,false);
    assert.ok(result.details.steps.some(s=>s.errorCode==='SOURCE_REVISION_CONFLICT'));
  }finally{await app.service.close();await app.db.close();}
});

test('an editable discovery rule holds verified sources without skipping formal and repeated collection',async()=>{
  const app=await harness(async()=>done);
  try{
    const id='research-flow';
    const {code,sample}=await app.tools.invoke('settings_policy_get',{id}) as {code:string;sample:unknown};
    const trial={id,code:code.replace('holdAfterVerification: false','holdAfterVerification: true'),sample};
    const {hash}=await app.tools.invoke('settings_policy_preview',{trial}) as {hash:string};
    await app.tools.invoke('settings_policy_change',{operation:{action:'save',trial,expectedHash:hash,expectedRevision:null}});
    await app.service.saveCandidate(app.task.id,entry());
    const result=await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(result.status,'succeeded');
    const [sourceId]=result.sourceIds;
    assert.equal((await app.sources.get(sourceId!))?.enabled,false);
    assert.equal((await app.sources.runs(sourceId!)).length,2);
    assert.equal(result.details.findings?.find(f=>f.sourceId===sourceId)?.verification?.schedule,'held');
  }finally{await app.service.close();await app.db.close();}
});

test('automatic discovery never undoes an owner activation or repeats collection on a replaced source',async()=>{
  const app=await harness(async()=>done);
  const run=app.sources.run.bind(app.sources);
  let first=true;
  app.sources.run=async(...args)=>{
    const result=await run(...args);
    if(first){
      first=false;
      await app.sources.update(args[0],{name:'Owner activated',enabled:true});
    }
    return result;
  };
  try{
    await app.service.saveCandidate(app.task.id,entry());
    const result=await app.settle((await app.service.start(app.task.id)).id);
    const id=result.sourceIds[0]!;
    assert.equal((await app.sources.get(id))?.enabled,true);
    assert.equal((await app.sources.runs(id)).length,1);
    assert.ok(result.details.steps.some(s=>s.errorCode==='SOURCE_REVISION_CONFLICT'));
  }finally{await app.service.close();await app.db.close();}
});

test('two stale discovery writers cannot overwrite guidance, delete results or recreate a removed definition',async t=>{
  const app=await harness(async()=>done);
  t.after(async()=>{await app.service.close();await app.db.close()});
  const {Client,InMemoryTransport}=await import('@modelcontextprotocol/client');
  const {createOmniMcpServer}=await import('../src/ai/mcp/server.ts');
  const {defaultSkillsRoot}=await import('../src/ai/context.ts');
  const server=createOmniMcpServer({research:app.service,skillsRoot:defaultSkillsRoot} as PlatformServices,app.tools);
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const mcp=new Client({name:'revision-fixture',version:'1'});
  await mcp.connect(a);
  t.after(async()=>{await mcp.close();await server.close()});
  const taskId=app.task.id;
  const first=await mcp.callTool({name:'research_tasks_get',arguments:{taskId}});
  const {revision}=(first.structuredContent as {task:ResearchTask}).task;
  assert.equal(revision,1);
  await app.store.memory(taskId,'latest summary',[]);
  const second=await app.tools.invoke('research_tasks_save',{taskId,revision,patch:{guidance:'Keep this edit'}}) as ResearchTask;
  assert.equal(second.revision,2);
  assert.equal(second.summary,'latest summary');
  for(const [name,args] of [
    ['research_tasks_save',{taskId,revision,input:taskDefinition(app.task)}],
    ['research_tasks_save',{taskId,revision,patch:{enabled:false}}],
    ['research_tasks_delete',{taskId,revision}],
  ] as const){
    const denied=await mcp.callTool({name,arguments:args});
    assert.ok(denied.isError);
    assert.equal((denied.structuredContent as {code:string}).code,'RESEARCH_REVISION_CONFLICT');
  }
  await assert.rejects(app.tools.invoke('research_tasks_delete',{taskId}),{code:'INVALID_ARGUMENT'});
  assert.equal((await app.store.get(taskId))?.guidance,'Keep this edit');
  const withdrawn=await mcp.callTool({name:'research_tasks_delete',arguments:{taskId,revision:second.revision}});
  assert.deepEqual(withdrawn.structuredContent,{deleted:true});
  await assert.rejects(app.store.save(taskId,researchTaskInput.parse(taskDefinition(second)),second.revision),{code:'RESEARCH_REVISION_CONFLICT'});
  assert.equal(await app.store.get(taskId),undefined);
});

test('the discovery release chooses the original article for preview and persistence without reordering collection', async () => {
  const app = await harness(async () => done);
  const opened: string[] = [];
  const invoke = app.tools.invoke.bind(app.tools);
  app.tools.invoke = async (name, args, ctx) => {
    if (name !== 'research_open_page') return invoke(name,args,ctx);
    const {url} = args as {url:string};
    opened.push(url);
    return {url,title:'Essay',text:'Original article',html:'<p>Original article</p>',links:[],htmlTruncated:false};
  };
  try {
    const id = 'research-flow';
    const {code,sample} = await app.tools.invoke('settings_policy_get',{id}) as {code:string;sample:unknown};
    const trialFor = (order:string[], cast = '') => ({
      id,sample,code:code.replace('reviewOrder: []', 'reviewOrder: '+JSON.stringify(order)+cast),
    });
    for (const fields of [['url'],['textCharacters','textCharacters']])
      await assert.rejects(app.tools.invoke('settings_policy_preview',{trial:trialFor(fields," as never")}),{code:'POLICY_INVALID'});
    const trial = trialFor(['textCharacters','publishedAt']);
    const {hash}=await app.tools.invoke('settings_policy_preview',{trial}) as {hash:string};
    await app.tools.invoke('settings_policy_change',{operation:{action:'save',trial,expectedHash:hash,expectedRevision:null}});
    const source = definition();
    source.code = `export default async function(){
      return [1,2,3].map(i=>({externalId:String(i),title:'Essay '+i,url:'https://example.com/essays/'+i,
        content:i===1?'Pinned':'Original article',publishedAt:'2026-01-0'+[3,2,1][i-1]+'T00:00:00Z'}));
    }`;
    await app.service.saveCandidate(app.task.id,{...entry(),definition:source});
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length,1);
    const article = 'https://example.com/essays/2';
    // Publication times are normalized on persistence, which changes the evidence.
    assert.deepEqual(opened.filter(url => url.includes('/essays/')), [article, article]);
    assert.equal(run.details.findings![0].contentReview?.sampleUrl,article);
    assert.equal((await app.sources.items(run.sourceIds[0]!)).length,3);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

test('one discovery pass can hold a single verified source while enabling another', async () => {
  const app = await harness(async () => done);
  try {
    const id = 'research';
    const { sample, code } = (await app.tools.invoke('settings_policy_get', {
      id,
    })) as { sample: unknown; code: string };
    const trial = {
      id,
      sample,
      code: code.replace(
        'minimumEvidenceForPolling = 0',
        'minimumEvidenceForPolling = 2',
      ),
    };
    const { hash } = (await app.tools.invoke('settings_policy_preview', {
      trial,
    })) as { hash: string };
    await app.tools.invoke('settings_policy_change', {
      operation: {
        action: 'save',
        trial,
        expectedHash: hash,
        expectedRevision: null,
      },
    });
    await app.service.saveCandidate(app.task.id, entry());
    const other = entry();
    const url = 'https://example.com/updates';
    other.evidence.push({ url, observation: 'Second independent observation' });
    await app.service.saveCandidate(app.task.id, {
      ...other,
      name: 'Updates',
      url,
      definition: { ...other.definition, name: 'Updates', url },
    });
    const run = await app.settle((await app.service.start(app.task.id)).id);
    assert.equal(run.sourceIds.length, 2);
    const states = new Map();
    for (const sourceId of run.sourceIds) {
      const source = await app.sources.get(sourceId);
      assert.ok(source);
      assert.equal((await app.sources.runs(sourceId)).length, 2);
      states.set(source.url, [
        source.enabled,
        run.details.findings?.find((f) => f.sourceId === sourceId)?.verification
          ?.schedule,
      ]);
    }
    assert.deepEqual(states.get(entry().url), [false, 'held']);
    assert.deepEqual(states.get(url), [true, 'enabled']);
  } finally {
    await app.service.close();
    await app.db.close();
  }
});

for (const staged of [false,true])test('research flow can withhold all optional reads including automatic samples and model requests, staged='+staged,async t=>{
  let attempted=false,blocked=false;
  const tableId='limited_feedback';
  const app=await harness(async request=>{
    if(staged){
      const data=JSON.parse(request.messages[1].content);
      if(!attempted){
        attempted=true;
        assert.deepEqual(data.contextTools.tools,[]);
        return {...done,content:JSON.stringify({decisions:[],reads:[],gaps:['Optional information'],complete:false,
          contextReads:[{tool:'table_rows_list',arguments:{tableId,limit:1}}]})};
      }
      blocked ||= JSON.stringify(data.contextResults??[]).includes('RESEARCH_TOOL_DENIED');
      return {...done,content:JSON.stringify({decisions:[],reads:[],gaps:[],complete:true})};
    }
    if(!attempted&&request.toolChoice!=='none'){
      attempted=true;
      assert.ok(!request.tools?.some(entry=>entry.function.name==='table_rows_list'));
      return {...done,content:'',toolCalls:[{id:'denied',type:'function',function:{name:'table_rows_list',arguments:JSON.stringify({tableId})}}]};
    }
    blocked ||= JSON.stringify(request.messages).includes('RESEARCH_TOOL_DENIED');
    return done;
  },undefined,async url=>({url,status:200,headers:{'content-type':'text/html'},setCookies:[],body:Buffer.from('<main>Fixture</main>')}),undefined,staged?discoverSources:authorSources);
  t.after(async()=>{await app.service.close();await app.db.close();});
  await app.tables.save({id:tableId,title:'Limited feedback',schema:{type:'object'}});
  await app.service.update(app.task.id,{contextTables:[tableId]},app.task.revision);
  const calls:string[]=[];
  const invoke=app.tools.invoke.bind(app.tools);
  app.tools.invoke=async(name,args,ctx)=>{
    calls.push(name);
    return invoke(name,args,ctx);
  };
  const id='research-flow';
  const {code,sample}=await invoke('settings_policy_get',{id}) as {code:string;sample:unknown};
  const trialFor=(tools:string[])=>({id,sample,code:code.replace('readTools: input.availableReads','readTools: '+JSON.stringify(tools))});
  for(const invalid of [['sources_delete'],['items_list','items_list']])
    await assert.rejects(invoke('settings_policy_preview',{trial:trialFor(invalid)}),{code:'POLICY_INVALID'});
  const trial=trialFor([]);
  const {hash}=await invoke('settings_policy_preview',{trial}) as {hash:string};
  await invoke('settings_policy_change',{operation:{action:'save',trial,expectedHash:hash,expectedRevision:null}});
  const run=await app.settle((await app.service.start(app.task.id)).id);
  assert.deepEqual(run.details.flow?.plan.readTools,[]);
  assert.equal(attempted,true,run.errorCode??undefined);
  assert.ok(blocked||run.details.steps.some(s=>s.errorCode==='RESEARCH_TOOL_DENIED'),run.errorCode??undefined);
  for(const name of ['items_list','table_rows_list','platform_adapters_list','platform_adapters_get','research_channels_search'])
    assert.ok(!calls.includes(name),name);
});
