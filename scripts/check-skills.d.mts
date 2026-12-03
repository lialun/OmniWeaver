export function checkSkills(
  root: string,
  options?: {
    tools?: string[];
    guidance?: Array<{ tool: string; skills?: string[]; reason?: string }>;
  },
): { failures: string[]; skillCount: number };

export function checkGeneratedEntries(root: string): string[];
