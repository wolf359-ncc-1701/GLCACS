import { rig, eventually } from './rig.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = 'v1/ops',
  plans = root + '/plans',
  jobs = root + '/workflows';
const issue = (r, templates) =>
  r.request(
    root + '/grants',
    { role: 'operator', label: 'mobile', hours: 1, policy: { templates, devices: ['win', 'mac'] } },
    'admin',
    201
  );
const poll = (r, j, expected) =>
  eventually(async () => {
    const v = await r.request(jobs + '/' + j.id);
    return v.status === expected && v;
  });
const input = { files: [{ name: 'readme.txt', dataBase64: Buffer.from('abcd').toString('base64') }] };
const request = (p, k) => ({
  template: 'runtime',
  draftId: p.draftId,
  planHash: p.planHash,
  idempotencyKey: k,
});
const enabled = ['runtime', 'handoff', 'inbox', 'verify'];
const profiles = { dsh: { type: 'dsh', token: 'fixture' }, codex: null, agy: null };

test('explicit own-inbox grant accepts only its own upload and cannot multiply stored files on replay', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  const mac = await r.connect('mac');
  const { token } = await issue(r, enabled);
  const other = await issue(r, enabled);
  const fileId = (await r.request(root + '/uploads', input, token, 201)).files[0].fileId;
  const legacy = { template: 'handoff', fileId, targets: ['win', 'mac'] };
  await r.request(plans, legacy, other.token, 403);
  const p = await r.request(plans, legacy, token);
  assert.ok(!p.steps.some((s) => s.approval));
  await r.request(jobs, { ...legacy, idempotencyKey: 'missing-hash' }, token, 409);
  const a = await r.request(jobs, { ...legacy, planHash: p.planHash, idempotencyKey: 'legacy' }, token, 201);
  const done = await poll(r, a, 'succeeded');
  assert.ok(done.steps.at(-1).result.verified);
  const body = {
    template: 'runtime',
    goal: '将附件交接到 Mac 的收件箱',
    fileId,
    steps: [{ action: 'inbox.deliver', target: 'mac' }],
  };
  const plan = await r.request(plans, body, token);
  assert.deepEqual(
    plan.steps.map((s) => s.action),
    ['inbox.accept', 'inbox.receipt', 'report.runtime']
  );
  assert.equal(plan.steps[0].confirm, true);
  assert.equal(plan.steps[0].approval, false);
  await r.request(jobs, request(plan, 'no'), token, 409);
  const b = await r.request(jobs, { ...request(plan, 'yes'), confirmInbox: true }, token, 201);
  const result = await poll(r, b, 'succeeded');
  assert.equal(result.steps[1].result.verified, true);
  const names = fs.readdirSync(path.join(mac.runtimeDir, 'inbox'));
  assert.equal(names.length, 1);
  assert.match(names[0], /^[0-9a-f]{32}\.blob$/);
  assert.equal(mac.fileBufferCache.size, 0);
  const weak = await issue(r, ['runtime', 'handoff']);
  const second = (await r.request(root + '/uploads', input, weak.token, 201)).files[0];
  const guarded = await r.request(plans, { ...body, fileId: second.fileId }, weak.token);
  assert.equal(guarded.steps[0].approval, true);
  const c = await r.request(jobs, request(guarded, 'guarded'), weak.token, 201);
  await poll(r, c, 'waiting_human');
  await r.request(jobs + '/' + c.id + '/cancel', {}, weak.token);
});

test('native actions stay approved individually after a restart; no later read crosses that barrier', async (t) => {
  const r = await rig(t);
  await r.connect('win', { profiles });
  await r.connect('mac', { profiles });
  const { token } = await issue(r, ['runtime', 'hardware']);
  const p = await r.request(
    plans,
    {
      template: 'runtime',
      goal: 'produce a change, then recheck it',
      steps: [
        { action: 'agent.execute', target: 'win', instruction: 'Perform the approved step' },
        { action: 'agent.execute', target: 'mac', dependsOn: [0], instruction: 'Review' },
        { action: 'device.health', target: 'mac' },
      ],
    },
    token
  );
  const j = await r.request(jobs, request(p, 'guard'), token, 201);
  const a = (await poll(r, j, 'waiting_human')).approval;
  await r.restart();
  await r.connect('win', { profiles });
  await r.connect('mac', { profiles });
  const x = await poll(r, j, 'waiting_human');
  assert.equal(a.id, x.approval.id);
  assert.equal(x.steps[2].attempts, 0);
  await r.request(
    jobs + '/' + j.id + '/approve',
    { approvalId: a.id, planHash: x.planHash, scope: 'plan' },
    'admin',
    409
  );
  await r.request(jobs + '/' + j.id + '/reject', { approvalId: a.id });
  assert.equal((await poll(r, j, 'cancelled')).steps[0].taskId, undefined);
});

test('a downstream computation gets only referenced values and no authority to fetch the source file', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  const mac = await r.connect('mac');
  const { token } = await issue(r, ['runtime']);
  const fileId = (await r.request(root + '/uploads', input, token, 201)).files[0].fileId;
  let fetches = 0;
  const get = mac.fetchTaskFileBuffer.bind(mac);
  mac.fetchTaskFileBuffer = (...args) => {
    fetches++;
    return get(...args);
  };
  const p = await r.request(
    plans,
    {
      template: 'runtime',
      goal: 'Windows 统计长度，Mac 核对长度',
      fileId,
      steps: [
        { action: 'data.compute', target: 'win', code: 'return input.text.length' },
        { action: 'data.compute', target: 'mac', code: 'return [input.prior, input.text]', dependsOn: [0] },
      ],
    },
    token
  );
  const j = await r.request(jobs, request(p, 'file-flow'), token, 201);
  const result = await poll(r, j, 'succeeded');
  assert.equal(fetches, 0);
  assert.deepEqual(result.steps[1].result.value, [[4], null]);
  assert.equal(p.steps[0].readsFile, true);
  assert.equal(p.steps[1].readsFile, false);
});

test('a draft survives a restart, but cannot be dispatched with a disabled capability', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  const { token } = await issue(r, ['runtime']);
  const p = await r.request(
    plans,
    { template: 'runtime', goal: 'X', steps: [{ action: 'data.compute', target: 'win', code: 'return 10' }] },
    token
  );
  await r.restart();
  await r.connect('win', { enabledCapabilities: ['device.health'] });
  await r.request(jobs, request(p, 'once'), token, 409);
  await r.restart();
  await r.connect('win');
  const job = await r.request(jobs, request(p, 'once'), token, 201);
  assert.equal((await poll(r, job, 'succeeded')).steps[0].result.value, 10);
});
