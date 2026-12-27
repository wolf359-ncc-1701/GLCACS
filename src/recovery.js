import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from './ledger.js';

const dbFile = 'operations.sqlite';
const allowed =
  /^(?:operations\.sqlite|tasks\.json|presets\.json|audit\.jsonl|uploads\/[a-f0-9]{16}\/(?:meta\.json|blob))$/;
const closed = new Set(['succeeded', 'failed', 'timeout', 'cancelled']);

function checked(root, name) {
  if (!allowed.test(name)) throw new Error('Unknown backup entry');
  const file = path.join(root, name);
  let dir = root;
  for (const part of name.split('/')) {
    dir = path.join(dir, part);
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Backup does not follow symbolic links');
  }
  if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file');
  return file;
}

function checksum(file) {
  const handle = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const hash = createHash('sha256');
  try {
    let n;
    while ((n = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally {
    fs.closeSync(handle);
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
}
function copy(from, to, name) {
  const src = checked(from, name);
  const out = path.join(to, name);
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  fs.copyFileSync(src, out, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(out, 0o600);
}

export function makeBackup(source, dest) {
  // Each file is a snapshot. Quiesce dispatch and let active tasks finish for
  // cross-file consistency. No credentials or runnable queue are restored.
  const db = new DatabaseSync(checked(source, dbFile), { readOnly: true });
  try {
    fs.mkdirSync(dest, { mode: 0o700 });
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('VACUUM INTO ?').run(path.resolve(dest, dbFile));
    fs.chmodSync(path.join(dest, dbFile), 0o600);
  } finally {
    db.close();
  }
  const items = [dbFile];
  if (fs.existsSync(path.join(source, 'tasks.json'))) {
    const tasks = JSON.parse(fs.readFileSync(checked(source, 'tasks.json'), 'utf8'));
    writeJson(
      path.join(dest, 'tasks.json'),
      tasks.map(({ runToken, webhookUrl, ...rest }) => rest)
    );
    items.push('tasks.json');
  }
  const uploads = path.join(source, 'uploads');
  const extra = ['audit.jsonl', 'presets.json'].filter((name) => fs.existsSync(path.join(source, name)));
  if (fs.existsSync(uploads)) {
    if (!fs.lstatSync(uploads).isDirectory()) throw new Error('Invalid uploads directory');
    for (const entry of fs.readdirSync(uploads, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name)) {
        for (const name of ['meta.json', 'blob']) extra.push('uploads/' + entry.name + '/' + name);
      }
    }
  }
  for (const name of extra) {
    copy(source, dest, name);
    items.push(name);
  }
  const files = items.map((name) => ({ name, sha256: checksum(path.join(dest, name)) }));
  writeJson(path.join(dest, 'backup.json'), { format: 1, createdAt: Date.now(), files });
  return { files: files.length };
}

export function restoreBackup(source, dest) {
  const index = path.join(source, 'backup.json');
  if (!fs.lstatSync(index).isFile()) throw new Error('Invalid backup manifest');
  const { format, files } = JSON.parse(fs.readFileSync(index, 'utf8'));
  if (
    format !== 1 ||
    !Array.isArray(files) ||
    !files.some((f) => f.name === dbFile) ||
    files.length !== new Set(files.map((f) => f.name)).size
  )
    throw new Error('Invalid backup format');
  for (const file of files) {
    if (checksum(checked(source, file.name)) !== file.sha256) throw new Error('Backup checksum mismatch');
  }
  // A fresh destination is mandatory. Never restore over a live data directory.
  fs.mkdirSync(dest, { mode: 0o700 });
  for (const file of files) {
    copy(source, dest, file.name);
    if (checksum(path.join(dest, file.name)) !== file.sha256) throw new Error('Restored checksum mismatch');
  }
  const db = new Ledger(dest);
  try {
    if (db.db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok')
      throw new Error('SQLite integrity check failed');
    db.transaction(() => {
      db.save('control', { id: 'dispatch', paused: true });
      for (const g of db.list('grant')) db.remove('grant', g.id);
      for (const n of db.list('notice'))
        if (['pending', 'sending'].includes(n.delivery?.status))
          db.save('notice', { ...n, delivery: { status: 'failed', code: 'restored' } });
      for (const j of db.list('workflow'))
        if (!closed.has(j.status)) {
          db.save('workflow', {
            ...j,
            approval: null,
            status: 'unknown',
            revision: j.revision + 1,
            summary: '从备份恢复，须核对原操作，未重新派发',
            restored: true,
          });
        }
      db.audit('local', 'backup.restored', 'dispatch.paused');
    });
  } finally {
    db.close();
  }
  const tasks = path.join(dest, 'tasks.json');
  if (fs.existsSync(tasks)) {
    const rows = JSON.parse(fs.readFileSync(tasks, 'utf8'));
    for (const row of rows) {
      delete row.webhookUrl;
      delete row.runToken;
      if (!closed.has(row.status))
        Object.assign(row, { status: 'unknown', deliveryPending: false, unknownReason: 'backup_restored' });
    }
    fs.writeFileSync(tasks, JSON.stringify(rows), { mode: 0o600, flush: true });
  }
  return { files: files.length, paused: true };
}
