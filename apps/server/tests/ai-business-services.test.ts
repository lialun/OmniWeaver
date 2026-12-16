import {fixturePolicy} from './helpers.ts';
import type { LlmClient } from '../src/ai/llm/client.ts';
import { createPolicies } from '../src/policies/service.ts';
import { createTableService } from '../src/tables/service.ts';
import { createTopicService } from '../src/topics/service.ts';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { setup } from './helpers.ts';
import { createTaskStore } from '../src/persistence/task-store.ts';
import { createTaskService } from '../src/tasks/service.ts';
import { createLlmSettings } from '../src/ai/llm/settings.ts';
import {
  createPlatformTools,
  type PlatformServices,
  type OmniToolRegistry,
} from '../src/ai/tools/index.ts';
import { createMcpHttpHandler } from '../src/ai/mcp/http.ts';
import { createMcpStore } from '../src/persistence/mcp-store.ts';
import { createApiServer, type ApiDependencies } from '../src/http/server.ts';
const name = 'biz_estimate';
const definition = {
  name: '计算总价',
  service: {
    name,
    keywords: ['一键估价'],
    description: '按数量计算报价',
    outputNode: 'result',
  },
  inputSchema: {
    type: 'object',
    properties: { units: { type: 'integer', minimum: 1 } },
    required: ['units'],
    additionalProperties: false,
  },
  nodes: [
    {
      id: 'result',
      name: 'Calculate',
      code: 'export default (ctx:{input:unknown})=>({total:(ctx.input as {units:number}).units * 3})',
      outputSchema: {
        type: 'object',
        properties: { total: { type: 'integer' } },
        required: ['total'],
        additionalProperties: false,
      },
    },
  ],
};
async function fixture(
  t: TestContext,
  model?: LlmClient,
  collectionEnabled?: () => boolean,
  withApplications = false,
  releaseDirectory?:string,
) {
  const app = await setup();
  const applications = withApplications ? await (await import('../src/applications/catalog.ts')).openApplications(app.db,'empty') : undefined;
  const store = createTaskStore(app.db);
  const tables = createTableService(app.db);
  const llm: LlmClient = model ?? {
    chat: async () => {
      throw Error('unexpected model');
    },
  };
  const settings = createLlmSettings(app.settingsStore, llm);
  if (model)
    await settings.update({
      enabled: true,
      endpoint: 'https://fixture.invalid',
      model: 'fixture',
    });
  const policies = createPolicies(app.settingsStore, fixtureExecute, fixturePolicy);
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  let tools: OmniToolRegistry;
  const create = () =>
    createTaskService({
      releaseDirectory,
      accountsEnabled: applications ? () => applications.enabled('accounts') : undefined,
      collectionEnabled: applications ? () => applications.enabled('collection') : collectionEnabled,
      settingsStore: app.settingsStore,
      store,
      settings,
      llm,
      execute: fixtureExecute,
      tools: () => tools,
    });
  const tasks = create();
  const services = {
    policies,
    tables,
    tasks,
    settings: app.settingsStore,
    engine: app.engine,
    skillsRoot: root + 'skills/operator',
    docsRoot: root + 'docs',
    projectRoot: root,
  } as PlatformServices;
  tools = createPlatformTools(services);
  const apiToken = randomUUID();
  const mcp = createMcpStore(app.db);
  const handler = createMcpHttpHandler({ services, tools, apiToken, mcp });
  const server = createApiServer({
    engine: app.engine,
    apiToken,
    dependencies: { mcpHttp: handler, tasks, tables, applications } as ApiDependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = {
    authorization: 'Bearer ' + apiToken,
    'content-type': 'application/json',
  };
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    await handler.close();
    await server.shutdown();
    await tasks.close();
    await app.db.close();
  });
  const connect = async (compact = false) => {
    const c = new Client({ name: 'fixture', version: '1' });
    await c.connect(
      new StreamableHTTPClientTransport(
        new URL(base + (compact ? '/mcp/compact' : '/mcp')),
        { requestInit: { headers } },
      ),
    );
    clients.push(c);
    return c;
  };
  return {
    services,
    tasks,
    store,
    tools,
    create,
    base,
    headers,
    connect,
    tables,
    policies,
    topics: createTopicService(app.db),
    applications,
  };
}
test('a workflow can publish an authenticated API, MCP and Chat tool with one revision and idempotent result', async (t) => {
  const { base, headers, connect, tasks, tools, store, create } =
    await fixture(t);
  const full = await connect(),
    compact = await connect(true);
  assert.equal(
    (await full.listTools()).tools.some((tool) => tool.name === name),
    false,
  );
  const save = await full.callTool({
    name: 'tasks_save',
    arguments: { definition },
  });
  assert.ok(!save.isError, JSON.stringify(save.content));
  const { taskId, revision } = save.structuredContent as {
    taskId: string;
    revision: number;
  };
  const find = await compact.callTool({
    name: 'platform_tools_find',
    arguments: { query: '一键估价' },
  });
  assert.match(JSON.stringify(find), /biz_estimate/);
  const native = (await full.listTools()).tools.find(
    (tool) => tool.name === name,
  );
  assert.ok(native);
  assert.equal(native.annotations?.destructiveHint, true);
  assert.match(JSON.stringify(native.inputSchema), /units/);
  const [item] = tasks.publications();
  const body = {
    input: { units: 4 },
    release: item.release,
    requestId: randomUUID(),
  };
  const bad = await full.callTool({
    name,
    arguments: { ...body, input: { units: 0 } },
  });
  assert.ok(bad.isError);
  assert.equal((await store.runs(taskId)).length, 0);
  const reply = await full.callTool({ name, arguments: body });
  assert.ok(!reply.isError, JSON.stringify(reply.content));
  assert.deepEqual((reply.structuredContent as { output: unknown }).output, {
    total: 12,
  });
  assert.doesNotMatch(JSON.stringify(reply), /export default/);
  const receipt = await tools.invoke(name, body);
  assert.deepEqual(receipt, reply.structuredContent);
  const endpoint = base + item.path;
  assert.equal(
    (await fetch(endpoint, { method: 'POST', body: JSON.stringify(body) }))
      .status,
    401,
  );
  assert.deepEqual(
    await (
      await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
    ).json(),
    receipt,
  );
  assert.deepEqual(
    (
      await compact.callTool({
        name: 'platform_tool_call',
        arguments: { name, input: body },
      })
    ).structuredContent,
    receipt,
  );
  assert.equal((await store.runs(taskId)).length, 1);
  await assert.rejects(tools.invoke(name, { ...body, input: { units: 5 } }), {
    code: 'INPUT_CONFLICT',
  });
  const recover = create();
  try {
    await recover.recover();
    assert.deepEqual(recover.publications(), tasks.publications());
  } finally {
    await recover.close();
  }
  const updated = await tasks.save(
    {
      ...definition,
      nodes: [
        {
          ...definition.nodes[0],
          code: definition.nodes[0].code.replace('* 3', '* 4'),
        },
      ],
    },
    taskId,
    revision,
  );
  assert.ok(
    (
      await full.callTool({
        name,
        arguments: { ...body, requestId: randomUUID() },
      })
    ).isError,
  );
  const next = (await tools.invoke(name, {
    ...body,
    requestId: randomUUID(),
    release: tasks.publications()[0].release,
  })) as { output: unknown };
  assert.deepEqual(next.output, { total: 16 });
  const { service, ...draft } = definition;
  await tasks.save(draft, taskId, updated.revision);
  assert.equal(
    (await full.listTools()).tools.some((tool) => tool.name === name),
    false,
  );
  assert.deepEqual(
    await fetch(
      endpoint + '/requests/' + body.requestId + '?taskId=' + taskId,
      { headers },
    ).then((r) => r.json()),
    receipt,
  );
  assert.deepEqual(
    await tools.invoke('services_result', {
      name,
      taskId,
      requestId: body.requestId,
    }),
    receipt,
  );
  await assert.rejects(tools.invoke(name, body), { code: 'TOOL_NOT_FOUND' });
});
test('publication validates names, grants, output and collisions without registering an invalid service', async (t) => {
  const { tasks, tools } = await fixture(t);
  for (const service of [
    { ...definition.service, name: 'tasks_save' },
    { ...definition.service, outputNode: 'missing' },
  ]) {
    assert.equal(
      (await tasks.validate({ ...definition, service })).valid,
      false,
    );
  }
  assert.equal(
    (await tasks.validate({ ...definition, inputSchema: { type: 'string' } }))
      .valid,
    false,
  );
  assert.equal(
    (
      await tasks.validate({
        ...definition,
        nodes: [{ ...definition.nodes[0], tools: [name] }],
      })
    ).valid,
    false,
  );
  const saved = await tasks.save(definition);
  await assert.rejects(tasks.save(definition), {
    code: 'TASK_SERVICE_CONFLICT',
  });
  assert.equal(tasks.publications().length, 1);
  await tasks.delete(saved.taskId, saved.revision);
  assert.ok(!tools.entries().some((t) => t.name === name));
});

test('deletion checks reviewed revision and standalone page actions under the binding lock', async (t) => {
  const { topics, tasks, tools, base, headers } = await fixture(t);
  const { taskId, revision } = await tasks.save(definition);
  const { release } = tasks.publications()[0];
  const page = {
    html: '<button data-topic-service="biz_estimate">Calculate</button>',
    actions: [{ name, release }],
  };
  const saved = await topics.save({ definition: { name: 'Estimate', page } });
  await assert.rejects(tools.invoke('tasks_delete', { taskId }));
  await assert.rejects(tasks.delete(taskId, revision), {
    code: 'TOPIC_WORKFLOW_IN_USE',
  });
  const updated = await tasks.save(
    { ...definition, name: 'Updated' },
    taskId,
    revision,
  );
  await assert.rejects(tools.invoke('tasks_delete', { taskId, revision }), {
    code: 'TASK_REVISION_CONFLICT',
  });
  await assert.rejects(tasks.delete(taskId, updated.revision), {
    code: 'TOPIC_WORKFLOW_IN_USE',
  });
  const remove = (body: object) =>
    fetch(base + '/api/tasks/' + taskId, {
      method: 'DELETE',
      headers,
      body: JSON.stringify(body),
    });
  assert.equal((await remove({})).status, 400);
  assert.equal((await remove({ revision })).status, 409);
  await topics.delete(saved.id, saved.revision);
  await tools.invoke('tasks_delete', { taskId, revision: updated.revision });
  await assert.rejects(tasks.get(taskId), { code: 'TASK_NOT_FOUND' });
});

test('page binding and workflow deletion cannot both commit', async (t) => {
  const { topics, tasks } = await fixture(t);
  const { taskId, revision } = await tasks.save(definition);
  const { release } = tasks.publications()[0];
  const page = {
    html: '<button data-topic-service="biz_estimate">Calculate</button>',
    actions: [{ name, release }],
  };
  const [binding, deletion] = await Promise.allSettled([
    topics.save({ definition: { name: 'Estimate', page } }),
    tasks.delete(taskId, revision),
  ]);
  if (binding.status === 'fulfilled') {
    assert.equal(deletion.status, 'rejected');
    assert.equal(deletion.reason.code, 'TOPIC_WORKFLOW_IN_USE');
    assert.equal((await tasks.get(taskId)).task.revision, revision);
  } else {
    assert.equal(binding.reason.code, 'TOPIC_REFERENCE_INVALID');
    assert.equal(deletion.status, 'fulfilled');
    await assert.rejects(tasks.get(taskId), { code: 'TASK_NOT_FOUND' });
  }
});

