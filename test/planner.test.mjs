import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { rig } from './rig.mjs';
import { plannerSettings } from '../src/runtime-model.js';

test('the planner endpoint is configuration-only, local, HTTP and path pinned', () => {
  const get = (endpoint, model = 'local/flash') => plannerSettings({ runtimePlanner: { endpoint, model } });
  for (const endpoint of [
    'https://example.org/v1/responses',
    'http://user@127.0.0.1:3958/v1/responses',
    'http://127.0.0.1:90900/v1/responses',
    'http://127.0.0.1:9876/other',
    'http://127.0.0.1:9980/v1/responses?x=1',
  ])
    assert.equal(get(endpoint), null);
  assert.equal(get('http://127.0.0.1:9000/v1/responses', 'bad model'), null);
  assert.equal(get('http://127.0.0.1:9000/v1/responses').model, 'local/flash');
});

async function mock(t, handler) {
  let count = 0;
  const service = http.createServer(async (req, res) => {
    let buffer = '';
    for await (const data of req) buffer += data;
    const response = await handler(++count, JSON.parse(buffer));
    res.end(
      JSON.stringify({
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: JSON.stringify(response) }],
          },
        ],
      })
    );
  });
  await new Promise((done) => service.listen(0, '127.0.0.1', done));
  t.after(() => service.close());
  const r = await rig(t, {
    config: {
      runtimePlanner: {
        model: 'test/flash',
        endpoint: 'http://127.0.0.1:' + service.address().port + '/v1/responses',
        maxCallsPerHour: 2,
      },
    },
  });
  await r.connect('win', { profiles: { dsh: { type: 'dsh', token: 'fixture' }, codex: null, agy: null } });
  const { token, grant } = await r.request(
    'v1/ops/grants',
    { role: 'operator', label: 'mobile', hours: 1, policy: { templates: ['runtime'], devices: ['win'] } },
    'admin',
    201
  );
  return { r, token, grant, count: () => count };
}
const plans = 'v1/ops/plans',
  jobs = 'v1/ops/workflows';
test('clarifications do not run, previews stay within the configured quota, and accidental secrets are rejected locally', async (t) => {
  const { r, token, count } = await mock(t, (i) =>
    i === 1
      ? { question: 'Which input?' }
      : { steps: [{ action: 'model.reply', target: 'control', answer: 'sample' }] }
  );
  await r.request(plans, { goal: '查看密码' }, token, 400);
  assert.equal(count(), 0);
  const p = await r.request(plans, { goal: 'write something' }, token);
  assert.equal(p.question, 'Which input?');
  assert.ok(!p.draftId);
  assert.equal((await r.request('v1/ops', undefined, token)).workflows.length, 0);
  const p2 = await r.request(plans, { goal: 'write a greeting' }, token);
  const job = await r.request(
    jobs,
    { template: 'runtime', draftId: p2.draftId, planHash: p2.planHash, idempotencyKey: 'text' },
    token,
    201
  );
  const result = await r.request(jobs + '/' + job.id + '/wait', undefined, token);
  assert.equal(result.verified, false);
  assert.equal(result.answer, 'sample');
  await r.request(plans, { goal: 'third' }, token, 429);
  const local = await r.request(plans, { goal: 'local only', planner: 'local' }, token);
  assert.equal(local.planner, 'local');
  assert.equal(local.steps[0].approval, true);
  assert.equal(count(), 2);
});

test('authorization is rechecked after planning, including when the model is still replying', async (t) => {
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers();
  const { r, token, grant } = await mock(t, async () => {
    ready.resolve();
    await release.promise;
    return { steps: [{ action: 'data.compute', target: 'win', code: 'return 2' }] };
  });
  const pending = r.request(plans, { goal: 'compute' }, token, 403);
  await ready.promise;
  await r.request('v1/ops/grants/' + grant.id, undefined, 'admin', 200, 'DELETE');
  release.resolve();
  await pending;
  assert.equal(r.service.ops.ledger.list('draft').length, 0);
});

test('a pure text transformation mentioning deletion does not unlock or unnecessarily request native permissions', async (t) => {
  const { r, token } = await mock(t, () => ({
    steps: [{ action: 'data.compute', target: 'win', code: 'return [...new Set([1,1,2])]' }],
  }));
  const p = await r.request(plans, { goal: '在 Windows 删除数组 [1,1,2] 里的重复项' }, token);
  assert.equal(p.steps[0].action, 'data.compute');
  assert.ok(!p.steps[0].approval);
  const physical = await r.request(plans, { goal: 'Windows 删除旧项目文件' }, token);
  assert.equal(physical.steps[0].action, 'agent.execute');
  assert.ok(physical.steps[0].approval);
});
