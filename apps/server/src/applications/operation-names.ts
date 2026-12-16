import { z } from 'zod';
export const marketName = z
  .string()
  .max(63)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);

// Package names permit hyphens but no underscores or repeated separators.
// This encoding is reversible and cannot collide with native or biz_ tools.
export function computationPrefix(owner: string) {
  return 'app__' + marketName.parse(owner).replaceAll('-', '_') + '__';
}
export function computationOwner(name: string) {
  const match = /^app__([a-z][a-z0-9]*(?:_[a-z0-9]+)*)__[a-z][a-z0-9_]*$/.exec(
    name,
  );
  return match?.[1].replaceAll('_', '-');
}
