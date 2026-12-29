import { isDeepStrictEqual } from 'node:util';
import { publicName } from '../bridge/network.mjs';
import { can, current, sessionKey, visible, inboxRights } from './access.js';
import { artifact } from './artifacts.js';
import { mentions, migrationIntent } from './compose.js';
import { clean, hash, id, requireValue, sensorName } from './ledger.js';
import { plannerSettings, propose } from './runtime-model.js';
import { approvalFor, bindApprovals, ownThread } from './approvals.js';

const object = (x) => x && typeof x === 'object' && !Array.isArray(x);
const only = (item, keys, code = 'invalid_proposal') =>
  requireValue(object(item) && Object.keys(item).every((k) => keys.includes(k)), code);
const sensitive =
  /密钥|口令|令牌|凭据|私钥|密码|登录态|信用卡|api[_ -]?key|password|private[_ -]?key|bearer |access[_ -]?token|cookie|\.ssh\b/i;
// This only skips planning for obvious physical changes. Permissions are assigned by action below.
const nativeIntent =
  /(?:删除|清空).{0,30}(?:文件|目录|数据[库盘]|磁盘|项目|仓库|账号|记录|邮件)|转账|下单购买|付款|提权|卸载|格式化磁盘|公开发布|发送邮件|修改权限|\bsudo\b|\brm\s+-|\brunas\b/i;
const profiles = (n) =>
  (n.profiles || []).filter(
    (p) => ['dsh', 'codex', 'agy', 'agy-app'].includes(p.name) && (p.available || p.pipeAlive)
  );
const eligible = (n) => n.online && n.identity === 'individual';
const capabilities = {
  'network.check': 'network',
  'data.compute': 'runtime',
  'device.health': 'hardware',
  'git.inspect': 'git',
  'artifact.inspect': 'verify',
};
const allowed = (user, name) => Object.hasOwn(capabilities, name) && can(user, capabilities[name]);
const supports = (node, key) =>
  key === 'agent.execute' ? profiles(node).length > 0 : node.capabilities.includes(key);
const stepsOf = (nodes, user) =>
  nodes.map((n) => ({
    id: n.id,
    platform: n.platform,
    tools: [
      ...n.capabilities.filter((k) => allowed(user, k)),
      ...(can(user, 'handoff') &&
      n.capabilities.includes('inbox.accept') &&
      n.capabilities.includes('inbox.receipt')
        ? ['inbox.deliver']
        : []),
      ...(profiles(n).length ? ['agent.execute'] : []),
    ],
    ...(can(user, 'git') && n.projects.length ? { projects: n.projects } : {}),
  }));

const toolFields = {
  'device.health': [],
  'artifact.inspect': [],
  'git.inspect': ['projectId'],
  'network.check': ['host'],
  'data.compute': ['code'],
  'agent.execute': ['instruction'],
  'inbox.deliver': [],
  'result.compare': ['dependsOn'],
  'model.reply': ['answer'],
};
export function runtimeView(user, ctx) {
  if (!can(user, 'runtime')) return null;
  const settings = plannerSettings(ctx.config);
  const nodes = stepsOf(
    ctx.devicesView().devices.filter((n) => eligible(n) && visible(user, n.id)),
    user
  );
  const tools = new Set(nodes.flatMap((n) => n.tools));
  if (tools.has('data.compute')) tools.add('result.compare');
  if (settings) tools.add('model.reply');
  const schemas = Object.fromEntries(
    [...tools].map((action) => [
      action,
      {
        fields: toolFields[action],
        target: ['result.compare', 'model.reply'].includes(action) ? 'control' : 'device',
        access:
          action === 'agent.execute'
            ? 'approval'
            : action === 'model.reply'
              ? 'planner_only'
              : action === 'inbox.deliver'
                ? user.role === 'operator' && can(user, 'inbox')
                  ? 'confirm'
                  : 'approval'
                : 'direct',
      },
    ])
  );
  return {
    planner: !!settings,
    model: settings?.model || null,
    tools: [...tools],
    schemas,
    nodes,
    services: Object.keys(namedServices(user, ctx)),
  };
}

