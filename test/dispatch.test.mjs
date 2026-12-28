import test from 'node:test';
import assert from 'node:assert/strict';
import { rig, eventually } from './rig.mjs';
import { BridgeAgent } from '../bridge/bridge.mjs';

test('session ID pin cannot silently fall back to a matching title', async () => {
  const context = {
    getCodexStore: () => ({ findSession: async () => ({ sessionId: 'different' }) }),
    sessionPrefs: new Map(),
  };
  await assert.rejects(
    BridgeAgent.prototype.runCodexTask.call(
      context,
      { task: { sessionId: 'pinned', requireSessionId: true } },
      'codex',
      {}
    ),
    /session_id_mismatch/
  );
});

const root = 'v1/ops',
  plans = root + '/plans',
  jobs = root + '/workflows',
  grants = root + '/grants';
const poll = (r, id, status) =>
  eventually(async () => {
    const j = await r.request(jobs + '/' + id);
    return j.status === status && j;
  });
const permit = (r, grant, policy) =>
  r.request(grants + '/' + grant.id, { policy, revision: grant.revision || 1 }, 'admin', 200, 'PUT');
const issue = (r, policy) =>
  r.request(grants, { label: 'phone', role: 'operator', hours: 1, policy }, 'admin', 201);
const data = { files: [{ name: 'receipt.txt', dataBase64: Buffer.from('receipt').toString('base64') }] };

test('mobile policy is opt-in, isolates uploads and devices and invalidates pending approval after edits', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  await r.connect('mac');
  await r.connect('phone');
  const { grant, token } = await issue(r);
  const p = { templates: ['hardware', 'handoff'], devices: ['win', 'mac'] };
  await r.request(root + '/uploads', data, token, 403);
  const g = await permit(r, grant, p);
  assert.equal(g.revision, 2);
  assert.equal(g.digest, undefined);
  const view = await r.request(root, undefined, token);
  assert.deepEqual(view.devices.map((d) => d.id).sort(), ['mac', 'win']);
  assert.deepEqual(view.policy.templates, p.templates);
  await r.request(plans, { template: 'hardware', targets: ['phone'] }, token, 403);
  await r.request(plans, { template: 'briefing' }, token, 403);
  const fileId = (await r.request(root + '/uploads', data, token, 201)).files[0].fileId;
  const input = { template: 'handoff', targets: ['win', 'mac'], fileId };
  const other = await issue(r, p);
  await r.request(plans, input, other.token, 403);
  const plan = await r.request(plans, input, token);
  const j = await r.request(jobs, { ...input, planHash: plan.planHash, idempotencyKey: 'send' }, token, 201);
  const wait = await poll(r, j.id, 'waiting_human');
  await r.request(jobs + '/' + j.id + '/approve', { approvalId: wait.approval.id }, token, 403);
  await permit(r, g, { templates: ['hardware'], devices: ['win'] });
  await poll(r, j.id, 'cancelled');
  await r.request(jobs + '/' + j.id, undefined, token, 403);
  const restricted = await r.request(root, undefined, token);
  assert.equal(restricted.workflows.length, 0);
  assert.equal(restricted.notices.length, 0);
  await r.request(jobs + '/' + j.id + '/approve', { approvalId: wait.approval.id }, 'admin', 409);
  await r.request(grants + '/' + grant.id, { policy: p, revision: 1 }, 'admin', 409, 'PUT');
  await r.request(
    grants,
    { label: 'x', role: 'operator', hours: 1, policy: { templates: ['shell'], devices: ['win'] } },
    'admin',
    400
  );
});

