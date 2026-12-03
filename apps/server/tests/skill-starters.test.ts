import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { compile } from '@omniweaver/runtime';
import {
  authDeclarations,
  authEntryCheck,
  authComputationEntryCheck,
} from '@omniweaver/collector-sdk/auth/host';
import type { AuthContext, AuthRef } from '@omniweaver/collector-sdk/auth';
import token from '../../../skills/operator/omniweaver-source-auth/assets/token.ts';
import cookie from '../../../skills/operator/omniweaver-source-auth/assets/cookie.ts';
import oauth from '../../../skills/operator/omniweaver-source-auth/assets/oauth.ts';
import device from '../../../skills/operator/omniweaver-source-auth/assets/device-code.ts';
import otp from '../../../skills/operator/omniweaver-source-auth/assets/otp.ts';
import compute from '../../../skills/operator/omniweaver-source-auth/assets/computation.ts';

function authContext(
  event: AuthContext['event'],
  sdk: AuthContext['sdk'],
): AuthContext {
  return {
    event,
    sdk,
    state: {},
    method: 'fixture',
    params: {},
    now: '2026-01-01T00:00:00Z',
  };
}

test('every auth starter compiles against the actual public guest contract', async () => {
  const root = new URL(
    '../../../skills/operator/omniweaver-source-auth/assets/',
    import.meta.url,
  );
  for (const name of await readdir(root)) {
    if (!name.endsWith('.ts')) continue;
    const code = await readFile(new URL(name, root), 'utf8');
    await compile(code, {
      moduleName: '@omniweaver/collector-sdk/auth',
      declarations: authDeclarations,
      entryCheck:
        name === 'computation.ts' ? authComputationEntryCheck : authEntryCheck,
    });
  }
});

test('Token starter verifies submitted and stored credentials without requiring account identity', async () => {
  const candidate = { ref: 'candidate' };
  const evidence = { ref: 'verification' };
  let normalized = 0;
  let checks = 0;
  const sdk = {
    credentials: {
      normalize: async (value: AuthRef) => {
        assert.deepEqual(value, candidate);
        normalized++;
        return candidate;
      },
      verify: async () => {
        checks++;
        return evidence;
      },
    },
    values: { format: async () => ({ ref: 'authorization' }) },
  } as unknown as AuthContext['sdk'];
  const initial = await token(
    authContext({ type: 'begin', method: 'token' }, sdk),
  );
  assert.equal(initial.outcome, 'wait');
  if (initial.outcome === 'wait')
    assert.equal(initial.interaction?.fields[0].sensitive, true);
  for (const event of [
    {
      type: 'input',
      interactionId: 'step',
      actionId: 'verify',
      values: { token: candidate },
    },
    { type: 'verify', credentials: { access_token: candidate } },
  ] as const) {
    const result = await token(authContext(event, sdk));
    assert.deepEqual(result, {
      outcome: 'complete',
      credentials: { access_token: candidate },
      verification: { status: 'verified', evidence },
    });
  }
  assert.equal(normalized, 1);
  assert.equal(checks, 2);
  const rejected = await token(
    authContext(
      {
        type: 'input',
        interactionId: 'step',
        actionId: 'verify',
        values: { token: 'plaintext' },
      },
      sdk,
    ),
  );
  assert.equal(rejected.outcome, 'fail');
  assert.equal(checks, 2);
});

test('Cookie import remains unverified and OTP skeleton never claims a code was sent', async () => {
  const cookieResult = await cookie({
    event: {
      type: 'input',
      interactionId: 'step',
      actionId: 'save',
      values: { cookies: { ref: 'input' } },
    },
    sdk: { credentials: { normalize: async () => ({ ref: 'normalized' }) } },
  } as unknown as AuthContext);
  assert.deepEqual(cookieResult, {
    outcome: 'complete',
    credentials: { cookies: { ref: 'normalized' } },
    verification: { status: 'unverified' },
  });
  assert.equal(
    (
      await otp(
        authContext(
          {
            type: 'input',
            interactionId: 'step',
            actionId: 'send',
            values: { phone: { ref: 'phone' } },
          },
          {} as AuthContext['sdk'],
        ),
      )
    ).outcome,
    'fail',
  );
});

test('OAuth starters require completed host protocol evidence and preserve its sealed bundle', async () => {
  for (const starter of [oauth, device]) {
    let completed = false;
    const ctx = {
      event: {
        type: 'protocol',
        operation: { ref: 'op' },
        status: 'completed',
      },
      sdk: {
        protocol: {
          status: async () =>
            completed
              ? {
                  status: 'completed',
                  credentials: { ref: 'bundle' },
                  evidence: { ref: 'evidence' },
                }
              : { status: 'pending' },
        },
      },
    } as unknown as AuthContext;
    assert.equal((await starter(ctx)).outcome, 'fail');
    completed = true;
    assert.deepEqual(await starter(ctx), {
      outcome: 'complete',
      credentials: { oauth2: { ref: 'bundle' } },
      verification: { status: 'verified', evidence: { ref: 'evidence' } },
    });
  }
});

test('computation starter performs real HMAC-SHA256 on explicit inputs', () => {
  const result = compute({
    input: {
      key: 'key',
      message: 'The quick brown fox jumps over the lazy dog',
    },
    now: '2026-01-01T00:00:00Z',
    randomBytes: async () => [],
  });
  assert.deepEqual(result, {
    digest: 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
  });
});
