import { artifact, releaseBundle } from './artifacts.js';
import { hash, clean, requireValue, sensorName } from './ledger.js';

import { can, visible, inboxRights } from './access.js';
import { compose, infer, migrationIntent, mentions } from './compose.js';
import { describeRoute } from './ccswitch.js';
import { bindApprovals } from './approvals.js';

export const templates = {
  runtime: '通用委托',
  compose: '多步执行',
  migrate: 'ccSwitch 配置迁移',
  rollback: '撤销配置导入',
  briefing: '三端晨检',
  hardware: '硬件巡检',
  git: '项目对照',
  verify: '跨端验件',
  handoff: '文件交接',
  release: '三端交付',
  collaborate: '智能体协作',
};
const phrases = [
  ['release', /三端交付|工程交付|交付清单/i],
  ['handoff', /交接|分发文件|传送文件|handoff/i],
  ['verify', /验件|校验文件|文件校验|文件一致|核对文件|verify/i],
  ['collaborate', /协作|联合复核|交叉审查|二审|collaborat/i],
  ['git', /\bgit\b|仓库|项目对照/i],
  ['hardware', /硬件|传感器|电池|内存|温度|battery|sensor|hardware/i],
  ['briefing', /晨检|晨报|日报|巡检|三端状态|健康|设备状态|briefing|health/i],
];

