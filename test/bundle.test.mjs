import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

test('portable bridge contains the isolated engine, notices and no local configuration', async (t) => {
  const { engineFiles, stageEngine } = await import('../scripts/bridge-runtime.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glcacs-portable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const file of ['isolated.mjs', 'network.mjs', 'capabilities.mjs'])
    fs.copyFileSync(new URL('../bridge/' + file, import.meta.url), path.join(dir, file));
  const url = pathToFileURL(path.join(dir, 'capabilities.mjs'));
  const api = await import(url);
  assert.ok(!api.offeredCapabilities({}).capabilities.includes('data.compute'));
  assert.ok(
    engineFiles().every((x) => /^node_modules\/(@jitl\/)?quickjs-[a-z-]+\/(index.js|LICENSE)$/.test(x.name))
  );
  assert.equal(engineFiles().filter((x) => x.name.endsWith('LICENSE')).length, 3);
  const modules = stageEngine(dir);
  assert.equal(path.join(dir, 'node_modules'), modules);
  assert.ok(createRequire(url).resolve('quickjs-emscripten-core').startsWith(modules));
  const answer = await api.runCapability(
    { config: {} },
    { name: 'data.compute', args: { prior: [], code: 'return 28*3' } }
  );
  assert.equal(answer.value, 84);
});