test('workbench action bindings must resolve a live service release and never follow a renamed implementation', async (t) => {
  const { topics, tasks, base, headers } = await fixture(t);
  const { taskId, revision } = await tasks.save(definition);
  const [entry] = tasks.publications();
  const { release, path } = entry;
  const page = {
    html: '<button data-topic-service="biz_estimate">Calculate</button>',
    actions: [{ name, release }],
  };
  const saved = await topics.save({ definition: { name: 'Estimate', page } });
  assert.deepEqual(saved.page?.actions, page.actions);
  assert.equal(
    (await fetch(base + path, { headers }).then((r) => r.json())).item.release,
    release,
  );
  await tasks.save({ ...definition, name: 'Update' }, taskId, revision);
  await assert.rejects(topics.save({ definition: { name: 'Stale', page } }), {
    code: 'TOPIC_REFERENCE_INVALID',
  });
  await topics.save({
    id: saved.id,
    revision: saved.revision,
    definition: { name: 'Renamed', page },
  });
  assert.equal(
    (
      await fetch(base + path, {
        headers,
        method: 'POST',
        body: JSON.stringify({
          release,
          input: { units: 1 },
          requestId: randomUUID(),
        }),
      })
    ).status,
    409,
  );
});

test('published events match committed snapshots before projection and cannot silently replay across a changed filter', async (t) => {
  const { tasks, tools, tables, store } = await fixture(t);
  await tables.save({
    id: 'events',
    title: 'Event log',
    schema: { type: 'object' },
  });
  const subscription = {
    name: 'Paid handler',
    enabled: true,
    onTable: {
      tableId: 'events',
      operations: ['put'],
      where: { kind: 'order.paid', data: { approved: true } },
      select: ['units'],
      recentWindowSeconds: 60,
    },
    nodes: [
      {
        id: 'record',
        name: 'Record',
        code: 'export default async()=>{throw Error("fixture")}',
      },
    ],
  };
  const handler = await tasks.save(subscription);
  const published = await tasks.save({
    name: 'Record a business event',
    service: {
      name: 'biz_notify',
      description: 'Save an event for interested subscribers.',
      outputNode: 'record',
    },
    inputSchema: { type: 'object', required: ['kind', 'units', 'data'] },
    nodes: [
      {
        id: 'record',
        name: 'Record',
        tables: [{ id: 'events', access: 'write' }],
        tools: ['table_rows_apply'],
        outputSchema: { type: 'object' },
        code: `import type { TaskContext } from '@omniweaver/task';
      export default async function(ctx:TaskContext) {
        await ctx.tools.call('table_rows_apply',{tableId:'events',operations:[{operation:'put',ifVersion:null,key:ctx.requestId,value:ctx.input}]});
        return {eventId:ctx.requestId};
      }`,
      },
    ],
  });
  const release = published.taskId + ':' + published.revision;
  const requestId = randomUUID();
  const data = {
    kind: 'order.paid',
    data: { approved: true, other: 1 },
    units: 7,
  };
  await tables.putRow('events', 'another', { ...data, kind: 'order.new' });
  assert.deepEqual(await store.due(true), []);
  const input = { release, requestId, input: data };
  const sent = (await tools.invoke('biz_notify', input)) as {
    status: string;
    output: unknown;
  };
  assert.equal(sent.status, 'succeeded');
  assert.deepEqual(sent.output, { eventId: requestId });
  assert.deepEqual(await tools.invoke('biz_notify', input), sent);
  await tables.putRow('events', requestId, {
    ...data,
    data: { approved: false },
  });
  assert.equal((await store.due(true)).length, 1);
  assert.equal((await store.tableBacklog(handler.task)).count, 1);
  const changes = await store.tableEvent(handler.task);
  assert.deepEqual(
    changes?.changes.map((c) => c.value),
    [{ units: 7 }],
  );
  await tasks.tick(true);
  const [failed] = await store.runs(handler.taskId);
  const after = await store.get(handler.taskId);
  assert.equal((await store.tableBacklog(after!)).count, 0);
  assert.equal(await store.tableEvent(after!), null);
  for (
    let i = 0;
    i < 100 && (await store.getRun(failed.id))?.status === 'running';
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await store.getRun(failed.id))?.status, 'failed');
  const update = await tasks.save(
    {
      ...subscription,
      onTable: { ...subscription.onTable, where: { kind: 'order.new' } },
    },
    handler.taskId,
    handler.revision,
  );
  await assert.rejects(
    tasks.start(handler.taskId, {
      revision: update.revision,
      retryRunId: failed.id,
      requestId: randomUUID(),
    }),
    { code: 'TASK_TRIGGER_INVALID' },
  );
  assert.equal((await store.tableBacklog(update.task)).count, 0);
});

