export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const WORKBUDDY_FALLBACK_MODEL = 'cn:dsflash';
export const ROUTE_TIERS = [
  { id: 'hfut', label: 'hfut牛福', pattern: /^ccs-hfut\//i },
  { id: 'opencode', label: 'OpenCode Go', pattern: /^ccs-opencode\//i },
  { id: 'workbuddy', label: 'WorkBuddy', pattern: /^(?:cn[:/]|workbuddy[:/])/i }
];
export const CAPABILITY_PACKS = [
  {
    id: 'ssh_openwrt',
    tools: ['ssh', 'shell', 'network_diagnostics'],
    pattern: /openwrt|router|路由器|ssh\s+(?:root|admin)@|无线网络|重启网络|wifi/i,
    hint: '优先使用 SSH/shell 与确定性网络诊断命令，不要用浏览器逐项点击路由器界面。'
  },
  {
    id: 'git_repo',
    tools: ['git', 'shell', 'file_read'],
    pattern: /\bgit\b|repo(?:sitory)?\b|仓库|分支|\bbranch\b|\bcommit\b|\bdiff\b|提交记录/i,
    hint: '优先使用 git status/diff/log/show 等只读命令确认状态，再用确定性 shell 操作。'
  },
  {
    id: 'http_api',
    tools: ['http', 'shell', 'json'],
    pattern: /\bhttps?:\/\/|\bapi\b|接口|curl|webhook|\brest\b/i,
    hint: '优先直接调用 HTTP/API 并解析 JSON，不要通过浏览器 UI 完成可确定执行的 API 操作。'
  },
  {
    id: 'browser_ui',
    tools: ['browser_ui', 'computer_use'],
    pattern: /browser|浏览器|网页|页面点击|\bclick\b|\bui\b|界面|打开网页|chrome/i,
    hint: '仅当页面交互无法通过 SSH/HTTP/shell 完成时再使用浏览器 UI，并优先复用已登录会话。'
  }
];

const REASONING_SET = new Set(REASONING_EFFORTS);

export class CircuitBreaker {
  constructor({ failureThreshold = 2, cooldownMs = 30_000 } = {}) {
    this.failureThreshold = Math.max(1, Number(failureThreshold) || 2);
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 30_000);
    this.entries = new Map();
  }

  entry(tier) {
    const key = String(tier || '');
    if (!this.entries.has(key)) {
      this.entries.set(key, { state: 'closed', failures: 0, openedAt: 0, probeInFlight: false });
    }
    return this.entries.get(key);
  }

  state(tier) {
    return this.entry(tier).state;
  }

  allowRequest(tier, now = Date.now()) {
    if (!tier) return true;
    const entry = this.entry(tier);
    if (entry.state === 'closed') return true;
    if (entry.state === 'open') {
      if (now - entry.openedAt < this.cooldownMs) return false;
      entry.state = 'half-open';
      entry.probeInFlight = true;
      return true;
    }
    if (!entry.probeInFlight) {
      entry.probeInFlight = true;
      return true;
    }
    return false;
  }

  recordSuccess(tier) {
    if (!tier) return;
    this.entries.set(String(tier), { state: 'closed', failures: 0, openedAt: 0, probeInFlight: false });
  }

  recordFailure(tier, now = Date.now()) {
    if (!tier) return;
    const entry = this.entry(tier);
    entry.failures += 1;
    entry.probeInFlight = false;
    if (entry.state === 'half-open' || entry.failures >= this.failureThreshold) {
      entry.state = 'open';
      entry.openedAt = now;
    }
  }

  releaseProbe(tier) {
    if (!tier) return;
    this.entry(tier).probeInFlight = false;
  }

  snapshot() {
    return Object.fromEntries([...this.entries].map(([tier, entry]) => [tier, { ...entry }]));
  }
}

export function routeTierForModel(model) {
  const value = String(model || '').trim();
  return ROUTE_TIERS.find((tier) => tier.pattern.test(value)) || null;
}

export function fallbackModelForTier(tierId, model) {
  if (tierId === 'hfut') {
    const suffix = String(model || '').split('/').slice(1).join('/').trim().toLowerCase();
    return suffix ? `ccs-opencode/${suffix}` : '';
  }
  if (tierId === 'opencode') return WORKBUDDY_FALLBACK_MODEL;
  return '';
}

export function selectTaskRoute(model, breaker, { now = Date.now() } = {}) {
  const initial = routeTierForModel(model);
  if (!initial) return { model, routeTier: null, circuitState: 'closed', routeFallback: null };
  const startIndex = ROUTE_TIERS.findIndex((tier) => tier.id === initial.id);
  const chain = [];
  let candidateModel = String(model || '').trim();
  for (let index = startIndex; index < ROUTE_TIERS.length; index += 1) {
    const tier = ROUTE_TIERS[index];
    if (index > startIndex) {
      candidateModel = fallbackModelForTier(ROUTE_TIERS[index - 1].id, candidateModel);
      if (!candidateModel) break;
    }
    if (!breaker.allowRequest(tier.id, now)) {
      chain.push({ from: tier.id, to: ROUTE_TIERS[index + 1]?.id || null, skipped: tier.id, reason: 'circuit_open' });
      continue;
    }
    const routeFallback = index === startIndex ? null : {
      from: initial.id,
      to: tier.id,
      reason: 'circuit_open',
      model: candidateModel,
      chain: chain.filter((item) => item.to)
    };
    return {
      model: candidateModel,
      routeTier: tier.id,
      circuitState: breaker.state(tier.id),
      routeFallback
    };
  }
  throw Object.assign(new Error('All configured model routes are temporarily open'), {
    statusCode: 503,
    code: 'all_routes_open',
    suggestion: '熔断冷却结束后重试；任务请求可安全复用同一 idempotencyKey。'
  });
}

export function selectFallbackRoute(model, currentTier, breaker, { now = Date.now() } = {}) {
  const current = routeTierForModel(currentTier) || ROUTE_TIERS.find((tier) => tier.id === currentTier);
  const startIndex = current ? ROUTE_TIERS.findIndex((tier) => tier.id === current.id) : -1;
  if (startIndex < 0) return null;
  let candidateModel = String(model || '').trim();
  for (let index = startIndex + 1; index < ROUTE_TIERS.length; index += 1) {
    candidateModel = fallbackModelForTier(ROUTE_TIERS[index - 1].id, candidateModel);
    if (!candidateModel) return null;
    const tier = ROUTE_TIERS[index];
    if (!breaker.allowRequest(tier.id, now)) continue;
    return {
      model: candidateModel,
      routeTier: tier.id,
      circuitState: breaker.state(tier.id),
      routeFallback: {
        from: current.id,
        to: tier.id,
        reason: 'route_failure',
        model: candidateModel
      }
    };
  }
  return null;
}

export function isCircuitFailureCode(errorCode) {
  return ['proxy_502', 'connection_failed'].includes(String(errorCode || ''));
}

export function selectCapabilityPacks(text) {
  const prompt = String(text || '');
  const selected = [];
  for (const pack of CAPABILITY_PACKS) {
    if (!pack.pattern.test(prompt)) continue;
    if (pack.id === 'browser_ui' && selected.length) continue;
    selected.push(pack.id);
  }
  if (!selected.length && /控制台|后台|面板|dashboard|portal/i.test(prompt)) selected.push('browser_ui');
  return selected;
}

export function buildCapabilityHint(packs = []) {
  const hints = (Array.isArray(packs) ? packs : [])
    .map((id) => CAPABILITY_PACKS.find((pack) => pack.id === id)?.hint)
    .filter(Boolean);
  return hints.length ? `[确定性执行路径提示]\n${hints.map((hint) => `- ${hint}`).join('\n')}` : '';
}

export function normalizeReasoningEffort(value) {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!effort) return '';
  if (!REASONING_SET.has(effort)) {
    throw Object.assign(new Error(`Unsupported reasoning_effort: ${effort}`), {
      statusCode: 400,
      code: 'invalid_reasoning_effort',
      suggestion: `Use one of: ${REASONING_EFFORTS.join(', ')}.`
    });
  }
  return effort;
}

