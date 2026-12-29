import { hash, requireValue } from './ledger.js';

export const sameOwner = (user, item) =>
  user.role === 'admin' || (item.owner === user.id && (item.grantRevision || 1) === (user.revision || 1));
export const basic = ['briefing', 'hardware', 'collaborate'];
export const scopes = [
  ...basic,
  'git',
  'verify',
  'handoff',
  'compose',
  'migrate',
  'runtime',
  'network',
  'inbox',
];
export const can = (user, name) =>
  user.role === 'admin' || (user.role === 'operator' && (user.policy?.templates || basic).includes(name));
export const visible = (user, id) =>
  user.role === 'admin' || !user.policy?.devices || user.policy.devices.includes(id);
export const sessionKey = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/.test(s);
export function policyFor(policy, nodes) {
  if (policy === undefined) return undefined;
  requireValue(
    policy && Object.keys(policy).every((k) => ['devices', 'templates', 'sessions'].includes(k)),
    'invalid_policy'
  );
  const { devices, templates, sessions = [] } = policy;
  requireValue(
    Array.isArray(devices) &&
      devices.length &&
      devices.length <= 32 &&
      devices.every((x) => nodes.some((n) => n.id === x)) &&
      new Set(devices).size === devices.length,
    'invalid_policy_devices'
  );
  requireValue(
    Array.isArray(templates) &&
      templates.length &&
      templates.length <= scopes.length &&
      templates.every((x) => scopes.includes(x)) &&
      new Set(templates).size === templates.length &&
      (!templates.includes('network') || templates.includes('runtime')) &&
      (!templates.includes('inbox') || templates.includes('handoff')),
    'invalid_policy_templates'
  );
  requireValue(
    Array.isArray(sessions) &&
      sessions.length <= 12 &&
      sessions.every(
        (s) =>
          s &&
          devices.includes(s.device) &&
          ['codex', 'dsh','agy','agy-app'].includes(s.agent) &&
          sessionKey(s.id) &&
          (templates.includes('compose') || templates.includes('runtime'))
      ),
    'invalid_policy_sessions'
  );
  return { devices, templates, sessions: sessions.map(({ device, agent, id }) => ({ device, agent, id })) };
}
// A delivery can only publish the original upload under an opaque, stable, non-overwriting name.
export function inboxRights(user, target, file) {
  if (user.role !== 'operator' || !can(user, 'inbox') || !can(user, 'handoff')) return { approval: true };
  const inboxId = hash(JSON.stringify([user.id, target, file.fileId, file.sha256])).slice(0, 32);
  return { approval: false, confirm: true, inboxId };
}
export function current(user, db) {
  if (user.role === 'admin') return true;
  const grant = db.get('grant', user.id);
  return grant?.expiresAt > Date.now() && (grant.revision || 1) === (user.revision || 1);
}
export function changePolicy(db, flows, nodes, key, body) {
  const g = db.get('grant', key);
  requireValue(g?.role === 'operator' && g.expiresAt > Date.now(), 'grant_expired', 409);
  requireValue((g.revision || 1) === body.revision, 'edit_conflict', 409);
  const policy = policyFor(body.policy, nodes);
  requireValue(policy, 'invalid_policy');
  const { digest, ...out } = db.register('grant', { ...g, policy, revision: body.revision + 1 });
  flows.revokeOwner(key);
  return out;
}
