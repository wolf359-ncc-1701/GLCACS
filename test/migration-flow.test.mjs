import test from 'node:test';
import assert from 'node:assert/strict';
import { rig, eventually } from './rig.mjs';
const root = 'v1/ops',
  jobs = root + '/workflows',
  plans = root + '/plans';
const goal = '把 Win 上 ccSwitch 的「示例」配置复制到 Mac 的 cc Switch';
const route = {
  source: 'win',
  destination: 'mac',
  name: '示例',
  routerSha256: 'b'.repeat(64),
  host: 'fixture@mac',
  identity: 'local-only',
};
const poll = (r, id, status) =>
  eventually(async () => {
    const j = await r.request(jobs + '/' + id);
    return j.status === status && j;
  });
async function arrange(t, fail = false) {
  const r = await rig(t, { config: { ccSwitchRoute: route } });
  await r.connect('win');
  await r.connect('mac');
  const calls = [];
  r.service.ops.flows.ctx.migration = {
    inspect: async () => ({
      compatible: true,
      router: 'install',
      existing: 'absent',
      sourceHash: 'safe',
      destinationHash: 'mac',
    }),
    apply: async (operationId) => {
      calls.push('apply');
      if (fail) throw Object.assign(Error('lost'), { code: 'peer_unavailable' });
      return { operationId, verified: true, backedUp: true, activeUnchanged: true };
    },
    receipt: async (operationId) => {
      calls.push('receipt');
      return { operationId, verified: true, backedUp: true, activeUnchanged: true };
    },
    rollback: async (operationId) => {
      calls.push('rollback');
      return { operationId, rolledBack: true };
    },
  };
  return { r, calls };
}
test('registered ccSwitch task is distinct from consultation, constrained to a route and gated before import', async (t) => {
  const { r, calls } = await arrange(t),
    api = r.request;
  const { token } = await api(
    root + '/grants',
    {
      role: 'operator',
      hours: 1,
      label: 'mobile',
      policy: { devices: ['win', 'mac'], templates: ['migrate'] },
    },
    'admin',
    201
  );
  const p = await api(plans, { goal }, token);
  assert.deepEqual(
    p.steps.map((s) => s.action),
    ['ccswitch.inspect', 'ccswitch.apply', 'ccswitch.verify', 'report.migrate']
  );
  assert.equal(JSON.stringify(p).includes('fixture@mac'), false);
  assert.equal(p.route.name, '示例');
  await api(plans, { template: 'collaborate', goal }, 'admin', 400);
  await api(plans, { goal: goal.replace('示例', '其他') }, token, 400);
  await api(plans, { goal: '从 Mac 复制 ccSwitch 的「示例」到 Windows' }, token, 400);
  await api(plans, { goal, targets: ['mac', 'win'] }, token, 400);
  await api(jobs, { goal, idempotencyKey: 'x' }, token, 409);
  const b = { goal, planHash: p.planHash, idempotencyKey: 'copy' };
  const j = await api(jobs, b, token, 201);
  const wait = await poll(r, j.id, 'waiting_human');
  assert.deepEqual(calls, []);
  assert.equal(wait.approval.action, 'ccswitch.apply');
  const decision = { approvalId: wait.approval.id, scope: 'plan', planHash: p.planHash };
  await api(jobs + '/' + j.id + '/approve', decision, token, 403);
  await api(jobs + '/' + j.id + '/approve', decision);
  const done = await poll(r, j.id, 'succeeded');
  assert.equal(done.steps.at(-1).result.verified, true);
  assert.deepEqual(calls, ['apply', 'receipt']);
  assert.equal((await api(jobs, b, token)).id, j.id);
  const reverse = { template: 'rollback', previousId: j.id };
  await api(plans, reverse, token, 403);
  const rev = await api(plans, reverse);
  const undo = await api(
    jobs,
    { ...reverse, idempotencyKey: 'rollback', planHash: rev.planHash },
    'admin',
    201
  );
  const w = await poll(r, undo.id, 'waiting_human');
  await api(jobs + '/' + w.id + '/approve', { approvalId: w.approval.id });
  await poll(r, w.id, 'succeeded');
  assert.deepEqual(calls, ['apply', 'receipt', 'rollback']);
});
test('lost import ack only rechecks operation and never transfers again', async (t) => {
  const { r, calls } = await arrange(t, true);
  const p = await r.request(plans, { goal });
  const created = await r.request(jobs, { goal, planHash: p.planHash, idempotencyKey: 'lost' }, 'admin', 201);
  const wait = await poll(r, created.id, 'waiting_human');
  await r.request(jobs + '/' + wait.id + '/approve', { approvalId: wait.approval.id });
  await poll(r, wait.id, 'unknown');
  await r.request(jobs + '/' + wait.id + '/reconcile', {});
  await poll(r, wait.id, 'succeeded');
  assert.deepEqual(calls, ['apply', 'receipt', 'receipt']);
});