test('a published assistant resolves only pinned instance methods, advertises its starter and cannot expand its own grants', async (t) => {
  const requests: string[] = [];
  let forbidden = false;
  const { tasks, tools, connect } = await fixture(t, {
    chat: async (request) => {
      requests.push(JSON.stringify(request.messages));
      assert.deepEqual(
        request.tools?.map((tool) => tool.function.name),
        ['tables_list'],
      );
      return {
        content: 'OK',
        model: 'fixture',
        ...(forbidden
          ? {
              toolCalls: [
                {
                  type: 'function' as const,
                  id: 'call',
                  function: { name: 'tasks_delete', arguments: '{}' },
                },
              ],
            }
          : {}),
      };
    },
  });
  const id = 'instance-quote';
  const method = {
    id,
    content: 'Only quote signed terms.',
    description: 'Quote preparation',
  };
  const save = async (
    definition: typeof method,
    expectedRevision: string | null,
  ) =>
    (await tools.invoke('settings_guidance_change', {
      operation: { action: 'save', definition, expectedRevision },
    })) as { revision: string };
  await save({ ...method, id: 'instance-other', content: 'UNRELATED' }, null);
  const current = await save(method, null);
  const agent = {
    ...definition,
    service: {
      ...definition.service,
      starter: 'Ask for the units before estimating.',
    },
    nodes: [
      {
        id: 'result',
        name: 'Assistant',
        tools: ['tables_list'],
        modelCall: {
          skills: [{ id, revision: current.revision }],
          prompt: 'Prepare a quote.',
          includeInput: true,
          useTools: true,
        },
        outputSchema: { type: 'string' },
      },
    ],
  };
  await tasks.save(agent);
  const client = await connect(true);
  const prompt = await client.getPrompt({
    name: 'omniweaver:' + name,
    arguments: { task: 'Quote for four.' },
  });
  assert.match(JSON.stringify(prompt), /Ask for the units/);
  const call = () =>
    tools.invoke(name, {
      requestId: randomUUID(),
      input: { units: 4 },
      release: tasks.publications()[0].release,
    }) as Promise<{ status: string; output?: string }>;
  assert.equal((await call()).output, 'OK');
  assert.match(requests[0], /Only quote signed terms/);
  assert.doesNotMatch(requests[0], /UNRELATED/);
  forbidden = true;
  assert.equal((await call()).status, 'failed');
  assert.equal(tasks.publications().length, 1);
  await save({ ...method, content: 'New method' }, current.revision);
  await assert.rejects(call(), { code: 'GUIDANCE_CHANGED' });
  assert.equal(requests.length, 2);
  await tasks.changePublication({name, action:'pause', release: tasks.publications()[0].release});
  await assert.rejects(client.getPrompt({name:'omniweaver:' + name, arguments:{task:'Quote for four.'}}));
  const paused = tasks.publications(true)[0];
  assert.ok(paused.paused);
  await assert.rejects(tasks.changePublication({name,action:'resume',release:paused.release}),{code:'GUIDANCE_CHANGED'});
  await tasks.changePublication({name,action:'withdraw',release:paused.release});
  assert.equal(tasks.publications(true).length,0);
});
test('both policy defaults can be read and executed as editable artifacts, with output checks, stale writes and rollback', async (t) => {
  const { connect, policies } = await fixture(t);
  const client = await connect();
  for (const id of ['repair', 'research'] as const) {
    const read = await client.callTool({
      name: 'settings_policy_get',
      arguments: { id },
    });
    const { code, sample } = read.structuredContent as {
      code: string;
      sample: unknown;
    };
    const result = await client.callTool({
      name: 'settings_policy_preview',
      arguments: { trial: { id, code, sample } },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const { hash, decision } = result.structuredContent as {
      hash: string;
      decision: unknown;
    };
    assert.deepEqual(
      decision,
      id === 'repair' ? true : ['22222222-2222-4222-8222-222222222222'],
    );
    const trial = { id, code, sample };
    const operation = {
      action: 'save',
      trial,
      expectedHash: hash,
      expectedRevision: null,
    };
    await assert.rejects(
      policies.change({ ...operation, trial: { ...trial, code: code + ' ' } }),
      { code: 'POLICY_CHANGED' },
    );
    const updated = await policies.change(operation);
    await assert.rejects(policies.change(operation), {
      code: 'POLICY_CHANGED',
    });
    await policies.change({
      action: 'rollback',
      id,
      expectedRevision: updated.revision,
    });
    assert.ok((await policies.get(id)).usingDefault);
  }
  const { sample, samples } = await policies.get('research');
  await assert.rejects(policies.preview({
    id: 'research',
    sample: samples![1],
    code: `import type {Input} from '@omniweaver/policy';
      export default (input: Input) => {
        const id = input.candidates[0]!.id;
        return [id, {id, holdAfterVerification: true as const}];
      }`,
  }), {code:'POLICY_INVALID'});
  const previous = await policies.preview({
    id: 'research',
    sample,
    code: `import type {Decision, Input} from '@omniweaver/policy';
      export default (input: Input): Decision => {
        const ids: Decision = input.candidates.map(c => c.id);
        return ids.sort((a,b) => a.localeCompare(b));
      }`,
  });
  assert.deepEqual(previous.decision, ['22222222-2222-4222-8222-222222222222']);
  for (const code of [
    "export default ()=>[{id:'not-in-snapshot',holdAfterVerification:true as const}]",
    "export default ()=>[{id:'22222222-2222-4222-8222-222222222222',holdAfterVerification:true as const,enabled:true}]",
    "export default ()=>['not-in-snapshot']",
    "export default ()=>['22222222-2222-4222-8222-222222222222','22222222-2222-4222-8222-222222222222']",
    "export default ():string[]=>{throw Error('PRIVATE_FIXTURE')}",
  ])
    await assert.rejects(policies.preview({ id: 'research', sample, code }), {
      code: 'POLICY_INVALID',
    });
});

test('large business results and decision code have read-only versioned resources without rerunning the action', async (t) => {
  const { tasks, tools, connect, store } = await fixture(t);
  const saved = await tasks.save({
    ...definition,
    nodes: [
      {
        id: 'result',
        name: 'Message',
        code: "export default ()=>'数据🔎'.repeat(2400)",
        outputSchema: { type: 'string' },
      },
    ],
  });
  const client = await connect(true);
  const call = (name: string, input: unknown) =>
    client.callTool({ name: 'platform_tool_call', arguments: { name, input } });
  const requestId = randomUUID();
  await call(name, {
    input: { units: 2 },
    requestId,
    release: tasks.publications()[0].release,
  });
  const receipt = await call('services_result', {
    name,
    taskId: saved.taskId,
    requestId,
  });
  const preview = receipt.structuredContent as {
    truncated: boolean;
    resources: string[];
  };
  assert.equal(preview.truncated, true);
  const uri = preview.resources[0];
  assert.ok(uri.startsWith('omniweaver://service-results/'));
  const result = await client.readResource({ uri });
  assert.equal(
    JSON.parse((result.contents[0] as { text: string }).text).output,
    '数据🔎'.repeat(2400),
  );
  assert.equal((await store.runs(saved.taskId)).length, 1);
  for (const [uri, pattern] of [
    ['omniweaver://policies/repair/full', /consecutiveFailures/],
    ['omniweaver://prompts/chat/full', /original/],
    ['omniweaver://services/' + name + '/full', /inputSchema/],
  ] as const) {
    const page = (await tools.invoke('platform_resources_read', { uri })) as {
      content: string;
      version: string;
    };
    assert.match(page.content, pattern);
    assert.match(page.version, /^[0-9a-f]{64}$/);
  }
});

test('published flow code must handle all phases and cannot extend tool grants or candidate authority', async (t) => {
  const { policies, connect } = await fixture(t);
  const client = await connect();
  for (const id of ['repair-flow', 'research-flow'] as const) {
    const read = await client.callTool({
      name: 'settings_policy_get',
      arguments: { id },
    });
    const { code, samples } = read.structuredContent as {
      code: string;
      samples: Record<string, unknown>[];
    };
    assert.ok(samples.length >= 3);
    for (const sample of samples) {
      const result = await client.callTool({
        name: 'settings_policy_preview',
        arguments: { trial: { id, code, sample } },
      });
      assert.ok(!result.isError, JSON.stringify(result.content));
    }
    const bad =
      id === 'repair-flow'
        ? code.replace(
            "return { action: 'verify' }",
            "return { action: 'stop' }",
          )
        : code.replace(
            "input.mode === 'find' ? ['discover']",
            "input.mode === 'find' ? ['verify']",
          );
    const trial = { id, code: bad, sample: samples[0] };
    const { hash } = await policies.preview(trial);
    await assert.rejects(
      policies.change({
        action: 'save',
        trial,
        expectedHash: hash,
        expectedRevision: null,
      }),
      { code: 'POLICY_INVALID' },
    );
    assert.equal((await policies.get(id)).revision, null);
    if (id === 'repair-flow') {
      await assert.rejects(
        policies.preview({
          id,
          sample: samples[0],
          code: code.replace(
            'tools: input.availableTools',
            "tools: ['tasks_delete']",
          ),
        }),
        { code: 'POLICY_INVALID' },
      );
    } else {
      const sample = samples.find((s) => s.stage === 'author');
      await assert.rejects(
        policies.preview({
          id,
          sample,
          code: "export default ()=>({order:['unseen']})",
        }),
        { code: 'POLICY_INVALID' },
      );
    }
  }
});

test('shipped business methods are editable through MCP and current across prompts, paged resources and background contexts', async (t) => {
  const { tools, connect } = await fixture(t);
  const client = await connect();
  const id = 'method-business-app';
  const read = () =>
    tools.invoke('settings_method_read', { id }) as Promise<{
      original: string;
      effective: string;
      revision: string | null;
    }>;
  const before = await read();
  assert.ok(!before.original.startsWith('---'));
  const change = async (operation: unknown) => {
    const result = await client.callTool({
      name: 'settings_guidance_change',
      arguments: { operation },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as { revision: string };
  };
  const override = {
    id,
    mode: 'replace',
    description: 'Instance business method',
    content: 'CUSTOM_APPLICATION_METHOD',
  };
  const saved = await change({
    action: 'save',
    definition: override,
    expectedRevision: null,
  });
  assert.equal((await read()).effective, override.content);
  const result = (await tools.invoke('skills_read', {
    id: 'omniweaver-business-app',
  })) as { content: string; bytes: number };
  assert.match(result.content, /name: omniweaver-business-app/);
  assert.match(result.content, /CUSTOM_APPLICATION_METHOD/);
  assert.equal(result.bytes, Buffer.byteLength(result.content));
  assert.doesNotMatch(result.content, /Build an application from the owner/);
  const prompt = await client.getPrompt({ name: 'omniweaver:business-app' });
  assert.match(JSON.stringify(prompt), /CUSTOM_APPLICATION_METHOD/);
  for (const uri of [
    'omniweaver://skills/omniweaver-business-app',
    'omniweaver://skills/omniweaver-business-app/SKILL.md',
  ]) {
    const data = await client.readResource({ uri });
    assert.equal((data.contents[0] as { text: string }).text, result.content);
  }
  const bootstrap = await tools.invoke('context_bootstrap', {});
  assert.match(JSON.stringify(bootstrap), /CUSTOM_APPLICATION_METHOD/);
  await assert.rejects(
    tools.invoke('settings_guidance_change', {
      operation: {
        action: 'save',
        definition: { ...override, id: 'method-overview' },
        expectedRevision: null,
      },
    }),
    { code: 'INVALID_ARGUMENT' },
  );
  await change({ action: 'delete', id, expectedRevision: saved.revision });
  assert.deepEqual(await read(), before);
});

test('operator capabilities expose live service, instruction and automation entry points without authorizing them in task code', async (t) => {
  const { tools, connect } = await fixture(t);
  const client = await connect(true);
  const response = await client.callTool({
    name: 'platform_tool_call',
    arguments: { name: 'platform_components', input: {} },
  });
  const { components } = response.structuredContent as {
    components: Array<{
      id: string;
      available: boolean;
      authoring: string[];
      runtime: string[];
    }>;
  };
  const names = new Set(tools.entries().map((item) => item.name));
  for (const id of ['services', 'automation', 'instructions']) {
    const component = components.find((item) => item.id === id);
    assert.ok(component?.available);
    assert.ok(component.authoring.length);
    assert.ok(component.authoring.every((name) => names.has(name)));
    assert.deepEqual(component.runtime, []);
  }
  const docs = await client.readResource({
    uri: 'omniweaver://docs/business-services',
  });
  assert.match(
    (docs.contents[0] as { text: string }).text,
    /settings_method_read/,
  );
});

test('source actions require an explicit sourceId and stay pinned to their workflow release', async (t) => {
  let enabled = true;
  const { tasks, tools, base, headers, create } = await fixture(
    t,
    undefined,
    () => enabled,
  );
  const service = { ...definition.service, target: 'source', sourceAction:{title:'检查错误',when:'failed'} };
  assert.equal((await tasks.validate({...definition,service:{...service,target:'workspace'}})).valid,false);
  assert.equal((await tasks.validate({ ...definition, service })).valid, false);
  const save = await tasks.save({
    ...definition,
    service,
    inputSchema: {
      ...definition.inputSchema,
      properties: {
        ...definition.inputSchema.properties,
        sourceId: { type: 'string' },
      },
      required: ['units', 'sourceId'],
    },
  });
  const list = (await tools.invoke('services_list', { target: 'source' })) as {
    items: { name: string; release: string }[];
  };
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].release, save.taskId + ':' + save.revision);
  const web = await fetch(base + '/api/services?target=source', {
    headers,
  }).then((r) => r.json());
  assert.deepEqual(web.items, list.items);
  const recovered = create();
  try {
    await recovered.recover();
    assert.deepEqual(recovered.publications(), tasks.publications());
    enabled = false;
    assert.equal(recovered.publications().length, 0);
    assert.equal(tasks.publications().length, 0);
    assert.ok(!tools.entries().some((tool) => tool.name === name));
    await assert.rejects(tools.invoke(name, {}), { code: 'TOOL_NOT_FOUND' });
    enabled = true;
    assert.ok(tools.entries().some((tool) => tool.name === name));
  } finally {
    await recovered.close();
  }
  await tasks.save(definition, save.taskId, save.revision);
  assert.deepEqual(
    (
      await fetch(base + '/api/services?target=source', { headers }).then((r) =>
        r.json(),
      )
    ).items,
    [],
  );
});

test('workspace actions publish as ordinary workflow services without any topic or source dependencies', async (t) => {
  const { tasks, tools, base, headers } = await fixture(t);
  const saved = await tasks.save({
    ...definition,
    service: { ...definition.service, target: 'workspace' },
  });
  const result = (await tools.invoke('services_list', {
    target: 'workspace',
  })) as { items: { name: string; release: string }[] };
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].release, saved.taskId + ':' + saved.revision);
  assert.deepEqual(
    (
      await fetch(base + '/api/services?target=workspace', { headers }).then(
        (r) => r.json(),
      )
    ).items,
    result.items,
  );
  await tasks.delete(saved.taskId, saved.revision);
  assert.equal(
    (
      await fetch(base + '/api/services?target=workspace', { headers }).then(
        (r) => r.json(),
      )
    ).items.length,
    0,
  );
});

test('publishing, pausing and withdrawing a local application preserve data and reject old operations', async (t) => {
  const { tasks, tools, base, headers, store, create } = await fixture(t);
  const saved = await tasks.save({
    ...definition,
    enabled: true,
    service: { ...definition.service, target: 'workspace' },
  });
  const release = saved.taskId + ':' + saved.revision;
  const first = (await tools.invoke(name, {
    release,
    requestId: randomUUID(),
    input: { units: 4 },
    waitMs: 5000,
  })) as { output: unknown };
  assert.deepEqual(first.output, { total: 12 });
  await tools.invoke('services_change', { name, release, action: 'pause' });
  assert.equal(tasks.publications().length, 0);
  assert.deepEqual(await store.due(true), []);
  const paused = tasks.publications(true)[0];
  assert.equal(paused.paused, true);
  await assert.rejects(
    tasks.start(saved.taskId, {
      revision: paused.revision,
      requestId: randomUUID(),
    }),
    { code: 'APPLICATION_DISABLED' },
  );
  const recovered = create();
  try {
    await recovered.recover();
    assert.equal(recovered.publications().length, 0);
    assert.equal(recovered.publications(true)[0].release, paused.release);
  } finally {
    await recovered.close();
  }
  const change = (action: string, release: string) =>
    fetch(base + '/api/services', {
      method: 'POST',
      headers,
      body: JSON.stringify({ action, release, name }),
    });
  assert.equal((await change('resume', release)).status, 409);
  assert.equal((await change('resume', paused.release)).status, 200);
  const active = tasks.publications()[0];
  assert.ok(active && !active.paused);
  assert.equal((await change('withdraw', active.release)).status, 200);
  assert.equal(tasks.publications(true).length, 0);
  const current = await tasks.get(saved.taskId);
  assert.equal(current.task.definition.enabled, false);
  assert.equal(current.runs.length, 1);
  assert.equal(current.task.definition.service, undefined);
});

