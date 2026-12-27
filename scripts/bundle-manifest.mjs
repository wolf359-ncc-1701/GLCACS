import fs from 'node:fs';
import { fingerprint, manifestFor } from '../src/artifacts.js';

const [unit, source, product, preview, out] = process.argv.slice(2);
if (!out)
  throw new Error(
    'Usage: node scripts/bundle-manifest.mjs <mm|cm|m|in|unitless> SOURCE ARTIFACT PREVIEW MANIFEST.json'
  );
const manifest = manifestFor(unit, fingerprint(source), fingerprint(product), fingerprint(preview));
fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log('Created manifest v1. Confirm the declared units and source/preview pairing before submitting.');
