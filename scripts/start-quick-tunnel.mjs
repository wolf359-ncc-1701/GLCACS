import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toolsDir = path.join(root, 'tools');
const runtimeDir = path.join(root, 'runtime');
fs.mkdirSync(toolsDir, { recursive: true });
fs.mkdirSync(runtimeDir, { recursive: true });
const exe = path.join(toolsDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
if (!fs.existsSync(exe)) {
  const asset = process.platform === 'darwin' ? 'cloudflared-darwin-amd64.tgz' : 'cloudflared-linux-amd64';
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
  const dl = spawnSync('curl', ['-fL', '--max-time', '180', '-o', exe, url], { stdio: 'inherit' });
  if (dl.status !== 0) throw new Error('cloudflared download failed');
}
const pidFile = path.join(runtimeDir, 'quick-tunnel.pid');
if (fs.existsSync(pidFile)) {
  const oldPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (oldPid > 0) try { process.kill(oldPid); } catch {}
}
const outFile = path.join(runtimeDir, 'quick-tunnel.out.log');
const errFile = path.join(runtimeDir, 'quick-tunnel.err.log');
const outFd = fs.openSync(outFile, 'w');
const errFd = fs.openSync(errFile, 'w');
const child = spawn(exe, ['tunnel', '--url', 'http://127.0.0.1:18787', '--no-autoupdate'], {
  cwd: root, detached: true, stdio: ['ignore', outFd, errFd], windowsHide: true
});
child.unref();
fs.closeSync(outFd);
fs.closeSync(errFd);
fs.writeFileSync(pidFile, String(child.pid));
const deadline = Date.now() + 40_000;
let publicUrl = null;
let logText = '';
while (Date.now() < deadline && !publicUrl) {
  await new Promise((r) => setTimeout(r, 700));
  logText = (fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '') + '\n' + (fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : '');
  const match = logText.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (match) publicUrl = match[0];
  if (logText.includes('provisioning failed')) break;
}
if (!publicUrl) {
  try { process.kill(child.pid); } catch {}
  console.error(logText.slice(-1200));
  process.exit(1);
}
let healthy = false;
for (let i = 0; i < 15 && !healthy; i++) {
  try {
    const res = await fetch(`${publicUrl}/api/health`, { signal: AbortSignal.timeout(8000) });
    healthy = (await res.json()).service === 'GLCACS';
  } catch {
    await new Promise((r) => setTimeout(r, 2000));
  }
}
if (!healthy) throw new Error(`Quick tunnel ${publicUrl} did not pass health check`);
fs.writeFileSync(path.join(runtimeDir, 'public-url.txt'), publicUrl);
console.log(`PUBLIC_URL=${publicUrl}`);
