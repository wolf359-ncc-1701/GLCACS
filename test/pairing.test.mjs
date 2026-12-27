import assert from 'node:assert/strict';
import test from 'node:test';
import { rig } from './rig.mjs';

test('pairing needs an exact code and independent admin approval, yields just one limited phone grant', async (t) => {
  const r = await rig(t);
  const post = (action, data = {}, auth = '', status = 200) =>
    r.request('v1/ops/pair/' + action, data, auth, status);
  const pair = await post('start', {}, '', 201);
  assert.match(pair.code, /^\d{10}$/);
  assert.ok(pair.claim.length > 32);
  await post('approve', { code: pair.code }, '', 401);
  const claim = { claim: pair.claim };
  assert.deepEqual(await post('claim', claim, '', 202), { status: 'pending' });
  await post('claim', { claim: 'not-a-real-claim' }, '', 404);
  await post('approve', { code: 'invalid-code', label: 'phone', hours: 1 }, 'admin', 404);
  const approval = await post('approve', { code: pair.code, label: 'phone', role: 'admin', hours: 1 }, 'admin');
  assert.equal(approval.grant.role, 'operator');
  assert.ok(!approval.token);
  await post('approve', { code: pair.code, label: 'phone', hours: 1 }, 'admin', 409);
  const { token } = await post('claim', claim);
  const admin = await r.request('v1/ops');
  assert.ok(!JSON.stringify(admin).includes(token));
  assert.ok(!JSON.stringify(admin).includes(pair.claim));
  assert.equal((await r.request('v1/ops', undefined, token)).role, 'operator');
  await post('claim', claim, '', 404);
  await post('approve', { code: 'any' }, token, 403);
  await r.request('tasks', { kind: 'command', target: 'win', command: 'exit' }, token, 401);
});

test('pairing claims are ephemeral and revoked grants cannot be retrieved after approval', async (t) => {
  const r = await rig(t);
  const post = (action, data = {}, auth = '', status = 200) =>
    r.request('v1/ops/pair/' + action, data, auth, status);
  const pair = await post('start', {}, '', 201);
  const result = await post('approve', { code: pair.code, label: 'test', hours: 1 }, 'admin');
  await r.request('v1/ops/grants/' + result.grant.id, undefined, 'admin', 200, 'DELETE');
  await post('claim', { claim: pair.claim }, '', 404);
  const second = await post('start', {}, '', 201);
  await r.restart();
  await post('claim', { claim: second.claim }, '', 404);
});
