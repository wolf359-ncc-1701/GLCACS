import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// The single-file release includes the WASM bytes. No npm or package download on the node.
export function engineFiles() {
  return [
    '@jitl/quickjs-singlefile-cjs-release-sync',
    '@jitl/quickjs-ffi-types',
    'quickjs-emscripten-core',
  ].flatMap((pkg) => {
    const source = require.resolve(pkg);
    const folder = 'node_modules/' + pkg + '/';
    return [
      { name: folder + 'index.js', source },
      { name: folder + 'LICENSE', source: path.resolve(path.dirname(source), '..', 'LICENSE') },
    ];
  });
}

export function stageEngine(directory) {
  for (const { name, source } of engineFiles()) {
    const dest = path.join(directory, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  }
  return path.join(directory, 'node_modules');
}
