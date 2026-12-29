import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { AgyHarness } from './agy.mjs';
import { isAgy } from './agy-store.mjs';
import { DshClient } from './dsh-client.mjs';
import { CodexStore } from './codex-store.mjs';
import { DshHarness } from './dsh-harness.mjs';
import { offeredCapabilities, runCapability } from './capabilities.mjs';
import { CodexAppPipe, formatAppTurn } from './codex-app-pipe.mjs';
import { readCcSwitchOpenCodeUsage } from './opencode-usage.mjs';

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
      adapter: 'codex',
      label: 'Codex',
      command: 'codex',
      args: [...DEFAULT_CODEX_ARGS],
      promptMode: 'stdin'
    },
    agy: {
      type: 'process',
      label: 'AGY CLI',
      adapter: 'agy-cli',
      command: 'agy',
      args: [],
      promptMode: 'stdin'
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

function createCodexTiming(adapter) {
  const startedAtMs = Date.now();
  const stages = {};
  const notes = {};
  return {
    adapter,
    startedAtMs,
    mark(stage, note = '') {
      if (!Object.hasOwn(stages, stage)) stages[stage] = Date.now() - startedAtMs;
      if (note && !notes[stage]) notes[stage] = note;
    },
    performance() {
      return { adapter, startedAtMs, stages, ...(Object.keys(notes).length ? { notes } : {}) };
    }
  };
}

const VALID_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function resolveTaskReasoningEffort(model, value) {
  const requested = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (requested && !VALID_REASONING_EFFORTS.has(requested)) {
    throw Object.assign(new Error(`Unsupported reasoning_effort: ${requested}`), { code: 'invalid_reasoning_effort' });
  }
  if (requested) return requested;
  if (/^ccs-hfut\/glm-5\.3(?:-flash)?$/i.test(String(model || ''))) return 'high';
  if (/^ccs-opencode\/glm-5\.3(?:-fast)?$/i.test(String(model || ''))) return 'max';
  return '';
}

function measuredUsage(usage) {
  const inputTokens=usage?.input_tokens ?? usage?.inputTokens;
  const outputTokens=usage?.output_tokens ?? usage?.outputTokens;
  const cachedInputTokens=usage?.cached_input_tokens ?? usage?.cachedInputTokens ?? 0;
  if (![inputTokens,outputTokens,cachedInputTokens].every(n=>Number.isSafeInteger(n) && n>=0) ||
      cachedInputTokens>inputTokens) return undefined;
  return {inputTokens,cachedInputTokens,outputTokens};
}

// Match a receipt first. A single new item on a running turn also covers
// clients which merge a steer into the existing turn and omit user items.
function correlateAppTurn(turns, priorTurns, priorItems, receiptId, prompt) {
  const fresh = turn => (turn.items || []).filter(i => i.id && !priorItems.has(i.id));
  const candidates = turns.filter(t => t.id && (!priorTurns.has(t.id) || fresh(t).length));
  if (receiptId) return {turn:candidates.find(t=>t.id===receiptId),via:'receipt'};
  const normalize = s => String(s || '').replace(/\r\n/g,'\n').trim();
  const inputs = turn => fresh(turn).filter(i=>['userMessage','user_message'].includes(i.type));
  const matches = candidates.filter(t=>inputs(t).some(i=>{
    const text = i.text || (typeof i.content==='string' ? i.content :
      Array.isArray(i.content) ? i.content.map(c=>c?.text || '').join('') : '');
    return normalize(text) && normalize(text)===normalize(prompt);
  }));
  if (matches.length===1 && inputs(matches[0]).length===1) return {turn:matches[0],via:'user_message'};
  if (candidates.length===1 && inputs(candidates[0]).length===0) return {turn:candidates[0],via:'unique_delta'};
  return {ambiguous:candidates.length>0};
}

function partialFromAppTurn(turn, existingItemIds = new Set()) {
  const allItems = Array.isArray(turn?.items) ? turn.items : [];
  const fresh = allItems.filter((item) => item?.id && !existingItemIds.has(item.id));
  const items = fresh.length ? fresh : allItems;
  const assistant = [...items].reverse().find((item) => item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim());
  if (assistant) {
    return {
      text: assistant.text.trim(),
      source: 'codex-app.assistant_message.partial_timeout',
      meta: { adapter: 'codex-app', partial: true, reason: 'task_timeout', turnId: turn?.id || null, itemId: assistant.id || null }
    };
  }
  const formatted = formatAppTurn({ ...turn, items });
  const text = formatted.text.trim();
  if (!text) return null;
  return {
    text: text.slice(-4000),
    source: 'codex-app.process_summary.partial_timeout',
    meta: { adapter: 'codex-app', partial: true, reason: 'task_timeout', turnId: turn?.id || null, sourceEvent: 'process_summary' }
  };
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
    this.ags = new Map();
    this.dshHarnesses = new Map();
    this.sessionQueues = new Map();
    this.sessionActive = new Map();
    this.taskSession = new Map();
    this.sessionPrefs = new Map();
    this.threadMutex = new Map();
    this.fileBufferCache = new Map();
    this._codexStore = null;
    this._appPipe = null;
    this.appPipeCheckedAt = 0;
    this.appPipeAvailable = false;
    this.ws = null;
    this.shouldRun = false;
    this.stopping = false;
    this.reconnectDelay = 1000;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.presenceTimer = null;
    this.pending = [];
    this.active = new Map();
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.runtimeDir = options.runtimeDir || path.join(this.baseDir, 'runtime');
    this.activeRunsFile = path.join(this.runtimeDir, 'active-runs.json');
    this.outboxFile = path.join(this.runtimeDir, 'result-outbox.jsonl');
    this.outbox = new Map();
    this.orphanedRuns = [];
    this.loadRuntimeState();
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

  ensureRuntimeDir() {
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    try { fs.chmodSync(this.runtimeDir, 0o700); } catch {}
  }

  loadRuntimeState() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.activeRunsFile, 'utf8'));
      this.orphanedRuns = Array.isArray(saved) ? saved.slice(0, 200) : [];
    } catch {}
    try {
      const lines = fs.readFileSync(this.outboxFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (entry?.outboxId && entry?.message) this.outbox.set(entry.outboxId, entry);
        } catch {}
      }
    } catch {}
  }

  persistActiveRuns() {
    const runs = this.activeRunSummaries();
    const temp = `${this.activeRunsFile}.${process.pid}.tmp`;
    try {
      this.ensureRuntimeDir();
      fs.writeFileSync(temp, JSON.stringify(runs, null, 2), { mode: 0o600 });
      fs.renameSync(temp, this.activeRunsFile);
      try { fs.chmodSync(this.activeRunsFile, 0o600); } catch {}
    } catch {}
  }

  persistOutbox() {
    const temp = `${this.outboxFile}.${process.pid}.tmp`;
    try {
      this.ensureRuntimeDir();
      const content = [...this.outbox.values()].map((entry) => JSON.stringify(entry)).join('\n');
      fs.writeFileSync(temp, content ? `${content}\n` : '', { mode: 0o600 });
      fs.renameSync(temp, this.outboxFile);
      try { fs.chmodSync(this.outboxFile, 0o600); } catch {}
    } catch {}
  }

  findTaskContext(taskId) {
    const record = this.active.get(taskId);
    if (record) return { task: record.task, record };
    const pending = this.pending.find((task) => task.id === taskId);
    if (pending) return { task: pending, record: null };
    for (const items of this.sessionQueues.values()) {
      const queued = items.find((task) => task.id === taskId);
      if (queued) return { task: queued, record: null };
    }
    return null;
  }

  activeRunSummaries() {
    const seen = new Set();
    const runs = [];
    const add = (task, status, record = null) => {
      if (!task || seen.has(task.id)) return;
      seen.add(task.id);
      runs.push({
        taskId: task.id,
        attemptId: task.attemptId || '',
        runToken: task.runToken || '',
        status,
        sessionId: record?.threadId || task.sessionId || '',
        updatedAt: new Date().toISOString()
      });
    };
    for (const task of this.pending) add(task, 'queued');
    for (const items of this.sessionQueues.values()) for (const task of items) add(task, 'queued');
    for (const record of this.active.values()) add(record.task, record.status || 'running', record);
    return runs;
  }

  attachAttempt(message) {
    if (!message || !message.id || !['task.accepted', 'task.output', 'task.meta', 'task.state', 'task.result', 'task.activity'].includes(message.type)) return message;
    const context = this.findTaskContext(message.id);
    if (!context) return message;
    const enriched = { ...message };
    if (!enriched.attemptId && context.task.attemptId) enriched.attemptId = context.task.attemptId;
    if (!enriched.runToken && context.task.runToken) enriched.runToken = context.task.runToken;
    if (enriched.type === 'task.accepted' && context.record) {
      context.record.status = 'running';
      this.persistActiveRuns();
    } else if (enriched.type === 'task.state' && context.record && enriched.status) {
      context.record.status = enriched.status;
      this.persistActiveRuns();
    }
    return enriched;
  }

  sendRaw(message) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  queueResult(message) {
    const enriched = this.attachAttempt({ ...message });
    const outboxId = enriched.outboxId || crypto.randomUUID();
    const entry = {
      outboxId,
      taskId: String(enriched.id || ''),
      attemptId: enriched.attemptId || '',
      runToken: enriched.runToken || '',
      createdAt: new Date().toISOString(),
      message: { ...enriched, outboxId }
    };
    this.outbox.set(outboxId, entry);
    try {
      this.ensureRuntimeDir();
      fs.appendFileSync(this.outboxFile, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush:true });
      try { fs.chmodSync(this.outboxFile, 0o600); } catch {}
    } catch {}
    return this.sendRaw(entry.message);
  }

  flushOutbox() {
    for (const entry of this.outbox.values()) this.sendRaw(entry.message);
  }

  ackResult(outboxId) {
    const key = String(outboxId || '');
    if (!key || !this.outbox.delete(key)) return false;
    this.persistOutbox();
    return true;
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
      if (isAgy(name)) {
        const agy=this.getAgy(name);
        const app=name==='agy-app';
        const available=agy.available;
        return { name, type:'process', adapter:app?'agy-app':'agy-cli',
          label:profile.label||(app?'AGY App':'AGY CLI'), available,
          historyAvailable:fs.existsSync(agy.store.file),
          reason:available?null:(app?'请先打开 Antigravity App':'未找到 AGY CLI') };
      }
      const resolved = resolveExecutable(profile.command, this.config.extraPath);
      const isCodex = profile.adapter === 'codex' || name === 'codex';
      return {
        name,
        label: profile.label || name,
        type: 'process',
        available: Boolean(resolved),
        command: profile.command,
        resolvedCommand: resolved || undefined,
        ...(isCodex ? {
          adapter: 'codex',
          pipePreferred: profile.useAppPipe !== false,
          pipeAlive: Boolean(this.appPipeAvailable),
          pipeCheckedAt: this.appPipeCheckedAt ? new Date(this.appPipeCheckedAt).toISOString() : null
        } : {}),
        reason: resolved ? null : `Executable not found: ${profile.command}`
      };
    });
  }

  send(message) {
    if (this.stopping) return false;
    const enriched = this.attachAttempt(message);
    if (enriched?.type === 'task.result' && !enriched.outboxId) return this.queueResult(enriched);
    return this.sendRaw(enriched);
  }

  start() {
    if (!this.WebSocketImpl) throw new Error('Node >=22 with global WebSocket is required');
    this.shouldRun = true;
    this.stopping = false;
    this.persistActiveRuns();
    this.connect();
    this.heartbeatTimer = setInterval(() => this.send({
      type: 'ping',
      time: Date.now(),
      activeRuns: this.activeRunSummaries(),
      pipeAlive: Boolean(this.appPipeAvailable),
      pipeCheckedAt: this.appPipeCheckedAt ? new Date(this.appPipeCheckedAt).toISOString() : null
    }), 20_000);
    this.presenceTimer = setInterval(() => {
      this.refreshPipeHealth().catch(() => {});
    }, 15_000);
    this.refreshPipeHealth().catch(() => {});
  }

  reportOrphanedRuns() {
    if (!this.orphanedRuns.length || !this.ws || this.ws.readyState !== 1) return;
    const remaining = [];
    for (const run of this.orphanedRuns) {
      const sent = this.sendRaw({
        type: 'task.state',
        id: run.taskId,
        attemptId: run.attemptId || '',
        runToken: run.runToken || '',
        status: 'unknown',
        reason: 'bridge_restarted',
        error: 'Bridge restarted before task completion was confirmed',
        meta: run.sessionId ? { externalSessionId: run.sessionId } : undefined
      });
      if (!sent) remaining.push(run);
    }
    this.orphanedRuns = remaining;
  }

  handleReconcile(tasks = []) {
    for (const task of tasks) {
      if (!task?.id) continue;
      const context = this.findTaskContext(task.id);
      if (context) {
        const status = context.record?.status || 'queued';
        this.send({
          type: 'task.state',
          id: task.id,
          status,
          meta: context.record?.threadId ? { externalSessionId: context.record.threadId } : undefined
        });
        continue;
      }
      const queuedResult = [...this.outbox.values()].some((entry) =>
        entry.taskId === task.id
        && entry.attemptId === task.attemptId
        && entry.runToken === task.runToken
      );
      if (queuedResult) {
        this.flushOutbox();
        continue;
      }
      if (task.status === 'waiting_human' || (task.status === 'recovering' && task.recoveryFrom === 'waiting_human')) {
        this.send({
          type: 'task.state',
          id: task.id,
          attemptId: task.attemptId,
          runToken: task.runToken,
          status: 'waiting_human',
          reason: task.waitingReason || 'waiting_for_human'
        });
        continue;
      }
      this.send({
        type: 'task.state',
        id: task.id,
        attemptId: task.attemptId,
        runToken: task.runToken,
        status: 'unknown',
        reason: 'bridge_run_not_found',
        error: 'Bridge reconnected but has no active record for this attempt'
      });
    }
    this.flushOutbox();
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
        ...offeredCapabilities(this.config),
        token: this.config.token,
        deviceId: this.config.deviceId,
        name: this.config.name || this.config.deviceId,
        hostname: os.hostname(),
        platform: this.platformName(),
        aliases: this.config.aliases || [],
        defaultCwd: this.config.defaultCwd || '',
        profiles: this.profileInfo(),
        activeRuns: this.activeRunSummaries(),
        pipeAlive: Boolean(this.appPipeAvailable),
        orphanedRuns: this.orphanedRuns
      }));
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.type === 'hello.ack' && msg.ok) {
        this.reconnectDelay = 1000;
        console.log(`[bridge] connected to ${this.config.serverUrl} as ${this.config.deviceId}`);
        this.flushOutbox();
        this.reportOrphanedRuns();
        this.refreshPipeHealth(true).catch(() => {});
      } else if (msg.type === 'task.start') {
        this.enqueue(msg.task);
      } else if (msg.type === 'task.cancel') {
        this.cancel(msg.id, msg.reason);
      } else if (msg.type === 'task.result.ack') {
        this.ackResult(msg.outboxId);
      } else if (msg.type === 'runs.reconcile') {
        this.handleReconcile(msg.tasks || []);
      } else if (msg.type === 'harness.request') {
        this.handleHarnessMessage(msg);
      }
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (event.code === 4401) console.error('[bridge] authentication rejected by control server');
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

  sessionLockKey(task) {
    const adapter=this.localAdapter(task);
    if (adapter==='dsh' || task.kind !== 'agent') return null;
    const ref = task.sessionId && task.sessionId !== '__new__' ? task.sessionId : (task.sessionTitle || '');
    return ref ? `${adapter}:${String(ref).trim().toLowerCase()}` : null;
  }

  enqueue(task) {
    if (!task || !task.id) return;
    if (this.active.has(task.id) || this.pending.some((item) => item.id === task.id)) return;
    for (const q of this.sessionQueues.values()) if (q.some((item) => item.id === task.id)) return;
    const hasResult = [...this.outbox.values()].some((entry) =>
      entry.taskId === task.id
      && entry.attemptId === task.attemptId
      && entry.runToken === task.runToken
    );
    if (hasResult) {
      this.flushOutbox();
      return;
    }
    const orphaned = this.orphanedRuns.find((run) =>
      run.taskId === task.id
      && run.attemptId === task.attemptId
      && run.runToken === task.runToken
    );
    if (orphaned) {
      this.reportOrphanedRuns();
      return;
    }
    const skey = this.sessionLockKey(task);
    if (skey) {
      const queue = this.sessionQueues.get(skey) || [];
      if (queue.length >= 50) {
        this.send({ type: 'task.result', id: task.id, attemptId: task.attemptId, runToken: task.runToken, status: 'failed', error: 'Session queue is full' });
        return;
      }
      if ((task.mode || task.deliveryMode) === 'steer') {
        const activeId = this.sessionActive.get(skey);
        const activeRecord = activeId ? this.active.get(activeId) : null;
        if (activeRecord?.isAppTurn && this.active.size < this.config.maxConcurrent) {
          this.taskSession.set(task.id, null);
          this.startRecord(task, null);
          return;
        }
        queue.unshift(task);
        if (activeRecord && task.agent!=='agy-app') {
          activeRecord.termination = 'interrupted';
          if (activeRecord.child || activeRecord.task.agent==='agy') activeRecord.controller.abort();
          if (activeRecord.child) killProcessTree(activeRecord.child);
          activeRecord.wakeWait?.();
        }
      } else queue.push(task);
      this.sessionQueues.set(skey, queue);
      this.taskSession.set(task.id, skey);
      this.persistActiveRuns();
      this.pump();
      return;
    }
    if (this.pending.length >= 100) {
      this.send({ type: 'task.result', id: task.id, attemptId: task.attemptId, runToken: task.runToken, status: 'failed', error: 'Bridge queue is full' });
      return;
    }
    this.pending.push(task);
    this.persistActiveRuns();
    this.pump();
  }

  startRecord(task, skey = null) {
    if (this.active.has(task.id)) return;
    const controller = new AbortController();
    const record = { task, controller, child: null, termination: null, status: 'queued', lastActivityAtMs: Date.now(), sessionKey: skey, lockKeys: new Set(skey ? [skey] : []), threadId: task.sessionId || '' };
    this.active.set(task.id, record);
    if (skey) this.sessionActive.set(skey, task.id);
    this.persistActiveRuns();
    this.send({ type: 'task.accepted', id: task.id });
    this.runTask(record)
      .catch((error) => {
        if (controller.signal.aborted && !record.termination) record.termination = 'cancelled';
        this.send({
          type: 'task.result',
          id: task.id,
          status: record.termination === 'timeout' ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'failed',
          error: record.termination === 'interrupted' ? 'Interrupted by steer message' : (error.message || String(error)),
          meta: { externalSessionId: record.threadId || task.sessionId || undefined }
        });
      })
      .finally(() => {
        this.active.delete(task.id);
        for (const key of record.lockKeys) if (this.sessionActive.get(key) === task.id) this.sessionActive.delete(key);
        this.taskSession.delete(task.id);
        if (!this.stopping) this.persistActiveRuns();
        this.pump();
        this.send({ type: 'profiles', profiles: this.profileInfo() });
      });
  }

  pump() {
    while (this.active.size < this.config.maxConcurrent && this.pending.length) {
      const task = this.pending.shift();
      this.startRecord(task, null);
    }
    if (this.active.size >= this.config.maxConcurrent) return;
    for (const [skey, queue] of this.sessionQueues) {
      while (queue.length && this.active.size < this.config.maxConcurrent) {
        if (this.sessionActive.has(skey)) break;
        const task = queue.shift();
        this.startRecord(task, skey);
      }
    }
    for (const [key, q] of this.sessionQueues) if (!q.length) this.sessionQueues.delete(key);
  }

  cancel(id, reason = '') {
    const pendingIndex = this.pending.findIndex((task) => task.id === id);
    if (pendingIndex >= 0) {
      const [removed] = this.pending.splice(pendingIndex, 1);
      this.send({ type: 'task.result', id, attemptId: removed.attemptId, runToken: removed.runToken, status: 'cancelled', error: 'Cancelled before start' });
      this.persistActiveRuns();
      this.pump();
      return;
    }
    for (const [skey, queue] of this.sessionQueues) {
      const idx = queue.findIndex((task) => task.id === id);
      if (idx >= 0) {
        const [removed] = queue.splice(idx, 1);
        this.send({ type: 'task.result', id, attemptId: removed.attemptId, runToken: removed.runToken, status: 'cancelled', error: 'Cancelled before start' });
        this.persistActiveRuns();
        this.pump();
        return;
      }
    }
    const record = this.active.get(id);
    if (!record) return;
    record.termination = reason === 'timeout' ? 'timeout' : 'cancelled';
    record.controller.abort();
    if (record.child) killProcessTree(record.child);
    record.wakeWait?.();
  }

  markActivity(record, source = 'activity') {
    if (!record || !record.task?.id) return;
    const now = Date.now();
    record.lastActivityAtMs = now;
    if (!record.lastActivitySentAt || now - record.lastActivitySentAt >= 1000) {
      record.lastActivitySentAt = now;
      this.send({ type: 'task.activity', id: record.task.id, source: String(source).slice(0, 40) });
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
      const harness = this.getDshHarness(profileName,profile);
      const result = await harness.handle('messages.send',{
        sessionId:task.sessionId || '',text:task.prompt,mode:task.mode || 'queue',files:task.files || [],
        model:task.model,modelProvider:task.modelProvider,reasoningEffort:task.reasoningEffort,
        cwd:task.cwd || profile.cwd,agentPreset:task.agentPreset,waitSec:task.timeoutSec || 900,
        signal:record.controller.signal,requestId:task.attemptId,
        onAccepted:receipt=>{
          record.threadId=receipt.sessionId;
          record.dsh=true;
          for(const other of this.active.values()){
            if(other!==record && other.dsh && other.threadId===record.threadId) {
              record.overlap=true;
              other.overlap=true;
            }
          }
          this.send({type:'task.meta',id:task.id,meta:{...receipt, externalSessionId:receipt.sessionId}});
          this.persistActiveRuns();
        },
        ambiguous:()=>record.overlap,
        onState:(status,reason)=>this.send({type:'task.state',id:task.id,status,reason,sessionId:record.threadId}),
        onActivity:source=>this.markActivity(record,source)
      });
      if (result.ambiguous && !record.termination) {
        this.send({type:'task.state',id:task.id,status:'unknown',reason:'dsh_turn_unconfirmed',sessionId:result.sessionId});
        return;
      }
      const timedOut=result.timedOut || record.termination==='timeout';
      const status=timedOut?'timeout':record.termination || result.cancelled?'cancelled':'succeeded';
      this.send({type:'task.result',id:task.id,status,exitCode:status==='succeeded'?0:null,
        error:timedOut?'DSH idle timeout':status==='cancelled'?'Cancelled':null,
        summary:result.text || '', events:result.events || [],
        finalAnswer:status==='cancelled'?'':result.finalAnswer, finalAnswerSource:result.finalAnswerSource,
        finalAnswerMeta:result.finalAnswerMeta, meta:{externalSessionId:result.sessionId,mode:result.mode}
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
    if (isAgy(profileName)) return this.getAgy(profileName).run(this,record);
    if (profileName === 'codex' || profile.adapter === 'codex') return this.runCodexTask(record, profileName, profile);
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

  getCodexStore(profile = {}) {
    if (!this._codexStore) this._codexStore = new CodexStore({ codexHome: profile.codexHome || this.config.codexHome || path.join(os.homedir(), '.codex') });
    return this._codexStore;
  }

  getDshHarness(name, profile) {
    if (!this.dshHarnesses.has(name)) {
      const client = this.getDshClient(name, profile);
      this.dshHarnesses.set(name, new DshHarness({
        client,
        readFile: (file) => this.fetchTaskFileBuffer(file),
        ensureAuth: () => client.ensureAuth()
      }));
    }
    return this.dshHarnesses.get(name);
  }

  httpOrigin() {
    const u = new URL(this.config.serverUrl);
    return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  }

  async fetchTaskFileBuffer(file, { cache = true } = {}) {
    if (cache && file.fileId && this.fileBufferCache.has(file.fileId)) return this.fileBufferCache.get(file.fileId);
    const id = file.fileId || '';
    if (!/^[a-f0-9]{16}$/.test(id)) throw new Error(`Invalid file reference: ${id}`);
    const res = await fetch(`${this.httpOrigin()}/api/bridge-files/${id}`, {
      headers: { Authorization: `Bearer ${this.config.token}` },
      redirect:'error', signal:AbortSignal.timeout(cache?120000:28000)
    });
    if (!res.ok) throw new Error(`Failed to download attachment ${file.name || id}: HTTP ${res.status}`);
    const length=Number(res.headers.get('content-length'));
    if (length>50*1024*1024) { await res.body?.cancel(); throw new Error('Attachment too large'); }
    const buf = Buffer.from(await res.arrayBuffer());
    if (cache) {
      let total=[...this.fileBufferCache.values()].reduce((n,v)=>n+v.length,buf.length);
      while(this.fileBufferCache.size && (this.fileBufferCache.size>=20 || total>64*1024*1024)) {
        const oldest=this.fileBufferCache.keys().next().value;
        total-=this.fileBufferCache.get(oldest).length;
        this.fileBufferCache.delete(oldest);
      }
      this.fileBufferCache.set(id,buf);
    }
    return buf;
  }

  cleanupFileCache() {
    try {
      const root = path.join(this.baseDir, 'file-cache');
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      for (const name of fs.readdirSync(root)) {
        const full = path.join(root, name);
        try { if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true }); } catch {}
      }
    } catch {}
  }

  async withThreadLock(key, fn) {
    const prev = this.threadMutex.get(key) || Promise.resolve();
    let unlock;
    const cur = new Promise((resolve) => { unlock = resolve; });
    const chain = prev.catch(() => {}).then(() => cur);
    this.threadMutex.set(key, chain);
    await prev.catch(() => {});
    try { return await fn(); } finally {
      unlock();
      if (this.threadMutex.get(key) === chain) this.threadMutex.delete(key);
    }
  }

  async runCodexTask(record, profileName, profile) {
    const { task } = record;
    const store = this.getCodexStore(profile);
    const pref = this.sessionPrefs.get(task.sessionId) || {};
    let sessionInfo = null;
    const explicitSession = task.sessionId && task.sessionId !== '__new__' ? String(task.sessionId) : '';
    if (explicitSession || task.sessionTitle) {
      sessionInfo = await store.findSession(explicitSession || task.sessionTitle);
      if (explicitSession && !sessionInfo) {
        const rollout = store.locateRollout({ sessionId: explicitSession, rolloutPath: '' });
        if (rollout) sessionInfo = { sessionId: explicitSession, cwd: '', model: '', rolloutPath: rollout };
        else throw new Error(`Codex 历史对话不存在: ${explicitSession}`);
      }
    }
    const resumeId = sessionInfo?.sessionId || '';
    if (task.requireSessionId && (!explicitSession || resumeId !== explicitSession)) throw new Error('session_id_mismatch');
    const cwd = this.resolveCwd(task.cwd || sessionInfo?.cwd || profile.defaultCwd, profile);
    const lockKey = resumeId || `new:${task.id}`;
    if (lockKey && record.sessionKey !== lockKey) {
      const canonical = `codex:${lockKey.toLowerCase()}`;
      record.lockKeys.add(canonical);
      this.sessionActive.set(canonical, task.id);
    }
    return this.withThreadLock(lockKey, async () => {
      let modelUsed = '';
      let providerUsed = task.modelProvider || '';
      if (task.model) {
        const resolved = await store.resolveModel(task.model);
        modelUsed = resolved.id || '';
        if (!providerUsed) providerUsed = resolved.provider || '';
      } else if (pref.model) {
        modelUsed = pref.model;
        providerUsed = providerUsed || pref.modelProvider || '';
      }
      const reasoningEffort = resolveTaskReasoningEffort(modelUsed, task.reasoningEffort);
      record.threadId = resumeId || '';
      const localFiles = await this.materializeFiles(task);
      let prompt = task.prompt || (localFiles.length ? '请查看用户上传的附件并完成任务。' : '');
      if (localFiles.length) {
        prompt += `\n\n[用户随消息上传了以下附件，文件已保存在本机，请使用工具读取；图片也已通过图片参数附加：]\n${localFiles.map((f) => `- ${f.name} (${f.mimeType || 'unknown'}) -> ${f.localPath}`).join('\n')}`;
      }
      if (profile.useAppPipe !== false && (resumeId || !task.cwd)) {
        const timing = createCodexTiming('codex-app-pipe');
        record.timing = timing;
        timing.mark('processLaunch');
        if (await this.isAppPipeAvailable()) {
          timing.mark('processReady');
          timing.mark('authConfigLoaded', 'app_pipe_tools_list');
          return this.runCodexViaAppPipe(record, profile, { resumeId, modelUsed, thinking: reasoningEffort, prompt, localFiles, timing });
        }
      }
      const approvalArgs = profile.approvalArgs || ['--approve-for-me'];
      const modelArgs = [];
      if (modelUsed) modelArgs.push('-m', modelUsed);
      if (modelUsed && providerUsed) modelArgs.push('-c', `model_provider=${JSON.stringify(providerUsed)}`);
      if (reasoningEffort) modelArgs.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
      const imageArgs = localFiles.filter((f) => (f.mimeType || '').startsWith('image/')).flatMap((f) => ['-i', f.localPath]);
      const args = resumeId
        ? ['exec', '--skip-git-repo-check', '--color', 'never', ...approvalArgs, 'resume', '--json', ...modelArgs, ...imageArgs, resumeId]
        : ['exec', '--skip-git-repo-check', '--color', 'never', ...approvalArgs, '--json', '-C', cwd, ...modelArgs, ...imageArgs];
      const finalArgs = [...(profile.commandPrefixArgs || []), ...args];
      const executable = resolveExecutable(profile.command, this.config.extraPath);
      if (!executable) throw new Error(`Codex executable not found: ${profile.command}`);
      const timing = createCodexTiming('codex-cli');
      record.timing = timing;
      timing.mark('processLaunch');
      const state = { threadId: resumeId, events: [], lastAgentText: '', modelUsed: modelUsed || sessionInfo?.model || '', timing };
      const result = await this.spawnCodexProcess(record, executable, finalArgs, cwd, prompt, state, profile);
      timing.mark('completed');
      const performance = timing.performance();
      this.send({
        type: 'task.output',
        id: task.id,
        data: `[Codex 耗时] ${Object.entries(performance.stages).map(([key, value]) => `${key}=${value}ms`).join(' ')}\n`
      });
      const assistantEvents = state.events.filter((e) => e.kind === 'assistant' && typeof e.text === 'string' && e.text.trim());
      const lastAssistant = assistantEvents.at(-1) || null;
      let finalAnswer = lastAssistant ? lastAssistant.text.trim() : '';
      let finalAnswerSource = finalAnswer ? 'codex-cli.assistant_message' : 'none';
      let finalAnswerMeta = finalAnswer
        ? { adapter: 'codex-cli', itemId: lastAssistant.itemId || null, candidateCount: assistantEvents.length, sourceEvent: 'assistant_message' }
        : null;
      if (result.status !== 'succeeded' && !finalAnswer) {
        const lastTool = [...state.events].reverse().find((event) => event.kind === 'tool' && event.summary);
        if (lastTool?.summary) {
          finalAnswer = `[阶段性摘要]\n${lastTool.summary}`.slice(-4000);
          finalAnswerSource = 'codex-cli.process_summary.partial_timeout';
          finalAnswerMeta = { adapter: 'codex-cli', partial: true, reason: `task_${result.status}`, sourceEvent: 'tool_summary' };
        }
      } else if (result.status !== 'succeeded' && finalAnswer) {
        finalAnswerSource = 'codex-cli.assistant_message.partial_timeout';
        finalAnswerMeta = { ...(finalAnswerMeta || {}), partial: true, reason: `task_${result.status}` };
      }
      this.send({
        type: 'task.result',
        id: task.id,
        status: result.status,
        exitCode: result.exitCode,
        error: result.error || null,
        summary: state.lastAgentText ? state.lastAgentText.slice(0, 8000) : '',
        events: [...state.events.slice(0, 999), { kind: 'timing', performance }].slice(0, 1000),
        finalAnswer,
        finalAnswerSource,
        finalAnswerMeta: finalAnswerMeta || { reason: result.status === 'succeeded' ? 'no_assistant_message' : `task_${result.status}` },
        meta: {
          externalSessionId: state.threadId || resumeId || undefined,
          model: state.modelUsed || undefined,
          modelProvider: providerUsed || undefined,
          usage: state.usage,
          attachments: localFiles.map((f) => ({ name: f.name, size: f.size })),
          performance
        }
      });
      return result;
    });
  }

  getAppPipe() {
    if (!this._appPipe) {
      this._appPipe = new CodexAppPipe({
        pipePath: this.config.codexAppPipePath || '',
        getFallbackThreadId: async () => {
          try { return (await this.getCodexStore().listSessions({ limit: 1 })).items[0]?.sessionId || ''; } catch { return ''; }
        }
      });
    }
    return this._appPipe;
  }

  async isAppPipeAvailable() {
    if (this.appPipeCheckedAt && Date.now() - this.appPipeCheckedAt < 20_000) return this.appPipeAvailable;
    try {
      const tools = await this.getAppPipe().listTools();
      this.appPipeAvailable = Array.isArray(tools) && tools.some((t) => t.name === 'send_message_to_thread');
    } catch {
      this.appPipeAvailable = false;
      this.getAppPipe().toolsCache = null;
    }
    this.appPipeCheckedAt = Date.now();
    return this.appPipeAvailable;
  }

  async refreshPipeHealth(force = false) {
    if (!Object.values(this.profiles).some((profile) => profile.adapter === 'codex' || profile.command === 'codex')) {
      if(this.profiles['agy-app'] || this.profiles.agy)this.send({type:'profiles',profiles:this.profileInfo()});
      return;
    }
    if (force) this.appPipeCheckedAt = 0;
    await this.isAppPipeAvailable();
    this.send({ type: 'profiles', profiles: this.profileInfo() });
  }

  pipeSleep(ms, record) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); record.wakeWait = null; resolve(); }
      record.wakeWait = done;
    });
  }

  async runCodexViaAppPipe(record, profile, info) {
    const { task } = record;
    record.isAppTurn = true;
    record.lastActivityAtMs = record.lastActivityAtMs || Date.now();
    const { resumeId, modelUsed, thinking, prompt, timing } = info;
    const turnTiming = timing || createCodexTiming('codex-app-pipe');
    record.timing = turnTiming;
    if (!timing) {
      turnTiming.mark('processLaunch');
      turnTiming.mark('processReady');
      turnTiming.mark('authConfigLoaded', 'app_pipe_ready');
    }
    const pipe = this.getAppPipe();
    const validThinking = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(thinking) ? thinking : '';
    const existingIds = new Set();
    const existingItemIds = new Set();
    let sessionId = resumeId || '';
    let targetTurn = null;
    let receiptId = '';
    let correlation = '';
    let status = 'succeeded';
    let error = null;
    const sendDone = (st, errText, summary = '', events = [], finalAnswer = '', finalAnswerSource = 'none', finalAnswerMeta = null) => {
      turnTiming.mark('completed');
      const performance = turnTiming.performance();
      this.send({
        type: 'task.output',
        id: task.id,
        data: `[Codex App 耗时] ${Object.entries(performance.stages).map(([key, value]) => `${key}=${value}ms`).join(' ')}\n`
      });
      const timedEvents = [...events.slice(0, 999), { kind: 'timing', performance }].slice(0, 1000);
      this.send({
        type: 'task.result',
        id: task.id,
        status: st,
        exitCode: st === 'succeeded' ? 0 : null,
        error: errText || null,
        summary,
        events: timedEvents,
        finalAnswer,
        finalAnswerSource: finalAnswer ? finalAnswerSource : 'none',
        finalAnswerMeta: finalAnswer ? finalAnswerMeta : { ...(finalAnswerMeta || {}), reason: st === 'succeeded' ? 'extraction_unavailable' : `task_${st}` },
        meta: { externalSessionId: sessionId || undefined, model: modelUsed || undefined, via: 'codex-app-pipe',
          turnId: targetTurn?.id || undefined, mergedTurn:existingIds.has(targetTurn?.id), correlation,
          usage:measuredUsage(targetTurn?.usage), performance }
      });
    };
    try {
      if (sessionId) {
        const before = await pipe.callTool('read_thread', { threadId: sessionId, includeTurns: true, includeOutputs: false, turnLimit: 10, itemLimit: 100, maxOutputCharsPerItem: 0 }, 30_000);
        for (const t of before.turns || []) {
          existingIds.add(t.id);
          for (const it of t.items || []) if (it.id) existingItemIds.add(it.id);
        }
        record.threadId = sessionId;
        this.send({ type: 'task.meta', id: task.id, meta: { externalSessionId: sessionId } });
        this.send({ type: 'task.accepted', id: task.id });
        const receipt = await pipe.callTool('send_message_to_thread', {
          threadId: sessionId, prompt,
          ...(modelUsed ? { model: modelUsed } : {}),
          ...(validThinking ? { thinking: validThinking } : {})
        }, 60_000);
        receiptId = receipt?.turnId || receipt?.turn_id || receipt?.turn?.id || '';
      } else {
        this.send({ type: 'task.accepted', id: task.id });
        const createArgs = {
          prompt,
          target: { type: 'projectless' },
          ...(task.sessionTitle ? { title: String(task.sessionTitle).slice(0, 80) } : {}),
          ...(modelUsed ? { model: modelUsed } : {}),
          ...(validThinking ? { thinking: validThinking } : {})
        };
        const created = await pipe.callTool('create_thread', createArgs, 120_000);
        receiptId = created?.turnId || created?.turn?.id || '';
        sessionId = created?.threadId || created?.id || created?.thread?.id || '';
        const clientThreadId = created?.clientThreadId || (!sessionId && typeof created === 'string' ? created : '');
        if (!sessionId && clientThreadId) {
          const waited = await pipe.callTool('wait_threads', { targets: [{ clientThreadId }], timeoutMs: 120_000 }, 125_000);
          sessionId = waited?.threads?.[0]?.threadId || waited?.results?.[0]?.threadId || waited?.[0]?.threadId || '';
        }
        if (!sessionId) throw new Error(`Codex create_thread returned no threadId: ${JSON.stringify(created).slice(0, 500)}`);
        record.threadId = sessionId;
        this.send({ type: 'task.meta', id: task.id, meta: { externalSessionId: sessionId } });
      }
    } catch (err) {
      sendDone('failed', err.message || String(err));
      return;
    }

    const idleTimeoutMs = (task.timeoutSec || 900) * 1000;
    let progressNoted = false;
    let lastProgressStatus = '';
    let lastActivitySignature = '';
    let trackedTurnId = '';
    while (Date.now() - record.lastActivityAtMs < idleTimeoutMs) {
      if (record.termination === 'interrupted' || record.termination === 'cancelled' || record.termination === 'failed' || record.termination === 'timeout') break;
      try {
        const rt = await pipe.callTool('read_thread', {
          threadId: sessionId, includeTurns: true, includeOutputs: true, turnLimit: 6, itemLimit: 100, maxOutputCharsPerItem: 15_000
        }, 30_000);
        const turns = rt.turns || [];
        const match = correlateAppTurn(turns,existingIds,existingItemIds,receiptId,prompt);
        if (match.ambiguous || (trackedTurnId && match.turn && trackedTurnId!==match.turn.id)) {
          this.send({type:'task.state',id:task.id,status:'unknown',reason:'ambiguous_app_turn',sessionId});
          return;
        }
        if (match.turn) {
          trackedTurnId = match.turn.id;
          targetTurn = match.turn;
          correlation = match.via;
        }
        if (targetTurn) {
          turnTiming.mark('firstEvent');
          for (const item of targetTurn.items || []) {
            const itemType = item.type || '';
            if (['commandExecution', 'functionCall', 'functionCallOutput', 'toolCall', 'tool_call'].includes(itemType)) turnTiming.mark('firstTool');
          }
          const activitySignature = JSON.stringify((targetTurn.items || []).map((item) => [
            item.id || '', item.type || '', item.status || '', String(item.text || '').length,
            String(item.output?.text ?? item.output ?? '').length, String(item.summary || '').length
          ]));
          if (activitySignature !== lastActivitySignature) {
            lastActivitySignature = activitySignature;
            this.markActivity(record, 'app-turn');
          }
          if (!progressNoted || targetTurn.status !== lastProgressStatus) {
            progressNoted = true;
            lastProgressStatus = targetTurn.status || '';
            this.send({ type: 'task.output', id: task.id, data: `[Codex App 已受理该对话回合（当前状态 ${targetTurn.status}）]\n` });
          }
        }
        if (targetTurn && ['completed', 'failed', 'cancelled', 'error', 'interrupted'].includes(targetTurn.status)) break;
      } catch (err) {
        this.send({ type: 'task.output', id: task.id, data: `[App 状态查询重试] ${err.message}\n` });
      }
      const remainingIdle = Math.max(0, record.lastActivityAtMs + idleTimeoutMs - Date.now());
      await this.pipeSleep(Math.min(2500, remainingIdle), record);
    }
    if (record.termination === 'interrupted') {
      sendDone('cancelled', 'Interrupted by steer message (App 中的上一回合可能仍在后台收尾)');
      return;
    }
    if (record.termination === 'timeout' || (Date.now() - record.lastActivityAtMs >= idleTimeoutMs && (!targetTurn || !['completed', 'failed', 'cancelled', 'error', 'interrupted'].includes(targetTurn.status)))) {
      const partial = partialFromAppTurn(targetTurn, existingItemIds);
      sendDone(
        'timeout',
        `Codex App 回合超过 ${task.timeoutSec || 900}s 无活动`,
        partial?.text || '',
        targetTurn ? formatAppTurn(targetTurn).events : [],
        partial?.text || '',
        partial?.source || 'none',
        partial?.meta || null
      );
      return;
    }
    if (record.termination === 'cancelled' || record.termination === 'failed') {
      sendDone('cancelled', record.termination === 'cancelled' ? 'Cancelled by user' : 'Bridge connection lost');
      return;
    }
    if (!targetTurn || !['completed', 'failed', 'cancelled', 'error', 'interrupted'].includes(targetTurn.status)) {
      sendDone('timeout', `Codex App 回合超过 ${task.timeoutSec || 900}s 未完成`);
      return;
    }
    const freshItems = (targetTurn.items || []).filter((it) => it.id && !existingItemIds.has(it.id));
    const displayTurn = freshItems.length ? { ...targetTurn, items: freshItems } : targetTurn;
    const displayFormatted = formatAppTurn(displayTurn);
    if (displayFormatted.text) this.send({ type: 'task.output', id: task.id, data: displayFormatted.text + '\n' });
    const assistantTexts = (displayTurn.items || []).filter((i) => i.type === 'agentMessage' && i.text).map((i) => i.text);
    if (targetTurn.status !== 'completed') { status = targetTurn.status === 'cancelled' ? 'cancelled' : 'failed'; error = targetTurn.error?.message || `Codex App 回合结束状态：${targetTurn.status}`; }
    let finalInfo = { text: '', source: 'none', meta: { adapter: 'codex-app', turnId: targetTurn.id || null, reason: 'no_final_answer' } };
    if (status === 'succeeded') {
      const turnItems = displayTurn.items || [];
      const phased = turnItems.filter((i) => i.type === 'agentMessage' && i.phase === 'final_answer' && typeof i.text === 'string' && i.text.trim());
      const lastItem = turnItems.at(-1);
      if (phased.length) {
        const msg = phased.at(-1);
        finalInfo = {
          text: msg.text.trim(),
          source: 'codex-app.assistant_message.final_answer',
          meta: { adapter: 'codex-app', turnId: targetTurn.id || null, itemId: msg.id || null, phase: msg.phase, sourceEvent: 'agentMessage' }
        };
      } else if (lastItem?.type === 'agentMessage' && typeof lastItem.text === 'string' && lastItem.text.trim()) {
        finalInfo = {
          text: lastItem.text.trim(),
          source: 'codex-app.assistant_message.last_message',
          meta: { adapter: 'codex-app', turnId: targetTurn.id || null, itemId: lastItem.id || null, phase: lastItem.phase || null, fallback: true, sourceEvent: 'agentMessage' }
        };
      }
    } else {
      const partial = partialFromAppTurn(displayTurn, existingItemIds);
      if (partial) {
        finalInfo = { text: partial.text, source: partial.source, meta: partial.meta };
      }
    }
    sendDone(status, error, assistantTexts.slice(-1)[0] || displayFormatted.text.slice(0, 4000), displayFormatted.events, finalInfo.text, finalInfo.source, finalInfo.meta);
  }

  emitCodexEvent(taskId, state, kind, text, extra = {}) {
    const clean = String(text || '').trimEnd();
    if (!clean) return;
    if (kind === 'assistant') state.lastAgentText = state.lastAgentText ? `${state.lastAgentText}\n\n${clean}` : clean;
    if (state.events.length < 1200) state.events.push({ kind, ...extra, ...(kind === 'assistant' ? { text: clean } : { summary: clean.slice(0, 2000) }) });
    this.send({ type: 'task.output', id: taskId, data: clean + '\n' });
  }

  processCodexLine(line, taskId, state) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj;
    try { obj = JSON.parse(trimmed); } catch {
      this.send({ type: 'task.output', id: taskId, data: line + '\n' });
      return;
    }
    state.timing?.mark('firstEvent');
    state.timing?.mark('authConfigLoaded', 'inferred_from_first_structured_event');
    const t = obj.type || obj.msg?.type || '';
    const threadId = obj.thread_id || obj.threadId || (t === 'thread.started' ? obj.id : '');
    if (threadId && t === 'thread.started') {
      state.threadId = String(threadId);
      const record = this.active.get(taskId);
      if (record) {
        record.threadId = state.threadId;
        this.persistActiveRuns();
      }
      this.send({ type: 'task.meta', id: taskId, meta: { externalSessionId: state.threadId } });
      return;
    }
    const item = obj.item || (t.startsWith('item.') ? null : null) || obj.msg?.item || null;
    if (item || obj.item) {
      const it = item;
      const itType = it.type || '';
      const completed = !t || t.endsWith('completed') || t === 'item';
      if (!completed && itType === 'agent_message') return;
      if (itType === 'agent_message') {
        this.emitCodexEvent(taskId, state, 'assistant', it.text || '', { itemId: it.id });
      } else if (itType === 'reasoning' && completed) {
        const text = Array.isArray(it.text) ? it.text.join('\n') : (it.text || '');
        if (text && state.events.length < 1200) state.events.push({ kind: 'reasoning', text: text.slice(0, 2000) });
      } else if (itType === 'command_execution' || itType === 'local_shell_call') {
        if (!completed) return;
        state.timing?.mark('firstTool');
        const cmd = it.command || it.cmd || '';
        const out = it.aggregated_output ?? it.output ?? '';
        const exit = it.exit_code ?? it.exitCode ?? '';
        this.emitCodexEvent(taskId, state, 'tool', `[工具: shell] ${cmd}\n${String(out).trim()}\n(exit ${exit})`, { name: 'shell', command: cmd, exitCode: exit });
      } else if (itType === 'mcp_tool_call' || itType === 'tool_call' || itType === 'function_call') {
        if (!completed) return;
        state.timing?.mark('firstTool');
        const name = it.tool || it.name || it.server || 'tool';
        this.emitCodexEvent(taskId, state, 'tool', `[工具: ${name}] ${JSON.stringify(it.arguments ?? it.input ?? '').slice(0, 800)}\n${String(it.result?.content?.[0]?.text || it.output || it.status || '').slice(0, 4000)}`, { name });
      } else if (itType === 'file_change') {
        if (!completed) return;
        this.emitCodexEvent(taskId, state, 'tool', `[文件变更] ${JSON.stringify(it.changes || it.paths || it.changes || '').slice(0, 1200)}`, { name: 'file_change' });
      }
      return;
    }
    if (t === 'turn.completed') {
      state.usage = measuredUsage(obj.usage || obj.msg?.usage);
      return;
    }
    if (t === 'turn.failed' || t === 'error') {
      const msg = obj.error?.message || obj.message || JSON.stringify(obj).slice(0, 2000);
      this.send({ type: 'task.output', id: taskId, data: `[Codex 错误] ${msg}\n` });
    }
  }

  spawnCodexProcess(record, command, args, cwd, prompt, state, profile = {}) {
    const { task } = record;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let drainTimer = null;
      let stdoutTail = '';
      const finish = (status, exitCode = null, error = null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        if (stdoutTail) { this.processCodexLine(stdoutTail, task.id, state); stdoutTail = ''; }
        if (record.termination === 'interrupted') { status = 'cancelled'; error = 'Interrupted by steer message'; }
        else if (record.termination === 'cancelled') { status = 'cancelled'; error = error || 'Cancelled by user'; }
        else if (record.termination === 'failed') { status = 'failed'; error = error || 'Bridge connection lost'; }
        else if (record.termination === 'timeout') { status = 'timeout'; error = `Task exceeded ${task.timeoutSec || 900}s timeout`; }
        else if (exitCode !== 0) { status = 'failed'; error = error || `Codex exited with code ${exitCode}`; }
        resolve({ status, exitCode: exitCode ?? (status === 'succeeded' ? 0 : null), error });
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
      } catch (error) { finish('failed', null, error.message); return; }
      record.child = child;
      this.send({ type: 'task.accepted', id: task.id });
      const timeoutMs = (task.timeoutSec || 900) * 1000;
      const resetIdleTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { record.termination = 'timeout'; killProcessTree(child); }, timeoutMs);
      };
      resetIdleTimer();
      child.stdout?.on('data', (chunk) => {
        this.markActivity(record, 'stdout');
        resetIdleTimer();
        stdoutTail += chunk.toString('utf8');
        const lines = stdoutTail.split(/\r?\n/);
        stdoutTail = lines.pop() || '';
        for (const line of lines) this.processCodexLine(line, task.id, state);
      });
      child.stderr?.on('data', (chunk) => {
        this.markActivity(record, 'stderr');
        resetIdleTimer();
        const text = chunk.toString('utf8');
        const filtered = text.split(/\r?\n/).filter((l) => l.trim() && !l.includes('ignoring ') && !l.startsWith('warning: Codex is ignoring')).join('\n');
        if (filtered) this.send({ type: 'task.output', id: task.id, data: filtered + '\n' });
      });
      child.stdin?.on('error', () => {});
      child.on('error', (error) => finish('failed', null, error.message));
      child.on('exit', (code) => { drainTimer = setTimeout(() => finish('succeeded', code, null), 1200); });
      child.stdin?.end(prompt);
    });
  }

  localSessionAction(action, payload={}) {
    const adapter=this.localAdapter(payload);
    switch(action) {
        case 'sessions.state':
          return this.localSessionState(payload);
        case 'sessions.cancel': {
          const ids = [];
          for (const r of this.active.values()) {
            if (this.localAdapter(r.task)!==adapter) continue;
            if ((payload.taskId && r.task.id === payload.taskId) || (payload.sessionId && (r.threadId === payload.sessionId || r.task.sessionId === payload.sessionId || r.lockKeys?.has(`${adapter}:${String(payload.sessionId).toLowerCase()}`)))) {
              ids.push(r.task.id);
              this.cancel(r.task.id);
            }
          }
          return { cancelled: ids, state: this.localSessionState(payload) };
        }
        case 'queue.update': {
          const itemId = String(payload.itemId || '');
          const act = typeof payload.action === 'string' ? { kind: payload.action } : (payload.action || {});
          const kind = act.kind || 'remove';
          let targetTask = null;
          for (const [key, items] of this.sessionQueues) {
            if (!key.startsWith(adapter+':')) continue;
            const idx = items.findIndex((t) => t.id === itemId && (!payload.sessionId || t.sessionId === payload.sessionId));
            if (idx >= 0) {
              targetTask = items[idx];
              if (kind === 'remove' || kind === 'cancel') { this.cancel(itemId); }
              else if (kind === 'edit') { targetTask.prompt = String(act.text ?? (Array.isArray(act.content) ? act.content.map((c) => c.text || '').join('\n') : act.content || '')); }
              else if (kind === 'steer') { items.splice(idx, 1); targetTask.mode = 'steer'; this.enqueue(targetTask); }
              break;
            }
          }
          return { updated: itemId, kind, found: Boolean(targetTask), state: this.localSessionState(payload) };
        }
    }
  }

  localAdapter(task) {
    const agent=task.agent || this.config.defaultAgent || 'codex';
    return isAgy(agent)||agent==='dsh'?agent:'codex';
  }

  getAgy(name) {
    if (!this.ags.get(name)?.command) {
      const profile=this.profiles[name];
      if (!profile) throw new Error('此设备未启用指定的 AGY 入口。');
      const resolved=profile.command && resolveExecutable(profile.command,this.config.extraPath);
      this.ags.set(name,new AgyHarness(name,profile,resolved));
    }
    return this.ags.get(name);
  }

  async materializeFiles(task) {
    const localFiles = [];
    for (const file of task.files || []) {
      const buf = await this.fetchTaskFileBuffer(file);
      const dir = path.join(this.baseDir, 'file-cache', task.id);
      fs.mkdirSync(dir, { recursive: true });
      const safeName = String(file.name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(-100) || 'file';
      const leaf = safeName.replace(/[ .]+$/, '') || 'file';
      const base = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(leaf) ? '_'+leaf : leaf;
      let name=base;
      for(let i=1;localFiles.some(f=>path.basename(f.localPath).toLowerCase()===name.toLowerCase());i++)name=i+'-'+base;
      const localPath = path.join(dir, name);
      fs.writeFileSync(localPath, buf);
      localFiles.push({ ...file, localPath });
    }
    this.cleanupFileCache();
    return localFiles;
  }

  localSessionState(payload = {}) {
    const adapter=this.localAdapter(payload);
    const sid = String(payload.sessionId || '');
    const skey = sid ? `${adapter}:${sid.toLowerCase()}` : '';
    const jobs = [];
    for (const r of this.active.values()) {
      if(this.localAdapter(r.task)!==adapter)continue;
      if ((sid && (r.threadId === sid || r.task.sessionId === sid || r.lockKeys?.has(skey))) || (payload.taskId && r.task.id === payload.taskId)) {
        jobs.push({ taskId: r.task.id, sessionId: r.threadId || r.task.sessionId, prompt: String(r.task.prompt || '').slice(0, 200), model: r.task.model || '' });
      }
    }
    const queue = [];
    for (const [key, items] of this.sessionQueues) {
      if (!key.startsWith(adapter+':'))continue;
      for (const t of items) {
        if (!sid || key === skey || t.sessionId === sid || t.sessionTitle === sid) queue.push({ itemId: t.id, taskId: t.id, prompt: String(t.prompt || '').slice(0, 200), mode: t.mode || 'queue' });
      }
    }
    return { sessionId: sid, running: jobs.length > 0, activeTasks: jobs, queue, selectedModel: this.sessionPrefs.get(sid) || null };
  }

  isDshRequest(payload = {}) {
    if (payload.agent) return payload.agent === 'dsh' || this.profiles[payload.agent]?.type === 'dsh';
    return Boolean(this.profiles.dsh && this.platformName() === 'android');
  }

  async handleHarnessMessage(msg) {
    const reply = (ok, data, error) => this.send({ type: 'harness.response', requestId: msg.requestId, ok, ...(ok ? { data } : { error }) });
    try {
      const action = String(msg.action || '');
      const payload = msg.payload || {};
      if (action === 'capability.run') return reply(true, await runCapability(this, payload));
      if (action === 'usage.read') {
        const provider = String(payload.provider || 'opencode-go');
        if (provider !== 'opencode-go') throw new Error(`Unsupported usage provider: ${provider}`);
        return reply(true, await readCcSwitchOpenCodeUsage());
      }
      if(isAgy(payload.agent))return reply(true, await this.getAgy(payload.agent).handle(action,payload,this));
      if (this.isDshRequest(payload)) {
        const profile = this.profiles[payload.agent] || this.profiles.dsh;
        const harness = this.getDshHarness(profile.name || 'dsh', profile);
        const data = await harness.handle(action, payload);
        reply(true, data);
        return;
      }
      const store = this.getCodexStore(payload.profile || {});
      switch (action) {
        case 'sessions.list':
          return reply(true, await store.listSessions(payload));
        case 'sessions.history':
          return reply(true, await store.readHistory(payload));
        case 'sessions.create':
          return reply(true, { sessionId: null, pendingCreation: true, cwd: payload.cwd || this.config.defaultCwd, model: payload.model || '', message: 'Codex creates the thread ID on the first message; omit sessionId and send the first message.' });
        case 'models.list':
          return reply(true, await store.listModels());
        case 'models.select':
        case 'sessions.model': {
          const model = payload.model ? (await store.resolveModel(payload.model)).id : '';
          const selection = { model, modelProvider: payload.modelProvider || '' };
          if (payload.sessionId) this.sessionPrefs.set(payload.sessionId, selection);
          return reply(true, { sessionId: payload.sessionId || '', ...selection, note: 'Applies on the next message sent to this session.' });
        }
        case 'sessions.state':
        case 'sessions.cancel':
        case 'queue.update':
          return reply(true, this.localSessionAction(action,payload));
        case 'sessions.rename': {
          if (!(await this.isAppPipeAvailable())) throw new Error('Codex App pipe is not available for rename');
          return reply(true, await this.getAppPipe().callTool('set_thread_title', { threadId: payload.sessionId, title: String(payload.title || ''), source: 'codex' }));
        }
        case 'sessions.fork': {
          if (!(await this.isAppPipeAvailable())) throw new Error('Codex App pipe is not available for fork');
          return reply(true, await this.getAppPipe().callTool('fork_thread', { threadId: payload.sessionId }));
        }
        default:
          throw new Error(`Unsupported Codex harness action: ${action}`);
      }
    } catch (error) {
      reply(false, undefined, { code: error.code || 'harness_error', message: error.message || String(error) });
    }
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
      const resetIdleTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          record.termination = 'timeout';
          killProcessTree(child);
        }, timeoutSec * 1000);
      };
      resetIdleTimer();

      child.stdout?.on('data', (chunk) => {
        this.markActivity(record, 'stdout');
        resetIdleTimer();
        this.send({ type: 'task.output', id: task.id, data: chunk.toString('utf8') });
      });
      child.stderr?.on('data', (chunk) => {
        this.markActivity(record, 'stderr');
        resetIdleTimer();
        this.send({ type: 'task.output', id: task.id, data: chunk.toString('utf8') });
      });
      child.on('error', (error) => finish('failed', null, error.message));
      child.on('exit', (code) => {
        drainTimer = setTimeout(() => finish('succeeded', code, null), 1500);
      });

      child.stdin?.on('error', () => {});
      if (profile.promptMode === 'stdin' && profile.prompt !== '') {
        child.stdin?.write(profile.prompt);
        if (!profile.prompt.endsWith('\n')) child.stdin?.write('\n');
      }
      child.stdin?.end();
    });
  }

  stop() {
    this.shouldRun = false;
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.presenceTimer = null;
    for (const record of this.active.values()) {
      record.termination = 'shutdown';
      record.controller.abort();
      if (record.child) killProcessTree(record.child);
      record.wakeWait?.();
    }
    this.persistActiveRuns();
    if (this._appPipe) this._appPipe.close();
    if (this.ws) try { this.ws.close(); } catch {}
    this.ws = null;
  }
}

export function loadBridgeConfig(configPath) {
  const resolved = path.resolve(configPath);
  const config = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
  const baseDir = path.dirname(resolved);
  const runtimeDir = path.basename(baseDir).toLowerCase() === 'runtime' ? baseDir : path.join(baseDir, 'runtime');
  return { config, baseDir, runtimeDir };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const idx = process.argv.indexOf('--config');
  const configArg = idx >= 0 && process.argv[idx + 1]
    ? process.argv[idx + 1]
    : (process.env.GLCACS_BRIDGE_CONFIG || 'bridge.config.json');
  const { config, baseDir, runtimeDir } = loadBridgeConfig(configArg);
  if (process.env.GLCACS_BRIDGE_TOKEN) config.token = process.env.GLCACS_BRIDGE_TOKEN;
  if (process.env.GLCACS_SERVER_URL) config.serverUrl = process.env.GLCACS_SERVER_URL;
  const agent = new BridgeAgent(config, { baseDir, runtimeDir });
  agent.start();
  process.on('SIGINT', () => { agent.stop(); process.exit(0); });
  process.on('SIGTERM', () => { agent.stop(); process.exit(0); });
}
