import { randomBytes, randomInt } from 'node:crypto';
import { requireValue, hash } from './ledger.js';

// The short code is only ever typed by an already authenticated administrator.
// A separate cryptographically random claim is held by the original browser.
export class Pairing {
  entries = new Map();
  start(ip, now = Date.now()) {
    this.expire(now);
    requireValue(
      this.entries.size < 80 && [...this.entries.values()].filter((e) => e.ip === ip).length < 6,
      'pair_limit',
      429
    );
    const claim = randomBytes(32).toString('base64url');
    let code;
    do {
      code = String(randomInt(10_000_000_000)).padStart(10, '0');
    } while ([...this.entries.values()].some((e) => e.code === code));
    const expiresAt = now + 180000;
    this.entries.set(hash(claim), { ip, code, expiresAt });
    return { claim, code, expiresAt };
  }
  expire(now = Date.now()) {
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
  }
  approve({ code, label, hours, policy }, db) {
    this.expire();
    const entry = [...this.entries.values()].find((e) => e.code === code);
    requireValue(entry, 'pair_not_found', 404);
    requireValue(!entry.token, 'pair_already_approved', 409);
    const { grant, token } = db.issue({ label, hours, policy, role: 'operator' });
    entry.token = token;
    db.audit('admin', 'phone.approved', grant.id);
    return { grant };
  }
  claim(value, db) {
    this.expire();
    const key = typeof value === 'string' && hash(value);
    const entry = this.entries.get(key);
    requireValue(entry, 'pair_not_found', 404);
    if (!entry.token) return { status: 'pending' };
    this.entries.delete(key);
    const grant = db.principal(entry.token);
    requireValue(grant, 'pair_not_found', 404);
    db.audit(grant.id, 'phone.paired', grant.id);
    return { status: 'paired', token: entry.token, expiresAt: grant.expiresAt };
  }
}
