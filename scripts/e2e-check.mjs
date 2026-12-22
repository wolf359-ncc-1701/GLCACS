import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
const base = process.env.GLCACS_API_URL || 'http://127.0.0.1:18787';
const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
const checkAgents = process.argv.includes('--agents');
const tasks = [
  { name: 'windows-shell', target: 'desktoppl0iie1', kind: 'command', command: 'Write-Output GLCACS_WIN_OK', expect: 'GLCACS_WIN_OK' },
  { name: 'mac-shell', target: 'mac', kind: 'command', command: 'printf GLCACS_MAC_OK', expect: 'GLCACS_MAC_OK' },
  { name: 'android-shell', target: 'dn2101', kind: 'command', command: 'echo GLCACS_ANDROID_OK', expect: 'GLCACS_ANDROID_OK' }
];
if (checkAgents) {
  tasks.push(
    { name: 'windows-codex', target: 'desktoppl0iie1', kind: 'agent', agent: 'codex', timeoutSec: 300, prompt: 'Reply with exactly GLCACS_CODEX_WIN_OK and nothing else. Do not use any tools.', expect: 'GLCACS_CODEX_WIN_OK' },
    { name: 'mac-codex', target: 'mac', kind: 'agent', agent: 'codex', timeoutSec: 300, prompt: 'Reply with exactly GLCACS_CODEX_MAC_OK and nothing else. Do not use any tools.', expect: 'GLCACS_CODEX_MAC_OK' }
  );
}
let failed = false;
for (const spec of tasks) {
  const createdRes = await fetch(`${base}/api/tasks`, { method: 'POST', headers, body: JSON.stringify(spec) });
  const created = await createdRes.json();
  if (!createdRes.ok) {
    console.error(`FAIL ${spec.name}: ${JSON.stringify(created)}`);
    failed = true;
    continue;
  }
  const doneRes = await fetch(`${base}/api/tasks/${created.task.id}/wait?timeoutSec=${Math.min(300, (spec.timeoutSec || 60) + 10)}`, { headers });
  const { task } = await doneRes.json();
  const ok = task.status === 'succeeded' && task.output.includes(spec.expect);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${spec.name} status=${task.status} id=${task.id} output=${JSON.stringify(task.output.slice(-500))}`);
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
