import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeDiscovery } from '../../../scripts/evaluate-discovery.ts';
import {
  candidateInput,
  researchTaskInput,
  type ResearchRun,
} from '../src/research/contracts.ts';

test('discovery grading separates grounded channels, aliases, judged precision and reference recall', () => {
  const checkedAt = new Date().toISOString();
  const input = candidateInput.parse({
    url: 'https://publisher.example/news',
    name: 'Native releases',
    discoveredFrom: 'Original publications',
    reason: 'Reviewed channel',
    evidence: [
      { url: 'https://publisher.example/news', observation: 'Native evidence' },
    ],
    assessment: {
      verdict: 'qualified',
      checkedAt,
      samples: [],
      review: {
        verdict: 'pass',
        priority: 'normal',
        reason: 'Original publications',
        checks: ['relevance', 'identity', 'currency', 'contribution'].map(
          (criterion) => ({
            criterion,
            verdict: 'pass',
            reason: 'Evidence present',
            evidence: [
              {
                url: 'https://publisher.example/news',
                quote: 'Original publication evidence',
              },
            ],
          }),
        ),
        samples: [
          {
            url: 'https://publisher.example/news/one',
            quote: 'Original publication body text',
          },
        ],
      },
    },
  });
  const finding = {
    ...input,
    id: 'candidate',
    taskId: 'task',
    status: 'pending' as const,
    sourceId: null,
    sourceRunId: null,
    errorCode: null,
    updatedAt: checkedAt,
  };
  const run: ResearchRun = {
    id: 'run',
    taskId: 'task',
    trigger: 'manual',
    status: 'partial',
    summary: '',
    errorCode: 'RESEARCH_INCOMPLETE',
    sourceIds: [],
    toolCalls: 0,
    tokens: 10,
    usageEstimated: true,
    startedAt: checkedAt,
    finishedAt: checkedAt,
    details: {
      steps: [{ tool: 'research_search', errorCode: 'TASK_MCP_FAILED' }],
      findings: [
        finding,
        {
          ...finding,
          url: 'https://publisher.example/fr/news',
          assessment: { ...finding.assessment!, equivalentTo: finding.url },
        },
        {
          ...finding,
          url: 'https://unknown.example/news',
          assessment: undefined,
        },
      ],
    },
  };
  const expected = {
    id: 'fixture',
    task: researchTaskInput.parse({
      name: 'Reports',
      objective: 'Find native reports',
      mode: 'find',
    }),
    references: [
      { url: 'https://publisher.example/feed', aliases: [finding.url] },
      { url: 'https://second.example/news', aliases: [] },
    ],
    labels: [{ url: finding.url, relevant: false }],
  };
  const graded = gradeDiscovery(run, expected);
  assert.equal(graded.reviewedChannels, 1);
  assert.equal(graded.referenceRecall, 0.5);
  assert.equal(graded.judgedPrecision, 0);
  assert.equal(graded.autonomyProven, false);
  assert.equal(graded.structuredSearches, 1);
  assert.equal(graded.successfulSearches, 0);
  assert.deepEqual(graded.searchFailures, ['TASK_MCP_FAILED']);
  assert.equal(
    gradeDiscovery(run, { ...expected, labels: [], references: [] })
      .judgedPrecision,
    null,
  );
  assert.equal(
    gradeDiscovery(run, { ...expected, labels: [], references: [] })
      .referenceRecall,
    null,
  );
});
