// Prices are opt-in, in one configured currency per million tokens.
export function usageFor(task, prices = {}) {
  const usage = task?.resultMeta?.usage;
  const model = task?.resultMeta?.model || task?.model || '';
  const price = Object.hasOwn(prices, model) && prices[model];
  if (
    !usage ||
    ![usage.inputTokens, usage.cachedInputTokens, usage.outputTokens].every(
      (n) => Number.isSafeInteger(n) && n >= 0
    ) ||
    usage.cachedInputTokens > usage.inputTokens
  )
    return { measured: false, estimatedCost: null };
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  const estimatedCost =
    price && [price.input, price.cached, price.output].every((v) => Number.isFinite(v) && v >= 0)
      ? ((inputTokens - cachedInputTokens) * price.input +
          cachedInputTokens * price.cached +
          outputTokens * price.output) /
        1e6
      : null;
  return { measured: true, inputTokens, cachedInputTokens, outputTokens, estimatedCost };
}

export function metrics(rows) {
  const ended = rows.filter((r) => ['succeeded', 'failed', 'timeout', 'cancelled'].includes(r.status));
  const successful = ended.filter((r) => r.status === 'succeeded');
  const reviewed = successful.filter((r) => r.evaluation);
  const agents = rows.flatMap((r) => r.usage || []);
  const priced = agents.filter((a) => Number.isFinite(a.estimatedCost));
  return {
    total: rows.length,
    ended: ended.length,
    succeeded: successful.length,
    complete: successful.filter((r) => r.complete).length,
    reviewed: reviewed.length,
    falsePositives: reviewed.filter((r) => r.evaluation.outcome === 'false_positive').length,
    approvalCount: rows.reduce((n, r) => n + r.approvalCount, 0),
    autoApprovalCount: rows.reduce((n, r) => n + (r.autoApprovalCount || 0), 0),
    meanDurationMs: ended.length
      ? Math.round(ended.reduce((n, r) => n + (r.updatedAt - r.createdAt), 0) / ended.length)
      : null,
    agentCalls: agents.length,
    measuredCalls: agents.filter((a) => a.measured).length,
    pricedCalls: priced.length,
    tokens: agents.reduce((n, r) => n + (r.measured ? r.inputTokens + r.outputTokens : 0), 0),
    estimatedCost: priced.length ? priced.reduce((n, r) => n + r.estimatedCost, 0) : null,
  };
}
