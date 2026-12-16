import { createHash } from 'node:crypto';

export const MiB = 1024 * 1024;
export type BenchmarkProfile = 'smoke' | 'l2' | 'l4';
export const benchmarkHistory = {
  current: { items: 0, runs: 0, rows: 0 },
  small: { items: 1000, runs: 250, rows: 1000 },
  representative: { items: 1_000_000, runs: 250_000, rows: 100_000 },
} as const;
export type BenchmarkHistoryMode = keyof typeof benchmarkHistory;
export const benchmarkProfiles = {
  smoke: {
    sources: 8,
    periodSeconds: 120,
    durationSeconds: 20,
    serverMiB: 1024,
    dbMiB: 384,
    serverCpus: 1,
    dbCpus: 0.5,
  },
  l2: {
    sources: 1000,
    periodSeconds: 600,
    durationSeconds: 7200,
    serverMiB: 1408,
    dbMiB: 384,
    serverCpus: 1.5,
    dbCpus: 0.5,
  },
  l4: {
    sources: 1000,
    periodSeconds: 300,
    durationSeconds: 7200,
    serverMiB: 2560,
    dbMiB: 768,
    serverCpus: 3,
    dbCpus: 1,
  },
} as const;
export type BenchmarkOptions = {
  profile: BenchmarkProfile;
  variants: number;
  items: number;
  bodyBytes: number;
  durationSeconds: number;
};

/** Fixed, fictitious data. The prefix changes for one item per source round. */
export function benchmarkItem(
  source: number,
  item: number,
  round: number,
  bodyBytes: number,
) {
  const revision = item === 0 ? round : 0;
  const prefix = `fixture:${source}:${item}:${revision}\n`;
  const pieces: string[] = [];
  for (let n = 0; pieces.length * 64 < bodyBytes; n++)
    pieces.push(
      createHash('sha256').update(`${source}:${item}:${n}`).digest('hex'),
    );
  return {
    externalId: `item-${item}`,
    title: `Fixture ${source}/${item}`,
    content: (prefix + pieces.join('')).slice(0, bodyBytes),
    extra: { source, item, revision },
  };
}

export function benchmarkCollector(variant: number) {
  return `import type {CollectorContext,CollectedItem} from '@omniweaver/collector-sdk';
    export default async function collectorVariant${variant}(ctx:CollectorContext):Promise<CollectedItem[]> {
      const response=await ctx.http.request({url:ctx.sourceUrl});
      if(response.status!==200) throw new Error('FIXTURE_HTTP_FAILED');
      const body=JSON.parse(response.text) as {items:CollectedItem[]};
      return body.items;
    }`;
}

export function benchmarkWorkflow(sourceIds: string[], definitionPadding = 0) {
  const code = (
    body: string,
  ) => `import type {TaskContext,Json} from '@omniweaver/task';
    export default async function(ctx:TaskContext):Promise<Json>{${body}}`;
  return {
    name: 'Benchmark complete ingestion',
    enabled: true,
    onCollection: {
      sourceIds,
      contentKinds: ['record'],
      onlyNew: false,
      committedSince: '2000-01-01T00:00:00Z',
      batchSize: 20,
    },
    nodes: [
      {
        id: 'read',
        name: 'Read complete records',
        tools: ['items_get'],
        code:
          code(`
        const rows:Json[]=[];
        for(const change of ctx.event?.changes ?? (ctx.input as {itemId:string}[])){
          const result=await ctx.tools.call('items_get',{id:change.itemId}) as {item:{id:string;sourceId:string;content:string}};
          if(typeof result.item.content!=='string') return ctx.fail('TASK_FIXTURE_MISSING','Missing complete body');
          rows.push({itemId:result.item.id,sourceId:result.item.sourceId,content:result.item.content});
        } return rows;`) +
          (definitionPadding
            ? '\n/* ' +
              benchmarkItem(0, 0, 0, definitionPadding).content +
              ' */'
            : ''),
      },
      {
        id: 'normalize',
        name: 'Hash complete bodies',
        dependsOn: ['read'],
        code: `
        import {createHash} from 'node:crypto';
        import type {TaskContext,Json} from '@omniweaver/task';
        export default async function(ctx:TaskContext):Promise<Json>{
          const rows=ctx.steps.read as Array<{itemId:string;sourceId:string;content:string}>;
          return rows.map(row=>({itemId:row.itemId,sourceId:row.sourceId,bytes:Buffer.byteLength(row.content),
            hash:createHash('sha256').update(row.content).digest('hex')}));
        }`,
      },
      {
        id: 'publish',
        name: 'Persist verified outputs',
        dependsOn: ['normalize'],
        tools: ['table_rows_put'],
        tables: [{ id: 'bench_results', access: 'write' }],
        code: code(`
          const rows=ctx.steps.normalize as Array<{itemId:string;sourceId:string;bytes:number;hash:string}>;
          for(const row of rows) await ctx.tools.call('table_rows_put',{tableId:'bench_results',key:row.itemId,value:row});
          return {saved:rows.length};`),
      },
    ],
  };
}

export function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

export function snapshotDigest(files: Record<string, string>) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
      ),
    )
    .digest('hex');
}

export function isBenchmarkSourcePath(path: string) {
  const excluded = new Set([
    'node_modules',
    '.git',
    '.data',
    '.cache',
    'data',
    'dist',
    'coverage',
    'test-results',
    'playwright-report',
  ]);
  return !path
    .split('/')
    .some((part) => excluded.has(part) || part.startsWith('.env'));
}
