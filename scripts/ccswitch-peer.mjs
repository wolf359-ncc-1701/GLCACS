// Installed in the destination user's private ~/.glcacs directory. All input
// arrives on SSH stdin. stdout is a fixed receipt, never a profile or log.
import * as sqlite from 'node:sqlite';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const digest = (s) => createHash('sha256').update(s).digest('hex');
const stamp = (o) => digest(JSON.stringify(o));
const check = (v, code = 'migration_conflict') => {
  if (!v) throw Object.assign(new Error(code), { code });
};
const url = 'http://127.0.0.1:15722/v1';
export function validate(profile) {
  const { settings, meta, endpoints } = profile;
  check(
    typeof settings === 'string' && settings.length < 262144 && meta.length < 32768,
    'unsupported_profile'
  );
  const data = JSON.parse(settings);
  check(
    Object.keys(data).every((k) => ['auth', 'config', 'modelCatalog'].includes(k)) &&
      Object.keys(data.auth || {}).length === 1 &&
      typeof data.auth.OPENAI_API_KEY === 'string' &&
      data.auth.OPENAI_API_KEY.trim() &&
      typeof data.config === 'string',
    'unsupported_profile'
  );
  const seen = new Set();
  for (const line of data.config
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)) {
    if (/^\[model_providers(?:\.[a-zA-Z0-9_-]+)?\]$/.test(line)) continue;
    const m = line.match(
      /^(model|model_provider|model_reasoning_effort|name|wire_api|requires_openai_auth|base_url)\s*=\s*("[^"\\\x00-\x1f]*"|true|false)$/
    );
    check(m && !seen.has(m[1]), 'unsupported_profile');
    if (m[1] === 'base_url') check(JSON.parse(m[2]) === url, 'unsupported_endpoint');
    seen.add(m[1]);
  }
  check(seen.has('base_url') && endpoints.length === 1 && endpoints[0] === url, 'unsupported_endpoint');
  const fields = Object.keys(JSON.parse(meta));
  check(
    fields.every((k) =>
      ['commonConfigEnabled', 'apiFormat', 'endpointAutoSelect', 'codexChatReasoning'].includes(k)
    ),
    'unsupported_profile'
  );
}
export function assertSchema(db) {
  check(db.prepare('PRAGMA user_version').get().user_version === 31, 'schema_unsupported');
  check(
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('providers','provider_endpoints')"
      )
      .get(),
    'schema_unsupported'
  );
  for (const table of ['providers', 'provider_endpoints'])
    check(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table),
      'schema_unsupported'
    );
}
export function profileFor(db, name) {
  const rows = db
    .prepare("SELECT * FROM providers WHERE app_type='codex' AND name=? COLLATE NOCASE")
    .all(name);
  if (!rows.length) return null;
  check(rows.length === 1, 'provider_ambiguous');
  const r = rows[0];
  return {
    settings: r.settings_config,
    meta: r.meta,
    category: r.category,
    providerType: r.provider_type,
    endpoints: db
      .prepare("SELECT url FROM provider_endpoints WHERE provider_id=? AND app_type='codex' ORDER BY id")
      .all(r.id)
      .map((x) => x.url),
  };
}
const active = (db) =>
  stamp(db.prepare('SELECT id,app_type FROM providers WHERE is_current<>0 ORDER BY app_type,id').all());
const rowStamp = (db, id) =>
  stamp([
    db.prepare("SELECT * FROM providers WHERE id=? AND app_type='codex'").get(id),
    db
      .prepare("SELECT * FROM provider_endpoints WHERE provider_id=? AND app_type='codex' ORDER BY id")
      .all(id),
  ]);
function inspect(db, name, source, pid) {
  const found = profileFor(db, name);
  const existing = found ? (stamp(found) === source ? 'identical' : 'conflict') : 'absent';
  return {
    existing,
    compatible: existing === 'absent',
    router: pid ? 'ready' : 'install',
    destinationHash: stamp([name, existing, active(db), pid]),
  };
}
function transact(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}
async function health() {
  try {
    const res = await fetch('http://127.0.0.1:15722/__health', {
      redirect: 'error',
      signal: AbortSignal.timeout(1400),
    });
    const v = await res.json();
    check(
      res.ok &&
        v.ok === true &&
        v.service === 'cc-switch-vision-router' &&
        Number.isInteger(v.pid) &&
        v.pid > 1,
      'router_conflict'
    );
    return v.pid;
  } catch (e) {
    if (e.cause?.code === 'ECONNREFUSED') return 0;
    check(false, 'router_conflict');
  }
}
async function launch(dir, script) {
  const entry = path.join(dir, 'router.mjs');
  fs.writeFileSync(entry, script, { flag: 'wx', mode: 0o600 });
  const child = spawn(process.execPath, [entry], {
    cwd: dir,
    detached: true,
    stdio: 'ignore',
    env: {
      HOME: os.homedir(),
      PATH: '/usr/bin:/bin',
      VISION_ROUTER_HOST: '127.0.0.1',
      VISION_ROUTER_PORT: '15722',
    },
  });
  let exited = false;
  child.on('error', () => {
    exited = true;
  });
  child.on('exit', () => {
    exited = true;
  });
  child.unref();
  try {
    for (let i = 0; i < 40 && !exited; i++) {
      await delay(150);
      if (!exited && (await health()) === child.pid) return child.pid;
    }
    check(false, 'router_unavailable');
  } catch (e) {
    if (!exited && child.pid) child.kill();
    throw e;
  }
}
async function stopOwned(pid) {
  if (pid > 1 && (await health()) === pid) process.kill(pid, 'SIGTERM');
}
const uuid = (id) =>
  [id.slice(0, 8), id.slice(8, 12), '4' + id.slice(13, 16), '8' + id.slice(17, 20), id.slice(20)].join('-');
