import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { rig, eventually } from './rig.mjs';
import { loadSecrets, loadConfig, createControlServer } from '../src/server.js';

test('corrupt configuration, credentials or task store stop startup without overwriting user data', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-corrupt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const write = (name, text) => fs.writeFileSync(path.join(dataDir, name + '.json'), text);
  write('config.example', '{}');
  write('config', '{');
  assert.throws(() => loadConfig(dataDir));
  write('secrets', '{');
  assert.throws(() => loadSecrets(dataDir, {}));
  assert.equal(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8'), '{');
  write('tasks', '{}');
  assert.throws(() => createControlServer({ dataDir, config: {}, secrets: { consoleToken: 'test' } }));
  write('tasks', '[{}]');
  assert.throws(() => createControlServer({ dataDir, config: {}, secrets: { consoleToken: 'test' } }));
});

test('device identities cannot be shared accidentally or collide with operator credentials', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-identity-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  for (const map of [{ win: 'same', mac: 'same' }, { mac: 'admin' }, { mac: '' }, []]) {
    assert.throws(() =>
      createControlServer({ dataDir, config: {}, secrets: { consoleToken: 'admin', deviceTokens: map } })
    );
  }
});

async function connectWithoutAck(r) {
  const socket = new WebSocket(r.base.replace('http:', 'ws:') + '/ws/bridge');
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data)));
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'hello', deviceId: 'win', token: 'node-b' }));
  await eventually(() => messages.some((m) => m.type === 'hello.ack'));
  return { socket, messages };
}
const offline = { kind: 'command', target: 'win', command: 'echo demo', queueOffline: true };
test('a sent but unacknowledged queued attempt is reconciled, never blindly replayed on reconnect', async (t) => {
  const r = await rig(t);
  const a = await connectWithoutAck(r);
  const { task } = await r.request('tasks', offline, 'admin', 201);
  await eventually(() => a.messages.find((m) => m.type === 'task.start'));
  a.socket.close();
  await once(a.socket, 'close');
  await r.restart();
  const b = await connectWithoutAck(r);
  const reconciliation = await eventually(() => b.messages.find((m) => m.type === 'runs.reconcile'));
  assert.equal(b.messages.filter((m) => m.type === 'task.start').length, 0);
  const observed = reconciliation.tasks.find((m) => m.id === task.id);
  assert.equal(observed.status, 'recovering');
  assert.notEqual(observed.recoveryFrom, 'queued');
  b.socket.close();
});
test('explicit offline queuing still delivers once after restart', async (t) => {
  const r = await rig(t);
  const { task } = await r.request('tasks', offline, 'admin', 201);
  await r.restart();
  const b = await connectWithoutAck(r);
  const start = await eventually(() => b.messages.find((m) => m.type === 'task.start'));
  assert.equal(start.task.id, task.id);
  assert.equal(b.messages.filter((m) => m.type === 'task.start').length, 1);
  b.socket.close();
});

test('last confirmed telemetry survives restart, is labelled and cannot be spoofed by uploaded sensor data', async (t) => {
  const r = await rig(t);
  await r.connect('mac');
  const j = await r.request('v1/ops/workflows', { goal: '硬件巡检', idempotencyKey: 'latest' }, 'admin', 201);
  const done = await eventually(async () => {
    const row = await r.request('v1/ops/workflows/' + j.id);
    return row.status === 'succeeded' && row;
  });
  await r.request('v1/ops/sensors', { id: 'mac', unit: '%', value: 42, sampledAt: Date.now() });
  await r.restart();
  const next = await r.request('v1/ops');
  assert.equal(next.telemetry.length, 1);
  assert.equal(next.telemetry[0].id, 'mac');
  assert.equal(next.telemetry[0].sampledAt, done.steps[0].result.sampledAt);
  assert.equal(next.telemetry[0].totalBytes, done.steps[0].result.totalBytes);
  assert.equal(next.telemetry[0].stale, false);
});
