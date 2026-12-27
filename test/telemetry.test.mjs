import assert from 'node:assert/strict';
import test from 'node:test';
import * as capability from '../bridge/capabilities.mjs';

test('Android can report logical cores without access to /proc/cpuinfo, unknown is not zero', () => {
  assert.equal(
    capability.cpuCount(0, () => '0-7\n'),
    8
  );
  assert.equal(
    capability.cpuCount(0, () => '0-3,5,7-8'),
    7
  );
  assert.equal(
    capability.cpuCount(0, () => '0-7,3-10'),
    null
  );
  assert.equal(
    capability.cpuCount(0, () => {
      throw new Error('not available');
    }),
    null
  );
  assert.equal(
    capability.cpuCount(4, () => '0-7'),
    4
  );
});