test('portable package preview does not publish, installation is paused and a changed or duplicate payload is rejected', async (t) => {
  const { tasks, tools, base, headers, connect, store } = await fixture(t);
  const payload = {
    format: 'omniweaver.workflow/1',
    definition: {
      ...definition,
      enabled: true,
      service: { ...definition.service, version: '1.2.0', target: 'workspace' },
    },
  };
  const preview = await fetch(base + '/api/services/package/preview', {
    method: 'POST',
    headers,
    body: JSON.stringify({ package: payload }),
  });
  assert.equal(preview.status, 200);
  const { review, requestedSchedule } = await preview.json();
  assert.equal(requestedSchedule, true);
  const reordered=structuredClone(payload);
  reordered.definition.inputSchema=Object.fromEntries(Object.entries(payload.definition.inputSchema).reverse()) as typeof definition.inputSchema;
  assert.equal((await tasks.reviewPackage({package:reordered})).review,review);
  assert.deepEqual(await tasks.list(), []);
  await assert.rejects(
    tools.invoke('services_package_install', {
      package: {
        ...payload,
        definition: { ...payload.definition, name: 'Other' },
      },
      review,
    }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const client = await connect();
  const result = await client.callTool({
    name: 'services_package_install',
    arguments: { package: payload, review },
  });
  assert.ok(!result.isError);
  const installed = result.structuredContent as {
    taskId: string;
    release: string;
    paused: boolean;
  };
  assert.equal(installed.paused, true);
  assert.deepEqual(await store.due(), []);
  assert.equal(tasks.publications().length, 0);
  assert.equal(
    (await tasks.get(installed.taskId)).task.definition.enabled,
    false,
  );
  assert.equal((await tasks.get(installed.taskId)).runs.length, 0);
  await assert.rejects(
    tools.invoke('services_package_install', { package: payload, review }),
    { code: 'TASK_SERVICE_CONFLICT' },
  );
  await tools.invoke('services_change', {
    name,
    release: installed.release,
    action: 'resume',
  });
  assert.equal(tasks.publications()[0].version, '1.2.0');
  const receipt = (await tools.invoke(name, {
    release: tasks.publications()[0].release,
    requestId: randomUUID(),
    input: { units: 4 },
    waitMs: 5000,
  })) as { output: unknown };
  assert.deepEqual(receipt.output, { total: 12 });
});

test('application history follows declared surfaces, task identity and source, with no inputs or outputs exposed', async (t) => {
  const { tasks, tools, base, headers, connect } = await fixture(t);
  const app = {
    ...definition,
    service: {
      ...definition.service,
      target: 'source',
      history: { title: '报价记录', surfaces: ['chat', 'source'] },
    },
    inputSchema: {
      ...definition.inputSchema,
      properties: {
        ...definition.inputSchema.properties,
        sourceId: { type: 'string' },
      },
      required: ['sourceId', 'units'],
    },
  };
  const { taskId, revision } = await tasks.save(app);
  const sourceId = randomUUID(),
    second = randomUUID(),
    release = taskId + ':' + revision;
  const invoke = async (id: string) =>
    (await tools.invoke(name, {
      release,
      requestId: randomUUID(),
      input: { sourceId: id, units: 4 },
      waitMs: 5000,
    })) as { runId: string };
  const first = await invoke(sourceId);
  await invoke(second);
  const client = await connect();
  const result = await client.callTool({
    name: 'services_history',
    arguments: { name, sourceId, release },
  });
  assert.ok(!result.isError);
  const page = result.structuredContent as { items: { runId: string }[] };
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].runId, first.runId);
  assert.ok(!('input' in page.items[0]) && !('output' in page.items[0]));
  const all = await fetch(
    base +
      '/api/services/' +
      name +
      '/history?release=' +
      encodeURIComponent(release),
    { headers },
  ).then((r) => r.json());
  assert.equal(all.items.length, 2);
  const fresh = await tasks.save(
    {
      ...app,
      service: {
        ...app.service,
        history: { title: '报价记录', surfaces: ['source'] },
      },
    },
    taskId,
    revision,
  );
  await assert.rejects(
    tools.invoke('services_history', { name, release, sourceId }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const latest = taskId + ':' + fresh.revision;
  await assert.rejects(
    tools.invoke('services_history', { name, release: latest }),
    { code: 'TASK_RESOURCE_DENIED' },
  );
  await tools.invoke('services_change', {
    name,
    release: latest,
    action: 'pause',
  });
  await assert.rejects(
    tools.invoke('services_history', { name, release: latest, sourceId }),
    { code: 'TASK_SERVICE_NOT_FOUND' },
  );
});

test('workflow package upgrade compares three definitions, retains its identity and rejects stale approval', async (t) => {
  const { tasks, tools, store } = await fixture(t);
  function release(version: string, price: number) {
    return {
      format: 'omniweaver.workflow/1',
      definition: {
        ...definition,
        service: { ...definition.service, version },
        nodes: [
          {
            ...definition.nodes[0],
            code: definition.nodes[0].code.replace('* 3', '* ' + price),
          },
        ],
      },
    };
  }
  const one = release('1.0.0', 3);
  const preview = await tasks.reviewPackage({ package: one });
  const saved = await tasks.installPackage({
    package: one,
    review: preview.review,
  });
  await tasks.changePublication({
    name,
    action: 'resume',
    release: saved.release,
  });
  const two = release('1.1.0', 4);
  const plain = await tasks.reviewPackage({ package: two });
  assert.equal(plain.update?.customized, false);
  const second = await tasks.installPackage({
    package: two,
    review: plain.review,
    expectedRelease: plain.update!.expectedRelease,
  });
  assert.equal(second.taskId, saved.taskId);
  assert.equal(second.paused, false);
  const { task } = await tasks.get(saved.taskId);
  const edit = await tasks.save(
    { ...task.definition, name: 'Local title' },
    task.id,
    task.revision,
  );
  const three = release('1.2.0', 5);
  const review = await tasks.reviewPackage({ package: three });
  assert.equal(review.update?.customized, true);
  assert.equal(review.update?.original.service?.version, '1.1.0');
  assert.equal(review.update?.current.name, 'Local title');
  assert.equal(review.incoming.service?.version, '1.2.0');
  const expectedRelease = review.update!.expectedRelease;
  await assert.rejects(
    tasks.installPackage({
      package: three,
      review: review.review,
      expectedRelease,
    }),
    { code: 'APPLICATION_MERGE_REQUIRED' },
  );
  const merged = { ...three.definition, name: 'Local title' };
  const trial = await tasks.reviewPackage({ package: three, merged });
  await tasks.save(
    { ...edit.task.definition, name: 'New local title' },
    task.id,
    edit.revision,
  );
  await assert.rejects(
    tasks.installPackage({
      package: three,
      merged,
      review: trial.review,
      expectedRelease,
    }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const candidate = { ...merged, name: 'New local title' };
  const latest = await tasks.reviewPackage({
    package: three,
    merged: candidate,
  });
  const installed = await tasks.installPackage({
    package: three,
    merged: candidate,
    review: latest.review,
    expectedRelease: latest.update!.expectedRelease,
  });
  const result = (await tools.invoke(name, {
    release: installed.release,
    requestId: randomUUID(),
    input: { units: 4 },
    waitMs: 5000,
  })) as { output: unknown };
  assert.deepEqual(result.output, { total: 20 });
  assert.equal(
    (await tasks.get(task.id)).task.definition.name,
    'New local title',
  );
  assert.equal((await store.packageBase(task.id))?.service?.version, '1.2.0');
  await tasks.delete(task.id, Number(installed.release.split(':')[1]));
  assert.equal(await store.packageBase(task.id), undefined);
});

test('workflow updates cannot silently add permissions to a running application', async (t) => {
  const { tasks, store } = await fixture(t);
  const initial = {
    format: 'omniweaver.workflow/1',
    definition: {
      ...definition,
      service: { ...definition.service, version: '1.0.0' },
    },
  };
  const review = await tasks.reviewPackage({ package: initial });
  const installed = await tasks.installPackage({
    package: initial,
    review: review.review,
  });
  await tasks.changePublication({
    name,
    release: installed.release,
    action: 'resume',
  });
  const incoming = {
    ...initial,
    definition: {
      ...initial.definition,
      service: { ...initial.definition.service, version: '2.0.0' },
      nodes: [{ ...definition.nodes[0], tools: ['http_request'] }],
    },
  };
  const tablePackage = {
    ...incoming,
    definition: {
      ...incoming.definition,
      nodes: [{ ...definition.nodes[0], createTables: true }],
    },
  };
  const retryPackage={...initial,definition:{...initial.definition,service:incoming.definition.service,retryMinutes:[30]}};
  const retryReview=await tasks.reviewPackage({package:retryPackage});
  assert.equal(retryReview.update?.scopeChanged,true);
  await assert.rejects(tasks.installPackage({package:retryPackage,review:retryReview.review,expectedRelease:retryReview.update!.expectedRelease}),{code:'APPLICATION_SCOPE_CHANGED'});
  const tableReview = await tasks.reviewPackage({ package: tablePackage });
  assert.equal(tableReview.update?.scopeChanged, true);
  await assert.rejects(
    tasks.installPackage({
      package: tablePackage,
      review: tableReview.review,
      expectedRelease: tableReview.update!.expectedRelease,
    }),
    { code: 'APPLICATION_SCOPE_CHANGED' },
  );
  const preview = await tasks.reviewPackage({ package: incoming });
  assert.equal(preview.update?.scopeChanged, true);
  const args = {
    package: incoming,
    review: preview.review,
    expectedRelease: preview.update!.expectedRelease,
  };
  await assert.rejects(tasks.installPackage(args), {
    code: 'APPLICATION_SCOPE_CHANGED',
  });
  assert.equal(
    (await store.packageBase(installed.taskId))!.service?.version,
    '1.0.0',
  );
  await tasks.changePublication({
    name,
    release: args.expectedRelease,
    action: 'pause',
  });
  await assert.rejects(tasks.installPackage(args), {
    code: 'TASK_REVISION_CONFLICT',
  });
  const next = await tasks.reviewPackage({ package: incoming });
  const result = await tasks.installPackage({
    ...args,
    review: next.review,
    expectedRelease: next.update!.expectedRelease,
  });
  assert.equal(result.paused, true);
  assert.deepEqual(tasks.publications(), []);
  assert.equal(
    (await store.packageBase(installed.taskId))!.service?.version,
    '2.0.0',
  );
});

test('application changes immediately return the same visible actions and histories as a new request', async (t) => {
  const { base, headers, tasks } = await fixture(t, undefined, undefined, true);
  const endpoint = base + '/api/applications';
  const change = async (action: string, revision: number) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'collection', action, revision }),
    });
    assert.equal(response.status, 200);
    const changed = await response.json();
    assert.deepEqual(
      changed,
      await (await fetch(endpoint, { headers })).json(),
    );
    return changed;
  };
  await change('install', 1);
  await tasks.save({
    ...definition,
    service: {
      ...definition.service,
      target: 'source',
      history: { title: 'Records', surfaces: ['chat', 'source'] },
    },
    inputSchema: {
      type: 'object',
      properties: { sourceId: { type: 'string' } },
      required: ['sourceId'],
    },
  });
  const active = await (await fetch(endpoint, { headers })).json();
  assert.equal(active.histories.length, 1);
  const inactive = await change('disable', 2);
  assert.deepEqual(inactive.histories, []);
  assert.notEqual(inactive.sourceActionsRevision, active.sourceActionsRevision);
  const resumed = await change('enable', 3);
  assert.deepEqual(resumed.histories, active.histories);
});

