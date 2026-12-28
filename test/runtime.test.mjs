import test from 'node:test';
import assert from 'node:assert/strict';
import { rig, eventually } from './rig.mjs';
import http from 'node:http';

const root = 'v1/ops',
  plans = root + '/plans',
  jobs = root + '/workflows';
const preview = (fields = {}) => ({ goal: 'Sort records', template: 'runtime', ...fields });
const submit = (plan, k = 'send') => ({
  template: 'runtime',
  draftId: plan.draftId,
  planHash: plan.planHash,
  idempotencyKey: k,
});
const issue = (r, templates = ['runtime'], devices = ['win', 'mac']) =>
  r.request(
    root + '/grants',
    { role: 'operator', label: 'phone', hours: 1, policy: { templates, devices } },
    'admin',
    201
  );
const wait = (r, id, status, token) =>
  eventually(async () => {
    const x = await r.request(jobs + '/' + id, undefined, token);
    return x.status === status && x;
  });
const calc = (code = 'return [10,1,4].sort((a,b)=>a-b)', target = 'win', dependsOn = []) => ({
  action: 'data.compute',
  code,
  target,
  dependsOn,
});
const profiles = { codex: null, agy: null, dsh: { type: 'dsh', token: 'fixture' } };

async function server(t, responder, extras = {}) {
  const calls = [];
  const backend = http.createServer(async (req, res) => {
    let body = '';
    for await (const buf of req) body += buf;
    const query = JSON.parse(body);
    calls.push(query);
    const x = await responder(query, calls.length);
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        status: 'completed',
        output: [
          { type: 'reasoning', text: 'ignore me' },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(x) }] },
        ],
        usage: { input_tokens: 300, output_tokens: 80 },
      })
    );
  });
  await new Promise((ok) => backend.listen(0, '127.0.0.1', ok));
  t.after(() => backend.close());
  const r = await rig(t, {
    config: {
      runtimePlanner: {
        endpoint: 'http://127.0.0.1:' + backend.address().port + '/v1/responses',
        model: 'test/flash',
        ...extras,
      },
    },
  });
  await r.connect('win', { profiles });
  await r.connect('mac', { profiles });
  return { r, calls };
}

test('untemplated mobile goal: discover, propose once, run a DAG, compare evidence and deduplicate', async (t) => {
  const { r, calls } = await server(t, () => ({
    steps: [
      calc(),
      calc('return input.prior[0].map(n=>n*n)', 'mac', [0]),
      calc('return [1,16,100]'),
      { action: 'result.compare', dependsOn: [1, 2] },
    ],
  }));
  const { token } = await issue(r);
  const state = await r.request(root, undefined, token);
  assert.equal(state.runtime.planner, true);
  assert.ok(state.runtime.tools.includes('data.compute'));
  assert.ok(!state.runtime.tools.includes('git.inspect'));
  const p = await r.request(plans, { goal: '在 Windows 排序，然后交给 Mac 求平方并核对' }, token);
  assert.equal(p.template, 'runtime');
  assert.equal(p.planner, 'model');
  assert.ok(p.draftId && p.expiresAt > Date.now());
  assert.equal(p.steps.length, 5);
  assert.ok(!p.steps.some((s) => s.approval));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].tools, []);
  assert.equal(calls[0].store, false);
  const req = submit(p);
  await r.request(jobs, { ...req, planHash: 'x' }, token, 409);
  await r.request(jobs, req, (await issue(r)).token, 403);
  await r.request(jobs, { ...req, steps: [calc()] }, token, 400);
  const j = await r.request(jobs, req, token, 201);
  const done = await wait(r, j.id, 'succeeded', token);
  assert.deepEqual(done.steps[1].result.value, [1, 16, 100]);
  assert.equal(done.steps.at(-1).result.comparisons, 1);
  assert.equal(done.steps.at(-1).result.verified, false);
  assert.equal(done.steps.at(-1).result.evidence.length, 4);
  assert.equal((await r.request(jobs, req, token)).id, j.id);
  await r.request(jobs, submit(p, 'duplicate'), token, 409);
  assert.equal(calls.length, 1);
});

