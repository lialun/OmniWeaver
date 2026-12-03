import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declaredAuth } from '../src/auth/requirements.ts';
import type { AuthConnectionView } from '@omniweaver/collector-sdk/auth';
test('unbound requirements are grouped by driver; a different account connection does not bind implicitly', () => {
  const sources = [
    { id: 'a', name: 'A', auth: { driverKey: 'github' } },
    { id: 'b', name: 'B', auth: { driverKey: 'github' } },
    {
      id: 'c',
      name: 'C',
      auth: { driverKey: 'github', connectionId: 'account-one' },
    },
    { id: 'd', name: 'D' },
  ];
  const result = declaredAuth(sources, [
    { id: 'account-one' } as AuthConnectionView,
  ]);
  assert.deepEqual(result, {
    requirements: [{ driverKey: 'github', sourceCount: 2 }],
  });
});
