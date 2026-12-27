import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { loadSecrets } from '../src/server.js';

test('new installs persist distinct device credentials and leave environment overrides out of the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-new-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const override = { GLCACS_CONSOLE_TOKEN: 'temporary-env' };
  const first = loadSecrets(dir, override, ['mac', 'win', 'phone']);
  assert.equal(new Set(Object.values(first.deviceTokens)).size, 3);
  assert.ok(Object.values(first.deviceTokens).every((k) => k.length >= 40 && k !== first.bridgeToken));
  assert.equal(first.consoleToken, override.GLCACS_CONSOLE_TOKEN);
  assert.ok(!fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8').includes(override.GLCACS_CONSOLE_TOKEN));
  const second = loadSecrets(dir, {}, ['win', 'mac']);
  assert.deepEqual(first.deviceTokens, second.deviceTokens);
  assert.notEqual(first.consoleToken, second.consoleToken);
});

test('old installations do not rotate or lock out working bridges during package updates', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-old-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'secrets.json'),
    JSON.stringify({ bridgeToken: 'legacy', consoleToken: 'console' })
  );
  const config = loadSecrets(dir, {}, ['mac', 'win']);
  assert.deepEqual(config.deviceTokens, {});
  assert.equal(config.bridgeToken, 'legacy');
  assert.equal(config.consoleToken, 'console');
});

test('Gemini instructions cannot leak administrator login links and installers ship all bridge imports', () => {
  const read = (file) => fs.readFileSync(new URL('../scripts/' + file, import.meta.url), 'utf8');
  const prompt = read('print-gemini-prompt.mjs');
  assert.ok(!prompt.includes('secrets.json') && !prompt.includes('consoleToken') && !prompt.includes('#key='));
  assert.ok(prompt.includes('/ops'));
  for (const installer of ['sync-bridge-via-api.mjs', 'deploy-remote.mjs'])
    assert.ok(read(installer).includes('capabilities.mjs'));
  for (const installer of ['install-windows.ps1', 'deploy-remote.mjs'])
    assert.ok(read(installer).includes('deviceTokens'));
});
