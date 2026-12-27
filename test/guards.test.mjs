import test from 'node:test';
import assert from 'node:assert/strict';
import { rig, eventually } from './rig.mjs';
import { Workflows } from '../src/workflows.js';

const root = 'v1/ops';
test('macOS hardware warnings respect system memory pressure instead of raw free memory', () => {
  const context = {
    db: { readings: () => [] },
    ctx: {
      attention: () => [],
      devicesView: () => ({ devices: [{ id: 'mac', platform: 'darwin', profiles: [] }] }),
    },
  };
  const warnings = (systemFreePercent) =>
    Workflows.prototype.report.call(context, {
      steps: [
        {
          status: 'succeeded',
          target: 'mac',
          result: { totalBytes: 100, freeBytes: 1, systemFreePercent, batteryPercent: 50 },
        },
      ],
      unavailable: [],
      template: 'hardware',
    }).warnings;
  assert.deepEqual(warnings(34), []);
  assert.deepEqual(warnings(null), []);
  assert.equal(warnings(2).length, 1);
});

test('a malformed result stops dependent work while preserving successful parallel evidence', async (t) => {
  const r = await rig(t);
  const mac = await r.connect('mac');
  await r.connect('win');
  const send = mac.send.bind(mac);
  mac.send = (m) =>
    m.type === 'harness.response' && m.data?.sampledAt
      ? send({ ...m, data: { ...m.data, totalBytes: -1 } })
      : send(m);
  const j = await r.request(root + '/workflows', { goal: '硬件巡检', idempotencyKey: 'bad-node' }, 'admin', 201);
  const done = await eventually(async () => {
    const v = await r.request(root + '/workflows/' + j.id);
    return v.status === 'failed' && v;
  });
  assert.deepEqual(
    done.steps.map((s) => s.status),
    ['failed', 'succeeded', 'cancelled']
  );
  assert.equal(done.steps[0].error, 'invalid_telemetry');
  assert.ok(done.steps[1].result.logicalCpus);
});

test('revoking an operator closes pending approvals before a second device can receive data', async (t) => {
  const r = await rig(t);
  const profile = { profiles: { codex: null, agy: null, dsh: { type: 'dsh', token: 'mock' } } };
  await r.connect('mac', profile);
  await r.connect('phone', profile);
  const { grant, token } = await r.request(
    root + '/grants',
    { role: 'operator', hours: 1, label: 'phone' },
    'admin',
    201
  );
  const input = { goal: '协作分析', template: 'collaborate', idempotencyKey: 'revoked-operator' };
  const j = await r.request(root + '/workflows', input, token, 201);
  const url = root + '/workflows/' + j.id;
  const a = await eventually(async () => (await r.request(url)).approval);
  await r.request(root + '/grants/' + grant.id, undefined, 'admin', 200, 'DELETE');
  assert.equal((await r.request(url)).status, 'cancelled');
  await r.request(url + '/approve', { approvalId: a.id }, 'admin', 409);
  assert.equal((await r.request('tasks')).tasks.length, 0);
});
