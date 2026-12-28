import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runCapability, offeredCapabilities } from '../bridge/capabilities.mjs';
const node = { config: {} };
const compute = (code, more = {}, agent = node) =>
  runCapability(agent, { name: 'data.compute', args: { code, prior: [], ...more } });

test('a fresh, bounded computation has no host bindings and does not inherit globals', async () => {
  assert.ok(offeredCapabilities({}).capabilities.includes('data.compute'));
  assert.ok(
    !offeredCapabilities({ enabledCapabilities: ['device.health'] }).capabilities.includes('data.compute')
  );
  const a = await compute('globalThis.saved=23; return input.prior.map(x=>x*3)', { prior: [1, 4] });
  assert.deepEqual(a.value, [3, 12]);
  assert.match(a.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    (
      await compute(
        'return [typeof saved,typeof fetch,typeof require,typeof process,typeof WebAssembly,typeof console]'
      )
    ).value,
    Array(6).fill('undefined')
  );
  await assert.rejects(compute('for(;;){}'), /compute|budget/i);
  await assert.rejects(
    compute('throw Error("private fixture")'),
    (e) => !e.message.includes('private fixture')
  );
  await assert.rejects(compute('return "x".repeat(33000)'));
  await assert.rejects(compute('return true', { cwd: '..' }));
  await assert.rejects(compute('return 1', {}, { config: { enabledCapabilities: [] } }));
  assert.equal((await compute('return 6*7')).value, 42);
});
test('computation reads only a bounded, integrity-checked UTF-8 attachment', async () => {
  const bytes = Buffer.from('col\n11\n73');
  const file = {
    fileId: '1'.repeat(16),
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const agent = {
    config: {},
    fetchTaskFileBuffer(ref, opts) {
      assert.equal(ref.fileId, file.fileId);
      assert.equal(opts.cache, false);
      return bytes;
    },
  };
  assert.equal(
    (await compute('return input.text.split("\\n").slice(1).map(Number).reduce((a,b)=>a+b)', { file }, agent))
      .value,
    84
  );
  await assert.rejects(compute('return input.text', { file: { ...file, size: 200000 } }, agent));
  await assert.rejects(compute('return input.text', { file: { ...file, sha256: '0'.repeat(64) } }, agent));
});
