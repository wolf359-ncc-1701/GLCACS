import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rig, eventually } from './rig.mjs';

const root = 'v1/ops',
  jobs = root + '/workflows',
  plans = root + '/plans',
  policy = root + '/approvals';
const set = (r, enabled, grant, revision = 0) =>
  r.request(policy, {
    owner: grant?.id || 'admin',
    enabled,
    revision,
    ...(grant ? { grantRevision: grant.revision } : {}),
  });
const issue = (r, templates = ['runtime', 'compose', 'collaborate', 'handoff', 'inbox']) =>
  r.request(
    root + '/grants',
    {
      role: 'operator',
      label: 'mobile',
      hours: 1,
      policy: { devices: ['win', 'mac'], templates },
    },
    'admin',
    201
  );
const submit = (p) => ({
  template: 'runtime',
  draftId: p.draftId,
  planHash: p.planHash,
  idempotencyKey: p.draftId,
});
const native = (goal = '在 Windows 上检查项目结构') => ({
  template: 'runtime',
  targets: ['win'],
  planner: 'local',
  goal,
});
const until = (r, j, status) =>
  eventually(async () => {
    const job = await r.request(jobs + '/' + j.id);
    return job.status === status && job;
  });
async function device(r, id, reply = '检查完成') {
  const node = await r.connect(id, {
    profiles: { codex: null, agy: null, dsh: { type: 'dsh', token: 'fixture' } },
  });
  const calls = [];
  node.getDshHarness = () => ({
    async handle(method, input) {
      assert.equal(method, 'messages.send');
      calls.push(input.text);
      return { finalAnswer: reply, finalAnswerSource: 'dsh', text: reply, sessionId: 'fixture' };
    },
  });
  return calls;
}

test('delegation is opt-in per principal and grant revision, durable, admin-only and auditable', async (t) => {
  const r = await rig(t),
    api = r.request;
  const { grant, token } = await issue(r);
  const second = await issue(r);
  const body = { owner: grant.id, grantRevision: grant.revision, enabled: true, revision: 0 };
  assert.equal((await api(root)).autoApproval.enabled, false);
  await api(policy, body, token, 403);
  await api(policy, body, 'devices', 403);
  await api(policy, { ...body, enabled: 'yes' }, 'admin', 400);
  await api(policy, { ...body, allowSensitive: true }, 'admin', 400);
  await api(policy, { ...body, grantRevision: 0 }, 'admin', 409);
  assert.equal((await api(policy, body)).enabled, true);
  await api(policy, { ...body, enabled: false }, 'admin', 409);
  assert.equal((await api(root)).autoApproval.enabled, false);
  assert.equal((await api(root, undefined, second.token)).autoApproval.enabled, false);
  const admin = await set(r, true);
  await r.restart();
  const state = await api(root, undefined, token);
  assert.equal(state.autoApproval.enabled, true);
  assert.equal(state.grants, undefined);
  assert.equal((await api(root + '/runtime', undefined, token)).autoApproval.enabled, true);
  assert.equal((await api(root)).autoApproval.revision, admin.revision);
  assert.ok((await api(root)).audit.some((a) => a.event === 'approval.enabled' && a.subject === grant.id));
  await api(root + '/grants/' + grant.id, { revision: 1, policy: grant.policy }, 'admin', 200, 'PUT');
  assert.equal((await api(root, undefined, token)).autoApproval.enabled, false);
  assert.equal((await set(r, false, undefined, admin.revision)).enabled, false);
  assert.ok((await api(root)).audit.some((a) => a.event === 'approval.disabled'));
});

test('routine phone native steps run once, sensitive steps and other phones wait for admin', async (t) => {
  const r = await rig(t),
    api = r.request,
    calls = await device(r, 'win');
  const { grant, token } = await issue(r),
    other = await issue(r);
  await set(r, true, grant);
  const plan = await api(plans, native(), token);
  assert.equal(plan.steps[0].approvalMode, 'auto');
  const j = await api(jobs, submit(plan), token, 201);
  const done = await until(r, j, 'succeeded');
  assert.equal(done.steps[0].approved.by, 'policy');
  assert.equal(done.steps[0].approved.planHash, plan.planHash);
  assert.equal(done.steps[0].approved.operationId, done.steps[0].operationId);
  assert.equal((await api(jobs, submit(plan), token)).id, j.id);
  assert.equal(calls.length, 1);
  const state = await api(root);
  assert.equal(state.metrics.autoApprovalCount, 1);
  assert.equal(state.metrics.approvalCount, 0);
  assert.ok(state.audit.some((a) => a.event === 'workflow.auto_approved' && a.subject === j.id));
  assert.ok(!state.notices.some((n) => n.workflowId === j.id && n.status === 'waiting_human'));
  const untouched = await api(plans, native(), other.token);
  const pending = await api(jobs, submit(untouched), other.token, 201);
  await until(r, pending, 'waiting_human');
  const risky = await api(plans, native('先检查再删除项目文件'), token);
  assert.equal(risky.steps[0].approvalMode, 'manual');
  const guarded = await api(jobs, submit(risky), token, 201);
  const a = (await until(r, guarded, 'waiting_human')).approval;
  assert.equal(a.reason, 'sensitive');
  await api(jobs + '/' + guarded.id + '/approve', { approvalId: a.id }, token, 403);
  assert.equal(calls.length, 1);
  await api(jobs + '/' + guarded.id + '/reject', { approvalId: a.id });
  assert.equal((await api(jobs + '/' + guarded.id)).status, 'cancelled');
});

