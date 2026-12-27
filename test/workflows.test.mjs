import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rig, eventually } from './rig.mjs';

const root = 'v1/ops';
const jobs = root + '/workflows';
const poll = (r, id, status, user = 'admin') =>
  eventually(async () => {
    const job = await r.request(jobs + '/' + id, undefined, user);
    return job.status === status ? job : null;
  });
const putFile = async (r, data) =>
  (
    await r.request(
      'files',
      { files: [{ name: 'sample.bin', dataBase64: Buffer.from(data).toString('base64') }] },
      'admin',
      201
    )
  ).files[0].fileId;

test('planner only emits supported actions, guided by live capabilities and a pinned plan', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('mac');
  await r.connect('win');
  const p = await api(root + '/plans', { goal: '帮我做三端晨检' });
  assert.equal(p.template, 'briefing');
  assert.deepEqual(
    p.steps.map((s) => s.action),
    ['device.health', 'device.health', 'report.briefing']
  );
  assert.deepEqual(p.unavailable, ['phone']);
  assert.equal((await api(root + '/plans', { goal: '看看各端电池和内存' })).template, 'hardware');
  await api(root + '/plans', { goal: 'do something unspecified' }, 'admin', 400);
  await api(root + '/plans', { template: 'custom', steps: [{ action: 'command' }] }, 'admin', 400);
  await api(jobs, { goal: '帮我做三端晨检', planHash: 'stale', idempotencyKey: 'bad' }, 'admin', 409);
  await api(root + '/plans', { template: 'git', projectId: 'outside' }, 'admin', 409);
  assert.equal((await api(root)).workflows.length, 0);
});

test('multi-device checks are durable, deduplicated, scoped, and distinguish missing hardware', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('win');
  await r.connect('mac');
  const { token } = await api(root + '/grants', { role: 'operator', label: 'mobile', hours: 1 }, 'admin', 201);
  const input = { goal: '三端晨检', idempotencyKey: 'daily-check' };
  const created = await api(jobs, input, token, 201);
  const duplicate = await api(jobs, input, token, 200);
  assert.equal(created.id, duplicate.id);
  await api(jobs, { ...input, goal: '检查硬件电池' }, token, 409);
  const done = await poll(r, created.id, 'succeeded', token);
  assert.equal(done.steps[2].result.devices.length, 2);
  assert.ok(done.steps[0].result.totalBytes > 0);
  assert.equal(done.steps[2].result.complete, false);
  assert.match(done.summary, /phone/);
  const { token: other } = await api(
    root + '/grants',
    { role: 'operator', label: 'second', hours: 1 },
    'admin',
    201
  );
  await api(jobs + '/' + created.id, undefined, other, 403);
  await r.restart();
  assert.equal((await api(jobs, input, token, 200)).id, created.id);
  assert.equal((await api(root, undefined, token)).notices.filter((e) => e.workflowId === created.id).length, 1);
  assert.equal((await api(root, undefined, other)).workflows.length, 0);
});

test('cross-device artifact approval binds version and operation, cannot be reused or self approved', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('mac');
  await r.connect('win');
  const fileId = await putFile(r, 'verified bytes');
  const input = { template: 'handoff', targets: ['win', 'mac'], fileId, idempotencyKey: 'delivery' };
  const { token } = await api(root + '/grants', { role: 'operator', label: 'test', hours: 1 }, 'admin', 201);
  await api(jobs, input, token, 403);
  const job = await api(jobs, input, 'admin', 201);
  const url = jobs + '/' + job.id;
  const pending = await poll(r, job.id, 'waiting_human');
  assert.equal(pending.steps[0].status, 'succeeded');
  assert.equal(pending.approval.action, 'inbox.accept');
  assert.ok(!fs.existsSync(path.join(r.dir, 'mac', 'runtime', 'inbox')));
  await api(url + '/approve', { approvalId: 'wrong' }, 'admin', 409);
  await api(url + '/approve', { approvalId: pending.approval.id }, token, 403);
  await api(url + '/approve', { approvalId: pending.approval.id });
  await api(url + '/approve', { approvalId: pending.approval.id }, 'admin', 409);
  const done = await poll(r, job.id, 'succeeded');
  const receipt = done.steps.find((s) => s.action === 'inbox.accept').result;
  assert.equal(
    fs.readFileSync(path.join(r.dir, 'mac', 'runtime', 'inbox', receipt.operationId + '.blob'), 'utf8'),
    'verified bytes'
  );
  assert.equal(done.steps.at(-1).result.verified, true);
  assert.equal((await api(jobs, input, 'admin', 200)).id, done.id);
  assert.ok((await api(root)).audit.some((e) => e.event === 'workflow.approved' && e.subject === job.id));
});

test('tampered artifact, denied and cancelled steps never publish to the inbox', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('win');
  await r.connect('phone');
  for (const action of ['tamper', 'reject', 'cancel']) {
    const fileId = await putFile(r, 'original');
    const input = { template: 'handoff', targets: ['win', 'phone'], fileId, idempotencyKey: action };
    const job = await api(jobs, input, 'admin', 201);
    const p = await poll(r, job.id, 'waiting_human');
    const url = jobs + '/' + job.id;
    if (action === 'tamper') {
      fs.writeFileSync(path.join(r.dir, 'uploads', fileId, 'blob'), 'mutated!');
      await api(url + '/approve', { approvalId: p.approval.id }, 'admin', 409);
      await api(url + '/cancel', {});
    } else await api(url + '/' + action, { approvalId: p.approval.id });
    assert.equal((await api(url)).status, 'cancelled');
  }
  assert.ok(!fs.existsSync(path.join(r.dir, 'phone', 'runtime', 'inbox')));
});

test('an ambiguous delivery checks the original receipt without a second write after restart', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('mac');
  const dst = await r.connect('win');
  const fileId = await putFile(r, 'first and only');
  const send = dst.send.bind(dst);
  dst.send = (msg) => {
    if (msg.type === 'harness.response' && msg.data?.created)
      return send({ ...msg, ok: false, error: { code: 'interrupted', message: 'receipt lost' } });
    return send(msg);
  };
  const job = await api(
    jobs,
    { template: 'handoff', targets: ['mac', 'win'], fileId, idempotencyKey: 'ack-lost' },
    'admin',
    201
  );
  const p = await poll(r, job.id, 'waiting_human');
  const url = jobs + '/' + job.id;
  await api(url + '/approve', { approvalId: p.approval.id });
  await poll(r, job.id, 'unknown');
  await r.restart();
  const win = await r.connect('win', { enabledCapabilities: ['inbox.receipt'] });
  await api(url + '/reconcile', {});
  const done = await poll(r, job.id, 'succeeded');
  assert.equal(done.steps.find((s) => s.action === 'inbox.accept').result.reconciled, true);
  assert.equal(fs.readdirSync(path.join(win.runtimeDir, 'inbox')).length, 1);
});

test('threshold automation fires on transitions, not on every sensor update', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('mac');
  await api(
    root + '/rules',
    { trigger: 'threshold', template: 'hardware', sensorId: 'desk', above: 30 },
    'admin',
    201
  );
  const now = Date.now();
  for (const [i, value] of [26, 31, 32, 25, 34].entries()) {
    await api(root + '/sensors', { id: 'desk', unit: '°C', value, sampledAt: now + i });
  }
  await eventually(async () => (await api(root)).workflows.filter((j) => j.status === 'succeeded').length === 2);
  assert.equal((await api(root)).workflows.length, 2);
});