test('Flash three-step plan binds its sole dependency by position before preview and dispatch', async (t) => {
  const steps = [
    calc('return [22,9,3,14].sort((a,b)=>a-b);'),
    calc('return input.prior[0].slice(0,3);', 'mac', [0]),
    calc('return input.prior[1].reduce((s,x)=>s+x,0);', 'win', [1]),
  ];
  const { r, calls } = await server(t, () => ({ steps }), { model: 'deepseek-v4.1-flash' });
  const { token } = await issue(r);
  const p = await r.request(plans, preview({ planner: 'model' }), token);
  assert.equal(p.planner, 'model');
  assert.deepEqual(p.steps[2].dependsOn, [1]);
  assert.equal(p.steps[2].code, 'return input.prior[0].reduce((s,x)=>s+x,0);');
  const j = await r.request(jobs, submit(p), token, 201);
  const done = await wait(r, j.id, 'succeeded', token);
  assert.equal(done.steps[2].result.value, 26);
  assert.equal(done.steps[2].code, p.steps[2].code);
  const explicit = await r.request(plans, preview({ steps }), token);
  assert.equal(explicit.steps[2].code, steps[2].code);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'deepseek-v4.1-flash');
});

test('model input binding leaves strings, optional reads and multiple dependencies intact', async (t) => {
  const steps = [
    calc(),
    calc('return input.prior[0].slice(1)', 'mac', [0]),
    calc("return 'input.prior[1].length'", 'win', [1]),
    calc('return input.prior[1]?.length ?? 0', 'mac', [1]),
    calc('return input.prior[1].length', 'win', [1, 0]),
    calc('return input.prior[2].length', 'mac', [1]),
  ];
  const { r } = await server(t, () => ({ steps }));
  const { token } = await issue(r);
  const p = await r.request(plans, preview({ planner: 'model' }), token);
  assert.deepEqual(p.steps.slice(0, -1).map((s) => s.code), steps.map((s) => s.code));
});

test('no arbitrary terminal or device, hidden write or bogus dependency can be smuggled in a proposal', async (t) => {
  const r = await rig(t);
  await r.connect('win', { profiles });
  await r.connect('mac', { profiles });
  const basic = await issue(r, ['hardware'], ['win']);
  const { token } = await issue(r, ['runtime'], ['win']);
  await r.request(plans, preview(), basic.token, 403);
  await r.request(plans, preview({ steps: [calc('return 1', 'mac')] }), token, 403);
  await r.request(plans, preview({ steps: [{ action: 'device.health', target: 'win' }] }), token, 403);
  await r.request(plans, preview({ steps: [{ action: 'model.reply', answer: 'fake' }] }), token, 400);
  for (const s of [
    { ...calc(), command: 'foo' },
    { ...calc(), dependsOn: [0] },
    { action: 'shell.exec', target: 'win' },
    { ...calc(), approval: false },
    { action: 'inbox.accept', target: 'win' },
  ])
    await r.request(plans, preview({ steps: [s] }), token, 400);
  await r.request(plans, preview({ sessionId: 'unbound', targets: ['win'] }), token, 403);
  await r.request(plans, preview({ goal: 'copy ccSwitch config' }), token, 400);
  await r.request(jobs, preview({ idempotencyKey: 'no-preview' }), token, 400);
  await r.request('tasks', { target: 'win', kind: 'command', command: 'echo hello' }, token, 401);
  const p = await r.request(plans, preview({ goal: '打开本机编辑器创建草稿' }), token);
  assert.equal(p.steps[0].action, 'agent.execute');
  assert.equal(p.steps[0].approval, true);
  const j = await r.request(jobs, submit(p), token, 201);
  const a = await wait(r, j.id, 'waiting_human', token);
  assert.equal(a.steps[0].taskId, undefined);
  await r.request(jobs + '/' + j.id + '/approve', { approvalId: a.approval.id }, token, 403);
  await r.request(jobs + '/' + j.id + '/cancel', {}, token);
});