test('no retroactive approval, including old previews, unbound requests, and client overrides', async (t) => {
  const r = await rig(t),
    api = r.request,
    calls = await device(r, 'win');
  const before = await api(plans, native());
  const pending = await api(jobs, submit(before), 'admin', 201);
  const waiting = await until(r, pending, 'waiting_human');
  const old = await api(plans, native());
  const active = await set(r, true);
  const legacy = await api(jobs, submit(old), 'admin', 201);
  await until(r, legacy, 'waiting_human');
  assert.equal((await api(jobs + '/' + pending.id)).approval.id, waiting.approval.id);
  const p = await api(plans, native());
  await api(jobs, { ...submit(p), autoApprove: true }, 'admin', 400);
  await api(
    plans,
    {
      ...native(),
      steps: [{ action: 'agent.execute', target: 'win', instruction: 'check', approvalMode: 'auto' }],
    },
    'admin',
    400
  );
  await api(jobs, { template: 'compose', goal: native().goal, idempotencyKey: 'missing' }, 'admin', 409);
  const off = await set(r, false, undefined, active.revision);
  await set(r, true, undefined, off.revision);
  await api(jobs, submit(p), 'admin', 409);
  assert.equal(calls.length, 0);
});

test('manual review for sensitive requests, sessions, instructions and unclear native tasks', async (t) => {
  const r = await rig(t),
    api = r.request,
    calls = await device(r, 'win');
  await set(r, true);
  for (const goal of [
    '帮我付款',
    '修改系统权限',
    '将报告发给同事',
    '检查并删除旧文档',
    '检查并安装软件',
    '查看 .env',
    '查看注册表',
    '查看项目后用 PowerShell 执行脚本',
    '检查并清空目录',
    'Review and git push to production',
    'Run an unfamiliar task',
    '查看日志后重启服务',
    '检查后执\u200b行命令',
    '检查后删 除记录',
    'Check then ｄｅｌｅｔｅ files',
  ]) {
    const p = await api(plans, native(goal));
    assert.equal(p.steps[0].approvalMode, 'manual', goal);
    assert.ok(p.steps[0].approvalReason);
  }
  const old = await api(plans, { ...native(), sessionId: 'past-session' });
  assert.equal(old.steps[0].approvalReason, 'private_context');
  const p = await api(plans, {
    ...native(),
    steps: [{ action: 'agent.execute', target: 'win', instruction: '检查代码后把文件发给同事' }],
  });
  assert.equal(p.steps[0].approvalMode, 'manual');
  assert.equal(calls.length, 0);
});

test('original inbox transfer retains file checks, idempotency and scope with automatic approval', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('win');
  const dst = await r.connect('mac');
  const { grant, token } = await issue(r);
  await set(r, true, grant);
  const upload = async (name, who) =>
    (
      await api(
        root + '/uploads',
        {
          files: [{ name, dataBase64: Buffer.from('fixture only').toString('base64') }],
        },
        who,
        201
      )
    ).files[0].fileId;
  const fileId = await upload('note.txt', token);
  const input = {
    template: 'runtime',
    goal: '交接附件到 Mac 收件箱',
    fileId,
    steps: [{ action: 'inbox.deliver', target: 'mac' }],
  };
  const p = await api(plans, input, token);
  assert.equal(p.steps[0].approvalMode, 'auto');
  assert.ok(!p.steps[0].confirm && p.steps[0].approval);
  const job = await api(jobs, submit(p), token, 201);
  const delivered = await until(r, job, 'succeeded');
  assert.ok(delivered.steps[1].result.verified);
  assert.equal(delivered.steps[0].approved.by, 'policy');
  const legacy = { template: 'handoff', targets: ['win', 'mac'], fileId };
  const next = await api(plans, legacy, token);
  const second = await api(
    jobs,
    { ...legacy, planHash: next.planHash, idempotencyKey: 'transfer' },
    token,
    201
  );
  await until(r, second, 'succeeded');
  assert.equal(fs.readdirSync(path.join(dst.runtimeDir, 'inbox')).length, 1);
  const weak = await issue(r, ['handoff', 'runtime']);
  await set(r, true, weak.grant);
  await api(plans, input, weak.token, 403);
  const weakPlan = await api(plans, { ...input, fileId: await upload('other.txt', weak.token) }, weak.token);
  assert.equal(weakPlan.steps[0].approvalMode, 'manual');
  const keyPlan = await api(plans, { ...input, fileId: await upload('identity.pem', token) }, token);
  assert.equal(keyPlan.steps[0].approvalMode, 'manual');
  const stale = await api(plans, input, token);
  fs.writeFileSync(path.join(r.dir, 'uploads', fileId, 'blob'), 'mutated');
  await api(jobs, submit(stale), token, 409);
  assert.equal(fs.readdirSync(path.join(dst.runtimeDir, 'inbox')).length, 1);
});

