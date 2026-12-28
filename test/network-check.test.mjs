import test from 'node:test';
import assert from 'node:assert/strict';
import { rig } from './rig.mjs';

test('the phone can request one named check, but a planner cannot substitute a new destination', async (t) => {
  const r = await rig(t, { config: { runtimeServices: { campus: 'portal.example.org' } } });
  await r.connect('win');
  const grant = async (templates) =>
    (
      await r.request(
        'v1/ops/grants',
        { role: 'operator', label: 'test', hours: 1, policy: { templates, devices: ['win'] } },
        'admin',
        201
      )
    ).token;
  const token = await grant(['runtime', 'network']);
  const goal = 'Windows 检查 campus 的连通性';
  const step = { action: 'network.check', target: 'win', host: 'campus' };
  const check = (host, task = goal, as = token, status = 400) =>
    r.request('v1/ops/plans', { goal: task, template: 'runtime', steps: [{ ...step, host }] }, as, status);
  assert.equal((await check('campus', goal, token, 200)).steps[0].args.host, 'portal.example.org');
  const explicit = '检查 one.example.org';
  assert.equal((await check('one.example.org', explicit, token, 200)).steps[0].approval, undefined);
  await check('one.example.org', explicit, await grant(['runtime']), 403);
  await check('elsewhere.example.org');
  await check('one.example.org', '查 sub.one.example.org');
  for (const name of [
    'localhost',
    '127.0.0.1',
    '10.0.0.1',
    '-option',
    'example.org;x',
    'host.invalid:25',
    'http://demo.org/',
    'abc.local',
  ])
    await check(name, '检查 ' + name);
  await r.request('v1/ops/plans', { goal, template: 'runtime', steps: [step, step] }, token, 400);
});

test('a network check rejects private answers, pins one address, bounds requests and parses Windows and Unix replies', async () => {
  const { checkNetwork } = await import('../bridge/network.mjs');
  let calls = 0;
  const ping = async (ip) => {
    calls++;
    assert.equal(ip, '93.184.216.34');
    return '来自 93.184.216.34 的回复: 字节=32 时间=26ms TTL=52\n来自 93.184.216.34 的回复: 字节=32 时间<1ms TTL=52\n请求超时。';
  };
  for (const address of [
    '127.0.0.1',
    '169.254.169.254',
    '100.112.0.1',
    '10.2.3.4',
    '0.0.0.0',
    '::1',
    '198.18.4.1',
    '224.1.1.1',
    '192.168.1.1',
    '172.31.1.1',
  ])
    await assert.rejects(checkNetwork('demo.example.org', async () => address, ping));
  assert.equal(calls, 0);
  const r = await checkNetwork('demo.example.org', async () => '93.184.216.34', ping);
  assert.equal(calls, 1);
  assert.equal(r.received, 2);
  assert.equal(r.sent, 3);
  assert.equal(r.lossPercent, 33.3);
  assert.ok(r.reachable);
  const u = await checkNetwork(
    'demo.example.org',
    async () => '93.184.216.34',
    async () => '64 bytes from 93.184.216.34: icmp_seq=1 ttl=63 time=14.72 ms\n'
  );
  assert.equal(u.received, 1);
  assert.equal(u.averageMs, 14.72);
  const blocked = await checkNetwork(
    'demo.example.org',
    async () => '93.184.216.34',
    async () => '3 packets transmitted, 0 received, 100% packet loss'
  );
  assert.equal(blocked.reachable, false);
  assert.equal(blocked.averageMs, null);
  await assert.rejects(
    checkNetwork(
      'demo.example.org',
      async () => '93.184.216.34',
      async () => 'unexpected response'
    )
  );
});