test('planner cannot grant itself tools and sees no credential material, files, memories or paths', async (t) => {
  const { r, calls } = await server(t, (_, n) =>
    n === 1 ? { steps: [{ ...calc(), approval: false }] } : { steps: [calc('return input.text.length')] }
  );
  const { token } = await issue(r);
  const p = await r.request(plans, preview(), token);
  assert.equal(p.planner, 'fallback');
  assert.ok(p.steps[0].approval);
  assert.ok(p.warning);
  const file = (
    await r.request(
      root + '/uploads',
      {
        files: [
          { name: 'secret-filename.txt', dataBase64: Buffer.from('private-content').toString('base64') },
        ],
      },
      token,
      201
    )
  ).files[0];
  const input = preview({ fileId: file.fileId, goal: '计算附件长度' });
  await r.request(plans, input, (await issue(r)).token, 403);
  const p2 = await r.request(plans, input, token);
  const req = submit(p2, 'file');
  const body = JSON.stringify(calls);
  for (const x of ['secret-filename', 'private-content', file.fileId, token, 'fixture', r.dir])
    assert.ok(!body.includes(x));
  const j = await r.request(jobs, req, token, 201);
  const done = await wait(r, j.id, 'succeeded', token);
  assert.equal(done.steps[0].result.value, 15);
});

test('revoked and expired drafts, mismatched comparisons and untrusted result labels fail closed', async (t) => {
  const r = await rig(t);
  await r.connect('win');
  const { token, grant } = await issue(r, ['runtime'], ['win']);
  const cmd = preview({ steps: [calc(), calc('return 1'), { action: 'result.compare', dependsOn: [0, 1] }] });
  const j = await r.request(jobs, submit(await r.request(plans, cmd, token)), token, 201);
  const end = await wait(r, j.id, 'failed', token);
  assert.equal(end.steps[2].error, 'comparison_failed');
  const p = await r.request(plans, cmd, token);
  const db = r.service.ops.ledger;
  const doc = db.get('draft', p.draftId);
  db.save('draft', { ...doc, expiresAt: Date.now() - 100 });
  await r.request(jobs, submit(p, 'expire'), token, 409);
  const old = await r.request(plans, cmd, token);
  await r.request(root + '/grants/' + grant.id, { revision: 1, policy: grant.policy }, 'admin', 200, 'PUT');
  await r.request(jobs, submit(old, 'changed'), token, 403);
});

test('explicit device binding and offline model preserve the full goal, using a single privileged approval', async (t) => {
  const { r } = await server(t, () => ({ steps: [calc('return 1', 'mac')] }));
  const p = await r.request(plans, preview({ goal: 'Windows 帮我绘制星图' }));
  assert.equal(p.steps[0].target, 'win');
  assert.equal(p.planner, 'fallback');
  assert.equal(p.steps[0].instruction, p.goal);
  const s = await r.request(
    plans,
    preview({ goal: '核对 Windows 上的内容', targets: ['win'], sessionId: 'thread-123' })
  );
  assert.equal(s.steps[0].sessionId, 'thread-123');
  assert.ok(s.steps[0].approval);
});

test('the planner cannot grant itself native approval or opt in a preview while processing it', async t => {
  let release;
  const gate = new Promise(ok => { release = ok; });
  const { r, calls } = await server(t, async (_, n) => {
    if (n === 1) await gate;
    if (n === 5) return { steps: [{ action: 'agent.execute', target: 'win', instruction: '检查项目', approvalMode: 'auto' }] };
    return { steps: [{
      action: 'agent.execute', target: 'win',
      instruction: n === 3 ? '查看目录后删除旧文件' : '检查项目结构',
    }] };
  });
  const request = { template: 'runtime', goal: '帮我检查 Windows 项目结构' };
  const old = r.request(plans, request, 'admin', 409);
  try {
    await eventually(() => calls.length === 1);
    await r.request(root + '/approvals', { owner: 'admin', revision: 0, enabled: true });
  } finally {
    release();
  }
  assert.equal((await old).error.code, 'approval_changed');
  const ordinary = await r.request(plans, request);
  assert.equal(ordinary.planner, 'model');
  assert.equal(ordinary.steps[0].approvalMode, 'auto');
  const altered = await r.request(plans, request);
  assert.equal(altered.steps[0].approvalReason, 'sensitive');
  const ambiguous = await r.request(plans, { ...request, goal: 'Windows 随便弄下' });
  assert.equal(ambiguous.steps[0].approvalReason, 'uncertain');
  const injected = await r.request(plans, request);
  assert.equal(injected.planner, 'fallback');
  assert.equal(injected.steps[0].approvalReason, 'planner_fallback');
  assert.equal(calls.length, 5);
  assert.equal((await r.request(root)).workflows.length, 0);
});
