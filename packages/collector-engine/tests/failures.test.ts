import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authFailureCode,
  failureCodeOf,
  failureOf,
  formatFailure,
} from '../src/failures.ts';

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
