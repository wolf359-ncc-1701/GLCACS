export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const REASONING_SET = new Set(REASONING_EFFORTS);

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
