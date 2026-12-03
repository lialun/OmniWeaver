import { readFileSync } from 'node:fs';

/** Same type declarations used by guest compilation and public discovery. */
export const authDeclarations = readFileSync(
  new URL('./definitions.ts', import.meta.url),
  'utf8',
);
export {
  authContextFactory,
  authEntryCheck,
  authComputationEntryCheck,
  computationContextFactory,
} from './guest.ts';
