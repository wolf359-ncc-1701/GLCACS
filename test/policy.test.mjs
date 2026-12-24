import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCapabilityHint,
  CircuitBreaker,
  classifyTaskError,
  defaultReasoningEffortFor,
  extractFinalAnswer,
  extractPartialText,
  getCapabilitySchemas,
  isBareProviderModel,
  normalizeReasoningEffort,
  recommendModelForTask,
  selectCapabilityPacks,
  selectTaskRoute,
  timeoutDelayMs,
  truncateOutputHeadTail
} from '../src/task-policy.js';

test('Task policy resolves forced GLM efforts and rejects bare provider models', () => {
  assert.equal(defaultReasoningEffortFor('ccs-hfut/GLM-5.3'), 'high');
  assert.equal(defaultReasoningEffortFor('ccs-opencode/glm-5.3-fast'), 'max');
  assert.equal(normalizeReasoningEffort('LOW'), 'low');
  assert.throws(() => normalizeReasoningEffort('extreme'), (error) => error.code === 'invalid_reasoning_effort');
  assert.equal(isBareProviderModel('glm-5.3'), true);
  assert.equal(isBareProviderModel('deepseek-v4.1-flash'), true);
  assert.equal(isBareProviderModel('ccs-hfut/GLM-5.3'), false);
  assert.equal(isBareProviderModel('deepseek-pro'), false);
});

test('Task policy classifies proxy, pipe, model, effort, auth and timeout failures', () => {
  assert.equal(classifyTaskError({ status: 'failed', error: 'HTTP 502 Bad Gateway' }).errorCode, 'proxy_502');
  assert.equal(classifyTaskError({ status: 'failed', error: 'Codex app tools pipe closed' }).errorCode, 'pipe_stale');
  assert.equal(classifyTaskError({ status: 'failed', error: 'reasoning_effort is required' }).errorCode, 'reasoning_effort_required');
  assert.equal(classifyTaskError({ status: 'failed', error: 'model not found' }).errorCode, 'model_invalid');
  assert.equal(classifyTaskError({ status: 'failed', error: 'HTTP 401 unauthorized' }).errorCode, 'auth_expired');
  assert.equal(classifyTaskError({ status: 'failed', error: 'connect ECONNREFUSED upstream' }).errorCode, 'connection_failed');
  assert.equal(classifyTaskError({ status: 'timeout', error: 'idle timeout' }).errorCode, 'timeout');
});

test('Timeout follow-up activity and partial output helpers are deterministic', () => {
  const now = 100_000;
  const quiet = timeoutDelayMs({ kind: 'agent', timeoutSec: 60, lastActivityAtMs: now - 30_000 }, now, 5_000);
  const active = timeoutDelayMs({ kind: 'agent', timeoutSec: 60, lastActivityAtMs: now - 1_000 }, now, 5_000);
  assert.equal(quiet, 35_000);
  assert.equal(active, 64_000);
  const partial = extractPartialText('[Codex App 已受理该对话回合（当前状态 inProgress）]\n[阶段性摘要]\nLAST_VALID_OUTPUT\n[Codex 耗时] completed=1ms');
  assert.match(partial, /LAST_VALID_OUTPUT/);
  assert.doesNotMatch(partial, /Codex App 已受理|Codex 耗时/);
});

test('Circuit breaker follows closed -> open -> half-open -> closed', () => {
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
  assert.equal(breaker.allowRequest('hfut', 100), true);
  assert.equal(breaker.state('hfut'), 'closed');
  breaker.recordFailure('hfut', 100);
  assert.equal(breaker.state('hfut'), 'closed');
  breaker.recordFailure('hfut', 200);
  assert.equal(breaker.state('hfut'), 'open');
  assert.equal(breaker.allowRequest('hfut', 500), false);
  assert.equal(breaker.allowRequest('hfut', 1200), true);
  assert.equal(breaker.state('hfut'), 'half-open');
  breaker.recordSuccess('hfut');
  assert.equal(breaker.state('hfut'), 'closed');
});

