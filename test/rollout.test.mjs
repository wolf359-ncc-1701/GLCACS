import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { rig, eventually } from './rig.mjs';
import { Ledger } from '../src/ledger.js';

test('health matches the package and real bridge protocol versions', async (t) => {
  const r = await rig(t);
  const expected = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  await r.connect('mac');
  const res = await (await fetch(r.base + '/api/health')).json();
  assert.equal(res.version, expected);
  assert.equal((await r.request('v1/ops')).devices.find((d) => d.id === 'mac').version, expected);
});

test('expired approvals are audited and never start the write after restart', async (t) => {
  const r = await rig(t);
  await r.connect('mac');
  const win = await r.connect('win');
  const api = r.request;
  const file = (await api('files', { files: [{ name: 'test.txt', dataBase64: 'YWJj' }] }, 'admin', 201)).files[0];
  const job = await api(
    'v1/ops/workflows',
    { template: 'handoff', fileId: file.fileId, targets: ['mac', 'win'], idempotencyKey: 'expiry' },
    'admin',
    201
  );
  const url = 'v1/ops/workflows/' + job.id;
  const approval = await eventually(async () => (await api(url)).approval);
  const db = new Ledger(r.dir);
  try {
    const entry = db.get('workflow', job.id);
    entry.approval.expiresAt = Date.now() - 1000;
    db.save('workflow', entry);
  } finally {
    db.close();
  }
  await r.restart();
  await eventually(async () => (await api(url)).status === 'timeout');
  await api(url + '/approve', { approvalId: approval.id }, 'admin', 409);
  assert.ok((await api('v1/ops')).audit.some((e) => e.subject === job.id && e.event === 'workflow.timeout'));
  assert.equal(fs.existsSync(path.join(win.runtimeDir, 'inbox')), false);
});

test('read-only inspection and inbox verification never retain a copy in the agent attachment cache', async (t) => {
  const r = await rig(t);
  const mac = await r.connect('mac');
  await r.connect('win');
  const api = r.request;
  const file = (await api('files', { files: [{ name: 'test.txt', dataBase64: 'YWJj' }] }, 'admin', 201)).files[0];
  const job = await api(
    'v1/ops/workflows',
    { template: 'verify', fileId: file.fileId, idempotencyKey: 'no-cache' },
    'admin',
    201
  );
  await eventually(async () => (await api('v1/ops/workflows/' + job.id)).status === 'succeeded');
  assert.equal(mac.fileBufferCache.size, 0);
  const access = await fetch(r.base + '/api/bridge-files/' + file.fileId, {
    headers: { Authorization: 'Bearer node-a' },
  });
  assert.equal(access.status, 403);
});
