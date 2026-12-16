import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSecretMask, textPrefix } from '../src/index.ts';

test('bounded text retains a complete source prefix at every Unicode boundary', () => {
  for (const text of ['', 'ordinary', 'a😀b', '😀😃', '𝄞é']) {
    for (let budget = 0; budget <= text.length + 1; budget++) {
      const prefix = textPrefix(text, budget);
      assert.ok(prefix.isWellFormed());
      assert.ok(text.startsWith(prefix));
      assert.ok(prefix.length <= budget);
      if (budget >= text.length) assert.equal(prefix, text);
    }
  }
  assert.equal(textPrefix('a😀b', 2), 'a');
  assert.equal(textPrefix('a😀b', 3), 'a😀');
});

test('known-secret masks preserve literal text, Unicode, URI/form echoes and matcher reuse', () => {
  const privateValue = 'fixture a+/=😀';
  const mask = createSecretMask([
    privateValue,
    'long',
    'long-private-value',
    '',
    '.*[x]',
  ]);
  const encoded = encodeURIComponent(privateValue);
  const form = new URLSearchParams({ v: privateValue }).toString().slice(2);
  for (let repeat = 0; repeat < 3; repeat++) {
    assert.equal(
      mask(`${privateValue} ${encoded} ${form}`),
      '[redacted] [redacted] [redacted]',
    );
    assert.equal(
      mask(encoded.replace(/%[A-F0-9]{2}/g, (part) => part.toLowerCase())),
      '[redacted]',
    );
    assert.equal(
      mask('long-private-value .*\u005bx]'),
      '[redacted] [redacted]',
    );
    assert.equal(
      mask('Bearer bonds; token:42; secret:false'),
      'Bearer bonds; token:42; secret:false',
    );
  }
  assert.equal(createSecretMask(['\ud800'])('x\ud800y'), 'x[redacted]y');
  assert.equal(createSecretMask([])('anything'), 'anything');
});

test('known-secret masks choose complete representations and remain stable across diagnostic boundaries', () => {
  const mask = createSecretMask(['%', 'red', 'secret']);
  assert.equal(
    mask('%25 % secret red'),
    '[redacted] [redacted] [redacted] [redacted]',
  );
  assert.equal(mask(mask('%25 secret')), '[redacted] [redacted]');
  assert.equal(
    createSecretMask(['[redacted]suffix'])('[redacted]suffix'),
    '[redacted]',
  );
});
