import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { rig, eventually } from './rig.mjs';
import { createControlServer } from '../src/server.js';
import { makeBackup, restoreBackup } from '../src/recovery.js';
import { usageFor } from '../src/metrics.js';

test('backup includes committed WAL data and files, restore starts paused without credentials or replay', async (t) => {
  const r = await rig(t);
  const api = r.request;
  await r.connect('mac');
  const root = 'v1/ops';
  const grant = await api(root + '/grants', { role: 'operator', label: 'temp', hours: 2 }, 'admin', 201);
  const memory = await api(root + '/memory', { title: 'fixture', space: 'project', text: 'SI' }, 'admin', 201);
  const job = await api(root + '/workflows', { template: 'briefing', idempotencyKey: 'backup' }, 'admin', 201);
  await eventually(async () => (await api(root + '/workflows/' + job.id)).status === 'succeeded');
  const task = (
    await api(
      'tasks',
      { target: 'phone', kind: 'command', command: 'echo demo', queueOffline: true },
      'admin',
      201
    )
  ).task;
  const f = (await api('files', { files: [{ name: 'test.txt', dataBase64: 'YWJj' }] }, 'admin', 201)).files[0];
  const dir = path.join(r.dir, 'offline-copy');
  fs.writeFileSync(path.join(r.dir, 'secrets.json'), '{"consoleToken":"omit-me"}');
  const out = path.join(r.dir, 'blank');
  makeBackup(r.dir, dir);
  assert.ok(!fs.existsSync(path.join(dir, 'secrets.json')));
  assert.ok(!fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8').includes('"runToken"'));
  assert.throws(() => makeBackup(r.dir, dir));
  restoreBackup(dir, out);
  assert.throws(() => restoreBackup(dir, out));
  assert.equal(fs.readFileSync(path.join(out, 'uploads', f.fileId, 'blob'), 'utf8'), 'abc');
  const svc = createControlServer({ dataDir: out, config: {}, secrets: { consoleToken: 'fresh' } });
  try {
    const { port } = await svc.listen(0, '127.0.0.1');
    const get = (url, token = 'fresh') =>
      fetch('http://127.0.0.1:' + port + '/api/' + url, { headers: { Authorization: 'Bearer ' + token } });
    const snapshot = await (await get(root)).json();
    assert.equal(snapshot.paused, true);
    assert.equal(snapshot.memory[0].id, memory.id);
    assert.equal(snapshot.workflows[0].id, job.id);
    assert.equal(snapshot.grants.length, 0);
    assert.equal((await get(root, grant.token)).status, 401);
    assert.equal((await (await get('tasks/' + task.id)).json()).task.status, 'unknown');
  } finally {
    await svc.close();
  }
  fs.writeFileSync(path.join(dir, 'uploads', f.fileId, 'blob'), 'xyz');
  const bad = path.join(r.dir, 'bad');
  assert.throws(() => restoreBackup(dir, bad), /checksum/);
  assert.equal(fs.existsSync(bad), false);
});
test('metrics separate reviewed false positives from coverage and account only for measured costs', async (t) => {
  const r = await rig(t),
    api = r.request;
  await r.connect('mac');
  const job = await api('v1/ops/workflows', { template: 'hardware', idempotencyKey: 'metric' }, 'admin', 201);
  await eventually(async () => (await api('v1/ops/workflows/' + job.id)).status === 'succeeded');
  const url = 'v1/ops/workflows/' + job.id + '/evaluate';
  await api(url, { outcome: 'false_positive' });
  const metrics = await api('v1/ops/metrics');
  assert.equal(metrics.succeeded, 1);
  assert.equal(metrics.complete, 0);
  assert.equal(metrics.reviewed, 1);
  assert.equal(metrics.falsePositives, 1);
  assert.ok(metrics.meanDurationMs >= 0);
  await api(url, { outcome: 'verified' });
  assert.equal((await api('v1/ops/metrics')).falsePositives, 0);
  const usage = { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300 };
  assert.equal(usageFor({ resultMeta: { usage, model: 'one' } }, {}).estimatedCost, null);
  const priced = usageFor({ resultMeta: { usage, model: 'one' } }, { one: { input: 2, cached: 1, output: 8 } });
  assert.equal(priced.estimatedCost, 0.0042);
});
