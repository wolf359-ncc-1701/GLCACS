import test from 'node:test';
import assert from 'node:assert/strict';
import { rig } from './rig.mjs';

test('phone grants expire, are revocable and never grant admin or approval', async (t) => {
  const r = await rig(t),
    api = r.request;
  await api('v1/ops', undefined, 'devices', 403);
  await api('v1/ops', undefined, 'bogus', 401);
  const issued = await api('v1/ops/grants', { label: 'phone', role: 'operator', hours: 1 }, 'admin', 201);
  const { token, grant } = issued;
  assert.ok(token.length > 32);
  const view = await api('v1/ops', undefined, token);
  assert.equal(view.role, 'operator');
  assert.equal(view.devices.length, 3);
  assert.equal(view.grants, undefined);
  await api('v1/ops/memory', { text: 'bad', space: 'project' }, token, 403);
  await api('v1/ops/grants', { label: 'bad', role: 'admin', hours: 1000 }, 'admin', 400);
  await api('tasks', { target: 'win', kind: 'command', command: 'test' }, token, 401);
  await r.restart();
  const admin = await api('v1/ops');
  assert.equal(admin.grants[0].id, grant.id);
  assert.ok(!JSON.stringify(admin).includes(token));
  await api('v1/ops/grants/' + grant.id, undefined, 'admin', 200, 'DELETE');
  await api('v1/ops', undefined, token, 401);
});

test('scoped context persists with provenance, edit conflict checks, search and deletion', async (t) => {
  const r = await rig(t),
    api = r.request;
  const m = await api(
    'v1/ops/memory',
    { space: 'project', title: 'CAD', text: '尺寸使用毫米', source: 'design' },
    'admin',
    201
  );
  assert.equal(m.revision, 1);
  await api('v1/ops/memory', { space: 'project', title: 'api', text: 'Bearer ' + 'f'.repeat(44) }, 'admin', 400);
  await r.restart();
  const entries = await api('v1/ops/memory?q=' + encodeURIComponent('毫米'));
  assert.equal(entries.items.length, 1);
  assert.equal(entries.items[0].source, 'design');
  const edited = await api('v1/ops/memory/' + m.id, { ...m, text: 'SI' }, 'admin', 200, 'PUT');
  assert.equal(edited.revision, 2);
  await api('v1/ops/memory/' + m.id, { ...m, text: 'inch' }, 'admin', 409, 'PUT');
  await api('v1/ops/memory/' + m.id + '?revision=2', undefined, 'admin', 200, 'DELETE');
  assert.deepEqual((await api('v1/ops/memory')).items, []);
});

test('sensor grant is limited to one sensor, old samples do not overwrite new readings and stale data is labelled', async (t) => {
  const r = await rig(t),
    api = r.request;
  const { token } = await api(
    'v1/ops/grants',
    { role: 'sensor', label: 'desk', hours: 24, sensorId: 'lab' },
    'admin',
    201
  );
  const send = (data, status = 200) => api('v1/ops/sensors', data, token, status);
  const sample = { id: 'lab', value: 24, unit: '°C', sampledAt: Date.now() - 300000, ttlSec: 90 };
  await api('v1/ops', undefined, token, 403);
  await send({ ...sample, id: 'other' }, 403);
  await send({ ...sample, sampledAt: Date.now() + 600000 }, 400);
  await send({ ...sample, value: '24' }, 400);
  await send(sample);
  assert.equal((await send(sample)).duplicate, true);
  await send({ ...sample, value: 32 }, 409);
  await send({ ...sample, sampledAt: sample.sampledAt - 100 }, 409);
  assert.equal((await api('v1/ops')).sensors[0].stale, true);
  await send({ ...sample, sampledAt: Date.now(), value: 27 });
  const latest = (await api('v1/ops')).sensors[0];
  assert.equal(latest.stale, false);
  assert.equal(latest.value, 27);
});

test('schedule and event rules can only trigger safe read-only workflows', async (t) => {
  const r = await rig(t),
    api = r.request;
  const create = (p, status = 201) => api('v1/ops/rules', p, 'admin', status);
  await create({ at: '24:88', trigger: 'daily', template: 'briefing' }, 400);
  await create({ at: '06:00', trigger: 'daily', template: 'handoff' }, 400);
  const daily = await create({ trigger: 'daily', at: '07:10', template: 'briefing' });
  await r.restart();
  assert.equal((await api('v1/ops')).rules[0].id, daily.id);
  await api('v1/ops/rules/' + daily.id, undefined, 'admin', 200, 'DELETE');
  assert.equal((await api('v1/ops')).rules.length, 0);
});