function nativeStep(node, instruction, dependsOn, user, sessionId, agent, continuation) {
  if (continuation) sessionId = continuation.sessionId;
  if (sessionId) requireValue(sessionKey(sessionId), 'invalid_session_target');
  const bound =
    !continuation &&
    sessionId &&
    user.policy?.sessions?.find((s) => s.device === node.id && s.id === sessionId);
  requireValue(!sessionId || user.role === 'admin' || bound || continuation, 'insufficient_scope', 403);
  requireValue(!bound || !agent || bound.agent === agent, 'insufficient_scope', 403);
  const profile = profiles(node).find(
    (p) => (!bound || p.name === bound.agent) && (!agent || p.name === agent)
  );
  requireValue(profile, 'agent_unavailable', 409);
  if (sessionId && profile.name === 'codex')
    requireValue(/^1\.([1-9]\d*)\.|^[2-9]\d*\./.test(node.version), 'session_pin_unavailable', 409);
  return {
    action: 'agent.execute',
    target: node.id,
    agent: profile.name,
    ...(agent ? { direct: true } : {}),
    ...(continuation ? { previousWorkflowId: continuation.id } : {}),
    dependsOn,
    instruction: clean(instruction, 3000),
    approval: true,
    risk: 'native',
    ...(sessionId ? { sessionId } : {}),
  };
}

function namedServices(user, ctx) {
  if (!can(user, 'network')) return {};
  return Object.fromEntries(
    Object.entries(ctx.config?.runtimeServices || {}).filter(
      ([k, v]) => /^[a-z][a-z0-9_-]{0,39}$/.test(k) && publicName(v)
    )
  );
}
function serviceHost(key, { goal, services }) {
  requireValue(typeof key === 'string' && key.length <= 253, 'invalid_service');
  const name = key.toLowerCase();
  const tokens = goal.toLowerCase().match(/[a-z0-9_@.-]+/g) || [];
  requireValue(tokens.includes(name), 'invalid_service');
  const host = Object.hasOwn(services, name) ? services[name] : name;
  requireValue(publicName(host), 'invalid_service');
  return host;
}

