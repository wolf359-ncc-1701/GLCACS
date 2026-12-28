import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hash, requireValue } from './ledger.js';
import { profileFor, validate, assertSchema } from '../scripts/ccswitch-peer.mjs';

export function readSource(file, name) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    assertSchema(db);
    const profile = profileFor(db, name);
    requireValue(profile, 'provider_missing', 409);
    validate(profile);
    return profile;
  } finally {
    db.close();
  }
}
const peerCommand = '/Applications/ChatGPT.app/Contents/Resources/node .glcacs/ccswitch-peer.mjs';
// Arguments are installed by the local administrator. No user text, file path,
// credential or attachment is interpolated into the SSH command.
function ssh(route, input) {
  requireValue(
    /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(route.host) &&
      path.isAbsolute(route.identity),
    'invalid_migration_route',
    409
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=7',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ForwardAgent=no',
        '-o',
        'IdentitiesOnly=yes',
        '-i',
        route.identity,
        route.host,
        peerCommand,
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 45000 }
    );
    let out = '';
    const lost = () => reject(Object.assign(new Error('peer_unavailable'), { code: 'peer_unavailable' }));
    child.on('error', lost);
    child.stdin.on('error', lost);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s) => {
      out += s;
      if (out.length > 4096) child.kill();
    });
    child.on('close', (code) => {
      if (code !== 0) return lost();
      try {
        resolve(JSON.parse(out));
      } catch {
        lost();
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
export function describeRoute(r) {
  return {
    source: r.source,
    destination: r.destination,
    name: r.name,
    application: 'codex',
    routerPort: 15722,
    activate: false,
    binding: hash(
      JSON.stringify([
        r.host,
        r.identity,
        r.name,
        r.source,
        r.destination,
        r.routerSha256,
        r.dbPath,
        r.routerPath,
      ])
    ),
  };
}
const known = new Set([
  'unsupported_endpoint',
  'unsupported_profile',
  'schema_unsupported',
  'destination_changed',
  'provider_ambiguous',
  'source_changed',
  'router_changed',
  'router_unavailable',
  'backup_failed',
  'route_denied',
  'database_unavailable',
  'write_unverified',
  'receipt_unverified',
  'router_conflict',
  'rollback_conflict',
  'provider_missing',
  'peer_unavailable',
]);
const fail = (code) => {
  const safe = known.has(code) ? code : 'migration_failed';
  throw Object.assign(new Error(safe), { code: safe, statusCode: 409 });
};
export function migration(route, deps = {}) {
  const router = deps.router || (() => fs.readFileSync(route.routerPath, 'utf8'));
  const transport = deps.transport || ((input) => ssh(route, input));
  const { name, routerSha256 } = route;
  const source = () => {
    try {
      const profile = readSource(route.dbPath || path.join(os.homedir(), '.cc-switch', 'cc-switch.db'), name);
      return { profile, sourceHash: hash(JSON.stringify(profile)) };
    } catch (e) {
      fail(e.code);
    }
  };
  const send = async (action, payload) => {
    let result;
    try {
      result = await transport({ action, name, routerSha256, ...payload });
    } catch (e) {
      fail(e.code);
    }
    if (!result || result.error) fail(result?.error);
    if (action === 'inspect') {
      const { existing, compatible, router, destinationHash } = result;
      if (
        !['ready', 'install'].includes(router) ||
        !['identical', 'absent', 'conflict'].includes(existing) ||
        compatible !== (existing === 'absent') ||
        !/^[0-9a-f]{64}$/.test(destinationHash)
      )
        fail();
      return { existing, compatible, router, destinationHash };
    }
    if (result.operationId !== payload.operationId) fail('receipt_unverified');
    return {
      operationId: result.operationId,
      verified: result.verified === true,
      rolledBack: result.rolledBack === true,
      backedUp: result.backedUp === true,
      activeUnchanged: result.activeUnchanged === true,
    };
  };
  const getRouter = () => {
    try {
      const data = router();
      if (hash(data) === routerSha256) return data;
    } catch {}
    fail('router_changed');
  };
  return {
    async inspect() {
      const { sourceHash } = source();
      const result = await send('inspect', { sourceHash });
      if (result.router === 'install') getRouter();
      return { ...result, sourceHash };
    },
    async apply(operationId, preview) {
      const { profile, sourceHash } = source();
      if (!preview?.compatible || preview.sourceHash !== sourceHash) fail('source_changed');
      const data = { operationId, profile, sourceHash, destinationHash: preview.destinationHash };
      if (preview.router === 'install') data.router = getRouter();
      const receipt = await send('apply', data);
      if (!receipt.verified || !receipt.activeUnchanged || !receipt.backedUp) fail('receipt_unverified');
      return receipt;
    },
    receipt: (operationId) => send('receipt', { operationId }),
    rollback: (operationId) => send('rollback', { operationId }),
  };
}
