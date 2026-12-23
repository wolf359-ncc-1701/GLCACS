import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { DshClient } from './dsh-client.mjs';

const DEFAULT_CODEX_ARGS = [
  'exec',
  '--skip-git-repo-check',
  '--color',
  'never',
  '--approve-for-me',
  '-C',
  '{cwd}'
];

export function defaultProfiles(platform = process.platform) {
  return {
    codex: {
      type: 'process',
      label: 'Codex',
      command: 'codex',
      args: [...DEFAULT_CODEX_ARGS],
      promptMode: 'stdin'
    },
    agy: {
      type: 'process',
      label: 'agy',
      command: 'agy',
      args: [],
      promptMode: 'arg'
    },
    dsh: {
      type: 'dsh',
      label: 'DSH Go',
      baseUrl: 'http://127.0.0.1:3080',
      sessionFile: 'dsh-session.json'
    }
  };
}

export function buildProfiles(config) {
  const defaults = defaultProfiles();
  const result = {};
  for (const [name, base] of Object.entries(defaults)) {
    if (config.profiles && Object.hasOwn(config.profiles, name) && config.profiles[name] === null) continue;
    result[name] = { ...base, ...(config.profiles?.[name] || {}) };
  }
  for (const [name, custom] of Object.entries(config.profiles || {})) {
    if (custom && !result[name]) result[name] = { type: 'process', promptMode: 'stdin', args: [], ...custom };
  }
  return result;
}