// Some planners index prior by step ID. Only correct a direct, otherwise invalid
// dereference of the sole declared dependency, before the preview is hashed.
function bindModelInput(code, dependsOn) {
  if (dependsOn.length !== 1 || dependsOn[0] === 0) return code;
  return code.replace(
    /^(return[ \t]+input\.prior\s*\[\s*)([1-9]\d*)(?=\s*\]\s*(?:\.|\[))/,
    (match, prefix, index) => (Number(index) === dependsOn[0] ? prefix + '0' : match)
  );
}

function compile(raw, env, model = false) {
  const { pool, all, user, file, named } = env;
  requireValue(Array.isArray(raw) && raw.length >= 1 && raw.length <= 8, 'invalid_proposal');
  const out = [];
  for (const s of raw) {
    const base = ['action', 'target', 'dependsOn'];
    requireValue(object(s) && typeof s.action === 'string', 'invalid_proposal');
    const { action, dependsOn = [] } = s;
    requireValue(
      Array.isArray(dependsOn) &&
        new Set(dependsOn).size === dependsOn.length &&
        dependsOn.every((i) => Number.isInteger(i) && i >= 0 && i < out.length),
      'invalid_dependencies'
    );
    if (action === 'result.compare') {
      only(s, base);
      requireValue(
        (s.target === undefined || s.target === 'control') &&
          dependsOn.length === 2 &&
          dependsOn.every((i) => out[i].action === 'data.compute'),
        'invalid_comparison'
      );
      out.push({ action, target: 'control', dependsOn, risk: 'isolated' });
      continue;
    }
    if (action === 'model.reply') {
      only(s, [...base, 'answer']);
      requireValue(
        model && !file && !env.pinned && raw.length === 1 && (!s.target || s.target === 'control'),
        'invalid_proposal'
      );
      out.push({ action, target: 'control', dependsOn, answer: clean(s.answer, 12000), risk: 'text' });
      continue;
    }
    if (action === 'inbox.deliver') {
      only(s, base);
      requireValue(can(user, 'handoff'), 'insufficient_scope', 403);
      requireValue(
        file && s === raw.at(-1) && out.every((x) => x.action === 'artifact.inspect'),
        'invalid_delivery'
      );
      const node = pool.find((n) => n.id === s.target);
      requireValue(
        node && eligible(node) && supports(node, 'inbox.accept') && supports(node, 'inbox.receipt'),
        'destination_not_ready',
        409
      );
      out.push({
        action: 'inbox.accept',
        target: s.target,
        dependsOn: out.map((_, i) => i),
        risk: 'inbox',
        ...inboxRights(user, s.target, file),
      });
      out.push({ action: 'inbox.receipt', target: s.target, dependsOn: [out.length - 1], risk: 'read' });
      continue;
    }
    requireValue(action === 'agent.execute' || Object.hasOwn(capabilities, action), 'invalid_proposal');
    requireValue(action === 'agent.execute' || allowed(user, action), 'insufficient_scope', 403);
    const target = s.target || (pool.length === 1 ? pool[0].id : undefined);
    requireValue(typeof target === 'string' && all.some((n) => n.id === target), 'invalid_targets');
    requireValue(visible(user, target), 'insufficient_scope', 403);
    const node = pool.find((n) => n.id === target);
    requireValue(node && eligible(node) && supports(node, action), 'capability_changed', 409);
    if (action === 'agent.execute') {
      only(s, [...base, 'instruction']);
      requireValue(
        !migrationIntent(s.instruction) && !sensitive.test(s.instruction),
        'sensitive_goal_requires_adapter'
      );
      out.push(nativeStep(node, s.instruction, dependsOn, user));
      continue;
    }
    const step = { action, target, dependsOn, risk: action === 'data.compute' ? 'isolated' : 'read' };
    if (action === 'network.check') {
      only(s, [...base, 'host']);
      requireValue(!out.some((o) => o.action === action) && !dependsOn.length, 'invalid_service');
      step.args = { host: serviceHost(s.host, env) };
    } else if (action === 'data.compute') {
      only(s, [...base, 'code']);
      const code = clean(s.code, 6000);
      step.code = model ? bindModelInput(code, dependsOn) : code;
      requireValue(dependsOn.length || !file || file.size <= 98304, 'compute_file_too_large', 413);
    } else if (action === 'git.inspect') {
      only(s, [...base, 'projectId']);
      requireValue(
        sensorName(s.projectId) && node.projects.includes(s.projectId),
        'no_registered_project',
        409
      );
      step.args = { projectId: s.projectId };
    } else {
      only(s, base);
      if (action === 'artifact.inspect') requireValue(file, 'unknown_file');
      else step.args = {};
    }
    out.push(step);
  }
  requireValue(
    named.every((d) => out.some((s) => s.target === d.id)),
    'device_mismatch',
    409
  );
  return out;
}

export class Runtime {
  constructor(ctx, db) {
    this.ctx = ctx;
    this.db = db;
    this.busy = new Set();
    this.abort = new AbortController();
  }
  close() {
    this.abort.abort();
  }
  prune(now = Date.now()) {
    for (const x of this.db.list('draft')) if (x.expiresAt <= now) this.db.remove('draft', x.id);
  }
  async ask(user, settings, facts) {
    const owner = user.id;
    const db = this.db;
    const hour = Math.floor(Date.now() / 3600000);
    const meter = db.get('modelBudget', owner);
    const count = meter?.hour === hour ? meter.count : 0;
    requireValue(
      !this.busy.has(owner) && this.busy.size < 3 && count < settings.maxCallsPerHour,
      'planner_limit',
      429
    );
    this.busy.add(owner);
    try {
      db.save('modelBudget', { id: owner, hour, count: count + 1 });
      db.audit(owner, 'runtime.planner', 'preview');
      return await propose(settings, facts, AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]));
    } finally {
      this.busy.delete(owner);
    }
  }

  async preview(input, user) {
    const { ctx, db } = this;
    requireValue(can(user, 'runtime'), 'insufficient_scope', 403);
    const approvalRevision = approvalFor(db, user).revision;
    only(
      input,
      [
        'template',
        'goal',
        'targets',
        'sessionId',
        'fileId',
        'steps',
        'planner',
        'budgetSec',
        'agent',
        'previousWorkflowId',
      ],
      'unknown_plan_parameter'
    );
    const goal = clean(input.goal, 3000);
    requireValue(!migrationIntent(goal), 'use_migration_adapter');
    requireValue(!sensitive.test(goal), 'sensitive_goal_requires_adapter');
    const { budgetSec = 1800, targets = [], sessionId, planner = 'auto' } = input;
    requireValue(Number.isInteger(budgetSec) && budgetSec >= 30 && budgetSec <= 86400, 'invalid_budget');
    requireValue(['auto', 'local', 'model'].includes(planner), 'invalid_planner');
    const all = ctx.devicesView().devices;
    requireValue(
      Array.isArray(targets) &&
        new Set(targets).size === targets.length &&
        targets.every((k) => all.some((n) => n.id === k)),
      'invalid_targets'
    );
    if (input.agent !== undefined)
      requireValue(
        ['codex', 'dsh', 'agy', 'agy-app'].includes(input.agent) &&
          planner === 'local' &&
          targets.length === 1 &&
          !input.steps,
        'invalid_direct_agent'
      );
    const named = mentions(goal, all);
    const binding = targets.length ? targets : named.map((n) => n.id);
    requireValue(
      binding.every((k) => visible(user, k)) && named.every((n) => visible(user, n.id)),
      'insufficient_scope',
      403
    );
    requireValue(
      named.every((n) => binding.includes(n.id)),
      'device_mismatch',
      409
    );
    const pool = binding.length
      ? binding.map((k) => all.find((d) => d.id === k))
      : all.filter((d) => visible(user, d.id) && eligible(d));
    requireValue(pool.length && pool.every(eligible), 'target_offline', 409);
    requireValue(
      sessionId === undefined || (sessionKey(sessionId) && pool.length === 1 && !input.steps),
      'invalid_session_target'
    );
    let continuation;
    if (input.previousWorkflowId !== undefined) {
      const id = input.previousWorkflowId;
      requireValue(
        input.agent && !sessionId && typeof id === 'string' && /^[a-f0-9]{32}$/.test(id),
        'invalid_session_target'
      );
      const thread = ownThread(db.get('workflow', id), user, db);
      requireValue(
        thread && thread.target === targets[0] && thread.agent === input.agent,
        'insufficient_scope',
        403
      );
      continuation = { id, sessionId: thread.sessionId };
    }
    let file = null;
    if (input.fileId !== undefined) {
      requireValue(typeof input.fileId === 'string' && /^[a-f0-9]{16}$/.test(input.fileId), 'unknown_file');
      const record = db.get('uploadOwner', input.fileId);
      requireValue(
        user.role === 'admin' ||
          (record?.owner === user.id && (record.grantRevision || 1) === (user.revision || 1)),
        'insufficient_scope',
        403
      );
      file = artifact(ctx.files, input.fileId);
    }
    const services = namedServices(user, ctx);
    const env = { user, pool, all, named, file, pinned: !!binding.length, goal, services };
    let steps,
      usage,
      warning,
      method = 'local';
    const settings = plannerSettings(ctx.config);
    const native = !!sessionId || nativeIntent.test(goal);
    if (input.steps !== undefined) {
      requireValue(!native, 'native_review_required');
      steps = compile(input.steps, env);
      method = 'structured';
    } else if (!native && planner !== 'local' && settings) {
      const nodes = stepsOf(pool, user);
      try {
        const answer = await this.ask(user, settings, {
          goal,
          nodes,
          services: Object.keys(services),
          attachment: !!file,
        });
        usage = answer.usage;
        const data = answer.data;
        if (data?.question) {
          only(data, ['question']);
          requireValue(!this.abort.signal.aborted && current(user, db), 'grant_expired', 403);
          return {
            template: 'runtime',
            planner: 'model',
            question: clean(data.question, 450),
            usage,
            steps: [],
          };
        }
        only(data, ['steps']);
        steps = compile(data.steps, env, true);
        method = 'model';
      } catch (e) {
        if (e.code === 'invalid_service' && !this.abort.signal.aborted && current(user, db))
          return {
            template: 'runtime',
            planner: 'model',
            question: '请在目标里填写一个完整的公网域名，或使用已登记的服务别名。',
            steps: [],
          };
        if (planner === 'model' || e.code === 'planner_limit' || this.abort.signal.aborted)
          requireValue(
            false,
            e.code === 'planner_limit' ? 'planner_limit' : 'planner_invalid',
            e.code === 'planner_limit' ? 429 : 502
          );
        warning = 'planner_unavailable';
        method = 'fallback';
      }
    } else if (planner === 'model' && !native) requireValue(false, 'planner_unavailable', 409);
    if (!steps) {
      requireValue(binding.length <= 1, 'choose_step_device', 409);
      const node = pool.find((d) => profiles(d).length);
      requireValue(node, 'agent_unavailable', 409);
      steps = [nativeStep(node, goal, [], user, sessionId, input.agent, continuation)];
    }
    requireValue(!this.abort.signal.aborted && current(user, db), 'grant_expired', 403);
    if (file) {
      for (const step of steps) {
        step.readsFile =
          ['artifact.inspect', 'inbox.accept'].includes(step.action) ||
          (!step.dependsOn.length && ['data.compute', 'agent.execute'].includes(step.action));
      }
      requireValue(
        steps.some((step) => step.readsFile),
        'attachment_unused'
      );
    }
    steps.push({ action: 'report.runtime', target: 'control', dependsOn: steps.map((_, i) => i) });
    const now = Date.now();
    this.prune(now);
    const existing = db.list('draft').filter((d) => d.owner === user.id);
    requireValue(existing.length < 60, 'too_many_drafts', 429);
    const plan = {
      template: 'runtime',
      goal,
      budgetSec,
      file,
      memory: [],
      unavailable: [],
      steps,
      planner: method,
      ...(usage ? { plannerUsage: usage } : {}),
      ...(warning ? { warning } : {}),
      ...(user.role === 'operator' ? { grantRevision: user.revision || 1 } : {}),
      draftId: id(),
      expiresAt: now + 900000,
    };
    requireValue(approvalRevision === approvalFor(db, user).revision, 'approval_changed', 409);
    bindApprovals(plan, user, db, ctx);
    plan.planHash = hash(JSON.stringify(plan));
    db.save('draft', { id: plan.draftId, owner: user.id, expiresAt: plan.expiresAt, plan });
    return plan;
  }
}

