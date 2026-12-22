import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pairDsh } from './dsh-client.mjs';

function argValue(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const configFile = argValue('--config', process.env.GLCACS_BRIDGE_CONFIG || '');
let config = {};
if (configFile) {
  const fs = await import('node:fs');
  config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
}
const profile = config.profiles?.dsh || {};
const baseDir = configFile ? path.dirname(path.resolve(configFile)) : process.cwd();
const sessionFile = argValue('--out', profile.sessionFile || path.join(baseDir, 'dsh-session.json'));
const resolvedSession = path.isAbsolute(sessionFile) ? sessionFile : path.resolve(baseDir, sessionFile);
const baseUrl = argValue('--url', profile.baseUrl || 'http://127.0.0.1:3080');
const token = argValue('--token', profile.token || process.env.DSH_TOKEN || '');

pairDsh({
  baseUrl,
  token,
  sessionFile: resolvedSession,
  onCode(code) {
    const formatted = `${code.slice(0, 4)} ${code.slice(4)}`;
    console.log(`PAIRING_CODE=${formatted}`);
    console.log('Open DSH Go -> Settings -> Remote connection, match this code and approve. Waiting for approval...');
  }
}).then((result) => {
  console.log(`DSH_PAIR_SUCCESS method=${result.method} sessionFile=${resolvedSession}`);
}).catch((error) => {
  console.error(`DSH_PAIR_ERROR ${error.code || 'error'}: ${error.message}`);
  process.exit(1);
});