export function resolveExecutable(command, extraPaths = [], envPath = process.env.PATH || '') {
  if (!command) return null;
  if (/[\\/]/.test(command)) {
    const full = path.resolve(command);
    try { if (fs.statSync(full).isFile()) return full; } catch {}
    return null;
  }
  const dirs = [...extraPaths, ...envPath.split(path.delimiter)].filter(Boolean);
  const extensions = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')]
    : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command + ext.toLowerCase());
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch {}
      const candidateUpper = path.join(dir, command + ext.toUpperCase());
      try { if (fs.statSync(candidateUpper).isFile()) return candidateUpper; } catch {}
    }
  }
  if (process.platform === 'win32' && command.toLowerCase() === 'codex') {
    try {
      const base = 'C:\\Program Files\\WindowsApps';
      const dirsFound = fs.readdirSync(base).filter((name) => name.startsWith('OpenAI.Codex_')).sort().reverse();
      for (const dir of dirsFound) {
        const candidate = path.join(base, dir, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {}
  }
  return null;
}

export function isCwdAllowed(cwd, allowedRoots = []) {
  if (!allowedRoots.length) return true;
  const normalize = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const target = normalize(cwd);
  return allowedRoots.some((root) => {
    const base = normalize(root);
    return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  });
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {});
    } catch {}
    try { child.kill('SIGKILL'); } catch {}
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

export class BridgeAgent {
  constructor(config, options = {}) {
    if (!config.token) throw new Error('Bridge token is required');
    if (!config.deviceId) throw new Error('Bridge deviceId is required');
    this.config = {
      maxConcurrent: 3,
      extraPath: [],
      allowedCwdRoots: [],
      ...config,
      serverUrl: config.serverUrl || 'ws://127.0.0.1:18787/ws/bridge'
    };
    this.baseDir = options.baseDir || process.cwd();
    if (this.config.extraPath.length) {
      process.env.PATH = [...this.config.extraPath, process.env.PATH || ''].join(path.delimiter);
    }
    this.profiles = buildProfiles(this.config);
    this.dshClients = new Map();
    this.ws = null;
    this.shouldRun = false;
    this.reconnectDelay = 1000;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.presenceTimer = null;
    this.pending = [];
    this.active = new Map();
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
  }

  profileSessionPath(profile) {
    const file = profile.sessionFile || 'dsh-session.json';
    return path.isAbsolute(file) ? file : path.resolve(this.baseDir, file);
  }

  getDshClient(name, profile) {
    if (!this.dshClients.has(name)) {
      this.dshClients.set(name, new DshClient({
        baseUrl: profile.baseUrl,
        token: profile.token,
        cwd: profile.cwd || '',
        sessionFile: this.profileSessionPath(profile)
      }));
    }
    return this.dshClients.get(name);
  }

  profileInfo() {
    return Object.entries(this.profiles).map(([name, profile]) => {
      if (profile.type === 'dsh') {
        const sessionExists = fs.existsSync(this.profileSessionPath(profile));
        const available = Boolean(sessionExists || profile.token);
        return {
          name,
          label: profile.label || name,
          type: 'dsh',
          available,
          reason: available ? null : 'DSH pairing session not found'
        };
      }
      const resolved = resolveExecutable(profile.command, this.config.extraPath);
      return {
        name,
        label: profile.label || name,
        type: 'process',
        available: Boolean(resolved),
        command: profile.command,
        resolvedCommand: resolved || undefined,
        reason: resolved ? null : `Executable not found: ${profile.command}`
      };
    });
  }

  send(message) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  start() {
    if (!this.WebSocketImpl) throw new Error('Node >=22 with global WebSocket is required');
    this.shouldRun = true;
    this.connect();
    this.heartbeatTimer = setInterval(() => this.send({ type: 'ping', time: Date.now() }), 20_000);
    this.presenceTimer = setInterval(() => this.send({ type: 'profiles', profiles: this.profileInfo() }), 15_000);
  }

  connect() {
    if (!this.shouldRun) return;
    const ws = new this.WebSocketImpl(this.config.serverUrl);
    this.ws = ws;
    let opened = false;
    ws.addEventListener('open', () => {
      opened = true;
      ws.send(JSON.stringify({
        type: 'hello',
        token: this.config.token,
        deviceId: this.config.deviceId,
        name: this.config.name || this.config.deviceId,
        hostname: os.hostname(),
        platform: this.platformName(),
        aliases: this.config.aliases || [],
        defaultCwd: this.config.defaultCwd || '',
        profiles: this.profileInfo()
      }));
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.type === 'hello.ack' && msg.ok) {
        this.reconnectDelay = 1000;
        console.log(`[bridge] connected to ${this.config.serverUrl} as ${this.config.deviceId}`);
      } else if (msg.type === 'task.start') {
        this.enqueue(msg.task);
      } else if (msg.type === 'task.cancel') {
        this.cancel(msg.id);
      }
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (event.code === 4401) console.error('[bridge] authentication rejected by control server');
      this.failInflight('Bridge connection lost');
      this.scheduleReconnect(opened ? 1000 : this.reconnectDelay);
    });
    ws.addEventListener('error', () => {
      try { ws.close(); } catch {}
    });
  }

  scheduleReconnect(delay) {
    if (!this.shouldRun || this.reconnectTimer) return;
    this.reconnectDelay = Math.min(30_000, delay * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, Math.round(delay * (0.85 + Math.random() * 0.3)));
  }

  platformName() {
    if (process.env.PREFIX?.includes('com.termux')) return 'android';
    return process.platform;
  }

  enqueue(task) {
    if (!task || !task.id) return;
    if (this.active.has(task.id) || this.pending.some((item) => item.id === task.id)) return;
    if (this.pending.length >= 100) {
      this.send({ type: 'task.result', id: task.id, status: 'failed', error: 'Bridge queue is full' });
      return;
    }
    this.pending.push(task);
    this.pump();
  }

  pump() {
    while (this.active.size < this.config.maxConcurrent && this.pending.length) {
      const task = this.pending.shift();
      const controller = new AbortController();
      const record = { task, controller, child: null, termination: null };
      this.active.set(task.id, record);
      this.runTask(record)
        .catch((error) => {
          this.send({
            type: 'task.result',
            id: task.id,
            status: controller.signal.aborted ? 'cancelled' : 'failed',
            error: error.message || String(error)
          });
        })
        .finally(() => {
          this.active.delete(task.id);
          this.pump();
          this.send({ type: 'profiles', profiles: this.profileInfo() });
        });
    }
  }

  cancel(id) {
    const pendingIndex = this.pending.findIndex((task) => task.id === id);
    if (pendingIndex >= 0) {
      this.pending.splice(pendingIndex, 1);
      this.send({ type: 'task.result', id, status: 'cancelled', error: 'Cancelled before start' });
      return;
    }
    const record = this.active.get(id);
    if (!record) return;
    record.termination = 'cancelled';
    record.controller.abort();
    if (record.child) killProcessTree(record.child);
  }

  failInflight(reason) {
    const pendingIds = this.pending.map((task) => task.id);
    this.pending = [];
    for (const id of pendingIds) this.send({ type: 'task.result', id, status: 'failed', error: reason });
    for (const [id, record] of this.active) {
      record.termination = 'failed';
      record.controller.abort();
      if (record.child) killProcessTree(record.child);
      this.send({ type: 'task.result', id, status: 'failed', error: reason });
    }
  }

  resolveCwd(requested, profile = {}) {
    const cwd = path.resolve(requested || profile.defaultCwd || this.config.defaultCwd || os.homedir());
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Working directory does not exist: ${cwd}`);
    if (!isCwdAllowed(cwd, this.config.allowedCwdRoots)) throw new Error(`Working directory is outside allowed roots: ${cwd}`);
    return cwd;
  }

  async runTask(record) {
    const { task } = record;
    if (task.kind === 'command') return this.runCommand(record);
    const profileName = task.agent || this.config.defaultAgent || (process.env.PREFIX ? 'dsh' : 'codex');
    const profile = this.profiles[profileName];
    if (!profile) throw new Error(`Unknown agent profile "${profileName}" on ${this.config.deviceId}`);
    if (profile.type === 'dsh') {
      if (task.cwd && profile.allowTermuxCwdAsDshCwd !== true) {
        // On Android, task.cwd is a Termux directory and is not valid inside DSH proot.
      }
      const client = this.getDshClient(profileName, profile);
      const result = await client.runPrompt({
        prompt: task.prompt,
        sessionId: task.sessionId || '',
        cwd: profile.cwd || '',
        timeoutSec: task.timeoutSec || 900,
        signal: record.controller.signal,
        onOutput: (data) => this.send({ type: 'task.output', id: task.id, data })
      });
      this.send({
        type: 'task.result',
        id: task.id,
        status: record.termination || result.status,
        exitCode: result.exitCode ?? (result.status === 'succeeded' ? 0 : null),
        summary: result.summary || '',
        error: record.termination ? 'Cancelled by user' : (result.error || null),
        meta: result.meta || (result.sessionId ? { externalSessionId: result.sessionId } : null)
      });
      return;
    }
    return this.runProcessProfile(record, profileName, profile);
  }

  runCommand(record) {
    const { task } = record;
    const cwd = this.resolveCwd(task.cwd);
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'powershell.exe';
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', task.command];
    } else if (this.platformName() === 'android') {
      command = process.env.PREFIX ? `${process.env.PREFIX}/bin/sh` : '/bin/sh';
      args = ['-c', task.command];
    } else {
      command = '/bin/sh';
      args = ['-lc', task.command];
    }
    return this.spawnAndReport(record, command, args, cwd, { prompt: '', promptMode: 'none' });
  }

  runProcessProfile(record, profileName, profile) {
    const { task } = record;
    const executable = resolveExecutable(profile.command, this.config.extraPath);
    if (!executable) throw new Error(`Agent profile "${profileName}" executable not found: ${profile.command}`);
    const cwd = this.resolveCwd(task.cwd, profile);
    let args = (profile.args || []).map((arg) => String(arg)
      .replaceAll('{cwd}', cwd)
      .replaceAll('{device}', this.config.deviceId));
    const promptMode = profile.promptMode || 'stdin';
    if (promptMode === 'arg') {
      const hasPlaceholder = args.some((arg) => arg.includes('{prompt}'));
      args = args.map((arg) => arg.replaceAll('{prompt}', task.prompt));
      if (!hasPlaceholder) args.push(task.prompt);
    }
    return this.spawnAndReport(record, executable, args, cwd, {
      ...profile,
      prompt: task.prompt,
      promptMode
    });
  }

  spawnAndReport(record, command, args, cwd, profile) {
    const { task } = record;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let drainTimer = null;
      const finish = (status, exitCode = null, error = null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        if (record.termination === 'cancelled') status = 'cancelled';
        else if (record.termination === 'failed') { status = 'failed'; error = error || 'Bridge connection lost'; }
        else if (record.termination === 'timeout') { status = 'timeout'; error = `Task exceeded ${task.timeoutSec || profile.timeoutSec || 120}s timeout`; }
        else if (status !== 'failed' && exitCode !== 0) {
          status = 'failed';
          error = error || `Process exited with code ${exitCode}`;
        }
        this.send({
          type: 'task.result',
          id: task.id,
          status,
          exitCode: status === 'succeeded' ? (exitCode ?? 0) : exitCode,
          error
        });
        resolve();
      };

      let child;
      try {
        child = spawn(command, args, {
          cwd,
          env: { ...process.env, ...(profile.env || {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32'
        });
      } catch (error) {
        finish('failed', null, error.message);
        return;
      }
      record.child = child;
      this.send({ type: 'task.accepted', id: task.id });
      const timeoutSec = task.timeoutSec || profile.timeoutSec || 120;
      timer = setTimeout(() => {
        record.termination = 'timeout';
        killProcessTree(child);
      }, timeoutSec * 1000);

      child.stdout?.on('data', (chunk) => this.send({ type: 'task.output', id: task.id, data: chunk.toString('utf8') }));
      child.stderr?.on('data', (chunk) => this.send({ type: 'task.output', id: task.id, data: chunk.toString('utf8') }));
      child.on('error', (error) => finish('failed', null, error.message));
      child.on('exit', (code) => {
        drainTimer = setTimeout(() => finish('succeeded', code, null), 1500);
      });

      if (profile.promptMode === 'stdin' && profile.prompt !== '') {
        child.stdin?.write(profile.prompt);
        if (!profile.prompt.endsWith('\n')) child.stdin?.write('\n');
      }
      child.stdin?.end();
    });
  }

  stop() {
    this.shouldRun = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.presenceTimer = null;
    this.failInflight('Bridge stopped');
    if (this.ws) try { this.ws.close(); } catch {}
    this.ws = null;
  }
}

export function loadBridgeConfig(configPath) {
  const resolved = path.resolve(configPath);
  const config = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
  return { config, baseDir: path.dirname(resolved) };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const idx = process.argv.indexOf('--config');
  const configArg = idx >= 0 && process.argv[idx + 1]
    ? process.argv[idx + 1]
    : (process.env.GLCACS_BRIDGE_CONFIG || 'bridge.config.json');
  const { config, baseDir } = loadBridgeConfig(configArg);
  if (process.env.GLCACS_BRIDGE_TOKEN) config.token = process.env.GLCACS_BRIDGE_TOKEN;
  if (process.env.GLCACS_SERVER_URL) config.serverUrl = process.env.GLCACS_SERVER_URL;
  const agent = new BridgeAgent(config, { baseDir });
  agent.start();
  process.on('SIGINT', () => { agent.stop(); process.exit(0); });
  process.on('SIGTERM', () => { agent.stop(); process.exit(0); });
}