export function defaultReasoningEffortFor(model) {
  const value = String(model || '').trim();
  if (/^ccs-hfut\/glm-5\.3(?:-flash)?$/i.test(value)) return 'high';
  if (/^ccs-opencode\/glm-5\.3(?:-fast)?$/i.test(value)) return 'max';
  return '';
}

export function resolveReasoningEffort(model, value) {
  const requested = normalizeReasoningEffort(value);
  return requested || defaultReasoningEffortFor(model);
}

export function isBareProviderModel(model) {
  const value = String(model || '').trim();
  if (!value || value.includes('/') || value.includes(':')) return false;
  return /^(?:glm[-_]\d|deepseek[-_]v?\d|qwen[-_]?\d|kimi[-_]k?\d|minimax[-_]\d)/i.test(value);
}

export function timeoutDelayMs(task, now = Date.now(), graceMs = 30_000) {
  const timeoutMs = Math.max(5, Number(task?.timeoutSec) || 900) * 1000;
  const fixedAnchor = Number(task?.startedAtMs || task?.createdAtMs || now);
  const activityAnchor = Number(task?.lastActivityAtMs || fixedAnchor);
  const anchor = task?.kind === 'agent' ? activityAnchor : fixedAnchor;
  return Math.max(1000, anchor + timeoutMs + graceMs - now);
}

