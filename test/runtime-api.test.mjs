import test from 'node:test';
import assert from 'node:assert/strict';
import { rig, eventually } from './rig.mjs';
import { setTimeout as delay } from 'node:timers/promises';
const root = 'v1/ops';
const issue = (r, templates = ['runtime']) =>
  r.request(
    root + '/grants',
    { label: 'ext', role: 'operator', hours: 1, policy: { templates, devices: ['win'] } },
    'admin',
    201
  );
async function task(r, token) {
  const p = await r.request(
    root + '/plans',
    {
      template: 'runtime',
      goal: 'calculation',
      steps: [{ action: 'data.compute', target: 'win', code: 'return 7*11' }],
    },
    token
  );
  return r.request(
    root + '/workflows',
    { template: 'runtime', draftId: p.draftId, planHash: p.planHash, idempotencyKey: p.draftId },
    token,
    201
  );
}
test('capability discovery shows only available, authorized tools, without secrets or local configuration', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  await r.connect('mac');
  const { token } = await issue(r);
  const view = await r.request(root + '/runtime', undefined, token);
  assert.equal(view.nodes.length, 1);
  assert.deepEqual(view.nodes[0].tools, ['data.compute']);
  assert.deepEqual(Object.keys(view.schemas).sort(), ['data.compute', 'result.compare']);
  assert.ok(!JSON.stringify(view).includes(r.dir));
  await r.request(root + '/runtime', undefined, (await issue(r, ['hardware'])).token, 403);
  await r.request(root + '/runtime', undefined, 'devices', 403);
});
test('a workflow wait is owner-only and returns compact checked results, including on repeated reads', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  const { token } = await issue(r);
  const original = r.service.ops.flows.ctx.call;
  r.service.ops.flows.ctx.call = async (...args) => {
    await delay(320);
    return original(...args);
  };
  const j = await task(r, token);
  const url = root + '/workflows/' + j.id + '/wait?timeoutSec=3';
  await r.request(url, undefined, (await issue(r)).token, 403);
  await r.request(url + '&afterRevision=no', undefined, token, 400);
  const data = await r.request(url, undefined, token);
  assert.equal(data.status, 'succeeded');
  assert.equal(data.answer, '77');
  assert.equal(data.timedOut, false);
  assert.equal(data.evidence.length, 1);
  assert.equal(data.verified, false);
  assert.equal(data.steps, undefined);
  assert.ok(!JSON.stringify(data).includes('return 7'));
  assert.equal((await r.request(url, undefined, token)).revision, data.revision);
});
test('a long wait wakes on approval and cannot leak answers to a revoked grant', async (t) => {
  const r = await rig(t);
  await r.connect('win', { profiles: { dsh: { type: 'dsh', token: 'fixture' }, codex: null, agy: null } });
  const { token, grant } = await issue(r);
  const p = await r.request(root + '/plans', { template: 'runtime', goal: 'use local editor' }, token);
  const s = await r.request(
    root + '/workflows',
    { template: 'runtime', draftId: p.draftId, planHash: p.planHash, idempotencyKey: 'native' },
    token,
    201
  );
  const wait = root + '/workflows/' + s.id + '/wait?timeoutSec=2';
  const pending = await r.request(wait, undefined, token);
  assert.equal(pending.status, 'waiting_human');
  assert.equal(pending.waitingFor, 'admin');
  assert.equal(pending.approval, undefined);
  const call = r.service.ops.flows.ctx.call;
  r.service.ops.flows.ctx.call = async (...a) => {
    await delay(800);
    return call(...a);
  };
  const j = await task(r, token);
  const u = root + '/workflows/' + j.id + '/wait?timeoutSec=3';
  const update = await r.request(u + '&afterRevision=0', undefined, token);
  assert.equal(update.timedOut, false);
  const watcher = r.request(u, undefined, token, 403);
  await eventually(() => r.service.ops.flows.watchers.size > 0);
  await r.request(root + '/grants/' + grant.id, undefined, 'admin', 200, 'DELETE');
  await watcher;
  assert.equal(r.service.ops.flows.watchers.size, 0);
});
