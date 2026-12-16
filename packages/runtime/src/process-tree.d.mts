export function processUid(
  pid: string,
  read?: (path: string, encoding: 'utf8') => Promise<string>,
): Promise<number | undefined>;
export function reapGuests(uid: number): Promise<void>;
