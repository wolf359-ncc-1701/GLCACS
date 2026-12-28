import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { rig } from './rig.mjs';

test('a device credential is valid only for its device, including reconnection and file reads', async (t) => {
  const r = await rig(t);
  await r.connect('mac', { aliases: ['windows'] });
  for (const token of ['node-a', 'legacy']) {
    const socket = new WebSocket(r.base.replace('http:', 'ws:') + '/ws/bridge');
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'hello', deviceId: 'win', token }));
    const [code] = await once(socket, 'close', { signal: AbortSignal.timeout(1500) });
    assert.equal(code, 4401);
  }
  await r.request('tasks', { kind: 'agent', target: 'windows', prompt: 'sample' }, 'admin', 409);
  const { files } = await r.request('files', { files: [{ name: 'x', dataBase64: 'YQ==' }] }, 'admin', 201);
  for (const key of ['node-a', 'legacy']) {
    const resp = await fetch(r.base + '/api/bridge-files/' + files[0].fileId, {
      headers: { Authorization: 'Bearer ' + key },
    });
    assert.ok([401, 403].includes(resp.status));
  }
});
test('devices:read provides discovery without paths, secrets or task privileges', async (t) => {
  const r = await rig(t);
  await r.connect('mac', { defaultCwd: 'secret-path', projects: { example: r.dir } });
  const snapshot = await r.request('v1/devices', undefined, 'devices');
  assert.equal(snapshot.onlineCount, 1);
  const mac = snapshot.devices.find((d) => d.id === 'mac');
  assert.ok(mac.capabilities.includes('device.health'));
  assert.equal(mac.version, '2.0.0');
  assert.equal(mac.identity, 'individual');
  assert.ok(!JSON.stringify(snapshot).includes('secret-path'));
  await r.request('v1/devices', undefined, 'runs', 403);
  await r.request('v1/runs', undefined, 'devices', 403);
  await r.request('v1/devices', undefined, 'no-key', 401);
  await r.request('tasks', { target: 'mac', kind: 'agent', prompt: 'no' }, 'devices', 401);
});
test('private attempt and callback credentials are never returned to task clients', async (t) => {
  const r = await rig(t);
  const { task } = await r.request(
    'tasks',
    { target: 'mac', kind: 'agent', prompt: 'queue', queueOffline: true },
    'admin',
    201
  );
  for (const data of [task, (await r.request('tasks/' + task.id)).task, (await r.request('tasks')).tasks[0]]) {
    for (const key of ['runToken', 'webhookUrl', 'idempotencyFingerprint'])
      assert.ok(!Object.hasOwn(data, key), key);
  }
});
