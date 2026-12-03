import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  researchTaskInput,
  researchUrl,
  type ResearchRun,
} from '../apps/server/src/research/contracts.ts';

const reference = z.object({
  url: z.string().url(),
  aliases: z.array(z.string().url()).default([]),
});
const caseSchema = z.object({
  id: z.string().min(1),
  task: researchTaskInput,
  references: z.array(reference).default([]),
  labels: z
    .array(z.object({ url: z.string().url(), relevant: z.boolean() }))
    .default([]),
});
const manifestSchema = z.object({
  trials: z.number().int().min(1).max(5).default(3),
  cases: z.array(caseSchema).min(1).max(100),
});

export function gradeDiscovery(
  run: ResearchRun,
  expected: z.output<typeof caseSchema>,
) {
  const channels = [
    ...new Map(
      (run.details.findings ?? [])
        .filter(
          (finding) =>
            finding.assessment?.verdict === 'qualified' &&
            finding.assessment.review?.verdict === 'pass' &&
            !finding.assessment.equivalentTo,
        )
        .map((finding) => [researchUrl(finding.url), finding]),
    ).values(),
  ];
  const urls = new Set(channels.map((channel) => researchUrl(channel.url)));
  const hits = expected.references.filter((ref) =>
    [ref.url, ...ref.aliases].some((url) => urls.has(researchUrl(url))),
  ).length;
  const judged = expected.labels.filter((label) =>
    urls.has(researchUrl(label.url)),
  );
  const relevant = judged.filter((label) => label.relevant).length;
  const memory =
    run.details.contextEvidence
      ?.filter((entry) => entry.tool === 'research_channels_search')
      .flatMap((entry) => entry.links) ?? [];
  return {
    reviewedChannels: channels.length,
    channelUrls: [...urls].sort(),
    integratedChannels: channels.filter(
      (channel) => channel.status === 'integrated',
    ).length,
    referenceRecall: expected.references.length
      ? hits / expected.references.length
      : null,
    referenceHits: hits,
    judgedPrecision: judged.length ? relevant / judged.length : null,
    judgedChannels: judged.length,
    unjudgedChannels: channels.filter(
      (channel) =>
        !expected.labels.some(
          (label) => researchUrl(label.url) === researchUrl(channel.url),
        ),
    ).length,
    retrievedMemoryUrls: [...new Set(memory)].sort(),
    structuredSearches: run.details.steps.filter(
      (s) => s.tool === 'research_search',
    ).length,
    successfulSearches: run.details.searches?.length ?? 0,
    structuredSearchLeads: [
      ...new Set(run.details.searches?.flatMap((s) => s.links) ?? []),
    ].sort(),
    searchFailures: run.details.steps
      .filter((s) => s.tool === 'research_search' && s.errorCode)
      .map((s) => s.errorCode),
    // Reviewer decisions are system outputs, never independent truth labels.
    autonomyProven: false,
    tokens: run.tokens,
    usageEstimated: run.usageEstimated,
    durationMs: run.finishedAt
      ? Date.parse(run.finishedAt) - Date.parse(run.startedAt)
      : null,
    status: run.status,
    errorCode: run.errorCode,
  };
}

async function main() {
  const [manifestPath, outputPath] = process.argv.slice(2);
  if (!manifestPath || !outputPath)
    throw new Error(
      'Usage: node --env-file=.env scripts/evaluate-discovery.ts MANIFEST.json OUTPUT.json',
    );
  const manifest = manifestSchema.parse(
    JSON.parse(await readFile(manifestPath, 'utf8')),
  );
  if (
    manifest.trials > 1 &&
    manifest.cases.some((entry) => entry.task.mode === 'collect')
  )
    throw new Error(
      'Repeated collection trials need independent starting inventories. Use one trial per isolated/reset instance.',
    );
  const token = process.env.API_TOKEN;
  if (!token) throw new Error('API_TOKEN is required');
  const base = process.env.OMNIWEAVER_EVAL_URL ?? 'http://127.0.0.1:3000';
  async function request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(base + '/api' + path, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const error = (await response.json()) as { error?: string };
      throw new Error(error.error ?? 'HTTP_' + response.status);
    }
    return (await response.json()) as T;
  }
  const results: Array<Record<string, unknown>> = [];
  const report = {
    startedAt: new Date().toISOString(),
    method:
      'Live sequential trials. Search/network state is not frozen; retrieved channel memory is recorded and can change between trials. No global web recall, autonomous success rate or model quality is inferred from internal reviews.',
    manifest,
    results,
  };
  const persist = () =>
    writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
  await persist();
  let activeRun: string | undefined;
  try {
    for (let trial = 1; trial <= manifest.trials; trial++)
      for (const entry of manifest.cases) {
        const overview = await request<{
          sources: Array<{ id: string; name: string; url: string }>;
        }>('/overview');
        const inventory = overview.sources
          .map(({ id, name, url }) => ({ id, name, url }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const inventoryFingerprint = createHash('sha256')
          .update(JSON.stringify(inventory))
          .digest('hex');
        const task = await request<{ id: string }>('/research/tasks', 'POST', {
          ...entry.task,
          name: ('发现评测 · ' + entry.id + ' · ' + trial).slice(0, 200),
          enabled: false,
        });
        const waitUntil = Date.now() + 120000;
        let started: ResearchRun | undefined;
        while (!started) {
          try {
            started = await request<ResearchRun>(
              '/research/tasks/' + task.id + '/run',
              'POST',
            );
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== 'RESEARCH_BUSY' ||
              Date.now() >= waitUntil
            )
              throw error;
            await delay(3000);
          }
        }
        activeRun = started.id;
        console.log(
          JSON.stringify({
            case: entry.id,
            trial,
            taskId: task.id,
            runId: activeRun,
            state: 'running',
          }),
        );
        let run = started;
        const deadline =
          Date.now() + entry.task.budget.timeoutSeconds * 1000 + 30000;
        while (run.status === 'running') {
          if (Date.now() > deadline)
            throw new Error('Evaluation polling deadline exceeded');
          await delay(2000);
          run = await request<ResearchRun>('/research/runs/' + activeRun);
        }
        activeRun = undefined;
        const metrics = gradeDiscovery(run, entry);
        results.push({
          case: entry.id,
          trial,
          taskId: task.id,
          inventoryFingerprint,
          inventory,
          model: run.details.model,
          contextHash: run.details.contextHash,
          metrics,
          run,
        });
        await persist();
        console.log(JSON.stringify({ case: entry.id, trial, ...metrics }));
      }
  } finally {
    if (activeRun)
      await request('/research/runs/' + activeRun + '/cancel', 'POST').catch(
        () => {},
      );
    await persist();
  }
}

if (import.meta.main) await main();
