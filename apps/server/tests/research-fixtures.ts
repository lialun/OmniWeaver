import type { LlmChatRequest, LlmChatResponse } from '../src/ai/llm/client.ts';
export function discoveryProgressFixture(
  request: LlmChatRequest,
): LlmChatResponse {
  const data = JSON.parse(request.messages[1]!.content);
  const complete = data.workerCompletion && data.acceptedUrls.length > 0;
  return {
    model: 'fixture',
    content: JSON.stringify({
      complete,
      reason: 'Fixture global coverage review',
      gaps: complete ? [] : data.proposedGaps,
      nextRoutes: [],
    }),
  };
}

// A provenance fixture, not a model-quality grader. Semantic judgments are
// measured separately with real models and independently reviewed outcomes.
export function channelReviewFixture(request: LlmChatRequest): LlmChatResponse {
  const data = JSON.parse(request.messages[1]!.content) as {
    requestedSamples: string[];
    evidence: Array<{ url: string; text: string }>;
  };
  const samples = data.requestedSamples.map((url) => ({
    url,
    quote: data.evidence.find((page) => page.url === url)!.text.slice(0, 200),
  }));
  return {
    model: 'fixture',
    content: JSON.stringify({
      verdict: 'pass',
      priority: 'normal',
      reason: 'Fixture publications verified',
      checks: ['relevance', 'identity', 'currency', 'contribution'].map(
        (criterion) => ({
          criterion,
          verdict: 'pass',
          reason: 'Fixture-supported criterion',
          evidence: samples.slice(0, 1),
        }),
      ),
      samples,
    }),
    usage: { inputTokens: 10, outputTokens: 10 },
  };
}
