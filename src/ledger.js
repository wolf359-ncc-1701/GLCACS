import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const id = () => randomBytes(16).toString('hex');
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export function requireValue(valid, code, statusCode = 400) {
  if (!valid) throw Object.assign(new Error(code), { code, statusCode });
}
export function clean(s, max = 160, optional = false) {
  requireValue(typeof s === 'string' && s.length <= max && (optional || s.trim()), 'invalid_text');
  requireValue(
    !/(?:#key=|Bearer\s+[\w.-]{12}|-----BEGIN [\w ]*PRIVATE KEY|(?:token|password|api[_-]?key)\s*["']?\s*[:=]\s*["']?\S{8,}|sk-[\w-]{24,})/i.test(
      s
    ),
    'sensitive_input'
  );
  return s.trim();
}
export const sensorName = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/.test(s);

export class Ledger {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'operations.sqlite');
    this.db = new DatabaseSync(file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;'
    );
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS documents (kind TEXT, id TEXT, body TEXT NOT NULL, updated INTEGER, PRIMARY KEY(kind,id));' +
        'CREATE INDEX IF NOT EXISTS recent ON documents(kind,updated DESC);' +
        'CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at INTEGER, actor TEXT, event TEXT, subject TEXT);'
    );
    this.getRow = this.db.prepare('SELECT body FROM documents WHERE kind=? AND id=?');
    this.rows = this.db.prepare(
      'SELECT body FROM documents WHERE kind=? ORDER BY updated DESC, rowid DESC LIMIT ?'
    );
    this.write = this.db.prepare(
      'INSERT INTO documents VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body,updated=excluded.updated'
    );
    this.removeRow = this.db.prepare('DELETE FROM documents WHERE kind=? AND id=?');
    this.auditRow = this.db.prepare('INSERT INTO audit(at,actor,event,subject) VALUES(?,?,?,?)');
  }
  close() {
    this.db.close();
  }
  get(kind, key) {
    const row = this.getRow.get(kind, key);
    return row ? JSON.parse(row.body) : null;
  }
  list(kind, limit = -1) {
    return this.rows.all(kind, limit).map((r) => JSON.parse(r.body));
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  save(kind, value) {
    this.write.run(kind, value.id, JSON.stringify(value), Date.now());
    return value;
  }
  remove(kind, key) {
    this.removeRow.run(kind, key);
  }
  audit(actor, event, key) {
    this.auditRow.run(Date.now(), actor, event, key);
  }
  recentAudit() {
    return this.db.prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT 80').all();
  }
  register(kind, input, actor = 'admin') {
    return this.transaction(() => {
      this.audit(actor, kind + '.saved', input.id);
      return this.save(kind, input);
    });
  }
  forget(kind, key, revision) {
    const entry = this.get(kind, key);
    requireValue(entry, 'not_found', 404);
    if (kind === 'memory') requireValue(entry.revision === revision, 'edit_conflict', 409);
    this.transaction(() => {
      this.remove(kind, key);
      this.audit('admin', kind + '.removed', key);
    });
    return { removed: key };
  }
  issue({ role, label, sensorId, hours, policy }) {
    requireValue(
      ['operator', 'sensor'].includes(role) &&
        Number.isInteger(hours) &&
        hours >= 1 &&
        hours <= (role === 'sensor' ? 8760 : 168),
      'invalid_grant'
    );
    requireValue(role !== 'sensor' || sensorName(sensorId), 'invalid_sensor');
    const token = randomBytes(32).toString('base64url');
    const grant = {
      id: id(),
      label: clean(label, 48),
      role,
      ...(role === 'operator' ? { revision: 1, ...(policy ? { policy } : {}) } : {}),
      sensorId: role === 'sensor' ? sensorId : null,
      createdAt: Date.now(),
      expiresAt: Date.now() + hours * 3600000,
    };
    this.register('grant', { ...grant, digest: hash(token) });
    return { grant, token };
  }
  principal(token) {
    if (!token || token.length !== 43) return null;
    const digest = hash(token);
    return this.list('grant').find((g) => g.expiresAt > Date.now() && g.digest === digest);
  }
  remember(data, key) {
    const old = key && this.get('memory', key);
    if (key) {
      requireValue(old, 'not_found', 404);
      requireValue(data.revision === old.revision, 'edit_conflict', 409);
    }
    requireValue(['personal', 'project', 'device', 'experience'].includes(data.space), 'invalid_space');
    return this.register('memory', {
      id: key || id(),
      title: clean(data.title, 100),
      text: clean(data.text, 4000),
      space: data.space,
      source: clean(data.source || 'user', 160),
      revision: (old?.revision || 0) + 1,
      updatedAt: Date.now(),
      createdAt: old?.createdAt || Date.now(),
    });
  }
  readings(now = Date.now()) {
    return this.list('sensor').map((m) => ({ ...m, stale: now - m.sampledAt > m.ttlSec * 1000 }));
  }
  ingest({ id: key, value, unit, sampledAt, ttlSec = 120 }, actor) {
    requireValue(
      sensorName(key) &&
        Number.isFinite(value) &&
        Math.abs(value) < 1e10 &&
        ['°C', '%', 'V', 'W', 'kWh', 'lx', 'Pa', 'ppm', 'rpm', 'A', 'mA', 'mm', 'bool'].includes(unit) &&
        Number.isInteger(sampledAt) &&
        sampledAt > 0 &&
        sampledAt <= Date.now() + 10000 &&
        Number.isInteger(ttlSec) &&
        ttlSec >= 5 &&
        ttlSec <= 86400,
      'invalid_sample'
    );
    const old = this.get('sensor', key);
    if (
      old &&
      old.sampledAt === sampledAt &&
      old.value === value &&
      old.unit === unit &&
      old.ttlSec === ttlSec
    ) {
      return { duplicate: true };
    }
    requireValue(!old || (old.sampledAt < sampledAt && old.unit === unit), 'sample_conflict', 409);
    return this.save('sensor', {
      id: key,
      value,
      unit,
      sampledAt,
      ttlSec,
      receivedAt: Date.now(),
      source: actor,
    });
  }
}
