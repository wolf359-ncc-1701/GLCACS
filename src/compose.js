import { requireValue } from './ledger.js';
import { can, visible, sessionKey } from './access.js';

export const migrationIntent = (goal) =>
  /cc[\s_-]*switch/i.test(goal) &&
  /复制|拷贝|克隆|搬|转移|迁移|同步|导[入出]|配置|供应商|copy|migrat|sync|transfer/i.test(goal);
const sensitive = /密钥|凭据|私钥|口令|密码|api[_ -]?key|access[_ -]?token|password|private[_ -]?key/i;
const parts = (goal) =>
  goal
    .split(/\s*(?:[；;\n]|→|->|[，,。]?\s*(?:然后|接着|随后|最后|再让|再在)|\bthen\b)\s*/i)
    .map((x) => x.trim())
    .filter(Boolean);
const health = /硬件|设备状态|电池|内存|温度|巡检|健康|battery|memory|health/i;
const aliases = {
  win32: /\bwin(?:dows)?\b/i,
  darwin: /\bmac(?:os|book)?\b|苹果电脑/i,
  android: /\bandroid\b|安卓/i,
};
export function mentions(text, devices) {
  return devices.filter((d) => {
    const words = text.toLowerCase().split(/[^a-z0-9_.-]+/);
    return (
      words.includes(d.id.toLowerCase()) ||
      Object.entries(aliases).some(
        ([platform, re]) =>
          re.test(text) &&
          ((!['win', 'windows', 'mac', 'phone', 'android'].includes(d.id) && platform === d.platform) ||
            { win32: ['win', 'windows'], darwin: ['mac'], android: ['phone', 'android'] }[platform].includes(
              d.id
            ))
      )
    );
  });
}
export function infer(goal, devices, phrases) {
  if (migrationIntent(goal)) return 'migrate';
  const segments = parts(goal);
  if (segments.length > 1 && segments.some((s) => mentions(s, devices).length)) return 'compose';
  const known = phrases.find(([, p]) => p.test(goal))?.[0];
  if (known) return known;
  if (mentions(goal, devices).length) return 'compose';
}
export function compose(input, goal, user, devices, selected, add) {
  requireValue(goal && !migrationIntent(goal) && !sensitive.test(goal), 'sensitive_goal_requires_adapter');
  const clauses = parts(goal);
  requireValue(clauses.length && clauses.length <= 8, 'invalid_clause_count');
  requireValue(
    !input.sessionId || (clauses.length === 1 && sessionKey(input.sessionId)),
    'invalid_session_target'
  );
  for (const clause of clauses) {
    const named = mentions(clause, devices);
    requireValue(named.length <= 1, 'ambiguous_device');
    const d = named[0] || (selected.length === 1 && devices.find((x) => x.id === selected[0]));
    requireValue(d && (!selected.length || selected.includes(d.id)), 'choose_step_device');
    requireValue(visible(user, d.id), 'insufficient_scope', 403);
    requireValue(d.online, 'target_offline', 409);
    if (
      health.test(clause) &&
      !input.sessionId &&
      !/执行|整理|编写|修改|清理|安装|重启|删除|生成|输出|修复|运行/.test(clause)
    ) {
      requireValue(can(user, 'hardware'), 'insufficient_scope', 403);
      requireValue(d.capabilities.includes('device.health'), 'capability_changed', 409);
      add('device.health', d.id, { args: {}, instruction: clause });
      continue;
    }
    const pinned =
      input.sessionId && user.policy?.sessions?.find((x) => x.id === input.sessionId && x.device === d.id);
    requireValue(!input.sessionId || user.role === 'admin' || pinned, 'insufficient_scope', 403);
    const profile = d.profiles.find(
      (p) =>
        ['codex', 'dsh', 'agy','agy-app'].includes(p.name) &&
        (p.available || p.pipeAlive) &&
        (!pinned || p.name === pinned.agent)
    );
    requireValue(profile, 'agent_unavailable', 409);
    if (input.sessionId && profile.name === 'codex')
      requireValue(/^1\.([1-9]\d*)\.|^[2-9]\d*\./.test(d.version), 'session_pin_unavailable', 409);
    add('agent.execute', d.id, {
      instruction: clause,
      agent: profile.name,
      approval: true,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    });
  }
  add('report.compose', 'control');
}
