import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureExecute } from '@omniweaver/runtime/testing';
import { createFileAssetStore } from '@omniweaver/collector-sdk/host';
import { createAuthService } from '../src/auth/service.ts';
import { createAuthStore } from '../src/persistence/auth-store.ts';
import { createLockManager } from '../src/persistence/locks.ts';
import { testDatabase } from './helpers.ts';

const config = {
  driverKey: 'resource-fixture',
  label: 'Resource fixture',
  params: {},
  policy: {
    network: [
      {
        id: 'read',
        origin: 'https://fixture.example',
        pathPrefix: '/',
        methods: ['GET'],
      },
    ],
    browserOrigins: [],
    cookieDomains: [],
    externalOrigins: [],
    callbackIssuers: [],
    secretCompute: false,
    secretPageOrigins: [],
    maxSessionSeconds: 600,
  },
  credentialTargets: [
    {
      output: 'token',
      secretName: 'access_token',
      format: 'secret',
      useAt: ['https://fixture.example'],
    },
  ],
  oauthProfiles: [],
  defaultMethod: 'token',
  useProxy: false,
};
const waiting = `{outcome:'wait',state:{value},interaction:{title:'Continue',blocks:[{type:'text',text:'Continue the resource fixture'}],fields:[],actions:[{id:'next',label:'Next',submitFields:[]}]}}`;
async function fixture(
  code: string,
  capabilities: string[],
  body = Buffer.from('{}'),
  computations: Record<string, string> = {},
) {
  const db = await testDatabase();
  await db.exec(
    await readFile(new URL('../schema.sql', import.meta.url), 'utf8'),
  );
  const store = createAuthStore(db, { apiToken: 'resource-fixture-only-key' });
  const assetRoot = await mkdtemp(join(tmpdir(), 'ow-auth-resource-'));
  let requests = 0;
  const auth = createAuthService({
    store,
    locks: createLockManager(),
    execute: fixtureExecute,
    assets: createFileAssetStore(assetRoot),
    publicBaseUrl: 'http://localhost:3000',
    request: async (url) => {
      requests++;
      return {
        status: 200,
        url,
        headers: { 'content-type': 'text/plain' },
        setCookies: [],
        body,
      };
    },
  });
  await auth.saveDriver({
    key: config.driverKey,
    name: 'Resource fixture',
    definition: {
      apiVersion: 1,
      methods: [
        {
          id: 'token',
          label: 'Token',
          verification: 'optional',
          outputs: ['token'],
          requiredCapabilities: capabilities,
        },
      ],
      defaultMethod: 'token',
      requiredCapabilities: [],
      outputs: [
        { name: 'token', label: 'Token', kind: 'secret', required: true },
      ],
    },
    code,
    computations,
  });
  return {
    auth,
    requests: () => requests,
    async close() {
      try {
        await auth.close();
      } finally {
        try {
          await db.close();
        } finally {
          await rm(assetRoot, { recursive: true, force: true });
        }
      }
    },
  };
}

test('sealed response content has one cumulative session budget even when the driver catches the limit', async () => {
  const app = await fixture(
    `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
    export default async function(ctx:AuthContext):Promise<AuthOutput>{
      const value=null;
      for(let i=0;i<5;i++){try{await ctx.sdk.http.request({grant:'read',path:'/large',method:'GET'});}catch{break;}}
      return ${waiting};
    }`,
    ['http.request'],
    Buffer.alloc(4 * 1024 * 1024, 'x'),
  );
  try {
    const result = await app.auth.startNew(config, { method: 'token' });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'AUTH_RESOURCE_LIMIT');
    assert.equal(
      app.requests(),
      5,
      'Four 4 MiB seals fit; retaining the fifth exceeds the session budget.',
    );
    assert.equal((await app.auth.connections()).length, 0);
  } finally {
    await app.close();
  }
});

test('the session call budget spans events and cannot be hidden by returning another interaction', async () => {
  const app = await fixture(
    `import type {AuthContext,AuthOutput,AuthRef} from '@omniweaver/collector-sdk/auth';
    export default async function(ctx:AuthContext):Promise<AuthOutput>{
      const value=(ctx.state as {value:AuthRef}|null)?.value??await ctx.sdk.values.format('fixture','text');
      for(let i=0;i<99;i++){try{await ctx.sdk.values.test(value,{op:'exists'});}catch{break;}}
      return ${waiting};
    }`,
    ['values.format', 'values.test'],
  );
  try {
    let result = await app.auth.startNew(config, { method: 'token' });
    assert.equal(result.status, 'waiting_user');
    for (
      let event = 1;
      event < 31 && result.status === 'waiting_user';
      event++
    ) {
      result = await app.auth.submit(result.sessionId, {
        interactionId: result.interaction.id,
        actionId: 'next',
        submissionId: crypto.randomUUID(),
        values: {},
      });
      if (event < 30) assert.equal(result.status, 'waiting_user');
    }
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'AUTH_RESOURCE_LIMIT');
  } finally {
    await app.close();
  }
});

