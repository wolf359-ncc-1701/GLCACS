import fs from 'node:fs';
import { engineFiles } from './bridge-runtime.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
const base = process.env.GLCACS_API_URL || 'http://127.0.0.1:18787';
const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
const onlyArg = process.argv.indexOf('--target');
const only = onlyArg >= 0 ? process.argv[onlyArg + 1] : '';
const targets = [
  { id: 'mac', dir: '/Users/verity_a/.glcacs', node: '/Applications/ChatGPT.app/Contents/Resources/node', restart: 'nohup sh -c "sleep 3; /bin/launchctl kickstart -k gui/$(id -u)/com.glcacs.bridge" >/dev/null 2>&1 & echo RESTART_SCHEDULED' },
  { id: 'dn2101', dir: '/data/data/com.termux/files/home/.glcacs', node: '/data/data/com.termux/files/usr/bin/node', restart: "nohup sh -c 'sleep 3; /data/data/com.termux/files/home/.glcacs/start-bridge.sh' >/dev/null 2>&1 & echo RESTART_SCHEDULED" }
].filter((t) => !only || t.id === only || (only === 'android' && t.id === 'dn2101'));
const files = ['isolated.mjs', 'network.mjs', 'capabilities.mjs', 'dsh-client.mjs', 'dsh-pair.mjs', 'dsh-harness.mjs', 'agy-store.mjs', 'agy.mjs', 'codex-store.mjs', 'codex-app-pipe.mjs', 'opencode-usage.mjs', 'bridge.mjs'];
async function runCmd(target, command, timeoutSec = 40) {
  const r = await fetch(`${base}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ target, kind: 'command', command, timeoutSec }) });
  const body = await r.json();
  if (!r.ok) throw new Error(`Dispatch to ${target} failed: ${JSON.stringify(body)}`);
  const w = await fetch(`${base}/api/tasks/${body.task.id}/wait?timeoutSec=${timeoutSec + 10}`, { headers });
  const { task } = await w.json();
  if (task.status !== 'succeeded') throw new Error(`Command failed on ${target} (${task.status}): ${task.error || task.output}`);
  return task;
}
for (const t of targets) {
  console.log(`SYNCING ${t.id}...`);
  const modules = files.map(name=>({name,source:path.join(root,'bridge',name)}));
  for (const {name,source} of [...engineFiles(), ...modules]) {
    const b64 = fs.readFileSync(source).toString('base64');
    const tmpB64 = `${t.dir}/.sync-${name.replaceAll('/','_')}.b64`;
    if (name.includes('/')) await runCmd(t.id,`mkdir -p '${t.dir}/${path.posix.dirname(name)}'`);
    await runCmd(t.id, `${t.node} -e "require('fs').writeFileSync(process.argv[1],'')" '${tmpB64}'`);
    for (let i = 0; i < b64.length; i += 60_000) {
      const chunk = b64.slice(i, i + 60_000);
      await runCmd(t.id, `${t.node} -e "require('fs').appendFileSync(process.argv[1],process.argv[2])" '${tmpB64}' '${chunk}'`);
    }
    const targetPath = `${t.dir}/${name}`;
    await runCmd(t.id, `${t.node} -e "const fs=require('fs');fs.writeFileSync(process.argv[2]+'.tmp',Buffer.from(fs.readFileSync(process.argv[1],'utf8'),'base64'));fs.renameSync(process.argv[2]+'.tmp',process.argv[2]);fs.unlinkSync(process.argv[1])" '${tmpB64}' '${targetPath}' && chmod 644 '${targetPath}' && echo WROTE_${name}`);
  }
  await runCmd(t.id, t.restart);
  await new Promise((r) => setTimeout(r, 7000));
  const st = await (await fetch(`${base}/api/status`, { headers })).json();
  const dev = st.devices.find((d) => d.id === t.id);
  if (!dev?.online) {
    await new Promise((r) => setTimeout(r, 10000));
  }
  const st2 = await (await fetch(`${base}/api/status`, { headers })).json();
  const dev2 = st2.devices.find((d) => d.id === t.id);
  console.log(`SYNCED ${t.id} online=${Boolean(dev2?.online)}`);
  if (!dev2?.online) process.exitCode = 1;
}