test('Circuit failover order is hfut -> OpenCode Go -> WorkBuddy', () => {
  const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
  breaker.recordFailure('hfut', 100);
  breaker.recordFailure('hfut', 100);
  const first = selectTaskRoute('ccs-hfut/GLM-5.3', breaker, { now: 200 });
  assert.equal(first.routeTier, 'opencode');
  assert.equal(first.model, 'ccs-opencode/glm-5.3');
  assert.equal(first.routeFallback.from, 'hfut');
  assert.equal(first.routeFallback.to, 'opencode');

  breaker.recordFailure('opencode', 100);
  breaker.recordFailure('opencode', 100);
  const second = selectTaskRoute('ccs-hfut/GLM-5.3', breaker, { now: 200 });
  assert.equal(second.routeTier, 'workbuddy');
  assert.equal(second.model, 'cn:dsflash');
  assert.equal(second.routeFallback.to, 'workbuddy');

  breaker.recordSuccess('hfut');
  const recovered = selectTaskRoute('ccs-hfut/GLM-5.3', breaker, { now: 300 });
  assert.equal(recovered.routeTier, 'hfut');
  assert.equal(recovered.model, 'ccs-hfut/GLM-5.3');
});

test('Capability packs prefer deterministic SSH, Git and HTTP fast paths', () => {
  assert.deepEqual(selectCapabilityPacks('通过 SSH 登录 OpenWrt 路由器重启无线网络'), ['ssh_openwrt']);
  assert.deepEqual(selectCapabilityPacks('检查 git 仓库分支和 commit diff'), ['git_repo']);
  assert.deepEqual(selectCapabilityPacks('调用 https://api.example.com 接口获取 JSON'), ['http_api']);
  assert.deepEqual(selectCapabilityPacks('在浏览器页面点击登录按钮'), ['browser_ui']);
  assert.deepEqual(selectCapabilityPacks('用浏览器打开 API 文档并点按钮'), ['http_api', 'browser_ui']);
  const hint = buildCapabilityHint(['ssh_openwrt', 'http_api']);
  assert.match(hint, /SSH\/shell/);
  assert.match(hint, /HTTP\/API/);
  assert.match(hint, /ssh_openwrt\.ssh_exec/);
  assert.doesNotMatch(hint, /git_inspect|browser_ui/);
  assert.deepEqual(getCapabilitySchemas(['git_repo']).map((item) => item.pack), ['git_repo', 'git_repo']);
});

test('Output head-tail truncation and finalAnswer extraction preserve useful context', () => {
  const source = `HEAD_SENTINEL\n${'x'.repeat(5000)}\nTAIL_SENTINEL`;
  const truncated = truncateOutputHeadTail(source, 256);
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.text.length <= 256);
  assert.match(truncated.text, /^HEAD_SENTINEL/);
  assert.match(truncated.text, /TAIL_SENTINEL$/);
  assert.match(truncated.text, /truncated \d+ chars/);

  const extracted = extractFinalAnswer({
    status: 'succeeded',
    events: [
      { kind: 'assistant', text: 'intermediate result' },
      { kind: 'tool', text: 'tool output' },
      { kind: 'assistant', final: true, text: 'FINAL_MULTI_STEP_SUMMARY' }
    ]
  });
  assert.equal(extracted.text, 'FINAL_MULTI_STEP_SUMMARY');
  assert.equal(extracted.source, 'task.events.assistant_message');
  assert.equal(extracted.meta.fallback, true);

  const partial = extractFinalAnswer({
    status: 'timeout',
    events: [{ kind: 'assistant', text: 'LAST_VALID_PARTIAL' }]
  });
  assert.equal(partial.text, 'LAST_VALID_PARTIAL');
  assert.equal(partial.meta.partial, true);
});

test('Layered model recommendations choose fast triage and strong debug models', () => {
  assert.equal(recommendModelForTask('先做任务分诊和优先级规划').tier, 'fast');
  assert.equal(recommendModelForTask('先做任务分诊和优先级规划').model, 'ccs-opencode/glm-5.3-fast');
  assert.equal(recommendModelForTask('调试并修复代码测试失败').tier, 'strong');
  assert.equal(recommendModelForTask('调试并修复代码测试失败').reasoningEffort, 'high');
  assert.equal(recommendModelForTask('排查大仓库跨模块代码 bug').model, 'ccs-hfut/DeepSeek-V4.1-Flash');
  assert.equal(recommendModelForTask('任意任务', { requestedModel: 'ccs-opencode/glm-5.3' }).tier, 'explicit');
});
