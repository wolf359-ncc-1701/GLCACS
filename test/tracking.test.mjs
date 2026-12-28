import { rig, eventually } from './rig.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const getTask = async (r, id) => (await r.request('tasks/' + id)).task;
const message = (seq, text, requestId) => ({
  type: 'event',
  event: {
    seq,
    type: 'assistant/message',
    requestId,
    data: {
      message: {
        content: [
          { type: 'thinking', text: 'hidden' },
          { type: 'text', text },
        ],
      },
    },
  },
});
async function dsh(r, id, sessions) {
  const node = await r.connect(id, {
    profiles: { codex: null, agy: null, dsh: { type: 'dsh', token: 'fixture' } },
  });
  const client = {
    ensureAuth: async () => {},
    rpc: async (method, { request } = {}) => {
      if (method === 'session/create') return { sessionId: id + '-session' };
      if (method === 'session/state') return { running: false, cursor: 3 };
      if (method === 'session/prompt') {
        sessions.push(request);
        return { accepted: true };
      }
      if (method === 'session/wait') {
        await delay(40);
        return {
          reason: 'idle',
          state: { cursor: 5, running: false },
          output: {
            records: [
              message(2, 'old'),
              message(4, 'wrong', 'another-request'),
              message(5, 'answer-' + id, sessions.at(-1).requestId),
            ],
          },
        };
      }
      throw Error('unexpected RPC ' + method);
    },
  };
  node.dshClients.set('dsh', client);
  return client;
}

test('DSH harness dispatch is tracked once, preserves native steer and only returns the correlated answer', async (t) => {
  const r = await rig(t),
    calls = [];
  await dsh(r, 'phone', calls);
  const body = {
    target: 'phone',
    agent: 'dsh',
    mode: 'steer',
    text: '检查 API 状态',
    idempotencyKey: 'dsh-send',
    waitSec: 3,
  };
  const [a, b] = await Promise.all([
    r.request('harness/messages', body),
    r.request('harness/messages', body),
  ]);
  assert.ok(a.taskId);
  assert.equal(a.taskId, b.taskId);
  assert.equal(a.sessionId, 'phone-session');
  assert.equal(a.finalAnswer, 'answer-phone');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'steer');
  const done = await getTask(r, a.taskId);
  assert.equal(done.model, '');
  assert.equal(done.finalAnswer, a.finalAnswer);
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(
    done.events.filter((e) => e.kind === 'assistant').map((e) => e.text),
    ['answer-phone']
  );
  assert.ok(done.events.some((e) => e.kind === 'reasoning' && e.text === 'hidden'));
  assert.doesNotMatch(done.finalAnswer, /wrong|old|hidden/);
  const onDisk = JSON.parse(fs.readFileSync(path.join(r.dir, 'tasks.json'), 'utf8'));
  assert.equal(onDisk.find((j) => j.id === a.taskId).status, 'succeeded');
});

test('DSH input-required remains live and resumes after native approval', async (t) => {
  const r = await rig(t),
    calls = [];
  const client = await dsh(r, 'phone', calls),
    rpc = client.rpc;
  let released = false;
  client.rpc = async (method, args) => {
    if (method === 'session/wait' && !released)
      return { reason: 'input-required', state: { pendingInput: [{ id: 'a' }] } };
    return rpc(method, args);
  };
  const a = await r.request('harness/messages', {
    target: 'phone',
    agent: 'dsh',
    sessionId: 's',
    text: 'wait for input',
  });
  assert.ok(a.taskId);
  await eventually(async () => (await getTask(r, a.taskId)).status === 'waiting_human');
  released = true;
  await eventually(async () => (await getTask(r, a.taskId)).status === 'succeeded');
  assert.equal(calls.length, 1);
});

test('trusted agent collaboration waits for two approvals, pins context and returns independent evidence', async (t) => {
  const r = await rig(t),
    api = r.request,
    a = [],
    b = [];
  await dsh(r, 'mac', a);
  await dsh(r, 'phone', b);
  const saved = await api(
    'v1/ops/memory',
    { space: 'project', text: 'length in mm', title: 'units' },
    'admin',
    201
  );
  const prefix = 'v1/ops/workflows';
  const job = await api(
    prefix,
    {
      template: 'collaborate',
      goal: '复核报告',
      targets: ['mac', 'phone'],
      memoryIds: [saved.id],
      idempotencyKey: 'pair',
    },
    'admin',
    201
  );
  const url = prefix + '/' + job.id;
  const wait = (cond) =>
    eventually(async () => {
      const j = await api(url);
      return cond(j) && j;
    });
  const first = await wait((j) => j.approval);
  assert.equal(a.length, 0);
  await api(url + '/approve', { approvalId: first.approval.id });
  const next = await wait((j) => j.approval?.action === 'agent.review');
  assert.equal(b.length, 0);
  assert.match(JSON.stringify(a[0].content), /length in mm/);
  await api(url + '/approve', { approvalId: next.approval.id });
  const result = await wait((j) => j.status === 'succeeded');
  assert.match(JSON.stringify(b[0].content), /answer-mac/);
  assert.equal(result.steps[2].result.answer, 'answer-phone');
  assert.ok(result.steps[0].taskId !== result.steps[1].taskId);
});

test('multi-step execution crosses real bridge protocol with one approval and a pinned DSH session', async (t) => {
  const r = await rig(t),
    a = [],
    b = [];
  await dsh(r, 'mac', a);
  await dsh(r, 'phone', b);
  const goals = [
    { goal: '先让 Mac 生成测试清单，然后让 Android 整理摘要' },
    { template: 'compose', targets: ['mac'], goal: '续接审阅', sessionId: 'pinned-thread' },
  ];
  for (const input of goals) {
    const p = await r.request('v1/ops/plans', input);
    const j = await r.request(
      'v1/ops/workflows',
      { ...input, planHash: p.planHash, idempotencyKey: p.planHash },
      'admin',
      201
    );
    const url = 'v1/ops/workflows/' + j.id;
    const approval = await eventually(async () => (await r.request(url)).approval);
    await r.request(url + '/approve', { approvalId: approval.id, scope: 'plan', planHash: p.planHash });
    const done = await eventually(async () => {
      const v = await r.request(url);
      return ['succeeded', 'failed'].includes(v.status) && v;
    });
    assert.equal(done.status, 'succeeded');
    if (input.sessionId) assert.equal(a.at(-1).sessionId, input.sessionId);
  }
  assert.equal(a.length, 2);
  assert.equal(b.length, 1);
  assert.match(JSON.stringify(b[0].content), /answer-mac/);
});

test('an accepted turn with observable effects cannot be replayed after a 502', async (t) => {
  const r = await rig(t);
  const n = await r.connect('win');
  let sends = 0;
  n.runTask = async ({ task }) => {
    sends++;
    n.send({ type: 'task.output', id: task.id, data: 'wrote file' });
    n.send({ type: 'task.result', id: task.id, status: 'failed', error: 'HTTP 502' });
  };
  const { task } = await r.request(
    'tasks',
    { kind: 'agent', agent: 'codex', model: 'ccs-hfut/GLM-5.3', target: 'win', prompt: 'export once' },
    'admin',
    201
  );
  await eventually(async () => (await getTask(r, task.id)).status === 'failed');
  assert.equal(sends, 1);
  assert.equal((await getTask(r, task.id)).routeAttempt, 0);
});
