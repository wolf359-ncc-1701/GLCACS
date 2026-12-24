import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTaskError,
  defaultReasoningEffortFor,
  extractPartialText,
  isBareProviderModel,
  normalizeReasoningEffort,
  timeoutDelayMs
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
