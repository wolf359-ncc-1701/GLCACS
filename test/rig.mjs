import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createControlServer } from '../src/server.js';
import { BridgeAgent } from '../bridge/bridge.mjs';

export async function eventually(fn, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('condition did not hold within ' + timeout + 'ms');
}

export async function rig(t, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'glcacs-ops-'));
  const secrets = {
    consoleToken: 'admin',
    bridgeToken: 'legacy',
    runsToken: 'runs',
    devicesToken: 'devices',
    deviceTokens: { mac: 'node-a', win: 'node-b', phone: 'node-c' },
    ...options.secrets,
  };
  const config = {
    expectedDevices: [
      { id: 'mac', aliases: ['macbook'] },
      { id: 'win', aliases: ['windows'] },
      { id: 'phone', aliases: ['android'] },
    ],
    ...options.config,
  };
  const nodes = new Map();
  let service, base;
  const start = async () => {
    service = createControlServer({ config, dataDir: dir, secrets });
    const addr = await service.listen(0, '127.0.0.1');
    base = 'http://127.0.0.1:' + addr.port;
  };
  await start();
  const request = async (
    url,
    body,
    token = 'admin',
    expected = 200,
    method = body === undefined ? 'GET' : 'POST'
  ) => {
    const response = await fetch(base + '/api/' + url, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const value = await response.json();
    assert.equal(
      response.status,
      expected,
      url + ' returned ' + response.status + ' ' + (value.error?.code || '')
    );
    return value;
  };
  const connect = async (deviceId, overrides = {}) => {
    const node = new BridgeAgent(
      {
        serverUrl: base.replace('http:', 'ws:') + '/ws/bridge',
        token: secrets.deviceTokens[deviceId],
        deviceId,
        ...overrides,
        // A partial fixture must never fall back to an installed desktop agent.
        profiles: { codex: null, agy: null, dsh: null, ...overrides.profiles },
      },
      { baseDir: path.join(dir, deviceId) }
    );
    nodes.set(deviceId, node);
    node.start();
    await eventually(async () => (await request('status')).devices.some((d) => d.id === deviceId && d.online));
    return node;
  };
  async function stop() {
    for (const n of nodes.values()) n.stop();
    nodes.clear();
    await service.close();
  }
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    request,
    connect,
    nodes,
    dir,
    get base() {
      return base;
    },
    get service() {
      return service;
    },
    restart: async () => {
      await stop();
      await start();
    },
  };
}