test('sealed references cannot expand into an oversized host string before the output budget check', async () => {
  const app = await fixture(
    `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
    export default async function(ctx:AuthContext):Promise<AuthOutput>{
      const response=await ctx.sdk.http.request({grant:'read',path:'/large',method:'GET'});
      try{await ctx.sdk.values.format([response.ref,response.ref,response.ref,response.ref,response.ref],'text');}catch{}
      const value=null;return ${waiting};
    }`,
    ['http.request', 'values.format'],
    Buffer.alloc(4 * 1024 * 1024, 'x'),
  );
  const original = Array.prototype.join;
  let oversizedJoin = false;
  Array.prototype.join = function (this: unknown[], separator?: string) {
    if (
      Array.isArray(this) &&
      this.some(
        (item) => typeof item === 'string' && item.length >= 1024 * 1024,
      )
    ) {
      const bytes = this.reduce<number>(
        (sum, item) =>
          sum + (typeof item === 'string' ? Buffer.byteLength(item) : 0),
        0,
      );
      if (bytes > 16 * 1024 * 1024) oversizedJoin = true;
    }
    return original.call(this, separator);
  };
  try {
    const result = await app.auth.startNew(config, { method: 'token' });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'AUTH_RESOURCE_LIMIT');
    assert.equal(
      oversizedJoin,
      false,
      'Reject reference expansion before allocating the combined host string.',
    );
  } finally {
    Array.prototype.join = original;
    await app.close();
  }
});

test('auth close clears session deadline and terminal receipt timers', async (t) => {
  const code = `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
    export default async function(ctx:AuthContext):Promise<AuthOutput>{
      const token=await ctx.sdk.values.format('fixture-token','text');
      return {outcome:'complete',credentials:{token},verification:{status:'unverified'}};
    }`;
  const app = await fixture(code, ['values.format']);
  const originalSet = globalThis.setTimeout,
    originalClear = globalThis.clearTimeout;
  const timers = new Set<ReturnType<typeof originalSet>>();
  const track = ((...args: Parameters<typeof originalSet>) => {
    const timer: ReturnType<typeof originalSet> = Reflect.apply(
      originalSet,
      globalThis,
      args,
    );
    if (typeof args[1] === 'number' && args[1] >= 59_000) timers.add(timer);
    return timer;
  }) as typeof originalSet;
  t.mock.method(globalThis, 'setTimeout', track);
  t.mock.method(globalThis, 'clearTimeout', ((
    ...args: Parameters<typeof originalClear>
  ) => {
    timers.delete(args[0] as ReturnType<typeof originalSet>);
    return originalClear(...args);
  }) as typeof originalClear);
  try {
    const result = await app.auth.startNew(config, { method: 'token' });
    assert.equal(result.status, 'succeeded');
    assert.equal(
      (await app.auth.verify(result.result.connectionId)).status,
      'succeeded',
    );
    assert.ok(
      timers.size > 0,
      'The terminal receipt remains available until close.',
    );
    await app.auth.close();
    assert.equal(timers.size, 0, 'Unref does not release an owned timer.');
  } finally {
    await app.close();
    for (const timer of timers) originalClear(timer);
    t.mock.restoreAll();
  }
});

for (const own of [false, true]) {
  test(`JSON pointer selects actual response members rather than inherited host properties: own=${own}`, async () => {
    const path = own ? '/__proto__/id' : '/__proto__';
    const app = await fixture(
      `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
      export default async function(ctx:AuthContext):Promise<AuthOutput>{
        const response=await ctx.sdk.http.request({grant:'read',path:'/object',method:'GET'});
        const value=await ctx.sdk.values.select(response.ref,${JSON.stringify(path)});
        return ${waiting};
      }`,
      ['http.request', 'values.select'],
      Buffer.from(own ? '{"__proto__":{"id":"fixture"}}' : '{}'),
    );
    try {
      const result = await app.auth.startNew(config, { method: 'token' });
      if (own) assert.equal(result.status, 'waiting_user');
      else {
        assert.equal(result.status, 'failed');
        assert.equal(result.error.code, 'AUTH_POINTER_NOT_FOUND');
      }
    } finally {
      await app.close();
    }
  });
}

