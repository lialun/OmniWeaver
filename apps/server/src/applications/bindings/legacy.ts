// Immutable compatibility data for installations which predate operations.
// Never resolve old public labels from a newer, unreviewed distribution.
import { readFileSync } from 'node:fs';
import type { ApplicationId } from '../native.ts';
import type { Operation } from '../operations.ts';
import { binding, legacyOperationNames, legacyShortcuts } from './grants.ts';

let frozen:
  Record<string, Pick<Operation, 'title' | 'description'>> | undefined;
function legacyLabel(name: string) {
  frozen ??= JSON.parse(
    readFileSync(new URL('./legacy-labels.json', import.meta.url), 'utf8'),
  );
  return frozen![name];
}

export function legacyOperations(id: ApplicationId): Operation[] {
  return legacyOperationNames(id).flatMap((name) => {
    const label = legacyLabel(name);
    if (!label) return [];
    return [
      {
        name,
        ...label,
        group: binding(name)!.group as Operation['group'],
        direct: legacyShortcuts.has(name),
        handler: { kind: 'binding', key: name },
      },
    ];
  });
}
