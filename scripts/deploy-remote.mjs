import { spawnSync } from 'node:child_process';
import { stageEngine } from './bridge-runtime.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'deploy', 'out');
fs.mkdirSync(outDir, { recursive: true });
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
function deviceToken(id) {
  if (!Object.keys(secrets.deviceTokens || {}).length) return secrets.bridgeToken;
  if (!secrets.deviceTokens[id]) throw new Error('Missing individual credential for '+id);
  return secrets.deviceTokens[id];
}
const engine=stageEngine(fs.mkdtempSync(path.join(outDir,'engine-')));
const modules=['bridge.mjs','isolated.mjs','network.mjs','capabilities.mjs','dsh-client.mjs','dsh-pair.mjs','dsh-harness.mjs',
  'agy-store.mjs','agy.mjs','codex-store.mjs','codex-app-pipe.mjs','opencode-usage.mjs'].map(f=>path.join(root,'bridge',f));
const sshKey = process.env.GLCACS_SSH_KEY || path.join(os.homedir(), '.ssh', 'glcacs_ed25519');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : 'all';
const wsServerUrl = process.env.GLCACS_REMOTE_WS_URL || 'wss://desktop-pl0iie1.tail59f5f7.ts.net/ws/bridge';
function run(command, args, input) {
  const result = spawnSync(command, args, { encoding: 'utf8', input, maxBuffer: 10 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
  return result.stdout;
}
function write(name, content) {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}
function xml(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
const macExtraPath = [
  '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/bin',
  '/bin'
];
if (only === 'all' || only === 'mac') {
  const macDir = '/Users/verity_a/.glcacs';
  const nodeBin = '/Applications/ChatGPT.app/Contents/Resources/node';
  const configFile = write('mac-config.json', JSON.stringify({
    serverUrl: wsServerUrl,
    token: deviceToken('mac'),
    deviceId: 'mac',
    name: 'Mac',
    aliases: ['mac', 'macbook'],
    defaultCwd: '/Users/verity_a',
    allowedCwdRoots: [],
    defaultAgent: 'codex',
    maxConcurrent: 2,
    extraPath: macExtraPath,
    profiles: {
      codex: {
        type: 'process',
        label: 'Codex',
        command: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        args: ['exec', '--skip-git-repo-check', '--color', 'never', '--approve-for-me', '-C', '{cwd}'],
        promptMode: 'stdin'
      },
      agy: null,
      dsh: null
    }
  }, null, 2));
  const plist = write('com.glcacs.bridge.plist', `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.glcacs.bridge</string>
<key>ProgramArguments</key><array><string>${xml(nodeBin)}</string><string>${macDir}/bridge.mjs</string><string>--config</string><string>${macDir}/config.json</string></array>
<key>WorkingDirectory</key><string>${macDir}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(macExtraPath.join(':'))}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer>
<key>StandardOutPath</key><string>${macDir}/bridge.log</string><key>StandardErrorPath</key><string>${macDir}/bridge.err.log</string>
</dict></plist>\n`);
  const macSsh = ['-i', sshKey, '-o', 'BatchMode=yes', 'verity_a@100.76.152.114'];
  run('ssh', [...macSsh, 'mkdir -p ~/.glcacs ~/Library/LaunchAgents && chmod 700 ~/.glcacs']);
  run('scp', ['-r', '-i', sshKey, engine, ...modules, `verity_a@100.76.152.114:${macDir}/`]);
  run('scp', ['-i', sshKey, configFile, `verity_a@100.76.152.114:${macDir}/config.json`]);
  run('scp', ['-i', sshKey, plist, `verity_a@100.76.152.114:${macDir}/`]);
  const script = `set -eu
DIR="${macDir}"
chmod 700 "$DIR"
chmod 600 "$DIR/config.json"
cp "$DIR/com.glcacs.bridge.plist" "$HOME/Library/LaunchAgents/com.glcacs.bridge.plist"
chmod 644 "$HOME/Library/LaunchAgents/com.glcacs.bridge.plist"
LC="$(command -v launchctl)"
UID_NUM="$(id -u)"
"$LC" enable "gui/$UID_NUM/com.glcacs.bridge" 2>/dev/null || true
if "$LC" print "gui/$UID_NUM/com.glcacs.bridge" >/dev/null 2>&1; then
  "$LC" kickstart -k "gui/$UID_NUM/com.glcacs.bridge"
else
  "$LC" bootout "gui/$UID_NUM/com.glcacs.bridge" 2>/dev/null || true
  sleep 2
  BOOTSTRAPPED=0
  i=0
  while [ "$i" -lt 12 ]; do
    if "$LC" bootstrap "gui/$UID_NUM" "$HOME/Library/LaunchAgents/com.glcacs.bridge.plist"; then
      BOOTSTRAPPED=1
      break
    fi
    sleep 1
    i=$((i + 1))
  done
  [ "$BOOTSTRAPPED" -eq 1 ] || { echo "launchctl bootstrap failed" >&2; exit 1; }
fi
"$LC" enable "gui/$UID_NUM/com.glcacs.bridge" || true
sleep 2
"$LC" print "gui/$UID_NUM/com.glcacs.bridge" | head -20
`;
  run('ssh', [...macSsh, 'sh', '-s'], script);
}
if (only === 'all' || only === 'android') {
  const androidDir = '/data/data/com.termux/files/home/.glcacs';
  const configFile = write('android-config.json', JSON.stringify({
    serverUrl: wsServerUrl,
    token: deviceToken('dn2101'),
    deviceId: 'dn2101',
    name: 'Android DSH',
    aliases: ['android', 'dn2101', 'dsh', 'dsh-go'],
    defaultCwd: '/data/data/com.termux/files/home',
    allowedCwdRoots: [],
    defaultAgent: 'dsh',
    maxConcurrent: 2,
    extraPath: ['/data/data/com.termux/files/usr/bin', '/system/bin'],
    profiles: {
      codex: null,
      agy: null,
      dsh: {
        type: 'dsh',
        label: 'DSH Go',
        baseUrl: 'http://127.0.0.1:3080',
        sessionFile: 'dsh-session.json'
      }
    }
  }, null, 2));
  const startFile = write('start-bridge.sh', `#!/data/data/com.termux/files/usr/bin/sh
export HOME=/data/data/com.termux/files/home
export PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin"
DIR="$HOME/.glcacs"
mkdir -p "$DIR"
if [ -f "$DIR/bridge.pid" ]; then
  OLD="$(cat "$DIR/bridge.pid" 2>/dev/null || true)"
  if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then
    if tr '\\000' ' ' < "/proc/$OLD/cmdline" 2>/dev/null | grep -q "bridge.mjs"; then
      kill "$OLD" 2>/dev/null || true
      sleep 1
    fi
  fi
fi
nohup "$PREFIX/bin/node" "$DIR/bridge.mjs" --config "$DIR/config.json" >> "$DIR/bridge.log" 2>&1 &
echo $! > "$DIR/bridge.pid"
`);
  const androidSsh = ['-i', sshKey, '-o', 'BatchMode=yes', '-p', '8022', 'u0_a476@100.116.187.91'];
  const androidScp = ['-i', sshKey, '-P', '8022', '-o', 'BatchMode=yes'];
  run('ssh', [...androidSsh, `mkdir -p ${androidDir} ~/.termux/boot && chmod 700 ${androidDir}`]);
  run('scp', [...androidScp, '-r', engine, ...modules, startFile, `u0_a476@100.116.187.91:${androidDir}/`]);
  run('scp', [...androidScp, configFile, `u0_a476@100.116.187.91:${androidDir}/config.json`]);
  const script = `set -eu
DIR="${androidDir}"
chmod 700 "$DIR"
chmod 600 "$DIR/config.json"
chmod 755 "$DIR/start-bridge.sh"
BOOT="$HOME/.termux/boot/start-glcacs-bridge.sh"
printf '%s\\n' '#!/data/data/com.termux/files/usr/bin/sh' '${androidDir}/start-bridge.sh' > "$BOOT"
chmod 755 "$BOOT"
"$DIR/start-bridge.sh"
sleep 2
cat "$DIR/bridge.log" || true
`;
  run('ssh', [...androidSsh, '/data/data/com.termux/files/usr/bin/sh', '-s'], script);
}