test('oversized complete outputs are rejected before persisting a renewal recipe', async () => {
  const app = await fixture(
    `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
    export default async function(ctx:AuthContext):Promise<AuthOutput>{
      const token=await ctx.sdk.values.format('fixture-token','text');
      return {outcome:'complete',credentials:{token},verification:{status:'unverified'},refresh:{data:'x'.repeat(260*1024),notBefore:'2099-01-01T00:00:00.000Z'}};
    }`,
    ['values.format'],
  );
  try {
    const result = await app.auth.startNew(config, { method: 'token' });
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'AUTH_RESOURCE_LIMIT');
    assert.equal((await app.auth.connections()).length, 0);
  } finally {
    await app.close();
  }
});

for (const [name, refresh] of [
  ['invalid date', "{data:{version:1},notBefore:'not-a-date'}"],
  ['missing data', "{notBefore:'2099-01-01T00:00:00.000Z'}"],
  ['wrong date type', '{data:null,notBefore:123}'],
  ['null recipe', 'null'],
  [
    'extra fields',
    "{data:null,notBefore:'2099-01-01T00:00:00.000Z',secret:token}",
  ],
  [
    'nested session handle',
    "{data:{nested:[token]},notBefore:'2099-01-01T00:00:00.000Z'}",
  ],
  [
    'bare session handle',
    "{data:{saved:token.ref},notBefore:'2099-01-01T00:00:00.000Z'}",
  ],
  [
    'ordinary JSON',
    "{data:{version:1,cursor:'business-cursor',ref:'ordinary-business-reference',empty:null},notBefore:'2099-01-01T08:00:00+08:00'}",
  ],
] as const) {
  test(`custom renewal validates ${name} before credentials are committed`, async () => {
    const app = await fixture(
      `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
      export default async function(ctx:AuthContext):Promise<AuthOutput>{
        const token=await ctx.sdk.values.format('fixture-renewal-token','text');
        return {outcome:'complete',credentials:{token},verification:{status:'unverified'},refresh:${refresh}} as unknown as AuthOutput;
      }`,
      ['values.format'],
    );
    try {
      const result = await app.auth.startNew(config, { method: 'token' });
      if (name === 'ordinary JSON') {
        assert.equal(result.status, 'succeeded');
        assert.equal((await app.auth.connections()).length, 1);
      } else {
        assert.equal(result.status, 'failed');
        assert.equal(result.error.code, 'AUTH_DRIVER_OUTPUT_INVALID');
        assert.equal((await app.auth.connections()).length, 0);
      }
    } finally {
      await app.close();
    }
  });
}

for (const registered of [false, true]) {
  test(`computation lookup requires an actual registered module: registered=${registered}`, async () => {
    const app = await fixture(
      `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
      export default async function(ctx:AuthContext):Promise<AuthOutput>{
        const value=await ctx.sdk.compute({name:'constructor',input:null});
        return ${waiting};
      }`,
      ['compute'],
      undefined,
      registered ? { constructor: 'export default async()=>1;' } : {},
    );
    try {
      const result = await app.auth.startNew(config, { method: 'token' });
      if (registered) assert.equal(result.status, 'waiting_user');
      else {
        assert.equal(result.status, 'failed');
        assert.equal(result.error.code, 'AUTH_COMPUTE_NOT_FOUND');
      }
    } finally {
      await app.close();
    }
  });
}

for (const registered of [false, true]) {
  test(`verification computations require an actual registered module: registered=${registered}`, async () => {
    const app = await fixture(
      `import type {AuthContext,AuthOutput} from '@omniweaver/collector-sdk/auth';
      export default async function(ctx:AuthContext):Promise<AuthOutput>{
        const supplied=await ctx.sdk.values.format('fixture-token','text');
        const token=await ctx.sdk.credentials.normalize(supplied,'secret','token');
        const response=await ctx.sdk.http.request({grant:'read',path:'/check',method:'GET',headers:{authorization:token}});
        const value=await ctx.sdk.credentials.verify(response.ref,{status:200,computation:'constructor'});
        return ${waiting};
      }`,
      [
        'values.format',
        'credentials.normalize',
        'http.request',
        'credentials.verify',
      ],
      undefined,
      registered ? { constructor: 'export default async()=>true;' } : {},
    );
    try {
      const result = await app.auth.startNew(config, { method: 'token' });
      if (registered) assert.equal(result.status, 'waiting_user');
      else {
        assert.equal(result.status, 'failed');
        assert.equal(result.error.code, 'AUTH_COMPUTE_NOT_FOUND');
      }
    } finally {
      await app.close();
    }
  });
}