export function extractPartialText(output, maxChars = 4000) {
  const lines = String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line
      && !/^\[Codex (?:耗时|App 耗时|App 已受理|错误|状态查询重试)/.test(line)
      && !/^\[DSH paused/.test(line)
      && !/^\d{4}-\d\d-\d\dT/.test(line)
      && line !== 'Reading prompt from stdin...'
      && !/^tokens used$/i.test(line));
  if (!lines.length) return '';
  return lines.join('\n').slice(-maxChars).trim();
}

export function classifyTaskError({ status, error, output, kind, exitCode } = {}) {
  if (status === 'succeeded') return { errorCode: null, errorSuggestion: null };
  const text = `${error || ''}\n${String(output || '').slice(-8000)}`;
  if (/reasoning[_ -]?effort|thinking (?:level|effort|mode)|思考档位/i.test(text)
    && /required|missing|invalid|must|400|必填|不支持|非法/i.test(text)) {
    return {
      errorCode: 'reasoning_effort_required',
      errorSuggestion: '选择 low、high 或 max 等思考档位后重试。'
    };
  }
  if (/502|bad gateway|cc switch local proxy|上游连接失败|upstream connect/i.test(text)) {
    return {
      errorCode: 'proxy_502',
      errorSuggestion: '检查本机 CC Switch/上游代理连通性，稍后重试或改用 ccs-hfut/牛福线路。'
    };
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection (?:failed|reset|refused|timed out)|连接失败|通过错误关闭连接/i.test(text)) {
    return {
      errorCode: 'connection_failed',
      errorSuggestion: '检查上游网络与代理连通性；系统会按线路顺序自动降级并短暂熔断故障线路。'
    };
  }
  if (/(?:pipe|ENOENT)[^\n]*(?:not found|closed|stale|timed out|unavailable)|codex app(?: tools)? pipe/i.test(text)) {
    return {
      errorCode: 'pipe_stale',
      errorSuggestion: '重新打开或重启 Codex App，使 App Pipe 重新建立后再试。'
    };
  }
  if (/401|unauthorized|authentication|auth[^\n]*expired|invalid[^\n]*(?:api.?key|token)|token[^\n]*expired/i.test(text)) {
    return {
      errorCode: 'auth_expired',
      errorSuggestion: '重新登录对应账号或更新该 provider 的认证凭据。'
    };
  }
  if (/(?:invalid|unknown|unsupported|not found)[^\n]*model|model[^\n]*(?:invalid|unknown|unsupported|not found|unavailable)|no such model|模型[^\n]*(?:不存在|不可用|无效)/i.test(text)) {
    return {
      errorCode: 'model_invalid',
      errorSuggestion: '使用 provider/model 的完整模型 ID，并从模型选择器重新选择。'
    };
  }
  if (status === 'timeout') {
    return {
      errorCode: 'timeout',
      errorSuggestion: '查看保底的阶段性答复；确认仍在推进后可提高超时时间或重新发送。'
    };
  }
  if (status === 'cancelled') {
    return {
      errorCode: 'cancelled',
      errorSuggestion: '任务已取消；需要时使用“一键重跑”。'
    };
  }
  if (/bridge[^\n]*(?:connection lost|disconnected|offline|reconnect)/i.test(text)) {
    return {
      errorCode: 'bridge_disconnected',
      errorSuggestion: '检查 bridge 与 Tailscale 连接后重试。'
    };
  }
  if (kind === 'command' || Number.isInteger(exitCode)) {
    return {
      errorCode: 'command_failed',
      errorSuggestion: '查看命令输出和退出码，修正命令或工作目录后重试。'
    };
  }
  return {
    errorCode: 'task_failed',
    errorSuggestion: '展开过程日志查看具体错误，再决定重试或调整模型与参数。'
  };
}