export function readDraft(body, user, db, ctx) {
  only(body, ['template', 'draftId', 'planHash', 'idempotencyKey', 'confirmInbox'], 'unknown_plan_parameter');
  requireValue(typeof body.draftId === 'string' && /^[a-f0-9]{32}$/.test(body.draftId), 'invalid_draft');
  const row = db.get('draft', body.draftId);
  requireValue(row && row.expiresAt > Date.now(), 'draft_expired', 409);
  const plan = row.plan;
  requireValue(
    row.owner === user.id &&
      can(user, 'runtime') &&
      current(user, db) &&
      (plan.grantRevision || 1) === (user.revision || 1),
    'insufficient_scope',
    403
  );
  const { planHash, ...rest } = plan;
  requireValue(planHash === body.planHash && hash(JSON.stringify(rest)) === planHash, 'plan_changed', 409);
  if (plan.autoApprovalRevision) {
    const mode = approvalFor(db, user);
    requireValue(mode.enabled && mode.revision === plan.autoApprovalRevision, 'approval_changed', 409);
  }
  requireValue(
    !plan.steps.some((s) => s.confirm) || body.confirmInbox === true,
    'inbox_confirmation_required',
    409
  );
  for (const s of plan.steps) {
    if (['report.runtime', 'result.compare', 'model.reply'].includes(s.action)) continue;
    assertRuntimeTarget(s, ctx, user);
  }
  return plan;
}
export function assertRuntimeTarget(s, ctx, user) {
  const d = ctx.devicesView().devices.find((n) => n.id === s.target);
  requireValue(d && eligible(d), 'target_offline', 409);
  requireValue(!user || visible(user, d.id), 'insufficient_scope', 403);
  requireValue(
    supports(d, s.action) &&
      (!s.agent || profiles(d).some((p) => p.name === s.agent)) &&
      (s.action !== 'git.inspect' || d.projects.includes(s.args.projectId)),
    'capability_changed',
    409
  );
}
const payload = (r) => (Object.hasOwn(r, 'value') ? r.value : (r.answer ?? r));
export function priorResults(j, s) {
  return s.dependsOn.map((i) => payload(j.steps[i].result));
}
export async function runIsolated(j, s, ctx) {
  if (s.action === 'model.reply') return { answer: s.answer, source: 'planner', verified: false };
  const prior = priorResults(j, s);
  if (s.action === 'result.compare') {
    requireValue(isDeepStrictEqual(prior[0], prior[1]), 'comparison_failed', 409);
    return { equal: true, verified: true };
  }
  assertRuntimeTarget(s, ctx);
  const args = { code: s.code, prior };
  if (j.file && s.readsFile) {
    const { fileId, size, sha256 } = j.file;
    args.file = { fileId, size, sha256 };
  }
  const revoke = args.file ? ctx.grantFile(s.target, j.file.fileId) : null;
  try {
    const result = await ctx.call(s.target, s.action, args);
    const text = JSON.stringify(result?.value);
    requireValue(
      text !== undefined && Buffer.byteLength(text) <= 16384 && hash(text) === result.sha256,
      'invalid_compute_result',
      409
    );
    return { value: result.value, sha256: result.sha256, source: 'isolated' };
  } finally {
    revoke?.();
  }
}
export function runtimeReport(rows) {
  const evidence = rows.map((s) => ({
    action: s.action,
    target: s.target,
    operationId: s.operationId,
    ...(s.taskId ? { taskId: s.taskId } : {}),
    ...(s.result.sha256 ? { sha256: s.result.sha256 } : {}),
    elapsedMs: s.finishedAt - s.startedAt,
  }));
  const comparisons = rows.filter((s) => s.action === 'result.compare').length;
  const outputs = rows.filter(
    (s, i) =>
      s.action !== 'result.compare' &&
      !rows.some((next) => next.action !== 'result.compare' && next.dependsOn.includes(i))
  );
  const answer = outputs
    .map((s) => {
      if (s.action === 'network.check') {
        const r = s.result;
        return (
          s.target +
          ' · ' +
          r.host +
          ' · ICMP 回应 ' +
          r.received +
          '/' +
          r.sent +
          '，丢包 ' +
          r.lossPercent +
          '%' +
          (r.reachable ? '，平均时延约 ' + r.averageMs + ' ms' : '。未收到回包，不能据此判断网站是否可用。')
        );
      }
      if (s.action === 'inbox.receipt') return s.target + ' · 已回读原件，摘要一致 · ' + s.result.sha256;
      const data = payload(s.result);
      return (
        (outputs.length > 1 ? s.target + ' · ' : '') +
        (typeof data === 'string' ? data : JSON.stringify(data, null, 2))
      );
    })
    .join('\n\n');
  return {
    answer: answer.slice(0, 24000),
    truncated: answer.length > 24000,
    evidence,
    comparisons,
    verified: false,
    summary:
      rows.length +
      ' 步已执行' +
      (comparisons ? ' · ' + comparisons + ' 组结果一致' : '') +
      ' · 请核对目标是否达成',
  };
}
