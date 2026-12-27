import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { rig, eventually } from './rig.mjs';
import { dailyDue } from '../src/schedule.js';

const root = 'v1/ops';
const jobs = root + '/workflows';
test('daily schedules skip earlier days and never repeat after a clock correction or wake', () => {
  const today = (hh, mm = 0) => new Date(2026, 0, 12, hh, mm).getTime();
  const rule = { createdAt: today(-72), at: '08:00' };
  assert.equal(dailyDue(rule, today(7)), null);
  assert.equal(dailyDue(rule, today(19)), today(8));
  assert.equal(dailyDue({ ...rule, lastFired: today(8) }, today(9)), null);
  assert.equal(dailyDue({ ...rule, createdAt: today(10) }, today(19)), null);
  assert.equal(dailyDue({ ...rule, lastFired: today(8) }, today(38)), today(32));
});

test('revocation persists for one key and does not interrupt the other nodes', async (t) => {
  const r = await rig(t),
    api = r.request;
  const mac = await r.connect('mac');
  await r.connect('win');
  const { token } = await api(root + '/grants', { label: 'phone', role: 'operator', hours: 1 }, 'admin', 201);
  await api(root + '/revoke', { deviceId: 'mac' }, token, 403);
  await api(root + '/revoke', { deviceId: 'mac' });
  await eventually(async () => (await api(root)).onlineCount === 1);
  mac.stop();
  const devices = (await api(root)).devices;
  assert.equal(devices.find((d) => d.id === 'mac').identity, 'revoked');
  assert.ok(devices.find((d) => d.id === 'mac').lastSeen);
  assert.equal(devices.find((d) => d.id === 'win').online, true);
  await r.restart();
  const socket = new WebSocket(r.base.replace('http:', 'ws:') + '/ws/bridge');
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'hello', deviceId: 'mac', token: 'node-a' }));
  const [code] = await once(socket, 'close', { signal: AbortSignal.timeout(1500) });
  assert.equal(code, 4401);
  await r.connect('win');
  const view = await api(root);
  assert.equal(view.onlineCount, 1);
  assert.ok(view.audit.some((a) => a.event === 'device.revoked' && a.subject === 'mac'));
});
test('suspension survives restart and blocks new workflows, terminal dispatch and rules without losing results', async (t) => {
  const r = await rig(t),
    api = r.request;
  const input = { goal: '三端晨检', idempotencyKey: 'before-pause' };
  await r.connect('mac');
  const job = await api(jobs, input, 'admin', 201);
  await eventually(async () => (await api(jobs + '/' + job.id)).status === 'succeeded');
  const { token } = await api(root + '/grants', { label: 'phone', role: 'operator', hours: 1 }, 'admin', 201);
  await api(root + '/control', { paused: true }, token, 403);
  await api(root + '/control', { paused: true });
  await r.restart();
  await r.connect('mac');
  assert.equal((await api(root)).paused, true);
  assert.equal((await api(jobs, input)).id, job.id);
  await api(jobs, { ...input, idempotencyKey: 'paused' }, token, 409);
  await api('tasks', { kind: 'command', target: 'mac', command: 'echo example' }, 'admin', 409);
  await api(root + '/control', { paused: false });
  await api(jobs, { ...input, idempotencyKey: 'paused' }, token, 201);
});

test('workflow notices are durable and retrying a failed callback never replays the workflow', async (t) => {
  const received = [];
  const receiver = http.createServer(async (req, res) => {
    let buf = '';
    for await (const chunk of req) buf += chunk;
    received.push(JSON.parse(buf));
    res.writeHead(received.length === 1 ? 503 : 204);
    res.end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver.close());
  const r = await rig(t, {
    config: {
      opsWebhookUrl: 'http://127.0.0.1:' + receiver.address().port + '/notify',
      webhookAllowedHosts: ['127.0.0.1'],
    },
  });
  await r.connect('win');
  const job = await r.request(
    jobs,
    { template: 'hardware', goal: 'private details', idempotencyKey: 'callback' },
    'admin',
    201
  );
  const notice = await eventually(
    async () => (await r.request(root)).notices.find((n) => n.delivery?.status === 'failed'),
    3800
  );
  assert.equal(notice.workflowId, job.id);
  assert.ok(!JSON.stringify(received).includes('private details'));
  await r.restart();
  const url = root + '/notices/' + notice.id + '/retry';
  await r.request(url, {});
  await eventually(async () => (await r.request(root)).notices[0].delivery.status === 'delivered');
  await r.request(url, {}, 'admin', 409);
  const snapshot = await r.request(root);
  assert.equal(snapshot.workflows.length, 1);
  assert.equal(received.length, 2);
  assert.equal(received[1].noticeId, notice.id);
  assert.deepEqual(received[1], received[0]);
});
