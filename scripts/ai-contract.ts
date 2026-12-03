import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import {
  createPlatformTools,
  type PlatformServices,
} from '../apps/server/src/ai/tools/index.ts';
export function platformToolContract() {
  const tools = createPlatformTools({} as PlatformServices);
  return tools
    .entries()
    .map(
      ({
        name,
        title,
        description,
        inputSchema,
        outputSchema,
        annotations,
        effect,
        guidance,
      }) => ({
        name,
        title,
        description,
        inputSchema: z.toJSONSchema(inputSchema, { io: 'input' }),
        outputSchema: z.toJSONSchema(outputSchema),
        annotations,
        effect,
        guidance,
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}
if (process.argv.includes('--write')) {
  await writeFile(
    new URL('../apps/server/tests/fixtures/ai-tools.json', import.meta.url),
    JSON.stringify(platformToolContract(), null, 2) + '\n',
  );
  console.log(
    'Tool contract fixture updated; review the schema and annotation diff.',
  );
}