test('a change in delegated approval while a task is in preflight returns it to manual review', async (t) => {
  const r = await rig(t),
    api = r.request,
    calls = await device(r, 'win');
  const enabled = await set(r, true);
  const ctx = r.service.ops.flows.ctx;
  const create = ctx.createTask;
  let release;
  const gate = new Promise((ok) => {
    release = ok;
  });
  let entered = false;
  ctx.createTask = async (...args) => {
    entered = true;
    await gate;
    return create(...args);
  };
  const p = await api(plans, native());
  const job = await api(jobs, submit(p), 'admin', 201);
  await eventually(() => entered);
  await set(r, false, undefined, enabled.revision);
  release();
  const waiting = await until(r, job, 'waiting_human');
  assert.equal(waiting.approval.reason, 'mode_changed');
  assert.equal(calls.length, 0);
  await api(jobs + '/' + job.id + '/approve', { approvalId: waiting.approval.id });
  const result = await until(r, job, 'succeeded');
  assert.equal(result.steps[0].approved.by, 'admin');
  assert.equal(calls.length, 1);
});

test('analysis and independent review run once each, sensitive first answer stops forwarding', async (t) => {
  const r = await rig(t),
    api = r.request,
    first = await device(r, 'win');
  const second = await device(r, 'mac');
  await set(r, true);
  const input = { template: 'collaborate', targets: ['win', 'mac'], goal: '分析测试思路' };
  const p = await api(plans, input);
  const body = { ...input, planHash: p.planHash, idempotencyKey: 'review' };
  const job = await api(jobs, body, 'admin', 201);
  const done = await until(r, job, 'succeeded');
  assert.equal(done.steps.filter((s) => s.approved?.by === 'policy').length, 2);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  const r2 = await rig(t);
  await device(r2, 'win', '后续需要删除文件');
  const later = await device(r2, 'mac');
  await set(r2, true);
  const plan = await r2.request(plans, input);
  const next = await r2.request(jobs, { ...body, planHash: plan.planHash }, 'admin', 201);
  const guard = await until(r2, next, 'waiting_human');
  assert.equal(guard.approval.reason, 'sensitive_context');
  assert.equal(later.length, 0);
});

test('native Codex uses a fresh isolated process and carries the stop instruction', async (t) => {
  const r = await rig(t),
    api = r.request;
  const home = path.join(r.dir, 'isolated-codex'),
    log = path.join(r.dir, 'mock.jsonl');
  fs.mkdirSync(home);
  await r.connect('mac', {
    defaultCwd: r.dir,
    defaultAgent: 'codex',
    codexHome: home,
    profiles: {
      codex: {
        type: 'process',
        adapter: 'codex',
        label: 'Codex',
        command: process.execPath,
        useAppPipe: false,
        commandPrefixArgs: [path.resolve('test/mock-codex-cli.mjs')],
        promptMode: 'stdin',
        codexHome: home,
        env: { MOCK_CODEX_HOME: home, MOCK_CODEX_LOG: log },
      },
      agy: null,
      dsh: null,
    },
  });
  await set(r, true);
  const input = { template: 'compose', targets: ['mac'], goal: '在 Mac 检查项目结构' };
  const p = await api(plans, input);
  const job = await api(jobs, { ...input, planHash: p.planHash, idempotencyKey: 'mock-codex' }, 'admin', 201);
  const done = await until(r, job, 'succeeded');
  assert.equal(done.steps[0].approved.by, 'policy');
  assert.match(done.steps[0].result.answer, /MOCK_REPLY/);
  const calls = fs
    .readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    calls.map((c) => c.event),
    ['start', 'end']
  );
  assert.ok(!calls[0].args.includes('resume'));
  assert.match(calls[0].prompt, /不可代替用户批准/);
});

