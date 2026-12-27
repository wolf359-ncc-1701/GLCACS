import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CodexStore } from '../bridge/codex-store.mjs';
import { DshHarness } from '../bridge/dsh-harness.mjs';
import { BridgeAgent } from '../bridge/bridge.mjs';
import { createControlServer } from '../src/server.js';
import { CodexAppPipe } from '../bridge/codex-app-pipe.mjs';
import { readCcSwitchOpenCodeUsage } from '../bridge/opencode-usage.mjs';
import net from 'node:net';
import crypto from 'node:crypto';
const secrets = { bridgeToken: 'B'.repeat(43), consoleToken: 'C'.repeat(43), apiToken: 'A'.repeat(43) };
const mockScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mock-codex-cli.mjs');
async function waitFor(fn, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('waitFor timeout');
}
function makeCodexFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-fixture-'));
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const rollDir = path.join(home, 'sessions', '2026', '12');
  fs.mkdirSync(rollDir, { recursive: true });
  const roll1 = path.join(rollDir, 'rollout-sess-yun.jsonl');
  const lines = [
    { type: 'session_meta', payload: { id: 'sess-yun', cwd } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>secret ctx</environment_context>\n帮我检查今天云运动' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: '{"cmd":"python daily.py"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'TOOL_RUN_OK' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '今天还没有跑云运动' }] } },
    { type: 'turn_context', payload: { model: 'deepseek-test', model_provider: 'custom' } }
  ];
  fs.writeFileSync(roll1, lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT, model TEXT, model_provider TEXT, rollout_path TEXT, updated_at_ms INTEGER, archived INTEGER DEFAULT 0);`);
  db.prepare('INSERT INTO threads (id,title,name,cwd,model,model_provider,rollout_path,updated_at_ms,archived) VALUES (?,?,?,?,?,?,?,?,0)').run('sess-yun', '很长的初始提示 云运动', '云运动', cwd, 'deepseek-test', 'custom', roll1, 2000);
  db.prepare('INSERT INTO threads (id,title,name,cwd,model,model_provider,rollout_path,updated_at_ms,archived) VALUES (?,?,?,?,?,?,?,?,0)').run('sess-other', '别的项目', 'GLCACS AGENT', cwd, 'deepseek-test', 'custom', '', 1000);
  db.close();
  fs.writeFileSync(path.join(home, 'config.toml'), 'model = "deepseek-test"\nmodel_provider = "custom"\nmodel_catalog_json = \'catalog.json\'\n[model_providers.custom]\nname = "custom"\n');
  fs.writeFileSync(path.join(home, 'catalog.json'), JSON.stringify({ models: [
    {
      slug: 'deepseek-test',
      display_name: 'DeepSeek Test',
      default_reasoning_level: 'high',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }]
    },
    { slug: 'deepseek-pro', display_name: 'DeepSeek Pro' },
    { slug: 'kimi-test', display_name: 'Kimi' }
  ] }));
  return { home, cwd, logFile: path.join(home, 'mock-calls.jsonl') };
}
test('CodexStore reads display titles, history tools and resolves DeepSeek models', async () => {
  const fx = makeCodexFixture();
  const store = new CodexStore({ codexHome: fx.home });
  const list = await store.listSessions({ query: '云运动' });
  assert.equal(list.items[0].sessionId, 'sess-yun');
  assert.equal(list.items[0].title, '云运动');
  const history = await store.readHistory({ sessionTitle: '云运动' });
  assert.match(history.transcript, /帮我检查今天云运动/);
  assert.doesNotMatch(history.transcript, /secret ctx/);
  assert.match(history.transcript, /tool_call:exec_command/);
  assert.match(history.transcript, /TOOL_RUN_OK/);
  assert.equal(history.session.model, 'deepseek-test');
  const models = await store.listModels();
  assert.ok(models.models.some((m) => m.id === 'deepseek-pro'));
  const deepseek = models.models.find((m) => m.id === 'deepseek-test');
  assert.equal(deepseek.reasoningEffort, 'high');
  assert.deepEqual(deepseek.reasoningEfforts, ['low', 'high', 'max']);
  assert.equal(deepseek.reasoningRequired, true);
  const resolved = await store.resolveModel('deepseek-pro');
  assert.equal(resolved.id, 'deepseek-pro');
});
test('DshHarness supports native steer, non-blocking prompt, file upload receipts, model and questions', async () => {
  const calls = [];
  const client = {
    rpc: async (method, args) => {
      calls.push({ method, args });
      if (method === 'session/list') return { items: [{ sessionId: 's1', updatedAt: 1000, running: false, blank: false }] };
      if (method === 'session/search') return { items: [{ sessionId: 's1', snippet: '命中片段' }] };
      if (method === 'fileUploads/upload') return { receiptId: 'rcpt-1' };
      if (method === 'session/prompt') return { accepted: true };
      if (method === 'session/wait') return {
        reason: 'idle',
        state: { cursor: 5, running: false, queue: [], pendingInput: [] },
        output: { records: [{ type: 'event', event: { seq: 5, type: 'assistant/message', data: { message: { content: [
          { type: 'reasoning', text: 'hidden reasoning' },
          { type: 'tool_call', text: 'hidden tool text' },
          { type: 'text', text: 'DSH_WAIT_FINAL' }
        ] } } } }] }
      };
      if (method === 'models/catalog') return { default: { provider: 'deepseek', model: 'ds-chat' }, groups: [{ id: 'deepseek', name: 'DS', models: [{ id: 'ds-chat', name: 'Chat' }, { id: 'ds-pro', name: 'Pro' }] }] };
      if (method === 'session/selectModel') return { selected: { provider: args.request.provider, model: args.request.model } };
      if (method === 'userQuestions/answer') return true;
      if (method === 'session/updateQueue') return { accepted: true };
      return {};
    },
    ensureAuth: async () => true
  };
  const harness = new DshHarness({ client, ensureAuth: async () => true, readFile: async (f) => Buffer.from(f.name.endsWith('.png') ? 'PNG' : 'TEXT_CONTENT') });
  const list = await harness.handle('sessions.list', { query: '云' });
  assert.ok(calls.some((c) => c.method === 'session/list' && c.args._request && !c.args.request));
  assert.equal(list.items[0].sessionId, 's1');
  const sent = await harness.handle('messages.send', {
    sessionId: 's1', text: '插队指令', mode: 'steer', model: 'ds-pro',
    files: [{ fileId: 'a'.repeat(16), name: 'a.txt', mimeType: 'text/plain' }, { fileId: 'b'.repeat(16), name: 'p.png', mimeType: 'image/png' }]
  });
  assert.equal(sent.accepted, true);
  assert.equal(sent.mode, 'steer');
  const promptCall = calls.find((c) => c.method === 'session/prompt');
  assert.equal(promptCall.args.request.mode, 'steer');
  assert.ok(promptCall.args.request.content.some((p) => p.type === 'file' && p.receiptId === 'rcpt-1'));
  assert.ok(promptCall.args.request.content.some((p) => p.type === 'image' && p.data));
  assert.ok(!calls.some((c) => c.method === 'session/wait'), 'non-blocking send should not call wait');
  assert.equal(sent.finalAnswer, '');
  assert.equal(sent.finalAnswerSource, 'none');
  assert.equal(sent.finalAnswerMeta.reason, 'not_waited');
  const waitedSend = await harness.handle('messages.send', { sessionId: 's1', text: '等待结果', mode: 'queue', waitSec: 1 });
  assert.equal(waitedSend.finalAnswer, 'DSH_WAIT_FINAL');
  assert.doesNotMatch(waitedSend.finalAnswer, /hidden reasoning|hidden tool text/);
  assert.equal(waitedSend.finalAnswerSource, 'dsh.assistant_message');
  assert.equal(waitedSend.finalAnswerMeta.adapter, 'dsh');
  assert.ok(waitedSend.events.some((event) => event.kind === 'reasoning'));
  assert.ok(waitedSend.events.some((event) => event.kind === 'tool'));
  assert.ok(calls.some((c) => c.method === 'session/selectModel' && c.args.request.model === 'ds-pro'));
  await harness.handle('queue.update', { sessionId: 's1', itemId: 'item-1', action: { kind: 'edit', content: '新文本' } });
  assert.equal(calls.find((c) => c.method === 'session/updateQueue').args.request.action.content[0].text, '新文本');
  await harness.handle('questions.answer', { sessionId: 's1', callId: 'call-1', answers: [{ id: 'q1', selected: ['允许'] }] });
  assert.equal(calls.find((c) => c.method === 'userQuestions/answer').args.agentId, 's1');
  await assert.rejects(() => harness.handle('dsh.rpc', { method: 'credentials/set', args: {} }), /allowed list/);
});
test('DshHarness follows session/list cursors and returns authoritative total, offset and hasMore', async () => {
  const calls = [];
  const client = {
    rpc: async (method, args) => {
      calls.push({ method, args });
      if (method !== 'session/list') return {};
      const cursor = args._request.cursor || '';
      if (cursor === '') return { items: [{ sessionId: 's1', updatedAt: 3000 }, { sessionId: 's2', updatedAt: 2000 }], nextCursor: 'c2' };
      if (cursor === 'c2') return { items: [{ sessionId: 's3', updatedAt: 1000 }], nextCursor: null };
      return { items: [] };
    },
    ensureAuth: async () => true
  };
  const harness = new DshHarness({ client, ensureAuth: async () => true });
  const first = await harness.handle('sessions.list', { limit: 2, offset: 0 });
  assert.equal(first.total, 3);
  assert.equal(first.items.length, 2);
  assert.deepEqual(first.items.map((i) => i.sessionId), ['s1', 's2']);
  assert.equal(first.hasMore, true);
  assert.equal(first.offset, 0);
  assert.equal(first.pagesFetched, 2);
  assert.deepEqual(calls.filter((c) => c.method === 'session/list').map((c) => c.args._request.cursor || ''), ['', 'c2']);
  const second = await harness.handle('sessions.list', { limit: 2, offset: 2 });
  assert.equal(second.total, 3);
  assert.deepEqual(second.items.map((i) => i.sessionId), ['s3']);
  assert.equal(second.hasMore, false);
  assert.equal(second.offset, 2);
});
test('Full bridge integration: history, file transfer, model resolution, resume, queue remove and steer', async (t) => {
  const fx = makeCodexFixture();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-harness-server-'));
  const control = createControlServer({
    dataDir,
    config: { host: '127.0.0.1', port: 0, publicBaseUrl: '', maxOutputChars: 100000, expectedDevices: [{ id: 'mac', label: 'Mac', aliases: ['mac'] }] },
    secrets
  });
  const address = await control.listen(0, '127.0.0.1');
  const bridge = new BridgeAgent({
    serverUrl: `ws://127.0.0.1:${address.port}/ws/bridge`,
    token: secrets.bridgeToken,
    deviceId: 'mac', name: 'Mac', defaultCwd: fx.cwd, maxConcurrent: 4, defaultAgent: 'codex', codexHome: fx.home,
    profiles: {
      codex: {
        type: 'process', adapter: 'codex', label: 'Codex', command: process.execPath,
        useAppPipe: false,
        commandPrefixArgs: [mockScript], promptMode: 'stdin', codexHome: fx.home,
        env: { MOCK_CODEX_HOME: fx.home, MOCK_CODEX_LOG: fx.logFile }
      },
      agy: null, dsh: null
    }
  }, { baseDir: path.join(dataDir, 'bridge-work') });
  bridge.start();
  t.after(async () => { bridge.stop(); await control.close(); });
  const base = `http://127.0.0.1:${address.port}`;
  const h = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  await waitFor(() => [...control.server.listeners('connection')].length >= 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await fetch(`${base}/api/harness/sessions?target=mac`)).status, 401);
  const listRes = await (await fetch(`${base}/api/harness/sessions?target=mac&agent=codex&query=云运动`, { headers: h })).json();
  assert.equal(listRes.items[0].title, '云运动');
  const hist = await (await fetch(`${base}/api/harness/history?target=mac&sessionId=sess-yun`, { headers: h })).json();
  assert.match(hist.transcript, /TOOL_RUN_OK/);
  const upRes = await fetch(`${base}/api/files`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'code.txt', mimeType: 'text/plain', dataBase64: Buffer.from('MAGIC_FILE_7788').toString('base64') }) });
  assert.equal(upRes.status, 201);
  const uploaded = (await upRes.json()).files[0];
  assert.equal((await fetch(`${base}/api/bridge-files/${uploaded.fileId}`)).status, 401);
  const sendMessage = async (body) => {
    const r = await fetch(`${base}/api/harness/messages`, { method: 'POST', headers: h, body: JSON.stringify({ target: 'mac', agent: 'codex', ...body }) });
    assert.ok(r.ok, JSON.stringify(await r.clone().json()));
    return (await r.json());
  };
  const first = await sendMessage({ text: '第一轮', model: 'deepseek-pro', files: [uploaded.fileId] });
  const firstDone = (await (await fetch(`${base}/api/tasks/${first.taskId}/wait?timeoutSec=30`, { headers: h })).json()).task;
  assert.equal(firstDone.status, 'succeeded', `${firstDone.error || ''} ${firstDone.output}`);
  assert.match(firstDone.output, /ATTACHMENT=MAGIC_FILE_7788/);
  assert.equal(firstDone.sessionId, 'thread-mock-new');
  assert.ok(firstDone.events.length >= 1);
  assert.match(firstDone.finalAnswer, /MOCK_REPLY/);
  assert.match(firstDone.finalAnswer, /ATTACHMENT=MAGIC_FILE_7788/);
  assert.equal(firstDone.finalAnswerSource, 'codex-cli.assistant_message');
  assert.equal(firstDone.finalAnswerMeta.adapter, 'codex-cli');
  assert.ok(firstDone.finalAnswerMeta.candidateCount >= 1);
  assert.equal(firstDone.resultMeta.performance.adapter, 'codex-cli');
  assert.ok(Number.isFinite(firstDone.resultMeta.performance.stages.processLaunch));
  assert.ok(Number.isFinite(firstDone.resultMeta.performance.stages.authConfigLoaded));
  assert.ok(Number.isFinite(firstDone.resultMeta.performance.stages.firstEvent));
  assert.ok(Number.isFinite(firstDone.resultMeta.performance.stages.completed));
  assert.ok(firstDone.events.some((e) => e.kind === 'assistant'));
  assert.ok(firstDone.events.some((e) => e.kind === 'timing'));
  await waitFor(() => bridge.outbox.size === 0, 2000);
  const second = await sendMessage({ sessionId: firstDone.sessionId, text: '第二轮 resume' });
  const secondDone = (await (await fetch(`${base}/api/tasks/${second.taskId}/wait?timeoutSec=30`, { headers: h })).json()).task;
  assert.equal(secondDone.status, 'succeeded', secondDone.error);
  assert.equal(secondDone.finalAnswerSource, 'codex-cli.assistant_message');
  assert.match(secondDone.finalAnswer, /MOCK_REPLY/);
  const readLog = () => fs.existsSync(fx.logFile) ? fs.readFileSync(fx.logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  assert.ok(readLog().filter((x) => x.event === 'start').some((x) => x.args.includes('resume')));
  const slow = await sendMessage({ sessionId: 'thread-mock-new', text: 'SLOW_A' });
  await waitFor(() => readLog().some((x) => x.event === 'start' && x.prompt.includes('SLOW_A')));
  const queued = await sendMessage({ sessionId: 'thread-mock-new', text: 'QUEUED_B', mode: 'queue' });
  await new Promise((r) => setTimeout(r, 300));
  const qState = (await (await fetch(`${base}/api/tasks/${queued.taskId}`, { headers: h })).json()).task;
  assert.equal(qState.status, 'queued');
  await fetch(`${base}/api/harness/queue`, { method: 'POST', headers: h, body: JSON.stringify({ target: 'mac', sessionId: 'thread-mock-new', itemId: queued.taskId, action: { kind: 'remove' } }) });
  const qDone = (await (await fetch(`${base}/api/tasks/${queued.taskId}/wait?timeoutSec=5`, { headers: h })).json()).task;
  assert.equal(qDone.status, 'cancelled');
  await fetch(`${base}/api/tasks/${slow.taskId}/cancel`, { method: 'POST', headers: h });
  await (await fetch(`${base}/api/tasks/${slow.taskId}/wait?timeoutSec=10`, { headers: h })).json();
  const slow2 = await sendMessage({ sessionId: 'thread-mock-new', text: 'SLOW_C' });
  await waitFor(() => readLog().some((x) => x.event === 'start' && x.prompt.includes('SLOW_C')));
  const steer = await sendMessage({ sessionId: 'thread-mock-new', text: 'STEER_D', mode: 'steer' });
  const slowDone = (await (await fetch(`${base}/api/tasks/${slow2.taskId}/wait?timeoutSec=10`, { headers: h })).json()).task;
  assert.equal(slowDone.status, 'cancelled');
  const steerDone = (await (await fetch(`${base}/api/tasks/${steer.taskId}/wait?timeoutSec=10`, { headers: h })).json()).task;
  assert.equal(steerDone.status, 'succeeded', steerDone.error);
  assert.match(steerDone.output, /STEER_D/);
  const starts = readLog().filter((x) => x.event === 'start').map((x) => x.prompt.trim().slice(0, 8));
  assert.ok(starts.indexOf('SLOW_C') < starts.findIndex((p) => p.startsWith('STEER_D')));
});
test('DSH steer cancels a turn stuck in approval so steer never stalls behind modal approval', async () => {
  let running = true;
  const calls = [];
  const client = {
    rpc: async (method, args) => {
      calls.push(method);
      if (method === 'session/state') return { running, pendingInput: running ? ['approval'] : [] };
      if (method === 'session/cancel') { running = false; return { accepted: true }; }
      if (method === 'session/prompt') return { accepted: true };
      return {};
    }
  };
  const harness = new DshHarness({ client, ensureAuth: async () => true });
  const res = await harness.handle('messages.send', { sessionId: 's1', text: '新指令', mode: 'steer' });
  assert.equal(res.accepted, true);
  assert.equal(res.mode, 'queue');
  assert.equal(res.requestedMode, 'steer');
  assert.ok(calls.includes('session/cancel'));
});
test('CodexAppPipe speaks UInt32LE JSON-RPC frames and wraps App tools/call schema', async () => {
  const pipePath = process.platform === 'win32' ? `\\\\.\\pipe\\glcacs-test-${crypto.randomBytes(6).toString('hex')}` : path.join(os.tmpdir(), `glcacs-${crypto.randomBytes(4).toString('hex')}.sock`);
  const received = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
        buf = buf.subarray(4 + len);
        received.push(req);
        const result = req.method === 'tools/list'
          ? { tools: [{ name: 'send_message_to_thread', namespace: 'codex_app' }] }
          : { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ ok: true, gotThread: req.params.arguments.threadId }) }] };
        const body = Buffer.from(JSON.stringify({ id: req.id, jsonrpc: '2.0', result }));
        const frame = Buffer.alloc(4 + body.length); frame.writeUInt32LE(body.length); body.copy(frame, 4);
        sock.write(frame);
      }
    });
  });
  await new Promise((resolve) => server.listen(pipePath, resolve));
  const client = new CodexAppPipe({ pipePath, getFallbackThreadId: async () => 'fallback-thread' });
  try {
    const out = await client.callTool('send_message_to_thread', { threadId: 'target-9', prompt: 'hello', model: 'deepseek-x' });
    assert.equal(out.ok, true);
    assert.equal(out.gotThread, 'target-9');
    const callReq = received.find((r) => r.method === 'tools/call');
    assert.equal(callReq.params.threadId, 'fallback-thread');
    assert.equal(callReq.params.namespace, 'codex_app');
    assert.equal(callReq.params.tool, 'send_message_to_thread');
    assert.equal(callReq.params.callerSource, 'codex');
  } finally {
    client.close();
    await new Promise((resolve) => server.close(resolve));
    if (process.platform !== 'win32' && fs.existsSync(pipePath)) fs.unlinkSync(pipePath);
  }
});
test('App-pipe turn tracking handles steer merged into the same running turn ID', async () => {
  const bridge = new BridgeAgent({ token: 'tok', deviceId: 'win', serverUrl: 'ws://127.0.0.1:1/ws/bridge' });
  const sent = [];
  bridge.send = (msg) => { sent.push(msg); return true; };
  let polls = 0;
  bridge._appPipe = {
    callTool: async (tool) => {
      if (tool === 'read_thread') {
        polls += 1;
        if (polls === 1) return { turns: [{ id: 'turn-1', status: 'inProgress', items: [{ type: 'agentMessage', id: 'old-msg', text: 'old partial' }] }] };
        return { turns: [{ id: 'turn-1', status: polls >= 3 ? 'completed' : 'inProgress', items: [
          { type: 'agentMessage', id: 'old-msg', text: 'old partial' },
          { type: 'agentMessage', id: 'new-msg', phase: 'final_answer', text: 'MERGED_STEER_OK' }
        ] }] };
      }
      if (tool === 'send_message_to_thread') return { accepted: true };
      return {};
    }
  };
  const record = { task: { id: 'task-steer', prompt: 'steer now', timeoutSec: 10 }, termination: null };
  await bridge.runCodexViaAppPipe(record, {}, { resumeId: 's1', modelUsed: '', thinking: '', prompt: 'steer now', localFiles: [] });
  const result = sent.find((m) => m.type === 'task.result');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.summary, 'MERGED_STEER_OK');
  assert.equal(result.finalAnswer, 'MERGED_STEER_OK');
  assert.equal(result.finalAnswerSource, 'codex-app.assistant_message.final_answer');
  assert.equal(result.finalAnswerMeta.adapter, 'codex-app');
  assert.equal(result.finalAnswerMeta.turnId, 'turn-1');
  assert.equal(result.meta.performance.adapter, 'codex-app-pipe');
  assert.ok(Number.isFinite(result.meta.performance.stages.processLaunch));
  assert.ok(Number.isFinite(result.meta.performance.stages.authConfigLoaded));
  assert.ok(Number.isFinite(result.meta.performance.stages.firstEvent));
  assert.ok(Number.isFinite(result.meta.performance.stages.completed));
  assert.ok(result.events.some((e) => e.kind === 'assistant' && e.text === 'MERGED_STEER_OK'));
  assert.ok(result.events.some((e) => e.kind === 'timing'));
  assert.ok(!result.summary.includes('old partial'));
});
test('App-pipe idle timeout preserves the last valid partial answer', async () => {
  const bridge = new BridgeAgent({ token: 'tok', deviceId: 'win', serverUrl: 'ws://127.0.0.1:1/ws/bridge' });
  const sent = [];
  bridge.send = (msg) => { sent.push(msg); return true; };
  let reads = 0;
  bridge._appPipe = {
    callTool: async (tool) => {
      if (tool === 'read_thread') {
        reads += 1;
        if (reads === 1) return { turns: [] };
        return {
          turns: [{
            id: 'turn-timeout',
            status: 'inProgress',
            items: [{ type: 'agentMessage', id: 'partial-msg', text: `PARTIAL_${reads}` }]
          }]
        };
      }
      return {};
    }
  };
  const record = { task: { id: 'task-timeout', prompt: 'long task', timeoutSec: 0.05 }, termination: null, lastActivityAtMs: Date.now() };
  await bridge.runCodexViaAppPipe(record, {}, { resumeId: 's1', modelUsed: '', thinking: '', prompt: 'long task', localFiles: [] });
  const result = sent.find((message) => message.type === 'task.result');
  assert.equal(result.status, 'timeout');
  assert.match(result.finalAnswer, /^PARTIAL_/);
  assert.equal(result.finalAnswerSource, 'codex-app.assistant_message.partial_timeout');
  assert.equal(result.finalAnswerMeta.partial, true);
});
test('Bridge persists active runs and terminal result outbox until server ack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-bridge-runtime-'));
  const runtimeDir = path.join(dir, 'runtime');
  const config = { token: 'tok', deviceId: 'mac', serverUrl: 'ws://127.0.0.1:1/ws/bridge' };
  const bridge = new BridgeAgent(config, { baseDir: dir, runtimeDir });
  const task = {
    id: 'task-outbox',
    attemptId: 'a'.repeat(16),
    runToken: 'b'.repeat(32),
    sessionId: '',
    prompt: 'persist result'
  };
  bridge.active.set(task.id, { task, status: 'running', threadId: 'session-outbox' });
  bridge.persistActiveRuns();
  const activeRuns = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'active-runs.json'), 'utf8'));
  assert.equal(activeRuns.length, 1);
  assert.equal(activeRuns[0].taskId, task.id);
  assert.equal(activeRuns[0].status, 'running');
  assert.equal(activeRuns[0].sessionId, 'session-outbox');

  const delivered = bridge.send({
    type: 'task.result',
    id: task.id,
    status: 'succeeded',
    exitCode: 0,
    finalAnswer: 'OUTBOX_FINAL_ANSWER',
    finalAnswerSource: 'test.assistant_message'
  });
  assert.equal(delivered, false);
  const outboxText = fs.readFileSync(path.join(runtimeDir, 'result-outbox.jsonl'), 'utf8');
  const entry = JSON.parse(outboxText.trim());
  assert.equal(entry.taskId, task.id);
  assert.equal(entry.attemptId, task.attemptId);
  assert.equal(entry.runToken, task.runToken);
  assert.equal(entry.message.outboxId, entry.outboxId);
  assert.equal(entry.message.finalAnswer, 'OUTBOX_FINAL_ANSWER');

  const reloaded = new BridgeAgent(config, { baseDir: dir, runtimeDir });
  assert.equal(reloaded.outbox.size, 1);
  assert.equal(reloaded.orphanedRuns.length, 1);
  assert.equal(reloaded.orphanedRuns[0].taskId, task.id);
  assert.equal(reloaded.ackResult(entry.outboxId), true);
  assert.equal(reloaded.outbox.size, 0);
  assert.equal(fs.readFileSync(path.join(runtimeDir, 'result-outbox.jsonl'), 'utf8').trim(), '');
  const reconciled = [];
  reloaded.ws = { readyState: 1, send: (raw) => reconciled.push(JSON.parse(String(raw))) };
  reloaded.handleReconcile([{
    id: 'task-waiting',
    attemptId: 'c'.repeat(16),
    runToken: 'd'.repeat(32),
    status: 'waiting_human',
    waitingReason: 'approval'
  }]);
  const waitingState = reconciled.find((message) => message.id === 'task-waiting');
  assert.equal(waitingState.type, 'task.state');
  assert.equal(waitingState.status, 'waiting_human');
  assert.equal(waitingState.reason, 'approval');
});
test('Bridge keeps Codex/DSH work running across control WS disconnect and persists its result', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-bridge-disconnect-'));
  const runtimeDir = path.join(dir, 'runtime');
  const dataDir = path.join(dir, 'data');
  const control = createControlServer({
    dataDir,
    config: { host: '127.0.0.1', port: 0, publicBaseUrl: '', maxOutputChars: 100000, expectedDevices: [{ id: 'mac', label: 'Mac', aliases: ['mac'] }] },
    secrets
  });
  const address = await control.listen(0, '127.0.0.1');
  const bridge = new BridgeAgent({
    serverUrl: `ws://127.0.0.1:${address.port}/ws/bridge`,
    token: secrets.bridgeToken,
    deviceId: 'mac',
    name: 'Mac',
    aliases: ['mac'],
    defaultCwd: dir,
    defaultAgent: 'slowagent',
    maxConcurrent: 2,
    profiles: {
      slowagent: {
        type: 'process',
        label: 'Slow',
        command: process.execPath,
        args: ['-e', 'setTimeout(()=>process.stdout.write("SLOW_AGENT_DONE"), 350)'],
        promptMode: 'none'
      },
      dsh: null,
      agy: null
    }
  }, { baseDir: dir, runtimeDir });
  let controlClosed = false;
  t.after(async () => {
    bridge.stop();
    if (!controlClosed) await control.close();
  });
  bridge.start();
  await waitFor(() => bridge.ws?.readyState === 1);
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
  const created = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers,
    body: JSON.stringify({ target: 'mac', kind: 'agent', agent: 'slowagent', prompt: 'run while disconnected', timeoutSec: 10 })
  })).json();
  await waitFor(() => bridge.active.has(created.task.id));
  controlClosed = true;
  await control.close();
  await waitFor(() => bridge.outbox.size === 1, 5000);
  const entry = [...bridge.outbox.values()][0];
  assert.equal(entry.taskId, created.task.id);
  assert.equal(entry.message.status, 'succeeded');
  assert.equal(entry.attemptId, created.task.attemptId);
  assert.equal(Object.hasOwn(created.task, 'runToken'), false);
  const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8')).find(t => t.id === entry.taskId);
  assert.match(persisted.runToken, /^[0-9a-f]{32}$/);
  assert.equal(entry.runToken, persisted.runToken);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'result-outbox.jsonl')), true);
});
test('OpenCode Go usage adapter reads ccSwitch credential and returns normalized quota without exposing it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-usage-'));
  const dbPath = path.join(dir, 'cc-switch.db');
  const credential = 'sk-usage-test-secret-value';
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, is_current INTEGER, settings_config TEXT)');
  db.prepare('INSERT INTO providers VALUES (?,?,?,?,?)').run(
    'p1', 'codex', 'OpenCode Go', 1,
    JSON.stringify({ auth: { OPENAI_API_KEY: credential }, config: '' })
  );
  db.close();
  let seenUrl = '';
  let seenAuth = '';
  const result = await readCcSwitchOpenCodeUsage({
    dbPath,
    endpoint: 'https://usage.test/v1/usage',
    now: () => '2026-12-23T12:00:00.000Z',
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenAuth = init.headers.Authorization;
      return new Response(JSON.stringify({
        usage: {
          rolling: { status: 'ok', percent: 71, resetsAt: '2026-12-23T06:14:46.000Z' },
          weekly: { status: 'ok', percent: 91, resetsAt: '2026-12-28T00:00:00.000Z' },
          monthly: { status: 'limited', percent: 61, resetsAt: '2027-01-10T16:29:07.000Z' }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.equal(seenUrl, 'https://usage.test/v1/usage');
  assert.equal(seenAuth, `Bearer ${credential}`);
  assert.equal(result.provider, 'opencode-go');
  assert.equal(result.source, 'ccswitch-local');
  assert.equal(result.windows.rolling.usedPercent, 71);
  assert.equal(result.windows.rolling.remainingPercent, 29);
  assert.equal(result.windows.weekly.usedPercent, 91);
  assert.equal(result.windows.monthly.status, 'limited');
  assert.equal(result.checkedAt, '2026-12-23T12:00:00.000Z');
  assert.equal(JSON.stringify(result).includes(credential), false);
  await assert.rejects(() => readCcSwitchOpenCodeUsage({
    dbPath,
    endpoint: 'https://usage.test/v1/usage',
    fetchImpl: async () => new Response('secret-bearing upstream body', { status: 401 })
  }), (error) => /HTTP 401/.test(error.message) && !error.message.includes(credential));
});