test('compose parses named nodes and ordered instructions, blocks out-of-scope and ambiguous sensitive tasks', async (t) => {
  const r = await rig(t);
  for (const id of ['win', 'mac', 'phone'])
    await r.connect(id, { profiles: { dsh: { type: 'dsh', token: 'fixture' }, codex: null, agy: null } });
  const { token } = await issue(r, {
    devices: ['win', 'mac'],
    templates: ['compose', 'hardware'],
    sessions: [{ device: 'mac', agent: 'dsh', id: 'approved-thread' }],
  });
  const goal = '先检查 Windows 的内存，然后在 Mac 上整理测试报告，最后让 Windows 核对清单';
  const plan = await r.request(plans, { goal }, token);
  assert.equal(plan.template, 'compose');
  assert.deepEqual(
    plan.steps.map((s) => s.action),
    ['device.health', 'agent.execute', 'agent.execute', 'report.compose']
  );
  assert.deepEqual(
    plan.steps.map((s) => s.target),
    ['win', 'mac', 'win', 'control']
  );
  assert.equal(plan.steps[1].approval, true);
  assert.match(plan.steps[1].instruction, /整理测试报告/);
  const one = { template: 'compose', targets: ['mac'], goal: '梳理项目文档', sessionId: 'approved-thread' };
  assert.equal((await r.request(plans, one, token)).steps[0].sessionId, 'approved-thread');
  await r.request(plans, { ...one, sessionId: 'other' }, token, 403);
  await r.request(plans, { ...one, targets: ['phone'] }, token, 403);
  await r.request(plans, { goal: '让 Android 生成会议摘要' }, token, 403);
  await r.request(plans, { goal: '把 Win 上 ccSwitch 的「示例」配置复制到 Mac 的 cc Switch' }, token, 403);
  await r.request(
    plans,
    { template: 'compose', goal: '将 cc-switch 供应商配置同步到 Mac', targets: ['mac'] },
    token,
    400
  );
  await r.request(plans, { goal: '在 Mac 执行第一步，然后在 Windows 整理结果', steps: [] }, token, 400);
  await r.request(plans, { goal: '在 Windows 和 Mac 上执行修改' }, token, 400);
});

test('whole-plan approval binds preview and scope, cannot be self-approved, executes each turn once', async (t) => {
  const r = await rig(t);
  for (const id of ['win', 'mac'])
    await r.connect(id, { profiles: { codex: null, agy: null, dsh: { type: 'dsh', token: 'fixture' } } });
  const { token } = await issue(r, { devices: ['mac', 'win'], templates: ['compose'] });
  const input = { goal: '先让 Windows 整理日志，然后让 Mac 复核结果' };
  const plan = await r.request(plans, input, token);
  const body = { ...input, planHash: plan.planHash, idempotencyKey: 'ordered' };
  const j = await r.request(jobs, body, token, 201);
  const wait = await poll(r, j.id, 'waiting_human');
  const url = jobs + '/' + j.id + '/approve',
    approval = { approvalId: wait.approval.id, scope: 'plan', planHash: plan.planHash };
  await r.request(url, approval, token, 403);
  await r.request(url, { ...approval, planHash: 'x' }, 'admin', 409);
  const sent = [];
  const tasks = new Map();
  const ctx = r.service.ops.flows.ctx;
  ctx.createTask = async (input) => {
    sent.push(input);
    const task = {
      id: 'fake-' + sent.length,
      status: 'succeeded',
      finalAnswer: 'done-' + sent.length,
      finalAnswerSource: 'text',
    };
    tasks.set(task.id, task);
    return task;
  };
  ctx.getTask = (k) => tasks.get(k);
  await r.request(url, approval);
  const done = await poll(r, j.id, 'succeeded');
  assert.equal(done.planApproval.planHash, plan.planHash);
  assert.deepEqual(
    sent.map((s) => s.target),
    ['win', 'mac']
  );
  assert.match(sent[1].prompt, /done-1/);
  assert.ok(sent[0].prompt.includes('整理日志') && !sent[0].prompt.includes('复核结果'));
  assert.equal(done.steps.at(-1).result.verified, false);
  assert.equal((await r.request(jobs, body, token)).id, j.id);
  await r.request(url, approval, 'admin', 409);
  assert.equal(sent.length, 2);
});