for (const characters of [4096, 4097]) {
  test(`QR creation encodes its full input or rejects the declared limit: ${characters}`, async () => {
    const app = await fixture(
      `import type{AuthContext,AuthOutput}from '@omniweaver/collector-sdk/auth';
      export default async(ctx:AuthContext):Promise<AuthOutput>=>{
        const image=await ctx.sdk.assets.image({qrText:'1'.repeat(${characters})});
        return {outcome:'wait',state:{},interaction:{title:'Fixture QR',blocks:[{type:'image',image,alt:'Fixture QR'}],fields:[],actions:[{id:'next',label:'Next',submitFields:[]}]}};
      };`,
      ['assets.image'],
    );
    try {
      const result = await app.auth.startNew(config);
      if (characters > 4096) {
        assert.ok(result.status === 'failed');
        assert.equal(result.error.code, 'AUTH_IMAGE_INVALID');
      } else {
        assert.ok(result.status === 'waiting_user');
        assert.equal(result.interaction.blocks[0]?.type, 'image');
      }
    } finally {
      await app.close();
    }
  });
}

for (const field of ['message', 'code-and-details', 'short-details'] as const) {
  test(`driver failure redacts known submitted credentials before clipping or publishing ${field}`, async () => {
    const secret =
      field === 'short-details'
        ? 's3x'
        : 'private-fixture-submitted-auth-value';
    const app = await fixture(
      `import type{AuthContext,AuthOutput}from '@omniweaver/collector-sdk/auth';
      export default async(ctx:AuthContext):Promise<AuthOutput>=>{
        if(ctx.event.type==='begin') return {outcome:'wait',state:{},interaction:{title:'Fixture secret',blocks:[{type:'text',text:'Fixture input'}],fields:[{name:'token',label:'Token',control:'password',sensitive:true,required:true}],actions:[{id:'next',label:'Next',submitFields:['token']}]}};
        return {outcome:'fail',code:${field === 'message' ? "'FIXTURE_REJECTED'" : JSON.stringify(secret)},message:${field === 'message' ? "'x'.repeat(990)+" + JSON.stringify(secret) : "'Fixture refusal'"},details:${field === 'message' ? '{retryAfterSeconds:0}' : '{[' + JSON.stringify(secret) + ']:' + JSON.stringify(secret) + ',retryAfterSeconds:0}'}};
      };`,
      [],
    );
    try {
      const start = await app.auth.startNew(config);
      assert.ok(start.status === 'waiting_user');
      const result = await app.auth.submit(start.sessionId, {
        interactionId: start.interaction.id,
        submissionId: 'b1bb9051-930e-49bf-9c3f-0e2c6351b614',
        actionId: 'next',
        values: { token: secret },
      });
      assert.ok(result.status === 'failed');
      assert.equal(JSON.stringify(result).includes(secret), false);
      assert.equal(JSON.stringify(result).includes(secret.slice(0, 10)), false);
      assert.equal(result.error.details?.retryAfterSeconds, 0);
      assert.ok(result.error.message.length <= 1000);
    } finally {
      await app.close();
    }
  });
}

for (const invalid of [
  { outcome: 'fail', code: 'FIXTURE', message: 'Fixture failed', details: { nested: { value: 'unsupported fixture detail' } } },
  { outcome: 'fail', code: 17, message: 'Fixture failed' },
  { outcome: 'fail', code: 'FIXTURE', message: 'Fixture failed', details: { value: null } },
]) {
  test(`untrusted failure output must match the declared diagnostic shape: ${JSON.stringify(invalid)}`, async () => {
    const app = await fixture(`import type{AuthOutput}from '@omniweaver/collector-sdk/auth';export default async():Promise<AuthOutput>=>JSON.parse(${JSON.stringify(JSON.stringify(invalid))});`, []);
    try {
      const result = await app.auth.startNew(config);
      assert.ok(result.status === 'failed');
      assert.equal(result.error.code, 'AUTH_DRIVER_OUTPUT_INVALID');
      assert.equal(JSON.stringify(result).includes('unsupported fixture detail'), false);
    } finally { await app.close(); }
  });
}
