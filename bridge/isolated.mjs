import { createRequire } from 'node:module';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const engine = '@jitl/quickjs-singlefile-cjs-release-sync';
const core = 'quickjs-emscripten-core';
export function hasCompute() {
  try {
    require.resolve(engine);
    require.resolve(core);
    require.resolve('@jitl/quickjs-ffi-types');
    return true;
  } catch {
    return false;
  }
}

// Only the guest sees the supplied program. No host callbacks, modules, timers or filesystem.
async function guest({ code, input }) {
  const { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } = require(core);
  const mod = await newQuickJSWASMModuleFromVariant(require(engine).default);
  const vm = mod.newContext();
  try {
    vm.runtime.setMemoryLimit(12 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 650));
    const arg = vm.newString(input);
    vm.setProp(vm.global, '__data', arg);
    arg.dispose();
    const script = '"use strict";JSON.stringify((function(input){\n' + code + '\n})(JSON.parse(__data)))';
    const result = vm.evalCode(script, 'calculation.js', { type: 'global' });
    if (result.error) {
      result.error.dispose();
      return;
    }
    try {
      if (vm.typeof(result.value) === 'string') return vm.getString(result.value);
    } finally {
      result.value.dispose();
    }
  } finally {
    vm.dispose();
  }
}
if (workerData?.kind === 'glcacs.compute' && parentPort) {
  guest(workerData).then(
    (text) => parentPort.postMessage(text && Buffer.byteLength(text) <= 16384 ? text : null),
    () => parentPort.postMessage(null)
  );
}

let active = 0;
export async function compute(code, data) {
  const input = JSON.stringify(data);
  if (
    typeof code !== 'string' ||
    !code.trim() ||
    code.length > 6000 ||
    !Array.isArray(data.prior) ||
    Buffer.byteLength(input) > 256 * 1024 ||
    active >= 3
  )
    throw Error('Invalid compute request or capacity');
  active++;
  try {
    const output = await new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { kind: 'glcacs.compute', code, input },
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 12 },
      });
      const fail = () => reject(Error('Compute failed or exceeded budget'));
      const timer = setTimeout(() => {
        fail();
        void w.terminate();
      }, 3500);
      w.once('message', (msg) => (msg ? resolve(msg) : fail()));
      w.once('error', fail);
      w.once('exit', () => {
        clearTimeout(timer);
        fail();
      });
    });
    const value = JSON.parse(output);
    let list = [value];
    for (let i = 0; list.length; i++) {
      if (i > 24) throw Error('Compute output too deep');
      list = list.flatMap((v) => (v && typeof v === 'object' ? Object.values(v) : []));
    }
    const sha256 = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    return { value, sha256 };
  } catch {
    throw Error('Compute failed or exceeded budget');
  } finally {
    active--;
  }
}
