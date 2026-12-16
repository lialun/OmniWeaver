import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authFailureCode,
  failureCodeOf,
  failureOf,
  formatFailure,
  toCollectionError,
} from '../src/failures.ts';
import {
  CapabilityError,
  CompilationError,
  ExecutionError,
  createSecretMask,
} from '@omniweaver/runtime';
import { SdkError, createHttpBroker } from '@omniweaver/collector-sdk/host';
import { CollectionError } from '../src/contracts.ts';

test('bounded public failure context never splits a source character', () => {
  const failure = failureOf('SOURCE_CHANGED: ' + 'x'.repeat(159) + '😀');
  assert.equal(failure?.message, 'x'.repeat(159));
  assert.equal(failure?.message.isWellFormed(), true);
});

test('the HTTP broker marks its sanitized failure before shared classification', async () => {
  await assert.rejects(
    createHttpBroker({})('http://127.0.0.1/', {}, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof SdkError);
      assert.equal(toCollectionError(error).code, 'NETWORK_DENIED');
      return true;
    },
  );
});

test('unmarked host exceptions cannot impersonate public error provenance', () => {
  for (const value of [
    new Error('ENOENT: fixture-private host path'),
    new Error('SANDBOX_PROCESS_FAILED: fixture-private host path'),
    new Error('TYPE_ERROR: fixture-private query'),
    new Error('COLLECTOR_ERROR:AUTH_EXPIRED: fixture-private credential'),
    Object.assign(new Error('SOURCE_AUTH_REQUIRED'), {
      name: 'ExecutionError',
    }),
    'AUTH_EXPIRED: fixture-private context',
  ])
    assert.equal(formatFailure(toCollectionError(value)), 'COLLECTION_FAILED');
});

test('host-only collection phases retain their failure category without relabelling guest diagnostics', () => {
  assert.equal(
    formatFailure(
      toCollectionError(
        new Error('ENOENT: fixture-private query'),
        'COLLECTION_HOST_FAILED',
      ),
    ),
    'COLLECTION_HOST_FAILED',
  );
  assert.equal(
    formatFailure(
      toCollectionError(
        new ExecutionError('broken guest code'),
        'COLLECTION_HOST_FAILED',
      ),
    ),
    'COLLECTION_FAILED: broken guest code',
  );
});

test('marked execution, compilation, SDK and business failures retain useful diagnostics', () => {
  for (const value of [
    new ExecutionError('COLLECTOR_ERROR:AUTH_EXPIRED: 请重新登录'),
    new CompilationError('TYPE_ERROR:2:8: Unknown SDK property'),
    new ExecutionError(
      'SANDBOX_PREPARATION_FAILED: stage=artifact code=ENOSPC',
    ),
    new ExecutionError('SANDBOX_PROCESS_FAILED: execute exited with code 23'),
    new SdkError('BROWSER_TIMEOUT'),
    new CapabilityError('CAPABILITY_DENIED'),
  ])
    assert.equal(
      formatFailure(toCollectionError(value)),
      formatFailure(failureOf(value.message)!),
    );
  const business = new CollectionError('SOURCE_BUSY', '采集仍在运行');
  assert.equal(toCollectionError(business), business);
});

test('known-secret diagnostics are masked before excerpts and sensitive business codes are not published', () => {
  const secret = 'fixture-private-diagnostic';
  const mask = createSecretMask([secret]);
  for (const ErrorType of [ExecutionError, CompilationError, SdkError, CapabilityError]) {
    const failure = toCollectionError(
      new ErrorType('SOURCE_CHANGED: ' + 'x'.repeat(155) + secret),
      'COLLECTION_HOST_FAILED', mask,
    );
    assert.equal(failure.code, 'SOURCE_CHANGED');
    assert.equal(failure.message, 'x'.repeat(155) + '[reda');
  }
  const failure = toCollectionError(
    new CollectionError('FIXTURE_SECRET', 'same FIXTURE_SECRET'),
    'COLLECTION_HOST_FAILED', createSecretMask(['FIXTURE_SECRET']),
  );
  assert.equal(failure.code, 'COLLECTION_HOST_FAILED');
  assert.equal(failure.message, 'same [redacted]');
  assert.equal(toCollectionError(new Error(secret), 'COLLECTION_HOST_FAILED', mask).message, 'COLLECTION_HOST_FAILED');
});

test('a host capability code keeps its code', () => {
  assert.equal(failureCodeOf('BROWSER_TIMEOUT'), 'BROWSER_TIMEOUT');
  assert.equal(formatFailure(failureOf('BROWSER_TIMEOUT')!), 'BROWSER_TIMEOUT');
});

test('a collector failure keeps its code and the source sentence', () => {
  const failure = failureOf(
    'COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: 接口返回缺少 list',
  )!;
  assert.equal(failure.code, 'SOURCE_SCHEMA_CHANGED');
  assert.equal(
    formatFailure(failure),
    'SOURCE_SCHEMA_CHANGED: 接口返回缺少 list',
  );
  assert.equal(
    failureCodeOf('COLLECTOR_ERROR:SOURCE_SCHEMA_CHANGED: 接口返回缺少 list'),
    'SOURCE_SCHEMA_CHANGED',
  );
});

test('prefixed messages and unclassified text are parsed once', () => {
  assert.equal(
    formatFailure(failureOf('HTTP_TIMEOUT: 请求 30s 未完成')!),
    'HTTP_TIMEOUT: 请求 30s 未完成',
  );
  assert.equal(
    formatFailure(failureOf('SANDBOX_EXECUTION_FAILED: broken edit')!),
    'SANDBOX_EXECUTION_FAILED: broken edit',
  );
  const failure = failureOf(
    'Cannot read properties of undefined\n    at eval.js:4',
  )!;
  assert.equal(failure.code, 'COLLECTION_FAILED');
  assert.equal(
    formatFailure(failure),
    'COLLECTION_FAILED: Cannot read properties of undefined',
  );
  assert.equal(formatFailure(failure).includes('\n'), false);
});

test('credential codes are extracted from the stable code only', () => {
  assert.equal(
    authFailureCode('COLLECTOR_ERROR:SOURCE_AUTH_REQUIRED: 登录已失效'),
    'SOURCE_AUTH_REQUIRED',
  );
  assert.equal(authFailureCode('HTTP_STATUS_401'), 'HTTP_STATUS_401');
  assert.equal(authFailureCode('BROWSER_TIMEOUT'), undefined);
  assert.equal(
    authFailureCode('COLLECTION_FAILED: HTTP_STATUS_401'),
    undefined,
  );
});
