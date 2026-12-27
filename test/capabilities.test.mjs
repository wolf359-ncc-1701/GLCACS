import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BridgeAgent } from '../bridge/bridge.mjs';

function node(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-node-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agent = new BridgeAgent(
    { token: 'fixture', deviceId: 'probe', projects: { sample: dir } },
    { baseDir: dir }
  );
  const invoke = async (name, args = {}) => {
    let response;
    agent.send = (msg) => {
      response = msg;
    };
    await agent.handleHarnessMessage({ action: 'capability.run', requestId: '1', payload: { name, args } });
    if (!response.ok) throw Error(response.error.message);
    return response.data;
  };
  return { dir, invoke, agent };
}

test('bridge reports measured, bounded hardware information and rejects arbitrary operations', async (t) => {
  const { invoke, dir } = node(t);
  const data = await invoke('device.health');
  assert.ok(data.totalBytes > 0 && data.freeBytes >= 0 && data.freeBytes <= data.totalBytes);
  assert.ok(Date.parse(data.sampledAt) > Date.now() - 30000);
  assert.ok(!JSON.stringify(data).includes(dir));
  assert.ok(data.batteryPercent === null || (data.batteryPercent >= 0 && data.batteryPercent <= 100));
  await assert.rejects(invoke('shell.exec'), /capability|permission/i);
  await assert.rejects(invoke('device.health', { command: 'irrelevant' }), /parameter/i);
});

test('git.inspect accepts only locally registered projects without revealing paths or file names', async (t) => {
  const { dir, invoke } = node(t);
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'sensitive-name.txt'), 'local');
  const data = await invoke('git.inspect', { projectId: 'sample' });
  assert.equal(data.changes, 1);
  assert.ok(!JSON.stringify(data).includes('sensitive'));
  await assert.rejects(invoke('git.inspect', { projectId: '..' }));
  await assert.rejects(invoke('git.inspect', { projectId: 'sample', cwd: dir }));
});

test('handoff verifies bytes, records a no-overwrite receipt, and can reconcile a lost ACK', async (t) => {
  const { agent, invoke, dir } = node(t);
  const bytes = Buffer.from('test handoff');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const operationId = '42'.repeat(16);
  const file = { fileId: '11'.repeat(8), sha256, size: bytes.length };
  agent.fetchTaskFileBuffer = async () => bytes;
  const receipt = await invoke('artifact.inspect', file);
  assert.equal(receipt.sha256, sha256);
  await assert.rejects(invoke('inbox.accept', { ...file, operationId, sha256: '0'.repeat(64) }));
  const input = { ...file, operationId };
  assert.equal((await invoke('inbox.accept', input)).created, true);
  assert.equal((await invoke('inbox.accept', input)).created, false);
  assert.equal((await invoke('inbox.receipt', { operationId })).sha256, sha256);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'runtime', 'inbox')), [operationId + '.blob']);
  await assert.rejects(invoke('inbox.receipt', { operationId: '../invalid' }));
  await assert.rejects(invoke('inbox.accept', { ...input, sha256: 'f'.repeat(64) }));
});