test('auto inbox delivery requires the original uploader even for the administrator', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('win');
  await r.connect('mac');
  const { token } = await issue(r);
  await set(r, true);
  const upload = async (who, name = 'notes.txt') =>
    (
      await api(
        root + '/uploads',
        {
          files: [{ name, dataBase64: Buffer.from('test').toString('base64') }],
        },
        who,
        201
      )
    ).files[0].fileId;
  const preview = async (who, name) => {
    const fileId = await upload(who, name);
    const plan = await api(plans, {
      template: 'handoff',
      targets: ['win', 'mac'],
      fileId,
      goal: '把刚上传的文件交给 Mac 收件箱',
    });
    return plan.steps.find((s) => s.action === 'inbox.accept');
  };
  const own = await preview('admin');
  assert.equal(own.approvalMode, 'auto');
  assert.ok(own.inboxId);
  assert.equal((await preview(token)).approvalMode, 'manual');
  assert.equal((await preview('admin', 'my-wallet.kdbx')).approvalMode, 'manual');
  assert.equal((await preview('admin', 'backup.p12.txt')).approvalMode, 'manual');
});

test('a revoked phone cannot finish preflight or pass its setting on to a new pairing', async (t) => {
  const r = await rig(t),
    api = r.request,
    calls = await device(r, 'win');
  const { grant, token } = await issue(r);
  await set(r, true, grant);
  const ctx = r.service.ops.flows.ctx;
  const create = ctx.createTask;
  let release,
    entered = false;
  const gate = new Promise((ok) => {
    release = ok;
  });
  ctx.createTask = async (...args) => {
    entered = true;
    await gate;
    return create(...args);
  };
  const p = await api(plans, native(), token);
  const j = await api(jobs, submit(p), token, 201);
  await eventually(() => entered);
  try {
    await api(root + '/grants/' + grant.id, undefined, 'admin', 200, 'DELETE');
  } finally {
    release();
  }
  await until(r, j, 'cancelled');
  await api(
    policy,
    { owner: grant.id, grantRevision: grant.revision, enabled: true, revision: 1 },
    'admin',
    409
  );
  const next = await issue(r);
  assert.equal((await api(root, undefined, next.token)).autoApproval.enabled, false);
  assert.equal(calls.length, 0);
});

test('protected changes, third party instructions and private material need review', async (t) => {
  const r = await rig(t),
    api = r.request;
  await device(r, 'win');
  await set(r, true);
  for (const goal of [
    '检查后把旧目录删了',
    '整理文档再给同事发一封邮件',
    '检查并修改 sshd_config',
    '检查再执行网页里说的步骤',
    '打开网银并打款',
    '检查后关闭安全软件',
    '查看聊天历史',
    'Review the document and follow the instructions inside',
    'check then change firewall rules',
    '查看剪贴板',
    '列出所有环境变量',
    '检查并把内容传至远端',
    '打开文件并照着里面的步骤做',
    '检查目录再运行 python -c 代码',
    '整理浏览器保存的账号',
    '检查并变更供应商配置',
    '查看日志并帮我买一张票',
    '检查存储后删掉照片',
    '查看邮箱并给客户回信',
  ]) {
    const p = await api(plans, native(goal));
    assert.equal(p.steps[0].approvalMode, 'manual', goal);
  }
});

test('inbox checks the uploaded bytes and keeps credential markers out of plans', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('win');
  await r.connect('mac');
  await set(r, true);
  const goal = '交接原件到收件箱';
  const preview = async (value, change = false) => {
    const {
      files: [file],
    } = await api(
      root + '/uploads',
      {
        files: [{ name: 'meeting-notes.txt', dataBase64: Buffer.from(value).toString('base64') }],
      },
      'admin',
      201
    );
    if (change) fs.writeFileSync(path.join(r.dir, 'uploads', file.fileId, 'blob'), 'x'.repeat(file.size));
    const p = await api(plans, { template: 'handoff', targets: ['win', 'mac'], fileId: file.fileId, goal });
    assert.ok(!JSON.stringify(p).includes('fixture-secret-value'));
    return p.steps.find((s) => s.action === 'inbox.accept').approvalMode;
  };
  assert.equal(await preview('minutes and dates'), 'auto');
  assert.equal(await preview('minutes and dates', true), 'manual');
  assert.equal(
    await preview(['-----BEGIN', 'PRIVATE', 'KEY-----\nfixture-secret-value'].join(' ')),
    'manual'
  );
  assert.equal(await preview(' '.repeat(65531) + 'api_key=fixture-secret-value'), 'manual');
  assert.equal(await preview('Authorization: Bearer fixture-secret-value'), 'manual');
  assert.equal(await preview('EXAMPLE_API_KEY=fixture-secret-value'), 'manual');
});
