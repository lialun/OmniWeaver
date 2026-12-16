import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkReleaseBody,
  checkReleasePath,
} from '../../../scripts/release-source.ts';

test('public release excludes runtime state, private configuration and unreviewed binary credentials', () => {
  for (const path of [
    '.env',
    'work/conversations.json',
    'apps/server/.env.local',
    'apps/server/data/cache',
    'data/assets/item.png',
    'apps/web/.data/export',
    'skills/operator/key.pem',
    'scripts/../.env',
    'apps/web/dist/bundle.js',
    'apps/server/tests/local.sqlite',
    'apps/server/secret.key',
    'docs/a\nb',
  ]) {
    assert.throws(() => checkReleasePath(path), /RELEASE_PRIVATE_PATH/);
  }
  for (const path of [
    '.env.example',
    'docs/deployment.md',
    'marketplace/estimate.json',
    'apps/server/schema.sql',
    'data/browser/.gitkeep',
    '.github/workflows/check.yml',
  ])
    checkReleasePath(path);
  assert.throws(
    () => checkReleaseBody('data/browser/.gitkeep', Buffer.from('data')),
    /RELEASE_NONEMPTY_PLACEHOLDER/,
  );
  for (const value of [
    'sk-' + 'a'.repeat(34),
    'ghp_' + 'b'.repeat(36),
    '-----BEGIN ' + 'PRIVATE KEY-----',
  ]) {
    assert.throws(
      () => checkReleaseBody('docs/example.md', Buffer.from(value)),
      (error) =>
        error instanceof Error &&
        error.message === 'RELEASE_POSSIBLE_SECRET: docs/example.md',
    );
  }
});