test('portable shop analysis works with no collection or model and reports bad rows without partial totals', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { tasks, tools } = await fixture(t, undefined, () => false, true);
  const payload = JSON.parse(
    await readFile(
      new URL(
        '../../../examples/shop-summary.application.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const { review } = await tasks.reviewPackage({ package: payload });
  const saved = await tasks.installPackage({ package: payload, review });
  await tasks.changePublication({
    name: saved.name,
    action: 'resume',
    release: saved.release,
  });
  const [service] = tasks.publications();
  assert.equal(service.resultPage?.html,payload.definition.service.resultPage.html);
  const listed=await tools.invoke('services_list',{}) as {items:unknown[]};
  assert.ok(!JSON.stringify(listed).includes('data-field'));
  const restarted=await tasks.get(service.taskId);
  assert.deepEqual(restarted.task.definition.service?.resultPage,service.resultPage);
  const run = async (text: string) => {
    const result = (await tools.invoke(service.name, {
      release: service.release,
      requestId: randomUUID(),
      waitMs: 10000,
      input: { text },
    })) as { status: string; output: unknown };
    assert.equal(result.status, 'succeeded');
    return result.output;
  };
  assert.deepEqual(await run('东店，12\n西店\t7\n东店,3'), {
    status: '已汇总全部记录',
    total: 22,
    shops: [
      { shop: '东店', units: 15 },
      { shop: '西店', units: 7 },
    ],
  });
  assert.deepEqual(await run('东店，12\n西店,缺失'), {
    status: '请修正后重试，本次没有汇总',
    errors: [{ line: 2, reason: '请填写门店和最多九位的非负整数件数' }],
  });
});

test('chat history reports automatic application runs with their original trigger and no private fields',async t=>{
  const {tasks,tools,store}=await fixture(t);
  const saved=await tasks.save({...definition,enabled:true,input:{units:3},
    service:{...definition.service,history:{title:'Recent runs',surfaces:['chat']}}});
  const accepted=await tasks.start(saved.taskId,{revision:saved.revision,requestId:randomUUID()},'schedule');
  const {release}=tasks.publications()[0];
  const history=await tools.invoke('services_history',{name,release}) as {items:{runId:string;trigger:string}[]};
  assert.equal(history.items.length,1);
  assert.equal(history.items[0].trigger,'schedule');
  assert.equal(history.items[0].runId,accepted.runId);
  assert.ok(!('input' in history.items[0]));
  assert.equal((await store.getRun(accepted.runId))?.trigger,'schedule');
});

test('application preferences stay local across upgrades, exports, calls and stale concurrent settings', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { tasks, base, headers, connect, store } = await fixture(t);
  const payload = JSON.parse(
    await readFile(
      new URL(
        '../../../examples/shop-summary.application.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const review = await tasks.reviewPackage({ package: payload });
  const saved = await tasks.installPackage({
    package: payload,
    review: review.review,
  });
  const client = await connect(true);
  const patch = {
    name: saved.name,
    release: saved.release,
    action: 'configure',
    values: { descending: false },
  };
  for (const values of [{ other: 1 }, { descending: 'false' }, {}])
    await assert.rejects(tasks.changePublication({ ...patch, values }), {
      code: 'INVALID_ARGUMENT',
    });
  const applied = await client.callTool({
    name: 'platform_tool_call',
    arguments: { name: 'services_change', input: patch },
  });
  assert.ok(!applied.isError);
  await assert.rejects(tasks.changePublication(patch), {
    code: 'TASK_REVISION_CONFLICT',
  });
  assert.equal(tasks.publications(true)[0].paused, true);
  assert.equal((await store.publishedServices())[0].configurable, true);
  const [current]=tasks.publications(true);
  const exported=await tasks.exportPackage({kind:'workflow',id:current.name,release:current.release});
  assert.ok(exported.format==='omniweaver.workflow/1');
  assert.deepEqual(exported.definition.appSettings,payload.definition.appSettings);
  assert.equal((await tasks.get(saved.taskId)).task.definition.appSettings?.[0].value,false);
  const next = structuredClone(payload);
  next.definition.service.version = '1.1.0';
  const plan = await tasks.reviewPackage({ package: next });
  assert.equal(plan.update?.customized, false);
  const incompatible = structuredClone(next);
  incompatible.definition.appSettings[0].key = 'ascending';
  await assert.rejects(tasks.reviewPackage({ package: incompatible }), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  const updated = await tasks.installPackage({
    package: next,
    review: plan.review,
    expectedRelease: plan.update!.expectedRelease,
  });
  assert.equal(
    (await store.packageBase(saved.taskId))?.appSettings?.[0].value,
    undefined,
  );
  await tasks.changePublication({
    name: saved.name,
    release: updated.release,
    action: 'resume',
  });
  const invoke = async () => {
    const [item] = tasks.publications();
    const receipt = await tasks.callService(item.name, {
      release: item.release,
      requestId: randomUUID(),
      input: { text: '甲,8\n乙,3' },
      waitMs: 5000,
    });
    return (receipt.output as { shops: { units: number }[] }).shops[0].units;
  };
  assert.equal(await invoke(), 3);
  const res = await fetch(base + '/api/services', {
    headers,
    method: 'POST',
    body: JSON.stringify({
      ...patch,
      release: tasks.publications()[0].release,
      values: { descending: null },
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(await invoke(), 8);
});

test('bundle installation, local edits, activation and withdrawal share a transaction and one reviewed release', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { tasks, base, headers, connect, store, create } = await fixture(t);
  const payload = JSON.parse(
    await readFile(
      new URL('../../../examples/shop.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  const key = payload.key;
  const client = await connect(true);
  const preview = await fetch(base + '/api/services/bundles/preview', {
    method: 'POST',
    headers,
    body: JSON.stringify({ package: payload }),
  });
  assert.equal(preview.status, 200);
  const { review } = await preview.json();
  assert.equal((await tasks.list()).length, 0);
  const installed = await client.callTool({
    name: 'platform_tool_call',
    arguments: {
      name: 'services_bundle_install',
      input: { package: payload, review },
    },
  });
  assert.ok(!installed.isError, JSON.stringify(installed.structuredContent));
  const [first] = (await tasks.listBundles({ key })).items;
  assert.equal(first.paused, true);
  assert.equal(tasks.publications().length, 0);
  const member = first.members[0];
  await assert.rejects(
    tasks.changePublication({
      action: 'resume',
      name: member.name,
      release: member.release,
    }),
    { code: 'APPLICATION_MEMBER_BOUND' },
  );
  const { task } = await tasks.get(member.taskId);
  await assert.rejects(tasks.delete(task.id, task.revision), {
    code: 'APPLICATION_MEMBER_BOUND',
  });
  const res = await fetch(base + '/api/services/bundles', {
    method: 'POST',
    headers,
    body: JSON.stringify({ key, action: 'resume', release: first.release }),
  });
  assert.equal(res.status, 200);
  const live = await res.json();
  assert.equal(tasks.publications().length, 2);
  const active = tasks.publications()[0];
  const changed = await tasks.save(
    {
      ...task.definition,
      name: 'Local estimate',
      service: { ...task.definition.service, paused: false },
    },
    member.taskId,
    active.revision,
  );
  await assert.rejects(
    tasks.changeBundle({ key, action: 'pause', release: live.release }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const next = structuredClone(payload);
  next.version = '1.1.0';
  for (const d of next.workflows) d.service.version = next.version;
  const plan = await tasks.reviewBundle({ package: next });
  assert.equal(plan.update?.customized, true);
  await assert.rejects(
    tasks.installBundle({
      package: next,
      review: plan.review,
      expectedRelease: plan.update!.expectedRelease,
    }),
    { code: 'APPLICATION_MERGE_REQUIRED' },
  );
  const merged = {
    [member.name]: { ...next.workflows[0], name: 'Local estimate' },
  };
  const tested = await tasks.reviewBundle({ package: next, merged });
  const result = await tasks.installBundle({
    package: next,
    merged,
    review: tested.review,
    expectedRelease: tested.update!.expectedRelease,
  });
  assert.equal(result.members[0].title, 'Local estimate');
  assert.equal(result.members[0].taskId, changed.taskId);
  assert.equal(result.paused, false);
  assert.equal((await store.packageBase(member.taskId))?.name, '报价计算');
  const reopened = create();
  t.after(() => reopened.close());
  await reopened.recover();
  assert.deepEqual((await reopened.listBundles({ key })).items, [result]);
  await reopened.changeBundle({
    key,
    release: result.release,
    action: 'withdraw',
  });
  assert.equal(reopened.publications(true).length, 0);
  assert.equal((await reopened.listBundles({})).items.length, 0);
  assert.equal((await reopened.list()).length, 2);
});

test('bundle publication rolls back earlier writes on a late member conflict', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { tasks, store } = await fixture(t);
  const payload = JSON.parse(
    await readFile(
      new URL('../../../examples/shop.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  const preview = await tasks.reviewBundle({ package: payload });
  // Simulate another writer claiming the second name after preflight.
  const save = store.saveBundle.bind(store);
  store.saveBundle = async (...args) => {
    const other = await tasks.save(payload.workflows[1]);
    assert.ok(other.taskId);
    return save(...args);
  };
  await assert.rejects(
    tasks.installBundle({ package: payload, review: preview.review }),
    { code: 'TASK_SERVICE_CONFLICT' },
  );
  assert.deepEqual(await store.bundles(), []);
  assert.equal((await tasks.list()).length, 1);
  assert.equal((await store.publishedServices())[0].name, 'biz_shop_summary');
  assert.deepEqual(
    tasks.publications().map((item) => item.name),
    ['biz_shop_summary'],
  );
});

test('a bundle cannot acquire a new member while active or replay an approval after a later member edit', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { tasks, base, headers } = await fixture(t);
  const payload = JSON.parse(
    await readFile(
      new URL('../../../examples/shop.bundle.json', import.meta.url),
      'utf8',
    ),
  );
  const { key } = payload;
  const { review } = await tasks.reviewBundle({ package: payload });
  const installed = await tasks.installBundle({ package: payload, review });
  await tasks.changeBundle({
    key,
    release: installed.release,
    action: 'resume',
  });
  const view = await fetch(
    base + '/api/services?includePaused=1&limit=1&offset=1',
    { headers },
  ).then((res) => res.json());
  assert.equal(view.bundles[0].key, key);
  assert.equal(view.bundles[0].members.length, 2);
  const next = structuredClone(payload);
  next.version = '1.1.0';
  next.workflows.push({
    ...definition,
    service: { ...definition.service, name: 'biz_new' },
  });
  for (const workflow of next.workflows)
    workflow.service.version = next.version;
  const active = await tasks.reviewBundle({ package: next });
  assert.ok(active.update?.scopeChanged);
  await assert.rejects(
    tasks.installBundle({
      package: next,
      expectedRelease: active.update!.expectedRelease,
      review: active.review,
    }),
    { code: 'APPLICATION_SCOPE_CHANGED' },
  );
  await tasks.changeBundle({
    key,
    release: active.update!.expectedRelease,
    action: 'pause',
  });
  const pending = await tasks.reviewBundle({ package: next });
  const second = tasks.publications(true)[1];
  await tasks.changePublication({
    name: second.name,
    release: second.release,
    action: 'configure',
    values: { descending: false },
  });
  await assert.rejects(
    tasks.installBundle({
      package: next,
      expectedRelease: pending.update!.expectedRelease,
      review: pending.review,
    }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const checked = await tasks.reviewBundle({ package: next });
  const upgraded = await tasks.installBundle({
    package: next,
    expectedRelease: checked.update!.expectedRelease,
    review: checked.review,
  });
  assert.equal(upgraded.members.length, 3);
  assert.ok(
    upgraded.members.every((member) => member.paused && !member.automatic),
  );
  assert.equal(
    (await tasks.get(second.taskId)).task.definition.appSettings?.[0].value,
    false,
  );
});

async function stockBundle() {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(
    await readFile(
      new URL('../../../examples/inventory.bundle.json', import.meta.url),
      'utf8',
    ),
  );
}

test('bundle tables install with local publisher identity and retain rows through a reviewed schema upgrade and withdrawal', async (t) => {
  const { tasks, tables, connect, base, headers } = await fixture(t);
  const payload = await stockBundle();
  const { key } = payload;
  const preview = await tasks.reviewBundle({ package: payload });
  assert.deepEqual(await tables.list(), []);
  const client = await connect(true);
  const installed = await client.callTool({
    name: 'platform_tool_call',
    arguments: {
      name: 'services_bundle_install',
      input: { package: payload, review: preview.review },
    },
  });
  assert.ok(!installed.isError, JSON.stringify(installed.structuredContent));
  const first = (await tasks.listBundles({ key })).items[0];
  assert.equal(
    first.release,
    (installed.structuredContent as { release: string }).release,
  );
  assert.deepEqual(first.tables, [{ id: 'shop_stock', revision: 1 }]);
  const publisher = first.members.find((m) => m.name === 'biz_set_stock')!;
  assert.equal(
    (await tables.get('shop_stock')).publisherTaskId,
    publisher.taskId,
  );
  await assert.rejects(
    tables.save(
      { id: 'shop_stock', title: 'Blocked', schema: payload.tables[0].schema },
      1,
    ),
    { code: 'APPLICATION_MEMBER_BOUND' },
  );
  await tasks.changeBundle({ key, release: first.release, action: 'resume' });
  const call = async (name: string, input: unknown) => {
    const service = tasks.publications().find((s) => s.name === name)!;
    const result = await fetch(base + '/api/services/' + name, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        input,
        release: service.release,
        waitMs: 10000,
        requestId: randomUUID(),
      }),
    }).then((r) => r.json());
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    return result.output;
  };
  const sku = 'SKU-01';
  assert.equal((await call('biz_get_stock', { sku })).status, '未登记');
  assert.equal((await call('biz_set_stock', { sku, quantity: 0 })).quantity, 0);
  assert.equal((await call('biz_get_stock', { sku })).status, '已登记');
  const [active] = (await tasks.listBundles({ key })).items;
  const query = { kind: 'bundle', id: key, release: active.release };
  const exported = await fetch(
    base + '/api/services/export?' + new URLSearchParams(query),
    { headers },
  ).then((r) => r.json());
  assert.equal(exported.tables[0].publisher, 'biz_set_stock');
  assert.deepEqual(exported.tables[0].schema, payload.tables[0].schema);
  assert.ok(!JSON.stringify(exported).includes(sku));
  assert.ok(!JSON.stringify(exported).includes(publisher.taskId));
  const native = await connect();
  const external = await native.callTool({
    name: 'services_export',
    arguments: query,
  });
  assert.deepEqual(external.structuredContent, exported);
  const lookup = await client.callTool({
    name: 'platform_tool_call',
    arguments: { name: 'services_export', input: query },
  });
  assert.ok(!lookup.isError);
  const text = await client.readResource({
    uri: 'omniweaver://service-packages/bundle/' + key + '/' + active.release,
  });
  assert.deepEqual(
    JSON.parse((text.contents[0] as { text: string }).text),
    exported,
  );
  await assert.rejects(
    tasks.exportPackage({
      kind: 'workflow',
      id: publisher.name,
      release: publisher.release,
    }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const currentMember = active.members.find(
    (item) => item.name === publisher.name,
  )!;
  await assert.rejects(
    tasks.exportPackage({
      kind: 'workflow',
      id: publisher.name,
      release: currentMember.release,
    }),
    { code: 'APPLICATION_MEMBER_BOUND' },
  );
  const other = await fixture(t);
  const checked = await other.tasks.reviewBundle({ package: exported });
  const copied = await other.tasks.installBundle({
    package: exported,
    review: checked.review,
  });
  assert.ok(copied.paused);
  const destination = copied.members.find((m) => m.name === 'biz_set_stock')!;
  assert.notEqual(destination.taskId, publisher.taskId);
  assert.equal(
    (await other.tables.get('shop_stock')).publisherTaskId,
    destination.taskId,
  );
  assert.equal(await other.tables.getRow('shop_stock', sku), null);
  const next = structuredClone(payload);
  next.version = '1.1.0';
  for (const flow of next.workflows) flow.service.version = next.version;
  next.tables[0].schema.properties.warehouse = { type: 'string' };
  const before = await tasks.reviewBundle({ package: next });
  assert.ok(before.update?.scopeChanged);
  await assert.rejects(
    tasks.installBundle({
      package: next,
      review: before.review,
      expectedRelease: before.update!.expectedRelease,
    }),
    { code: 'APPLICATION_SCOPE_CHANGED' },
  );
  await tasks.changeBundle({
    key,
    release: before.update!.expectedRelease,
    action: 'pause',
  });
  await assert.rejects(tasks.exportPackage(query), {
    code: 'TASK_REVISION_CONFLICT',
  });
  const plan = await tasks.reviewBundle({ package: next });
  const { revision, ...definition } = await tables.get('shop_stock');
  await tables.save({ ...definition, title: '本地库存' }, revision);
  await assert.rejects(
    tasks.installBundle({
      package: next,
      review: plan.review,
      expectedRelease: plan.update!.expectedRelease,
    }),
    { code: 'TASK_REVISION_CONFLICT' },
  );
  const custom = await tasks.reviewBundle({ package: next });
  assert.equal(custom.tables[0].current?.title, '本地库存');
  assert.equal(custom.tables[0].original?.title, '商品库存');
  await assert.rejects(
    tasks.installBundle({
      package: next,
      review: custom.review,
      expectedRelease: custom.update!.expectedRelease,
    }),
    { code: 'APPLICATION_MERGE_REQUIRED' },
  );
  const mergedTables = { shop_stock: { ...next.tables[0], title: '本地库存' } };
  const reviewed = await tasks.reviewBundle({ package: next, mergedTables });
  const updated = await tasks.installBundle({
    package: next,
    mergedTables,
    review: reviewed.review,
    expectedRelease: reviewed.update!.expectedRelease,
  });
  assert.equal(updated.tables[0].revision, 3);
  assert.equal((await tables.get('shop_stock')).title, '本地库存');
  assert.equal(
    (await tables.get('shop_stock')).publisherTaskId,
    publisher.taskId,
  );
  await tasks.changeBundle({
    key,
    release: updated.release,
    action: 'withdraw',
  });
  assert.deepEqual((await tables.getRow('shop_stock', sku))?.value, {
    sku,
    quantity: 0,
  });
});

test('bundle tables cannot take over existing storage or leave definitions after a late conflict', async (t) => {
  const { tasks, store, tables } = await fixture(t);
  const payload = await stockBundle();
  const reserved = {
    id: 'z_reserved',
    title: '外部表',
    schema: { type: 'object' },
  };
  payload.tables.push(reserved);
  const { review } = await tasks.reviewBundle({ package: payload });
  const save = store.saveBundle.bind(store);
  store.saveBundle = async (...args) => {
    await tables.save(reserved);
    return save(...args);
  };
  await assert.rejects(tasks.installBundle({ package: payload, review }), {
    code: 'TABLE_REVISION_CONFLICT',
  });
  assert.deepEqual(
    (await tables.list()).map((t) => t.id),
    ['z_reserved'],
  );
  assert.deepEqual(await tasks.list(), []);
  assert.deepEqual(await store.bundles(), []);
  await assert.rejects(tasks.reviewBundle({ package: payload }), {
    code: 'TABLE_IN_USE',
  });
});

test('single workflow with a table rejects destructive schema changes, arbitrary publishers, and deletion before withdrawal', async (t) => {
  const { tasks, tables } = await fixture(t);
  const payload = await stockBundle();
  payload.workflows = payload.workflows.slice(0, 1);
  const table = payload.tables[0];
  const invalid = structuredClone(payload);
  invalid.tables[0].publisher = 'biz_unknown';
  await assert.rejects(tasks.reviewBundle({ package: invalid }), {
    code: 'TABLE_UPSTREAM_UNAVAILABLE',
  });
  const withoutPublisher = structuredClone(payload);
  delete withoutPublisher.tables[0].publisher;
  const { review } = await tasks.reviewBundle({ package: withoutPublisher });
  const reordered = structuredClone(withoutPublisher);
  reordered.tables[0].schema = Object.fromEntries(
    Object.entries(table.schema).reverse(),
  );
  const saved = await tasks.installBundle({ package: reordered, review });
  await assert.rejects(tables.delete(table.id, 1), { code: 'TABLE_IN_USE' });
  const next = structuredClone(reordered);
  next.version = next.workflows[0].service.version = '1.1.0';
  next.tables[0].schema.properties.quantity.type = 'string';
  await assert.rejects(tasks.reviewBundle({ package: next }), {
    code: 'APPLICATION_INCOMPATIBLE',
  });
  assert.equal((await tables.get(table.id)).revision, 1);
  await tasks.changeBundle({
    key: saved.key,
    release: saved.release,
    action: 'withdraw',
  });
  assert.equal((await tables.get(table.id)).revision, 1);
});

test('an individual workflow edit cannot orphan a bundle table even without subscribers', async (t) => {
  const { tasks } = await fixture(t);
  const payload = await stockBundle();
  const plan = await tasks.reviewBundle({ package: payload });
  const bundle = await tasks.installBundle({
    package: payload,
    review: plan.review,
  });
  const member = bundle.members.find((m) => m.name === 'biz_set_stock')!;
  const { task } = await tasks.get(member.taskId);
  const copy = structuredClone(task.definition);
  copy.nodes[0].tools = [];
  copy.nodes[0].tables = [];
  copy.nodes[0].code =
    'export default async function run(){return {sku:"a",quantity:0}}';
  await assert.rejects(tasks.save(copy, member.taskId, task.revision), {
    code: 'TABLE_UPSTREAM_UNAVAILABLE',
  });
  assert.equal((await tasks.get(member.taskId)).task.revision, task.revision);
});

test('large import handoff stays instance-local, pages the reviewed package and checks approval on both AI channels', async (t) => {
  const { base, headers, tools, connect, tasks } = await fixture(t);
  const other = await fixture(t);
  const client = await connect(true);
  for (const kind of ['workflow', 'bundle']) {
    const bundle = kind === 'bundle';
    const payload = bundle
      ? await stockBundle()
      : {
          format: 'omniweaver.workflow/1',
          definition: {
            ...definition,
            service: { ...definition.service, version: '1.0.0' },
          },
        };
    const first = bundle ? payload.workflows[0] : payload.definition;
    first.nodes[0].code += '\n// ' + 'example '.repeat(2300);
    const { review } = bundle
      ? await tasks.reviewBundle({ package: payload })
      : await tasks.reviewPackage({ package: payload });
    const stage = (hash: string) =>
      fetch(base + '/api/services/package/draft', {
        method: 'POST',
        headers,
        body: JSON.stringify({ package: payload, review: hash }),
      });
    assert.ok(!(await stage('0'.repeat(64))).ok);
    const response = await stage(review);
    assert.equal(response.status, 200);
    const { id } = await response.json();
    assert.match(id, /^[a-f0-9-]{36}$/);
    const prefix = bundle ? 'services_bundle_' : 'services_package_';
    const uri = 'omniweaver://' + kind + '-drafts/' + id + '/full';
    const page = (await tools.invoke('platform_resources_read', { uri })) as {
      content: string;
      version: string;
    };
    const page2 = (await tools.invoke('platform_resources_read', {
      uri,
      version: page.version,
      offset: page.content.length,
    })) as { content: string };
    assert.ok(page2.content.length > 0);
    assert.ok(page.content.length > 0);
    assert.match(page.version, /^[a-f0-9]{64}$/);
    const raw = await client.readResource({ uri });
    const draft = JSON.parse((raw.contents[0] as { text: string }).text);
    assert.equal(draft.review, review);
    assert.ok(JSON.stringify(draft.incoming).includes('example '.repeat(2100)));
    await assert.rejects(
      other.tools.invoke(prefix + 'preview', { package: id }),
      { code: 'INVALID_ARGUMENT' },
    );
    await assert.rejects(
      tools.invoke(prefix + 'install', { package: id, review: '0'.repeat(64) }),
      { code: 'TASK_REVISION_CONFLICT' },
    );
    if (bundle) {
      const saved = await client.callTool({
        name: 'platform_tool_call',
        arguments: { name: prefix + 'install', input: { package: id, review } },
      });
      assert.ok(!saved.isError, JSON.stringify(saved.structuredContent));
    } else await tools.invoke(prefix + 'install', { package: id, review });
    await assert.rejects(tools.invoke(prefix + 'preview', { package: id }), {
      code: 'INVALID_ARGUMENT',
    });
  }
});

test('staged application inputs expire and cannot be resurrected by an old reference', async (t) => {
  const { stagePackage, resolvePackage } =
    await import('../src/tasks/package-drafts.ts');
  const { tasks } = await fixture(t);
  const payload = await stockBundle();
  const { review } = await tasks.reviewBundle({ package: payload });
  const { id } = await stagePackage(tasks, { package: payload, review });
  const expired = Date.now() + 31 * 60000;
  const clock = t.mock.method(Date, 'now', () => expired);
  try {
    assert.throws(() => resolvePackage(tasks, { package: id }), {
      code: 'INVALID_ARGUMENT',
    });
  } finally {
    clock.mock.restore();
  }
});

test('package rebinding preserves the code identity, rejects stale approval and strips the local destination on export',async t=>{
  const {tasks}=await fixture(t);
  const bindingId=randomUUID(),connectionId=randomUUID();
  const payload={
    format:'omniweaver.workflow/1',
    definition:{
      ...definition,service:{...definition.service,version:'1.0.0'},
      nodes:[{...definition.nodes[0],mcp:[{bindingId,connectionId,tools:['quote']}],
        code:"import type {TaskContext} from '@omniweaver/task'; export default (ctx:TaskContext)=>ctx.mcp.call('"+bindingId+"','quote',{})"}],
    },
  };
  const {review}=await tasks.reviewPackage({package:payload});
  const changed=structuredClone(payload);
  changed.definition.nodes[0].mcp[0].connectionId=randomUUID();
  await assert.rejects(tasks.installPackage({package:changed,review}),{code:'TASK_REVISION_CONFLICT'});
  const installed=await tasks.installPackage({package:payload,review});
  const saved=(await tasks.get(installed.taskId)).task.definition;
  assert.deepEqual(saved.nodes[0].mcp,payload.definition.nodes[0].mcp);
  const exported=await tasks.exportPackage({kind:'workflow',id:name,release:installed.release});
  assert.ok('definition' in exported);
  assert.deepEqual(exported.definition.nodes[0].mcp,[{connectionId:bindingId,tools:['quote']}]);
  assert.equal(exported.definition.nodes[0].code,payload.definition.nodes[0].code);
  assert.ok(!JSON.stringify(exported).includes(connectionId));
  await tasks.changePublication({name,action:'resume',release:installed.release});
  changed.definition.service.version='1.1.0';
  const next=await tasks.reviewPackage({package:changed});
  assert.equal(next.update?.scopeChanged,true);
  await assert.rejects(tasks.installPackage({package:changed,review:next.review,expectedRelease:next.update!.expectedRelease}),{code:'APPLICATION_SCOPE_CHANGED'});
});

test('portable bundle restores subscription, priority, browser and HTTP call IDs without carrying local destinations',async t=>{
  const {tasks}=await fixture(t);
  const source=randomUUID(),account=randomUUID(),local=randomUUID(),target=randomUUID();
  const payload=await stockBundle();
  const writer=payload.workflows[0];
  writer.onCollection={sourceIds:[local],prioritySourceIds:[local],batchSize:1};
  writer.resourceBindings={sources:{[source]:local},http:{[account]:target}};
  writer.nodes[0].tools.push('browser_session_open','http_request');
  writer.nodes[0].browserSourceIds=[local];
  writer.nodes[0].httpAuthConnectionIds=[target];
  const trial=await tasks.reviewBundle({package:payload});
  const installed=await tasks.installBundle({package:payload,review:trial.review});
  const exported=await tasks.exportPackage({kind:'bundle',id:payload.key,release:installed.release});
  assert.ok('workflows' in exported);
  const copy=exported.workflows.find(w=>w.service!.name===writer.service.name)!;
  assert.deepEqual(copy.onCollection?.sourceIds,[source]);
  assert.deepEqual(copy.onCollection?.prioritySourceIds,[source]);
  assert.deepEqual(copy.nodes[0].browserSourceIds,[source]);
  assert.deepEqual(copy.nodes[0].httpAuthConnectionIds,[account]);
  assert.equal(copy.resourceBindings,undefined);
  for(const id of [local,target])assert.ok(!JSON.stringify(exported).includes(id));
  const second=await fixture(t);
  const checked=await second.tasks.reviewBundle({package:exported});
  await second.tasks.installBundle({package:exported,review:checked.review});
  for(const mapping of [{[source]:randomUUID()},{[local]:local},{[source]:local,[randomUUID()]:local}]){
    const invalid=structuredClone(writer);
    invalid.resourceBindings.sources=mapping;
    assert.equal((await tasks.validate(invalid)).valid,false);
  }
});

test('published app dependencies gate discovery, requests and restored catalogs together', async t=>{
  const {tasks,applications,tools,connect,create,base,headers}=await fixture(t,undefined,undefined,true);
  const app=applications!;
  await app.change({id:'accounts',action:'install',revision:1});
  const key=randomUUID();
  const saved=await tasks.save({...definition,service:{...definition.service,target:'workspace'},
    nodes:definition.nodes.map(node=>({...node,tools:['http_request'],httpAuthConnectionIds:[key]}))});
  const client=await connect();
  const visible=async(expected:boolean)=>{
    assert.equal(tasks.publications().some(item=>item.name===name),expected);
    assert.equal(tools.entries().some(item=>item.name===name),expected);
    assert.equal((await client.listTools()).tools.some(item=>item.name===name),expected);
    const catalog=await (await fetch(base+'/api/applications',{headers})).json();
    assert.equal(catalog.workspace.some((item:{name:string})=>item.name===name),expected);
    assert.ok(!JSON.stringify(catalog.workspace).includes(key));
  };
  await visible(true);
  await app.change({id:'accounts',action:'disable',revision:2});
  await visible(false);
  await assert.rejects(tasks.start(saved.taskId,{revision:saved.revision,input:{units:2},requestId:randomUUID()}),{code:'APPLICATION_DISABLED'});
  const restarted=create();
  t.after(()=>restarted.close());
  await restarted.recover();
  assert.equal(restarted.publications().length,0);
  await app.change({id:'accounts',action:'enable',revision:3});
  await visible(true);
  assert.equal(restarted.publications()[0].release,tasks.publications()[0].release);
});

test('one connected MCP client follows a service publication, replacement and withdrawal', async t=>{
  const {createOmniMcpServer}=await import('../src/ai/mcp/server.ts');
  const {InMemoryTransport}=await import('@modelcontextprotocol/client');
  const {services,tasks,tools}=await fixture(t);
  const server=createOmniMcpServer(services,tools);
  const client=new Client({name:'app-lifecycle',version:'1'});
  const [local,remote]=InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  t.after(async()=>{await client.close();await server.close()});
  const discover=async()=> (await client.listTools()).tools.filter(tool=>tool.name===name);
  const prompt=()=>client.getPrompt({name:'omniweaver:'+name,arguments:{task:'试算'}});
  assert.equal((await discover()).length,0);
  const draft={...definition,service:{...definition.service,starter:'First instructions'}};
  const saved=await tasks.save(draft);
  assert.equal((await discover()).length,1);
  assert.match(JSON.stringify(await prompt()),/First instructions/);
  const previous=tasks.publications()[0].release;
  const next=await tasks.save({...draft,service:{...draft.service,starter:'Updated instructions',description:'Updated operation'}},saved.taskId,saved.revision);
  const [tool]=await discover();
  assert.match(tool.description ?? '',/^Updated operation\b/);
  assert.match(JSON.stringify(await prompt()),/Updated instructions/);
  assert.ok(!JSON.stringify(tool.inputSchema).includes(JSON.stringify(previous)));
  const {service,...unpublished}=draft;
  await tasks.save(unpublished,saved.taskId,next.revision);
  assert.equal((await discover()).length,0);
  assert.ok(!(await client.listPrompts()).prompts.some(p=>p.name==='omniweaver:'+name));
});

test('a Git-delivered app installs from an empty instance and rejects a changed release across HTTP, Chat and MCP',async t=>{
  const {mkdtemp,writeFile,rm,readFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'ow-dynamic-app-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {tools,connect,base,headers,tasks}=await fixture(t,undefined,undefined,true,dir);
  const mcp=await connect();
  const payload=JSON.parse(await readFile(new URL('../../../examples/estimate.application.json',import.meta.url),'utf8'));
  const file=join(dir,'workflow.biz_estimate.json');
  await writeFile(file,JSON.stringify(payload));
  const catalog=async()=> (await (await fetch(base+'/api/services/releases',{headers})).json()).items;
  const post=(path:string,input:unknown)=>fetch(base+'/api/services/'+path,{method:'POST',headers,body:JSON.stringify(input)});
  const [first]=await catalog();
  assert.equal(first.status,'new');
  assert.deepEqual((await mcp.callTool({name:'services_releases_list',arguments:{}})).structuredContent,{items:[first],nextOffset:null});
  const {kind,id,digest}=first;
  const ref={kind,id,digest};
  const bytes=await mcp.readResource({uri:'omniweaver://releases/'+kind+'/'+id+'/'+digest});
  assert.deepEqual(JSON.parse((bytes.contents[0] as {text:string}).text),payload);
  const source={package:payload,releaseFile:ref};
  const preview=await post('package/preview',source);
  assert.equal(preview.status,200);
  const {review}=await preview.json();
  const draft=await (await post('package/draft',{...source,review})).json();
  const changed=structuredClone(payload);
  changed.definition.nodes[0].code+='\n// Edited outside the directory';
  assert.equal((await post('package/preview',{...source,package:changed})).status,409);
  await assert.rejects(tools.invoke('services_package_preview',{...source,package:changed}),{code:'APPLICATION_CONFLICT'});
  await writeFile(file,JSON.stringify(changed));
  assert.equal((await post('package/install',{...source,review})).status,409);
  for(const request of [draft.id,{releaseFile:ref}])
    await assert.rejects(tools.invoke('services_package_install',{package:request,review}),{code:'APPLICATION_CONFLICT'});
  assert.equal(tasks.publications(true).length,0);
  await writeFile(file,JSON.stringify(payload));
  const saved=await mcp.callTool({name:'services_package_install',arguments:{package:{releaseFile:ref},review}});
  assert.ok(!saved.isError);
  assert.equal(tasks.publications().length,0);
  assert.equal((await catalog())[0].status,'current');
  changed.definition.service.version='1.1.0';
  await writeFile(file,JSON.stringify(changed));
  const [update]=await catalog();
  assert.equal(update.status,'update');
  const next={kind,id,digest:update.digest};
  const nextInput={package:{releaseFile:next}};
  const plan=await tools.invoke('services_package_preview',nextInput) as {review:string;update:{expectedRelease:string}};
  const result=await post('package/install',{package:changed,releaseFile:next,review:plan.review,expectedRelease:plan.update.expectedRelease});
  assert.equal(result.status,201);
  assert.equal((await catalog())[0].installedVersion,'1.1.0');
  const installed=tasks.publications(true)[0];
  await tasks.changePublication({name:installed.name,release:installed.release,action:'withdraw'});
  changed.definition.service.version='2.0.0';
  await writeFile(file,JSON.stringify(changed));
  assert.equal((await catalog())[0].status,'withdrawn');
  const restore=await tasks.reviewRestoration({kind,id});
  await tasks.restore({kind,id,review:restore.review});
  assert.equal((await catalog())[0].status,'update');
});

test('a directory bundle accepts local bindings and remains usable after removal from the release directory',async t=>{
  const {mkdtemp,writeFile,rm,unlink}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'ow-bundle-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {tasks,connect,tools,base,headers,tables,create}=await fixture(t,undefined,undefined,true,dir);
  const payload=await stockBundle();
  const original=randomUUID(),local=randomUUID();
  const first=payload.workflows[0].nodes[0];
  Object.assign(first,{mcp:[{connectionId:original,tools:['lookup']}]});
  const path=join(dir,'bundle.'+payload.key+'.json');
  await writeFile(path,JSON.stringify(payload));
  const [entry]=(await tasks.listReleases({})).items;
  const ref={kind:entry.kind,id:entry.id,digest:entry.digest};
  const raw=await (await fetch(base+'/api/services/releases?'+new URLSearchParams(ref),{headers})).json();
  assert.deepEqual(raw,payload);
  const input={package:raw,releaseFile:ref};
  Object.assign(raw.workflows[0].nodes[0].mcp[0],{bindingId:original,connectionId:local});
  const plan=await tools.invoke('services_bundle_preview',input) as {review:string};
  assert.equal((await tables.list()).length,0);
  const client=await connect(true);
  const installed=await client.callTool({name:'platform_tool_call',arguments:{name:'services_bundle_install',input:{...input,review:plan.review}}});
  assert.ok(!installed.isError);
  assert.equal((await tasks.listReleases({})).items[0].status,'current');
  await unlink(path);
  assert.deepEqual((await tasks.listReleases({})).items,[]);
  const restored=create();
  t.after(()=>restored.close());
  await restored.recover();
  const [bundle]=(await restored.listBundles({key:payload.key})).items;
  assert.ok(bundle.paused);
  const exported=await restored.exportPackage({kind:'bundle',id:payload.key,release:bundle.release});
  assert.ok(JSON.stringify(exported).includes(original));
  assert.ok(!JSON.stringify(exported).includes(local));
  assert.equal((await tables.list()).length,1);
});

test('table aggregation returns identical grouped data through HTTP, Chat and MCP',async t=>{
  const {tables,tools,headers,base,connect}=await fixture(t);
  await tables.save({id:'shops',title:'Sales',schema:{type:'object'}});
  await tables.putRow('shops','1',{shop:'A',units:7});
  await tables.putRow('shops','2',{shop:'A',units:0});
  await tables.putRow('shops','3',{shop:'B',units:null});
  const body={groupBy:'shop',fields:['units']};
  const name='table_rows_aggregate';
  const input={tableId:'shops',...body};
  const response=await fetch(base+'/api/tables/shops/aggregate',{method:'POST',headers,body:JSON.stringify(body)});
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.total,3);
  assert.equal(result.items[0].fields.units.avg,3.5);
  assert.equal(result.items[1].fields.units.sum,null);
  assert.deepEqual(await tools.invoke(name,input),result);
  const mcp=await connect();
  const answer=await mcp.callTool({name,arguments:input});
  assert.deepEqual(answer.structuredContent,result);
  const find=await tools.invoke('platform_tools_find',{query:'分组统计',limit:1}) as {items:{name:string}[]};
  assert.equal(find.items[0]?.name,name);
});

test('standalone workspace page reads the same projection across HTTP and MCP and rejects stale or withdrawn views', async t=>{
  const {tasks,tables,tools,headers,base,connect,create,store}=await fixture(t,undefined,undefined,true);
  await tables.save({id:'orders',title:'Orders',schema:{type:'object'}});
  for (const [key,shop,paid] of [['one','North',true],['two','South',false]] as const)
    await tables.putRow('orders',key,{shop,paid,privateNote:'internal-marker'});
  const page={
    html:'<section data-topic-view="orders"><template><p data-field="shop"></p></template></section>',
    css:'',
    views:[{id:'orders',tableId:'orders',fields:['shop'],where:{paid:true}}],
  };
  const draft={...definition,service:{...definition.service,target:'workspace',page},nodes:definition.nodes.map(node=>({
    ...node,tools:['table_rows_list'],tables:[{id:'orders',access:'read'}],
  }))};
  const saved=await tasks.save(draft);
  const [item]=tasks.publications();
  const client=await connect();
  const viewId='orders', release=item.release;
  const path=base+'/api/services/'+name+'/views/'+viewId;
  const read=(body:unknown)=>fetch(path,{method:'POST',headers,body:JSON.stringify(body)});
  const result=await (await read({release})).json();
  assert.deepEqual(result,{items:[{value:{shop:'North'}}],nextOffset:null});
  const tool='services_page_read';
  const input={name,viewId,release};
  assert.deepEqual(await tools.invoke(tool,input),result);
  assert.deepEqual((await client.callTool({name:tool,arguments:input})).structuredContent,result);
  assert.deepEqual((await (await read({release,query:'internal-marker'})).json()).items,[]);
  assert.ok(!(await read({release,where:{paid:false}})).ok);
  assert.ok(!(await read({release,tableId:'secrets'})).ok);
  const directory=await (await fetch(base+'/api/applications',{headers})).json();
  assert.equal(directory.workspace[0].hasPage,true);
  assert.ok(!JSON.stringify(directory.workspace).includes('data-topic-view'));
  const restored=create();
  t.after(()=>restored.close());
  await restored.recover();
  assert.equal(restored.publications()[0].page?.views[0].tableId,'orders');
  assert.equal((await store.runs(saved.taskId)).length,0);
  await tasks.save({...draft,name:'Revised'},saved.taskId,saved.revision);
  assert.equal((await read({release})).status,409);
  await assert.rejects(tools.invoke(tool,input),{code:'TASK_REVISION_CONFLICT'});
  const current=tasks.publications()[0].release;
  await tasks.changePublication({name,action:'pause',release:current});
  await assert.rejects(tools.invoke(tool,{...input,release:current}),{code:'TASK_SERVICE_NOT_FOUND'});
});

for(const kind of ['workflow','bundle'] as const) test('restore a withdrawn '+kind+' from local PG through owner HTTP and MCP without the original file',async t=>{
  const {tasks,connect,base,headers,tools}=await fixture(t);
  const client=await connect();
  const payload=kind==='bundle'?await stockBundle():{format:'omniweaver.workflow/1',definition:{...definition,service:{...definition.service,version:'1.0.0'}}};
  const input={package:payload};
  const review=(kind==='bundle'?await tasks.reviewBundle(input):await tasks.reviewPackage(input)).review;
  if(kind==='bundle') await tasks.installBundle({...input,review});
  else await tasks.installPackage({...input,review});
  const ref={kind,id:kind==='bundle'?payload.key:name};
  const before=tasks.publications(true).map(item=>item.taskId);
  async function withdraw(){
    if(kind==='bundle'){
      const [group]=(await tasks.listBundles({key:ref.id})).items;
      await tasks.changeBundle({key:group.key,release:group.release,action:'withdraw'});
    }else await tasks.changePublication({name,release:tasks.publications(true)[0].release,action:'withdraw'});
  }
  await withdraw();
  const path=base+'/api/services/withdrawn';
  const listing=await (await fetch(path,{headers})).json();
  assert.equal(listing.items.length,1);
  assert.equal(listing.items[0].id,ref.id);
  assert.ok(!JSON.stringify(listing).includes('export default'));
  const plan=await tools.invoke('services_restore_preview',ref) as {review:string;restoring:boolean};
  assert.equal(plan.restoring,true);
  const uri='omniweaver://withdrawn/'+kind+'/'+ref.id;
  const resource=await client.readResource({uri});
  assert.equal(JSON.parse((resource.contents[0] as {text:string}).text).review,plan.review);
  const args={...ref,review:plan.review};
  const restored=await client.callTool({name:'services_restore',arguments:args});
  assert.ok(!restored.isError,JSON.stringify(restored.content).slice(0,150));
  assert.deepEqual(tasks.publications(true).map(item=>item.taskId),before);
  assert.equal(tasks.publications().length,0);
  assert.deepEqual((await tasks.listWithdrawn({})).items,[]);
  await withdraw();
  const post=(action:string,body:unknown)=>fetch(path+'/'+action,{headers,method:'POST',body:JSON.stringify(body)});
  assert.equal((await post('restore',args)).status,409);
  const next=await (await post('preview',ref)).json();
  assert.notEqual(next.review,plan.review);
  assert.equal((await post('restore',{...ref,review:next.review})).status,200);
  assert.deepEqual(tasks.publications(true).map(item=>item.taskId),before);
});

test('a dashboard resolves only its installed peers and stale page buttons cannot invoke an edited action',async t=>{
  const {tasks,tools,base,headers,connect,store}=await fixture(t,undefined,undefined,true);
  const {readFile}=await import('node:fs/promises');
  const payload=JSON.parse(await readFile(new URL('../../../examples/sales-dashboard.bundle.json',import.meta.url),'utf8'));
  const {review}=await tasks.reviewBundle({package:payload});
  const install=await tasks.installBundle({package:payload,review});
  await tasks.changeBundle({key:payload.key,release:install.release,action:'resume'});
  const client=await connect();
  const name='biz_record_sale';
  const path=base+'/api/services/'+name;
  const detail=async()=> (await fetch(path,{headers})).json();
  const current=await detail();
  const peer=tasks.publications().find(item=>item.name==='biz_sales_by_store')!;
  assert.deepEqual(current.pageActions,[{name:peer.name,release:peer.release}]);
  const ai=await client.callTool({name:'services_list',arguments:{name}});
  assert.deepEqual((ai.structuredContent as {pageActions:unknown}).pageActions,current.pageActions);
  const task=(await store.get(peer.taskId))!;
  const updated=await tasks.save({...task.definition,name:'最新门店汇总'},peer.taskId,peer.revision);
  await assert.rejects(tasks.callService(peer.name,{requestId:randomUUID(),release:peer.release,input:{}}),{code:'TASK_REVISION_CONFLICT'});
  assert.equal((await store.runs(peer.taskId)).length,0);
  const next=await detail();
  assert.equal(next.pageActions[0].release,peer.taskId+':'+updated.revision);
  const owner=(await store.get(current.item.taskId))!;
  const external=structuredClone(owner.definition);
  external.service!.page!.actions=['biz_foreign'];
  external.service!.page!.html=external.service!.page!.html.replaceAll(peer.name,'biz_foreign');
  await assert.rejects(tasks.save(external,owner.id,owner.revision),{code:'TASK_SERVICE_INVALID'});
  assert.deepEqual((await tools.invoke('services_list',{name}) as {pageActions:unknown}).pageActions,next.pageActions);
});