export function buildPlan(input, user, db, ctx) {
  const allowed = [
    'template',
    'goal',
    'targets',
    'projectId',
    'memoryIds',
    'fileId',
    'planHash',
    'idempotencyKey',
    'budgetSec',
    'sessionId',
  ];
  if (input.template === 'rollback') allowed.push('previousId');
  if (input.template === 'release')
    allowed.push('sourceFileId', 'previewFileId', 'manifestFileId', 'expectedUnit');
  requireValue(
    Object.keys(input).every((k) => allowed.includes(k)),
    'unknown_plan_parameter'
  );
  const goal = clean(input.goal || '', 3000, true);
  const { devices } = ctx.devicesView();
  const template = input.template || infer(goal, devices, phrases);
  requireValue(
    typeof template === 'string' && template !== 'runtime' && Object.hasOwn(templates, template),
    'choose_workflow_template'
  );
  requireValue(can(user, template), 'insufficient_scope', 403);
  requireValue(!migrationIntent(goal) || template === 'migrate', 'use_migration_adapter');
  requireValue(!input.sessionId || template === 'compose', 'invalid_session_target');
  const diagnostic = ['briefing', 'hardware'].includes(template);
  const interactive = template === 'collaborate';
  const ids = input.memoryIds || [];
  requireValue(Array.isArray(ids) && ids.length <= 4 && (!ids.length || interactive), 'invalid_context');
  requireValue(user.role === 'admin' || !ids.length, 'insufficient_scope', 403);
  if (input.fileId && user.role !== 'admin') {
    const uploaded = typeof input.fileId === 'string' && db.get('uploadOwner', input.fileId);
    requireValue(
      ['verify', 'handoff'].includes(template) &&
        typeof input.fileId === 'string' &&
        uploaded?.owner === user.id &&
        (uploaded.grantRevision || 1) === (user.revision || 1),
      'insufficient_scope',
      403
    );
  }
  const budgetSec = input.budgetSec ?? (interactive ? 3600 : 1800);
  requireValue(Number.isInteger(budgetSec) && budgetSec >= 30 && budgetSec <= 86400, 'invalid_budget');
  const requested = input.targets || [];
  requireValue(
    Array.isArray(requested) &&
      new Set(requested).size === requested.length &&
      requested.every((x) => typeof x === 'string' && devices.some((d) => d.id === x)),
    'invalid_targets'
  );
  requireValue(
    requested.every((id) => visible(user, id)),
    'insufficient_scope',
    403
  );
  const pool = requested.length
    ? requested.map((key) => devices.find((d) => d.id === key))
    : devices.filter((d) => visible(user, d.id));
  const available = (d, name) => d.online && d.capabilities.includes(name);
  const memory = ids.map((key) => {
    requireValue(typeof key === 'string', 'invalid_memory');
    const m = db.get('memory', key);
    requireValue(m, 'unknown_memory', 404);
    return { id: key, title: m.title, revision: m.revision };
  });
  const steps = [];
  function add(action, target, options = {}) {
    const ordinal = steps.length;
    steps.push({ action, target, dependsOn: ordinal ? [ordinal - 1] : [], ...options });
  }
  const unavailable = [];
  let file, bundle, route;
  if (template === 'migrate' || template === 'rollback') {
    requireValue(ctx.config?.ccSwitchRoute, 'migration_unconfigured', 409);
    route = describeRoute(ctx.config.ccSwitchRoute);
    const { source, destination, name } = route;
    requireValue(
      source !== destination && [source, destination].every((n) => visible(user, n)),
      'insufficient_scope',
      403
    );
    requireValue(
      [source, destination].every((n) =>
        devices.some((d) => d.id === n && d.online && d.identity === 'individual')
      ),
      'migration_requires_nodes',
      409
    );
    requireValue(
      !requested.length ||
        (requested.length === 2 && requested[0] === source && requested[1] === destination),
      'route_mismatch'
    );
    if (template === 'migrate') {
      const [left, right] = goal.split(/到|至|→|->|\bto\b/i);
      requireValue(
        !goal ||
          (goal.toLowerCase().includes(name.toLowerCase()) &&
            !(
              right &&
              (mentions(left, devices).some((d) => d.id !== source) ||
                mentions(right, devices).some((d) => d.id !== destination))
            ) &&
            !/切换|启用|替换|覆盖|删除|激活|activate|switch to|overwrite/i.test(goal)),
        'route_mismatch'
      );
      add('ccswitch.inspect', source);
      add('ccswitch.apply', destination, { approval: true });
      add('ccswitch.verify', destination);
    } else {
      requireValue(
        typeof input.previousId === 'string' && /^[0-9a-f]{32}$/.test(input.previousId),
        'invalid_operation'
      );
      const prior = db.get('workflow', input.previousId);
      const original = prior?.steps.find((s) => s.action === 'ccswitch.apply' && s.status === 'succeeded');
      requireValue(
        prior?.template === 'migrate' && original && prior.route.binding === route.binding,
        'invalid_operation',
        409
      );
      add('ccswitch.rollback', destination, {
        approval: true,
        originalId: original.operationId,
        previousId: prior.id,
      });
    }
    add('report.' + template, 'control');
  } else if (template === 'compose') {
    compose(input, goal, user, devices, requested, add);
  } else if (diagnostic || template === 'git') {
    const op = diagnostic ? 'device.health' : 'git.inspect';
    if (!diagnostic) requireValue(sensorName(input.projectId), 'invalid_project_id');
    for (const device of pool) {
      if (!available(device, op) || (!diagnostic && !device.projects.includes(input.projectId))) {
        unavailable.push(device.id);
        continue;
      }
      add(op, device.id, { dependsOn: [], args: diagnostic ? {} : { projectId: input.projectId } });
    }
    if (!diagnostic) requireValue(steps.length, 'no_registered_project', 409);
    add('report.' + template, 'control', { dependsOn: steps.map((s, i) => i) });
  } else if (interactive) {
    requireValue(
      goal && (!requested.length || requested.length === 2),
      'collaboration_needs_goal_and_two_nodes'
    );
    const workers = pool
      .map((d) => ({
        target: d.id,
        profile:
          d.online &&
          d.profiles.find((p) => ['codex', 'dsh', 'agy','agy-app'].includes(p.name) && (p.available || p.pipeAlive)),
      }))
      .filter((w) => w.profile);
    requireValue(workers.length >= 2, 'need_two_agents', 409);
    add('agent.run', workers[0].target, { agent: workers[0].profile.name, approval: true });
    add('agent.review', workers[1].target, { agent: workers[1].profile.name, approval: true });
    add('report.collaborate', 'control');
  } else {
    const deliver = template === 'handoff';
    const release = template === 'release';
    requireValue(!deliver || requested.length === 2, 'select_source_and_destination');
    requireValue(!release || requested.length === 3, 'select_three_nodes');
    file = artifact(ctx.files, input.fileId);
    const eligible = pool.filter((d) => available(d, 'artifact.inspect'));
    requireValue(
      eligible.length >= 2 && (!requested.length || pool.length === eligible.length),
      'need_two_file_nodes',
      409
    );
    if (release) {
      const [first, second, last] = eligible;
      requireValue(
        available(last, 'inbox.accept') && available(last, 'inbox.receipt'),
        'destination_not_ready',
        409
      );
      bundle = releaseBundle(input, ctx.files, file);
      for (const [node, role] of [
        [first, 'source'],
        [first, 'artifact'],
        [second, 'preview'],
        [second, 'artifact'],
      ])
        add('artifact.inspect', node.id, { role, dependsOn: [] });
      add('inbox.accept', last.id, { approval: true, dependsOn: [0, 1, 2, 3] });
      add('inbox.receipt', last.id);
    } else if (deliver) {
      const [src, dst] = eligible;
      requireValue(
        available(dst, 'inbox.accept') && available(dst, 'inbox.receipt'),
        'destination_not_ready',
        409
      );
      add('artifact.inspect', src.id);
      add('inbox.accept', dst.id, inboxRights(user, dst.id, file));
      add('inbox.receipt', dst.id);
    } else {
      for (const d of eligible) add('artifact.inspect', d.id, { dependsOn: [] });
    }
    add('report.' + template, 'control', { dependsOn: steps.map((s, i) => i) });
  }
  const plan = {
    template,
    ...(user.role === 'operator' ? { grantRevision: user.revision || 1 } : {}),
    goal: goal || templates[template],
    budgetSec,
    steps,
    unavailable,
    memory,
    file: file || null,
  };
  if (route) plan.route = route;
  if (bundle) plan.bundle = bundle;
  bindApprovals(plan, user, db, ctx);
  return { ...plan, planHash: hash(JSON.stringify(plan)) };
}

export function validateContext(plan, db, files) {
  const bundle = plan.bundle;
  for (const ref of [plan.file, bundle?.source, bundle?.preview, bundle?.manifest].filter(Boolean)) {
    let file;
    try {
      file = artifact(files, ref.fileId);
    } catch {}
    requireValue(file && file.sha256 === ref.sha256 && file.size === ref.size, 'file_changed', 409);
  }
  return plan.memory.map((ref) => {
    const m = db.get('memory', ref.id);
    requireValue(m?.revision === ref.revision, 'memory_changed', 409);
    return { title: m.title, text: m.text };
  });
}