export async function peer(input, opts) {
  const { file, home, policy, health: probe = health, start = launch, stop = stopOwned } = opts;
  const { action, operationId: id, sourceHash, name } = input;
  check(name === policy.name && input.routerSha256 === policy.routerSha256, 'route_denied');
  check(['inspect', 'apply', 'receipt', 'rollback'].includes(action), 'route_denied');
  const writing = action === 'apply' || action === 'rollback';
  check(fs.statSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink(), 'database_unavailable');
  const db = new sqlite.DatabaseSync(file, { readOnly: !writing });
  let owned = 0,
    committed = false;
  try {
    db.exec('PRAGMA busy_timeout=3500;PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON');
    assertSchema(db);
    const pid = await probe();
    if (action === 'inspect') return inspect(db, name, sourceHash, pid);
    check(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id), 'invalid_operation');
    const dir = path.join(home, id),
      record = path.join(dir, 'receipt.json'),
      provider = uuid(id);
    const current = () => db.prepare("SELECT * FROM providers WHERE id=? AND app_type='codex'").get(provider);
    if (action === 'receipt' || action === 'rollback') {
      check(fs.existsSync(record), 'receipt_unverified');
      const receipt = JSON.parse(fs.readFileSync(record, 'utf8'));
      check(receipt.id === id && receipt.name === name, 'receipt_unverified');
      const rolledBack = !current() && fs.existsSync(path.join(dir, 'reverted'));
      if (rolledBack) return { operationId: id, rolledBack: true, verified: false };
      check(current() && rowStamp(db, provider) === receipt.row, 'receipt_unverified');
      if (action === 'receipt') {
        return {
          operationId: id,
          verified: !!pid && pid === receipt.routerPid,
          rolledBack: false,
          backedUp: true,
          activeUnchanged: active(db) === receipt.active,
        };
      }
      transact(db, () => {
        const row = current();
        check(
          row &&
            row.is_current === 0 &&
            row.in_failover_queue === 0 &&
            rowStamp(db, provider) === receipt.row,
          'rollback_conflict'
        );
        db.prepare("DELETE FROM provider_endpoints WHERE provider_id=? AND app_type='codex'").run(provider);
        db.prepare("DELETE FROM providers WHERE id=? AND app_type='codex' AND is_current=0").run(provider);
        check(!current(), 'rollback_conflict');
      });
      fs.writeFileSync(path.join(dir, 'reverted'), '1', { flag: 'wx', mode: 0o600 });
      if (
        receipt.owned &&
        pid === receipt.routerPid &&
        !db.prepare('SELECT 1 FROM providers WHERE instr(settings_config,?)>0').get(url)
      )
        await stop(pid);
      return { operationId: id, rolledBack: true, verified: false };
    }
    const { profile, router, destinationHash } = input;
    check(stamp(profile) === sourceHash, 'source_changed');
    validate(profile);
    const guard = () => {
      const state = inspect(db, name, sourceHash, pid);
      check(
        state.compatible && state.destinationHash === destinationHash && !current(),
        'destination_changed'
      );
    };
    guard();
    check(pid || (typeof router === 'string' && digest(router) === policy.routerSha256), 'router_changed');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    const copy = path.join(dir, 'backup.db');
    await sqlite.backup(db, copy);
    fs.chmodSync(copy, 0o600);
    const before = new sqlite.DatabaseSync(copy, { readOnly: true });
    try {
      check(
        before.prepare('PRAGMA quick_check').get().quick_check === 'ok' &&
          active(before) === active(db) &&
          !profileFor(before, name),
        'backup_failed'
      );
    } finally {
      before.close();
    }
    if (!pid) owned = await start(dir, router);
    check((owned || pid) > 1 && (await probe()) === (owned || pid), 'router_unavailable');
    const previous = active(db);
    transact(db, () => {
      guard();
      db.prepare(
        "INSERT INTO providers(id,app_type,name,settings_config,meta,created_at,category,provider_type,is_current,in_failover_queue) VALUES (?,'codex',?,?,?,?,?,?,0,0)"
      ).run(
        provider,
        name,
        profile.settings,
        profile.meta,
        Date.now(),
        profile.category,
        profile.providerType
      );
      db.prepare(
        "INSERT INTO provider_endpoints(provider_id,app_type,url,added_at) VALUES (?,'codex',?,?)"
      ).run(provider, url, Date.now());
      check(
        active(db) === previous && stamp(profileFor(db, name)) === sourceHash && current().is_current === 0,
        'write_unverified'
      );
      const receipt = {
        id,
        name,
        row: rowStamp(db, provider),
        active: previous,
        owned: !!owned,
        routerPid: owned || pid,
      };
      fs.writeFileSync(record, JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true });
    });
    committed = true;
    return { operationId: id, verified: true, backedUp: true, activeUnchanged: true, rolledBack: false };
  } finally {
    db.close();
    if (owned && !committed) await stop(owned);
  }
}
async function main() {
  try {
    process.umask(0o077);
    const root = path.join(os.homedir(), '.cc-switch');
    const policy = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.glcacs', 'ccswitch-policy.json'), 'utf8')
    );
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      data += chunk;
      check(data.length <= 600000, 'route_denied');
    }
    const out = await peer(JSON.parse(data), {
      policy,
      home: path.join(root, 'glcacs'),
      file: path.join(root, 'cc-switch.db'),
    });
    process.stdout.write(JSON.stringify(out));
  } catch (e) {
    process.stdout.write(
      JSON.stringify({ error: /^[a-z_]{3,40}$/.test(e.code || '') ? e.code : 'peer_failure' })
    );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
