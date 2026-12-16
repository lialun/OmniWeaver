import {readFileSync} from 'node:fs';
import {applicationId,parseManifest} from '../apps/server/src/applications/packages.ts';
import {collectOperations} from '../apps/server/src/applications/catalog.ts';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import {
  createPlatformTools,
  type PlatformServices,
} from '../apps/server/src/ai/tools/index.ts';
// Build the release catalog without booting a server or exposing business services.
export function bundledToolRegistry(){
  const items=applicationId.options.map(id=>parseManifest(id,JSON.parse(readFileSync(
    new URL('../apps/server/applications/'+id+'/manifest.json',import.meta.url),'utf8'))));
  const snapshot=collectOperations(items);
  return createPlatformTools({applications:{
    enabled:()=>true, list:()=>({items}), operations:()=>snapshot,
  }} as unknown as PlatformServices);
}
export function platformToolContract() {
  const tools = bundledToolRegistry();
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
