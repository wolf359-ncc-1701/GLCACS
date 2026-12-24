import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createControlServer } from '../src/server.js';
import { BridgeAgent } from '../bridge/bridge.mjs';
import { DshClient, extractAssistantText, pairDsh } from '../bridge/dsh-client.mjs';
import { defaultProfiles } from '../bridge/bridge.mjs';
const secrets = {
  bridgeToken: 'B'.repeat(43),
  consoleToken: 'C'.repeat(43),
  apiToken: 'A'.repeat(43),
  runsToken: 'R'.repeat(43),
  usageToken: 'U'.repeat(43)
};
async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}
function testConfig() {
  return {
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: '',
    maxOutputChars: 10000,
    expectedDevices: [
      { id: 'mac', label: 'Mac', aliases: ['mac'] },
      { id: 'dn2101', label: 'Android', aliases: ['android', 'dn2101'] }
    ]
  };
}
test('HTTP auth, bridge protocol, task dispatch, output, wait and offline behavior', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-server-'));
  const control = createControlServer({ dataDir: dir, config: testConfig(), secrets });
  const address = await control.listen(0, '127.0.0.1');
  t.after(async () => { await control.close(); });
  const base = `http://127.0.0.1:${address.port}`;
  const authHeaders = { Authorization: `Bearer ${secrets.consoleToken}` };
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  const statusAuth = await (await fetch(`${base}/api/status`, { headers: { Authorization: `Bearer ${secrets.consoleToken}` } })).json();
  assert.ok(statusAuth.devices.every((d) => d.id && d.id === d.deviceId));
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  const badWs = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const badClose = new Promise((resolve) => badWs.on('close', (code) => resolve(code)));
  badWs.on('open', () => badWs.send(JSON.stringify({ type: 'hello', token: 'wrong', deviceId: 'evil' })));
  assert.equal(await badClose, 4401);
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const messages = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    messages.push(msg);
    if (msg.type === 'task.start') {
      const attempt = { attemptId: msg.task.attemptId, runToken: msg.task.runToken };
      setTimeout(() => {
        ws.send(JSON.stringify({ type: 'task.accepted', id: msg.task.id, ...attempt }));
        ws.send(JSON.stringify({ type: 'task.output', id: msg.task.id, ...attempt, data: 'first ' }));
        ws.send(JSON.stringify({ type: 'task.output', id: msg.task.id, ...attempt, data: 'second' }));
        if (msg.task.prompt === 'fail agent') {
          ws.send(JSON.stringify({
            type: 'task.result', id: msg.task.id, ...attempt, status: 'failed', exitCode: 1, error: 'agent failed',
            finalAnswer: 'SHOULD_NOT_BE_FINAL', finalAnswerSource: 'test.failed', events: []
          }));
        } else if (msg.task.prompt === 'missing source') {
          ws.send(JSON.stringify({
            type: 'task.result', id: msg.task.id, ...attempt, status: 'succeeded', exitCode: 0,
            finalAnswer: 'ANSWER_WITHOUT_SOURCE', events: []
          }));
        } else if (msg.task.prompt === 'timeout partial') {
          ws.send(JSON.stringify({
            type: 'task.result', id: msg.task.id, ...attempt, status: 'timeout', exitCode: null,
            error: 'Task exceeded 900s idle timeout', finalAnswer: 'PARTIAL_LAST_ANSWER',
            finalAnswerSource: 'test.assistant_message.partial_timeout',
            finalAnswerMeta: { partial: true, reason: 'task_timeout' }, events: []
          }));
        } else if (msg.task.prompt === 'proxy fail') {
          ws.send(JSON.stringify({
            type: 'task.result', id: msg.task.id, ...attempt, status: 'failed', exitCode: 1,
            error: 'CC Switch local proxy failed: HTTP 502 Bad Gateway', events: []
          }));
        } else if (msg.task.kind === 'agent') {
          ws.send(JSON.stringify({
            type: 'task.result', id: msg.task.id, ...attempt, status: 'succeeded', exitCode: 0,
            finalAnswer: 'AGENT_FINAL_OK', finalAnswerSource: 'test.assistant_message',
            finalAnswerMeta: { adapter: 'test', itemId: 'msg-1' },
            events: [{ kind: 'assistant', text: 'AGENT_FINAL_OK' }, { kind: 'tool', name: 'shell' }]
          }));
        } else {
          ws.send(JSON.stringify({ type: 'task.result', id: msg.task.id, ...attempt, status: 'succeeded', exitCode: 0 }));
        }
      }, 20);
    }
  });
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin',
    profiles: [{ name: 'codex', label: 'Codex', type: 'process', adapter: 'codex', available: true, pipePreferred: true, pipeAlive: false }]
  })));
  await waitFor(() => messages.some((m) => m.type === 'hello.ack'));
  const createdRes = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'MAC', kind: 'command', command: 'echo test' })
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  const waitedRes = await fetch(`${base}/api/tasks/${created.task.id}/wait?timeoutSec=5`, { headers: authHeaders });
  const waited = await waitedRes.json();
  assert.equal(waited.task.status, 'succeeded');
  assert.equal(waited.task.output, 'first second');
  assert.equal(waited.task.finalAnswer, '');
  assert.equal(waited.task.finalAnswerSource, 'none');
  assert.equal(waited.task.finalAnswerMeta.reason, 'command_output_only');
  assert.equal(waited.task.error, null);
  assert.deepEqual(waited.task.events, []);
  const runAgent = async (prompt) => {
    const res = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', prompt })
    });
    assert.equal(res.status, 201);
    const { task } = await res.json();
    const done = await fetch(`${base}/api/tasks/${task.id}/wait?timeoutSec=5`, { headers: authHeaders });
    return (await done.json()).task;
  };
  const agentDone = await runAgent('do agent');
  assert.equal(agentDone.finalAnswer, 'AGENT_FINAL_OK');
  assert.equal(agentDone.finalAnswerSource, 'test.assistant_message');
  assert.deepEqual(agentDone.finalAnswerMeta, { adapter: 'test', itemId: 'msg-1' });
  assert.equal(agentDone.events.length, 2);
  const failedAgent = await runAgent('fail agent');
  assert.equal(failedAgent.status, 'failed');
  assert.equal(failedAgent.finalAnswer, '');
  assert.equal(failedAgent.finalAnswerSource, 'none');
  assert.equal(failedAgent.finalAnswerMeta.reason, 'task_failed');
  assert.equal(failedAgent.error, 'agent failed');
  const noSource = await runAgent('missing source');
  assert.equal(noSource.status, 'succeeded');
  assert.equal(noSource.finalAnswer, '');
  assert.equal(noSource.finalAnswerSource, 'none');
  assert.equal(noSource.finalAnswerMeta.reason, 'missing_source');
  const partial = await runAgent('timeout partial');
  assert.equal(partial.status, 'timeout');
  assert.equal(partial.finalAnswer, 'PARTIAL_LAST_ANSWER');
  assert.equal(partial.finalAnswerSource, 'test.assistant_message.partial_timeout');
  assert.equal(partial.finalAnswerMeta.partial, true);
  assert.equal(partial.errorCode, 'timeout');
  assert.ok(partial.errorSuggestion);
  const proxy = await runAgent('proxy fail');
  assert.equal(proxy.status, 'failed');
  assert.equal(proxy.errorCode, 'proxy_502');
  assert.match(proxy.errorSuggestion, /ccs-hfut|CC Switch/);
  const bareRes = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', model: 'glm-5.3', prompt: 'bare model' })
  });
  assert.equal(bareRes.status, 400);
  const bare = await bareRes.json();
  assert.equal(bare.error.code, 'model_invalid');
  assert.ok(bare.error.suggestion);
  const forcedRes = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', model: 'ccs-hfut/GLM-5.3', prompt: 'forced effort' })
  });
  assert.equal(forcedRes.status, 201);
  const forced = await forcedRes.json();
  assert.equal(forced.task.reasoningEffort, 'high');
  assert.ok(forced.task.warnings.some((warning) => warning.code === 'pipe_stale'));
  await fetch(`${base}/api/tasks/${forced.task.id}/wait?timeoutSec=5`, { headers: authHeaders });
  const invalidEffort = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', prompt: 'bad effort', reasoningEffort: 'extreme' })
  });
  assert.equal(invalidEffort.status, 400);
  assert.equal((await invalidEffort.json()).error.code, 'invalid_reasoning_effort');
  const idemBody = { target: 'mac', kind: 'command', command: 'echo idem', idempotencyKey: 'idem-key-1' };
  const idem1 = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(idemBody)
  })).json();
  const idem2 = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(idemBody)
  })).json();
  assert.equal(idem2.task.id, idem1.task.id);
  assert.equal(idem1.deduplicated, false);
  assert.equal(idem2.deduplicated, true);
  assert.equal(messages.filter((m) => m.type === 'task.start' && m.task.command === 'echo idem').length, 1);
  const idemConflict = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...idemBody, command: 'echo different' })
  });
  assert.equal(idemConflict.status, 409);
  assert.equal((await idemConflict.json()).error.code, 'idempotency_conflict');
  const offline = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'dn2101', command: 'echo no' })
  });
  assert.equal(offline.status, 409);
  ws.close();
});
test('Server opens route circuit and automatically falls back hfut to OpenCode Go', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-circuit-'));
  const control = createControlServer({
    dataDir: dir,
    config: { ...testConfig(), circuitFailureThreshold: 1, circuitCooldownMs: 5000, recoveryGraceMs: 5000 },
    secrets
  });
  const address = await control.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const starts = [];
  const messages = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    messages.push(msg);
    if (msg.type !== 'task.start') return;
    starts.push({ id: msg.task.id, model: msg.task.model });
    const attempt = { attemptId: msg.task.attemptId, runToken: msg.task.runToken };
    if (msg.task.model.startsWith('ccs-hfut/')) {
      setTimeout(() => ws.send(JSON.stringify({
        type: 'task.result', id: msg.task.id, ...attempt, outboxId: `fail-${starts.length}`,
        status: 'failed', error: 'HTTP 502 Bad Gateway', exitCode: 1
      })), 10);
    } else {
      setTimeout(() => ws.send(JSON.stringify({
        type: 'task.result', id: msg.task.id, ...attempt, outboxId: `ok-${starts.length}`,
        status: 'succeeded', exitCode: 0, finalAnswer: `ROUTE_OK:${msg.task.model}`,
        finalAnswerSource: 'test.assistant_message'
      })), 10);
    }
  });
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: []
  })));
  await waitFor(() => messages.some((msg) => msg.type === 'hello.ack'));

  const create = async () => (await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers,
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', model: 'ccs-hfut/GLM-5.3', prompt: 'router fast path' })
  })).json()).task;
  const waitTask = async (id) => (await (await fetch(`${base}/api/tasks/${id}/wait?timeoutSec=5`, { headers })).json()).task;
  const first = await create();
  const firstDone = await waitTask(first.id);
  assert.equal(firstDone.status, 'succeeded');
  assert.equal(firstDone.model, 'ccs-opencode/glm-5.3');
  assert.equal(firstDone.routeTier, 'opencode');
  assert.equal(firstDone.routeAttempt, 1);
  assert.equal(firstDone.routeFallback.from, 'hfut');
  assert.equal(firstDone.routeFallback.to, 'opencode');
  assert.ok(firstDone.warnings.some((warning) => warning.code === 'route_fallback'));
  assert.equal(firstDone.resultMeta.circuitState, 'closed');
  assert.deepEqual(starts.filter((item) => item.id === first.id).map((item) => item.model), [
    'ccs-hfut/GLM-5.3',
    'ccs-opencode/glm-5.3'
  ]);

  const second = await create();
  assert.equal(second.model, 'ccs-opencode/glm-5.3');
  assert.equal(second.routeFallback.reason, 'circuit_open');
  assert.ok(second.warnings.some((warning) => warning.code === 'route_fallback'));
  const secondDone = await waitTask(second.id);
  assert.equal(secondDone.status, 'succeeded');
  assert.deepEqual(starts.filter((item) => item.id === second.id).map((item) => item.model), ['ccs-opencode/glm-5.3']);
  ws.close();
  await control.close();
});
test('Server applies layered models, lazy capability schemas and safe webhook callbacks', async (t) => {
  const received = [];
  const webhookReceiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ url: req.url, payload });
      res.writeHead(req.url.includes('fail') ? 500 : 204);
      res.end();
    });
  });
  await new Promise((resolve) => webhookReceiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => webhookReceiver.close(resolve)));
  const webhookBase = `http://127.0.0.1:${webhookReceiver.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-p1-server-'));
  const blockedControl = createControlServer({ dataDir: path.join(dir, 'blocked'), config: testConfig(), secrets });
  const blockedAddress = await blockedControl.listen(0, '127.0.0.1');
  const blockedRes = await fetch(`http://127.0.0.1:${blockedAddress.port}/api/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'mac', kind: 'command', command: 'echo no', webhookUrl: `${webhookBase}/blocked` })
  });
  assert.equal(blockedRes.status, 400);
  assert.equal((await blockedRes.json()).error.code, 'invalid_webhook');
  await blockedControl.close();

  const control = createControlServer({
    dataDir: path.join(dir, 'allowed'),
    config: { ...testConfig(), webhookAllowedHosts: ['127.0.0.1'], webhookTimeoutMs: 1000 },
    secrets
  });
  const address = await control.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const messages = [];
  const starts = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    messages.push(msg);
    if (msg.type !== 'task.start') return;
    starts.push(msg.task);
    ws.send(JSON.stringify({
      type: 'task.result', id: msg.task.id, attemptId: msg.task.attemptId, runToken: msg.task.runToken,
      status: 'succeeded', exitCode: 0, finalAnswer: `DONE:${msg.task.model}`,
      finalAnswerSource: 'test.assistant_message'
    }));
  });
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: []
  })));
  await waitFor(() => messages.some((msg) => msg.type === 'hello.ack'));
  const create = async (body) => (await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers, body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', ...body })
  })).json()).task;
  const waitDone = async (id) => (await (await fetch(`${base}/api/tasks/${id}/wait?timeoutSec=5`, { headers })).json()).task;
  const waitDelivery = async (id, expected) => {
    for (let index = 0; index < 100; index += 1) {
      const task = (await (await fetch(`${base}/api/tasks/${id}`, { headers })).json()).task;
      if (task.webhookDelivery?.status === expected) return task;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`webhook delivery did not reach ${expected}`);
  };

  const fast = await create({ prompt: '先做任务分诊和优先级规划', webhookUrl: `${webhookBase}/ok` });
  assert.equal(fast.model, 'ccs-opencode/glm-5.3-fast');
  assert.equal(fast.modelTier, 'fast');
  assert.equal(fast.reasoningEffort, 'low');
  const fastDone = await waitDone(fast.id);
  await waitFor(() => received.some((item) => item.url === '/ok'), 2000);
  assert.equal(received.find((item) => item.url === '/ok').payload.event, 'run.completed');
  assert.equal(received.find((item) => item.url === '/ok').payload.id, fast.id);
  const delivered = await waitDelivery(fast.id, 'delivered');
  assert.equal(delivered.status, 'succeeded');
  assert.equal(delivered.webhookDelivery.status, 'delivered');

  const strong = await create({ prompt: '调试并修复代码测试失败，检查 git 仓库分支' });
  assert.equal(strong.model, 'ccs-hfut/GLM-5.3');
  assert.equal(strong.modelTier, 'strong');
  assert.equal(strong.reasoningEffort, 'high');
  assert.deepEqual(strong.capabilityPacks, ['git_repo']);
  assert.ok(strong.capabilitySchemas.every((schema) => schema.pack === 'git_repo'));
  await waitDone(strong.id);
  const strongWire = starts.find((task) => task.id === strong.id);
  assert.match(strongWire.prompt, /git_inspect/);
  assert.doesNotMatch(strongWire.prompt, /browser_ui\.browser_ui/);

  const failingHook = await create({ prompt: 'simple quick answer', webhookUrl: `${webhookBase}/fail` });
  const failingDone = await waitDone(failingHook.id);
  assert.equal(failingDone.status, 'succeeded');
  const failedDelivery = await waitDelivery(failingHook.id, 'failed');
  assert.equal(failedDelivery.webhookDelivery.errorCode, 'webhook_http_error');
  ws.close();
  await control.close();
});
test('v1 run API supports compact summaries, ETag, long-poll results and cached usage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-v1-'));
  const control = createControlServer({
    dataDir: dir,
    config: { ...testConfig(), recoveryGraceMs: 5000, usageCacheMs: 1000 },
    secrets
  });
  const address = await control.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const consoleHeaders = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  const apiHeaders = { Authorization: `Bearer ${secrets.apiToken}` };
  const runsHeaders = { Authorization: `Bearer ${secrets.runsToken}` };
  const usageHeaders = { Authorization: `Bearer ${secrets.usageToken}` };
  assert.equal((await fetch(`${base}/api/v1/runs`)).status, 401);
  assert.equal((await fetch(`${base}/api/v1/runs`, { headers: runsHeaders })).status, 200);
  assert.equal((await fetch(`${base}/api/v1/usage`, { headers: runsHeaders })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/runs`, { headers: usageHeaders })).status, 403);
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const messages = [];
  let startedTask = null;
  let usageRequests = 0;
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    messages.push(msg);
    if (msg.type === 'task.start') startedTask = msg.task;
    if (msg.type === 'harness.request') {
      if (msg.action === 'usage.read' && msg.payload?.provider === 'opencode-go') {
        usageRequests += 1;
        setTimeout(() => ws.send(JSON.stringify({
          type: 'harness.response',
          requestId: msg.requestId,
          ok: true,
          data: {
            provider: 'opencode-go',
            source: 'ccswitch-local',
            checkedAt: '2026-12-23T12:00:00.000Z',
            stale: false,
            windows: {
              rolling: { status: 'ok', usedPercent: 71, remainingPercent: 29, resetsAt: '2026-12-23T13:00:00.000Z' },
              weekly: { status: 'ok', usedPercent: 91, remainingPercent: 9, resetsAt: '2026-12-28T00:00:00.000Z' },
              monthly: { status: 'ok', usedPercent: 61, remainingPercent: 39, resetsAt: '2027-01-10T00:00:00.000Z' }
            }
          }
        })), 30);
      }
    }
  });
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: []
  })));
  await waitFor(() => messages.some((m) => m.type === 'hello.ack'));
  const created = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: consoleHeaders,
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', prompt: 'v1 tracking test', timeoutSec: 30 })
  })).json();
  await waitFor(() => startedTask?.id === created.task.id);
  ws.send(JSON.stringify({
    type: 'task.accepted', id: startedTask.id, attemptId: startedTask.attemptId, runToken: startedTask.runToken
  }));
  let summaryRes;
  for (let i = 0; i < 50; i++) {
    summaryRes = await fetch(`${base}/api/v1/runs/${startedTask.id}`, { headers: apiHeaders });
    if ((await summaryRes.clone().json()).status === 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(summaryRes.status, 200);
  const summary = await summaryRes.json();
  assert.equal(summary.status, 'running');
  assert.equal(summary.terminal, false);
  assert.equal(summary.output, undefined);
  assert.equal(summary.events, undefined);
  assert.equal(summary.prompt, undefined);
  assert.ok(summary.revision >= 2);
  const etag = summaryRes.headers.get('etag');
  assert.ok(etag);
  const notModified = await fetch(`${base}/api/v1/runs/${startedTask.id}`, {
    headers: { ...apiHeaders, 'If-None-Match': etag }
  });
  assert.equal(notModified.status, 304);
  const activeList = await (await fetch(`${base}/api/v1/runs?active=1`, { headers: apiHeaders })).json();
  assert.ok(activeList.items.some((item) => item.id === startedTask.id));

  const waitPromise = fetch(`${base}/api/v1/runs/${startedTask.id}/wait?afterRevision=${summary.revision}&timeoutSec=5`, {
    headers: apiHeaders
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  ws.send(JSON.stringify({
    type: 'task.result',
    id: startedTask.id,
    attemptId: startedTask.attemptId,
    runToken: startedTask.runToken,
    outboxId: 'v1-result-outbox',
    status: 'succeeded',
    exitCode: 0,
    finalAnswer: 'V1_FINAL_ANSWER',
    finalAnswerSource: 'test.assistant_message',
    events: [{ kind: 'assistant', text: 'V1_FINAL_ANSWER' }]
  }));
  const waitedResponse = await waitPromise;
  assert.equal(waitedResponse.status, 200);
  const waited = await waitedResponse.json();
  assert.equal(waited.status, 'succeeded');
  assert.equal(waited.terminal, true);
  assert.equal(waited.timedOut, false);
  assert.ok(waited.revision > summary.revision);
  const resultSummary = await (await fetch(`${base}/api/v1/runs/${startedTask.id}/result`, { headers: apiHeaders })).json();
  assert.equal(resultSummary.finalAnswer, 'V1_FINAL_ANSWER');
  assert.equal(resultSummary.finalAnswerSource, 'test.assistant_message');
  assert.equal(resultSummary.events, undefined);
  assert.equal(resultSummary.eventsCount, 1);
  const activeAfter = await (await fetch(`${base}/api/v1/runs?active=1`, { headers: apiHeaders })).json();
  assert.equal(activeAfter.items.some((item) => item.id === startedTask.id), false);

  const [usageA, usageB] = await Promise.all([
    fetch(`${base}/api/v1/usage/opencode-go`, { headers: usageHeaders }).then((response) => response.json()),
    fetch(`${base}/api/v1/usage`, { headers: apiHeaders }).then((response) => response.json())
  ]);
  assert.equal(usageRequests, 1);
  assert.equal(usageA.provider, 'opencode-go');
  assert.equal(usageA.windows.rolling.usedPercent, 71);
  assert.equal(usageA.windows.rolling.remainingPercent, 29);
  assert.equal(usageB.windows.weekly.usedPercent, 91);
  assert.equal(JSON.stringify(usageA).includes(secrets.apiToken), false);
  assert.equal(JSON.stringify(usageA).includes(secrets.usageToken), false);
  const lowQuotaRes = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: consoleHeaders,
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', model: 'ccs-opencode/deepseek-v4.1-flash', prompt: 'quota preflight' })
  });
  assert.equal(lowQuotaRes.status, 201);
  const lowQuota = await lowQuotaRes.json();
  assert.ok(lowQuota.task.warnings.some((warning) => warning.code === 'opencode_quota_low'));
  ws.close();
  await control.close();
});
test('Server restart keeps active tasks recovering and reconciles matching attempts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-recover-restart-'));
  const config = { ...testConfig(), recoveryGraceMs: 5000 };
  const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  let control = createControlServer({ dataDir: dir, config, secrets });
  let address = await control.listen(0, '127.0.0.1');
  let base = `http://127.0.0.1:${address.port}`;
  const ws1 = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const firstMessages = [];
  let startedTask = null;
  ws1.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    firstMessages.push(msg);
    if (msg.type === 'task.start') startedTask = msg.task;
  });
  ws1.on('open', () => ws1.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: []
  })));
  await waitFor(() => firstMessages.some((m) => m.type === 'hello.ack'));
  const created = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers,
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'codex', prompt: 'survive restart' })
  })).json();
  await waitFor(() => startedTask?.id === created.task.id);
  assert.match(startedTask.attemptId, /^[a-f0-9]{16}$/);
  assert.match(startedTask.runToken, /^[a-f0-9]{32}$/);
  ws1.send(JSON.stringify({
    type: 'task.result', id: created.task.id, attemptId: '0000000000000000', runToken: '0'.repeat(32),
    outboxId: 'stale-outbox', status: 'succeeded', finalAnswer: 'STALE_RESULT', finalAnswerSource: 'test.assistant'
  }));
  await waitFor(() => firstMessages.some((m) => m.type === 'task.result.ack' && m.stale === true));
  assert.equal((await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task.status, 'queued');
  ws1.send(JSON.stringify({
    type: 'task.accepted', id: created.task.id, attemptId: startedTask.attemptId, runToken: startedTask.runToken
  }));
  let running;
  for (let i = 0; i < 50; i++) {
    running = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
    if (running.status === 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(running.status, 'running');
  await control.close();
  control = createControlServer({ dataDir: dir, config, secrets });
  address = await control.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${address.port}`;
  const recovered = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
  assert.equal(recovered.status, 'recovering');
  assert.equal(recovered.recoveryFrom, 'running');
  assert.equal(recovered.attemptId, startedTask.attemptId);
  const ws2 = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const secondMessages = [];
  ws2.on('message', (raw) => secondMessages.push(JSON.parse(String(raw))));
  ws2.on('open', () => ws2.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: [],
    activeRuns: [{ taskId: created.task.id, attemptId: startedTask.attemptId, runToken: startedTask.runToken, status: 'running' }]
  })));
  await waitFor(() => secondMessages.some((m) => m.type === 'hello.ack'));
  let reconciled;
  for (let i = 0; i < 50; i++) {
    reconciled = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
    if (reconciled.status === 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(reconciled.status, 'running');
  assert.equal(reconciled.recoveryFrom, null);
  ws2.send(JSON.stringify({
    type: 'task.result', id: created.task.id, attemptId: startedTask.attemptId, runToken: startedTask.runToken,
    outboxId: 'final-outbox', status: 'succeeded', finalAnswer: 'RESTART_RECOVERED_OK', finalAnswerSource: 'test.assistant'
  }));
  await waitFor(() => secondMessages.some((m) => m.type === 'task.result.ack' && m.ok === true));
  const completed = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.finalAnswer, 'RESTART_RECOVERED_OK');
  ws2.close();
  await control.close();
});
test('Bridge disconnect uses recovering, waiting_human and unknown without losing late results', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-recover-unknown-'));
  const config = { ...testConfig(), recoveryGraceMs: 120 };
  const control = createControlServer({ dataDir: dir, config, secrets });
  const address = await control.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  let ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const firstMessages = [];
  let startedTask = null;
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    firstMessages.push(msg);
    if (msg.type === 'task.start') startedTask = msg.task;
  });
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: []
  })));
  await waitFor(() => firstMessages.some((m) => m.type === 'hello.ack'));
  const created = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers,
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'dsh', prompt: 'need human approval' })
  })).json();
  await waitFor(() => startedTask?.id === created.task.id);
  const attempt = { attemptId: startedTask.attemptId, runToken: startedTask.runToken };
  ws.send(JSON.stringify({ type: 'task.accepted', id: created.task.id, ...attempt }));
  ws.send(JSON.stringify({ type: 'task.state', id: created.task.id, ...attempt, status: 'waiting_human', reason: 'approval' }));
  let task;
  for (let i = 0; i < 50; i++) {
    task = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
    if (task.status === 'waiting_human') break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(task.status, 'waiting_human');
  assert.equal(task.waitingReason, 'approval');
  ws.close();
  for (let i = 0; i < 50; i++) {
    task = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
    if (task.status === 'recovering') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(task.status, 'recovering');
  assert.equal(task.recoveryFrom, 'waiting_human');
  for (let i = 0; i < 80; i++) {
    task = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
    if (task.status === 'unknown') break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(task.status, 'unknown');
  assert.equal(task.finishedAt, null);
  assert.equal(task.unknownReason, 'bridge_disconnected');
  ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/bridge`);
  const secondMessages = [];
  ws.on('message', (raw) => secondMessages.push(JSON.parse(String(raw))));
  ws.on('open', () => ws.send(JSON.stringify({
    type: 'hello', token: secrets.bridgeToken, deviceId: 'mac', name: 'Mac', aliases: ['mac'], platform: 'darwin', profiles: []
  })));
  await waitFor(() => secondMessages.some((m) => m.type === 'hello.ack'));
  ws.send(JSON.stringify({
    type: 'task.result', id: created.task.id, ...attempt, outboxId: 'late-result',
    status: 'succeeded', finalAnswer: 'LATE_RESULT_ACCEPTED', finalAnswerSource: 'test.assistant'
  }));
  await waitFor(() => secondMessages.some((m) => m.type === 'task.result.ack' && m.ok === true));
  task = (await (await fetch(`${base}/api/tasks/${created.task.id}`, { headers })).json()).task;
  assert.equal(task.status, 'succeeded');
  assert.equal(task.finalAnswer, 'LATE_RESULT_ACCEPTED');
  ws.close();
  await control.close();
});
test('BridgeAgent runs shell commands, custom agent profile, and enforces cwd roots', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-bridge-'));
  const control = createControlServer({ dataDir: path.join(dir, 'data'), config: testConfig(), secrets });
  const address = await control.listen(0, '127.0.0.1');
  const bridge = new BridgeAgent({
    serverUrl: `ws://127.0.0.1:${address.port}/ws/bridge`,
    token: secrets.bridgeToken,
    deviceId: 'mac',
    name: 'Mac',
    aliases: ['mac'],
    defaultCwd: dir,
    allowedCwdRoots: [dir],
    defaultAgent: 'fakeagent',
    maxConcurrent: 2,
    profiles: {
      fakeagent: {
        type: 'process',
        label: 'Fake',
        command: process.execPath,
        args: ['-e', 'process.stdin.on("data",d=>process.stdout.write("AGENT_REPLY:"+d.toString()))'],
        promptMode: 'stdin'
      },
      dsh: null,
      agy: null
    }
  }, { baseDir: dir });
  bridge.start();
  t.after(async () => { bridge.stop(); await control.close(); });
  await waitFor(() => bridge.ws?.readyState === 1 && [...control.server.listeners('connection')].length >= 0);
  await new Promise((r) => setTimeout(r, 150));
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  const run = async (body) => {
    const res = await fetch(`${base}/api/tasks`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    assert.equal(res.status, 201);
    const { task } = await res.json();
    const doneRes = await fetch(`${base}/api/tasks/${task.id}/wait?timeoutSec=15`, { headers: auth });
    return (await doneRes.json()).task;
  };
  const cmd = await run({ target: 'mac', command: process.platform === 'win32' ? 'Write-Output CMD_OK' : 'printf CMD_OK' });
  assert.equal(cmd.status, 'succeeded', cmd.error);
  assert.match(cmd.output, /CMD_OK/);
  assert.equal(cmd.finalAnswer, '');
  assert.equal(cmd.finalAnswerSource, 'none');
  assert.equal(cmd.finalAnswerMeta.reason, 'command_output_only');
  const agentTask = await run({ target: 'mac', kind: 'agent', prompt: 'hello agent' });
  assert.equal(agentTask.status, 'succeeded', agentTask.error);
  assert.match(agentTask.output, /AGENT_REPLY:hello agent/);
  assert.equal(agentTask.finalAnswer, '');
  assert.equal(agentTask.finalAnswerSource, 'none');
  assert.equal(agentTask.finalAnswerMeta.reason, 'extraction_unavailable');
  const badCwd = await run({ target: 'mac', command: 'echo bad', cwd: os.tmpdir() === dir ? os.homedir() : os.tmpdir() });
  assert.equal(badCwd.status, 'failed');
  assert.match(badCwd.error || '', /outside allowed roots|Working directory/);
  const slowCreate = await fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      target: 'mac',
      command: process.platform === 'win32'
        ? 'Start-Sleep -Seconds 30'
        : 'sleep 30',
      timeoutSec: 60
    })
  });
  const slow = (await slowCreate.json()).task;
  await waitFor(() => bridge.active.has(slow.id));
  await fetch(`${base}/api/tasks/${slow.id}/cancel`, { method: 'POST', headers: auth });
  const cancelledRes = await fetch(`${base}/api/tasks/${slow.id}/wait?timeoutSec=10`, { headers: auth });
  const cancelled = (await cancelledRes.json()).task;
  assert.equal(cancelled.status, 'cancelled', cancelled.error);
  bridge.scheduleReconnect(1000);
  assert.equal(bridge.reconnectTimer.hasRef(), true, 'reconnect timer must keep bridge process alive');
  clearTimeout(bridge.reconnectTimer);
  bridge.reconnectTimer = null;
});
test('DSH client uses RPC envelope, authenticates with cookie, and extracts assistant output', async () => {
  const originalFetch = globalThis.fetch;
  const seenMethods = [];
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'HEAD') return new Response('', { status: 200 });
    const body = JSON.parse(init.body);
    seenMethods.push({ method: body.method, args: body.payload.args, cookie: init.headers.cookie });
    let value;
    if (body.method === 'session/create') value = { sessionId: 'session-1' };
    else if (body.method === 'session/state') value = { cursor: 0, active: false, running: false, queue: [], pendingInput: [] };
    else if (body.method === 'session/prompt') value = { accepted: true };
    else if (body.method === 'session/wait') {
      value = {
        reason: 'idle',
        state: { cursor: 3, active: true, running: false, queue: [], pendingInput: [] },
        output: {
          records: [
            { type: 'event', event: { seq: 3, type: 'assistant/message', data: { message: { content: [
              { type: 'reasoning', text: 'internal thoughts' },
              { type: 'tool_call', text: 'tool payload should not enter body' },
              { type: 'text', text: 'second' }
            ] } } } },
            { type: 'event', event: { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }] } } } }
          ],
          truncated: false
        }
      };
    } else value = { accepted: true };
    return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const client = new DshClient({ baseUrl: 'http://127.0.0.1:3080', cookie: 'dsh_auth=ok' });
    let streamed = '';
    const result = await client.runPrompt({ prompt: 'say DSH_OK', onOutput: (s) => { streamed += s; } });
    assert.equal(result.status, 'succeeded');
    assert.match(result.summary, /first[\s\S]*second/);
    assert.equal(result.finalAnswer, 'second');
    assert.equal(result.finalAnswerSource, 'dsh.assistant_message');
    assert.equal(result.finalAnswerMeta.adapter, 'dsh');
    assert.doesNotMatch(result.summary, /internal thoughts/);
    assert.doesNotMatch(result.summary, /tool payload should not enter body/);
    assert.ok(result.events.some((event) => event.kind === 'reasoning'));
    assert.ok(result.events.some((event) => event.kind === 'tool'));
    assert.match(streamed, /first[\s\S]*second/);
    assert.doesNotMatch(streamed, /internal thoughts|tool payload should not enter body/);
    assert.deepEqual(seenMethods.slice(0, 3).map((m) => m.method), ['session/create', 'session/state', 'session/prompt']);
    assert.equal(seenMethods[2].args.request.content[0].text, 'say DSH_OK');
    assert.match(seenMethods[0].cookie, /dsh_auth=ok/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const nested = extractAssistantText([{ event: { seq: 7, type: 'assistant/message', data: { message: { content: [
    { type: 'unknown', text: 'unknown content should not enter body' },
    { type: 'text', text: 'nested' }
  ] } } } }]);
  assert.equal(nested.text, 'nested');
  assert.deepEqual(nested.pieces, ['nested']);
  assert.doesNotMatch(nested.text, /unknown content should not enter body/);
  assert.equal(nested.lastText, 'nested');
  assert.equal(nested.maxSeq, 7);
  assert.ok(defaultProfiles().codex.args.includes('--approve-for-me'));
  assert.ok(!defaultProfiles().codex.args.includes('--sandbox'));
});
test('DSH pairing persists authenticated session cookie from completed status response', async () => {
  const originalFetch = globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-dsh-pair-'));
  const sessionFile = path.join(dir, 'dsh-session.json');
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/pairing/request')) {
      return new Response(JSON.stringify({ code: 'ABCD2345', authority: 'localhost', sourceIp: null, expiresInMs: 60_000, pollIntervalMs: 10 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).endsWith('/pairing/status')) {
      return new Response(JSON.stringify({ status: 'completed' }), { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'dsh_session=paired-cookie; Path=/; HttpOnly' } });
    }
    if (init.headers?.cookie?.includes('dsh_session=paired-cookie')) return new Response('<html>app</html>', { status: 200 });
    return new Response('unauthorized', { status: 401 });
  };
  try {
    let seenCode = '';
    const result = await pairDsh({ baseUrl: 'http://127.0.0.1:3080', sessionFile, onCode: (code) => { seenCode = code; } });
    assert.equal(result.ok, true);
    assert.equal(seenCode, 'ABCD2345');
    const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    assert.match(saved.cookie, /dsh_session=paired-cookie/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test('presets persist server-side and never store files, prompts, commands or secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-presets-'));
  let control = createControlServer({ dataDir: dir, config: testConfig(), secrets });
  let address = await control.listen(0, '127.0.0.1');
  const h = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  try {
    let base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/api/presets`)).status, 401);
    const createdRes = await fetch(`${base}/api/presets`, {
      method: 'POST', headers: h,
      body: JSON.stringify({
        name: '云运动组合', target: 'android', kind: 'agent', agent: 'dsh',
        sessionId: 'session-1', sessionTitle: '云运动', model: 'deepseek',
        modelProvider: 'ds', mode: 'steer', cwd: '/root', timeoutSec: 600,
        prompt: 'DO_NOT_STORE_PROMPT', command: 'DO_NOT_STORE_COMMAND',
        files: [{ fileId: 'file-secret', name: 'secret.txt' }], token: 'DO_NOT_STORE_TOKEN'
      })
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    assert.equal(created.preset.target, 'dn2101');
    assert.equal(created.preset.files, undefined);
    assert.equal(created.preset.prompt, undefined);
    assert.equal(created.preset.command, undefined);
    assert.equal(created.preset.token, undefined);
    const rawFile = fs.readFileSync(path.join(dir, 'presets.json'), 'utf8');
    assert.doesNotMatch(rawFile, /DO_NOT_STORE|file-secret|secret\.txt/);
    const updatedRes = await fetch(`${base}/api/presets`, {
      method: 'POST', headers: h,
      body: JSON.stringify({ name: '云运动组合', target: 'mac', agent: 'codex', model: 'deepseek-v4', mode: 'queue' })
    });
    assert.equal(updatedRes.status, 200);
    assert.equal((await updatedRes.json()).updated, true);
    const list = await (await fetch(`${base}/api/presets`, { headers: h })).json();
    assert.equal(list.presets.length, 1);
    assert.equal(list.presets[0].name, '云运动组合');
    assert.equal(list.presets[0].target, 'mac');
    await control.close();
    control = createControlServer({ dataDir: dir, config: testConfig(), secrets });
    address = await control.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${address.port}`;
    const persisted = await (await fetch(`${base}/api/presets`, { headers: h })).json();
    assert.equal(persisted.presets.length, 1);
    assert.equal(persisted.presets[0].model, 'deepseek-v4');
    const id = persisted.presets[0].id;
    assert.equal((await fetch(`${base}/api/presets/${id}`, { method: 'DELETE', headers: h })).status, 200);
    assert.equal((await (await fetch(`${base}/api/presets`, { headers: h })).json()).presets.length, 0);
  } finally {
    await control.close();
  }
});
