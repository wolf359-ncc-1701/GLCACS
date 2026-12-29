import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { FileStore } from './files.js';
import { Operations } from './operations.js';
import { HarnessService } from './harness.js';
import { PresetStore } from './presets.js';
import {
  buildCapabilityHint,
  CircuitBreaker,
  classifyTaskError,
  extractFinalAnswer,
  extractPartialText,
  getCapabilitySchemas,
  isCircuitFailureCode,
  isBareProviderModel,
  recommendModelForTask,
  resolveReasoningEffort,
  ROUTE_TIERS,
  routeTierForModel,
  selectCapabilityPacks,
  selectFallbackRoute,
  selectTaskRoute,
  timeoutDelayMs,
  truncateOutputHeadTail
} from './task-policy.js';
import { assertWebhookTarget, postWebhook } from './webhook.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'src', 'public');
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timeout']);
const NON_TERMINAL_STATUSES = new Set(['queued', 'running', 'waiting_human', 'recovering', 'unknown']);
const VALID_STATUSES = new Set([...NON_TERMINAL_STATUSES, ...TERMINAL_STATUSES]);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o600, flush: true });
  fs.renameSync(temp, filePath);
}

function readSettings(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw new Error('Invalid configuration in ' + path.basename(file) + '. Original file preserved.');
}

function validateDeviceKeys(secrets) {
  const map = secrets.deviceTokens === undefined ? {} : secrets.deviceTokens;
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Invalid deviceTokens map');
  const reserved = new Set(['consoleToken','apiToken','devicesToken','bridgeToken','runsToken','usageToken'].map(k => secrets[k]));
  for (const [id, value] of Object.entries(map)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(id) || typeof value !== 'string' || !value.trim() || reserved.has(value))
      throw new Error('Each device must have a unique, non-empty credential.');
    reserved.add(value);
  }
}

export function loadSecrets(dataDir, env = process.env, expectedIds = []) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'secrets.json');
  const fresh = !fs.existsSync(file) && !env.GLCACS_BRIDGE_TOKEN;
  const stored = readSettings(file);
  if (fresh && expectedIds.length) {
    stored.deviceTokens = Object.fromEntries(expectedIds.map(id => [id,crypto.randomBytes(32).toString('base64url')]));
  }
  const secrets = {
    deviceTokens: stored.deviceTokens === undefined ? {} : stored.deviceTokens,
    devicesToken: env.GLCACS_DEVICES_TOKEN || stored.devicesToken || crypto.randomBytes(32).toString('base64url'),
    bridgeToken: env.GLCACS_BRIDGE_TOKEN || stored.bridgeToken || crypto.randomBytes(32).toString('base64url'),
    consoleToken: env.GLCACS_CONSOLE_TOKEN || stored.consoleToken || crypto.randomBytes(32).toString('base64url'),
    apiToken: env.GLCACS_API_TOKEN || stored.apiToken || crypto.randomBytes(32).toString('base64url'),
    runsToken: env.GLCACS_RUNS_TOKEN || stored.runsToken || crypto.randomBytes(32).toString('base64url'),
    usageToken: env.GLCACS_USAGE_TOKEN || stored.usageToken || crypto.randomBytes(32).toString('base64url')
  };
  validateDeviceKeys(secrets);
  // Environment overrides stay in memory. Persist only newly generated keys.
  const additions = Object.fromEntries(Object.entries(secrets).filter(([key]) => {
    const envKey = 'GLCACS_' + key.replace(/Token$/, '_TOKEN').toUpperCase();
    return key !== 'deviceTokens' && !stored[key] && !env[envKey];
  }));
  if (Object.keys(additions).length || (fresh && expectedIds.length)) {
    atomicWrite(file, JSON.stringify({ ...stored, ...additions }, null, 2));
    try { fs.chmodSync(file, 0o600); } catch {}
  }
  return secrets;
}

export function loadConfig(rootDir = ROOT_DIR) {
  const configPath = process.env.GLCACS_CONFIG || path.join(rootDir, 'config.json');
  const defaults = JSON.parse(fs.readFileSync(path.join(rootDir, 'config.example.json'), 'utf8'));
  const userConfig = readSettings(configPath);
  return {
    ...defaults,
    ...userConfig,
    port: Number(process.env.GLCACS_PORT || userConfig.port || defaults.port),
    host: process.env.GLCACS_HOST || userConfig.host || defaults.host,
    publicBaseUrl: process.env.GLCACS_PUBLIC_BASE_URL || userConfig.publicBaseUrl || defaults.publicBaseUrl,
    expectedDevices: userConfig.expectedDevices || defaults.expectedDevices
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function publicTask(task) {
  const { runToken, webhookUrl, idempotencyFingerprint, deliveryPending, ...data } = task;
  return data;
}

function publicSummary(task) {
  const { output, events, ...summary } = publicTask(task);
  return {
    ...summary,
    prompt: task.prompt ? task.prompt.slice(0, 240) : undefined,
    command: task.command ? task.command.slice(0, 240) : undefined,
    eventsCount: Array.isArray(events) ? events.length : 0,
    outputChars: output.length
  };
}

class TaskStore {
  constructor(dataDir, maxOutputChars = 2_000_000, recoveryGraceMs = 60_000) {
    this.dataDir = dataDir;
    this.maxOutputChars = maxOutputChars;
    this.tasks = new Map();
    this.listeners = new Set();
    this.persistTimer = null;
    this.timers = new Map();
    this.idempotency = new Map();
    this.file = path.join(dataDir, 'tasks.json');
    this.auditFile = path.join(dataDir, 'audit.jsonl');
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(saved)) throw new Error('Invalid task history');
      const now = Date.now();
      for (const task of saved) {
        if (!task || typeof task.id !== 'string' || !task.id || this.tasks.has(task.id) || !VALID_STATUSES.has(task.status))
          throw new Error('Unexpected or duplicate task record');
        if (!Array.isArray(task.events)) task.events = [];
        if (typeof task.finalAnswer !== 'string') task.finalAnswer = '';
        if (typeof task.finalAnswerSource !== 'string') task.finalAnswerSource = 'none';
        if (task.finalAnswerMeta === undefined) task.finalAnswerMeta = { reason: 'legacy_task' };
        if (typeof task.error !== 'string' && task.error !== null) task.error = null;
        if (!task.attemptId) task.attemptId = crypto.randomBytes(8).toString('hex');
        if (!task.runToken) task.runToken = crypto.randomBytes(16).toString('hex');
        if (!Number.isInteger(task.revision) || task.revision < 0) task.revision = 0;
        if (!Array.isArray(task.warnings)) task.warnings = [];
        if (task.preflight === undefined) task.preflight = null;
        if (task.errorCode === undefined) task.errorCode = null;
        if (task.errorSuggestion === undefined) task.errorSuggestion = null;
        if (task.routeTier === undefined) task.routeTier = null;
        if (task.circuitState === undefined) task.circuitState = null;
        if (task.routeFallback === undefined) task.routeFallback = null;
        if (!Number.isInteger(task.routeAttempt)) task.routeAttempt = 0;
        if (!Array.isArray(task.capabilityPacks)) task.capabilityPacks = [];
        if (typeof task.capabilityHint !== 'string') task.capabilityHint = '';
        if (!Array.isArray(task.capabilitySchemas)) task.capabilitySchemas = [];
        if (typeof task.modelTier !== 'string') task.modelTier = 'default';
        if (!task.modelRecommendation || typeof task.modelRecommendation !== 'object') task.modelRecommendation = null;
        if (typeof task.webhookUrl !== 'string') task.webhookUrl = '';
        if (task.webhookDelivery === undefined) task.webhookDelivery = null;
        if (task.webhookDispatchedRevision === undefined) task.webhookDispatchedRevision = null;
        if (!Number.isFinite(task.outputOriginalLength)) task.outputOriginalLength = task.output?.length || 0;
        if (!Number.isFinite(task.lastActivityAtMs)) {
          task.lastActivityAtMs = Date.parse(task.updatedAt || task.startedAt || task.createdAt || '') || task.createdAtMs || now;
        }
        if (!Number.isFinite(task.startedAtMs)) task.startedAtMs = Date.parse(task.startedAt || '') || null;
        if (!task.lastActivityAt) task.lastActivityAt = new Date(task.lastActivityAtMs).toISOString();
        if (['queued', 'running', 'waiting_human'].includes(task.status)) {
          task.recoveryFrom = task.status;
          task.status = 'recovering';
          task.recoveryReason = 'control_server_restart';
          task.recoveringSince = new Date(now).toISOString();
          task.recoveryDeadlineAt = new Date(now + recoveryGraceMs).toISOString();
          task.updatedAt = new Date(now).toISOString();
        } else if (task.status === 'recovering') {
          task.recoveryReason = task.recoveryReason || 'control_server_restart';
          task.recoveryDeadlineAt = new Date(now + recoveryGraceMs).toISOString();
        }
        this.tasks.set(task.id, task);
        if (task.idempotencyKey) this.idempotency.set(task.idempotencyKey, task);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Invalid or inaccessible tasks.json. Original history preserved.');
    }
  }

  list({ limit = 50, status, target } = {}) {
    let items = [...this.tasks.values()].sort((a, b) => b.createdAtMs - a.createdAtMs);
    if (status) items = items.filter((t) => t.status === status);
    if (target) items = items.filter((t) => t.target === target || t.deviceId === target);
    return items.slice(0, clampInt(limit, 1, 200, 50)).map(publicSummary);
  }

  get(id) {
    return this.tasks.get(id);
  }

  findByIdempotencyKey(key) {
    return key ? this.idempotency.get(key) || null : null;
  }

  create(input, deviceInfo) {
    const now = Date.now();
    const id = crypto.randomBytes(8).toString('hex');
    const task = {
      id,
      target: String(input.target).trim(),
      deviceId: deviceInfo?.id || String(input.target).trim(),
      deviceLabel: deviceInfo?.label || deviceInfo?.name || String(input.target).trim(),
      kind: input.kind,
      agent: input.agent || null,
      agentPreset: input.agentPreset || '',
      prompt: input.prompt || '',
      command: input.command || '',
      cwd: input.cwd || '',
      sessionId: input.sessionId || '',
      sessionTitle: input.sessionTitle || '',
      model: input.model || '',
      modelProvider: input.modelProvider || '',
      reasoningEffort: input.reasoningEffort || '',
      mode: input.mode || input.deliveryMode || 'queue',
      files: Array.isArray(input.files) ? input.files : [],
      events: [],
      timeoutSec: clampInt(input.timeoutSec, 5, 7200, input.kind === 'agent' ? 900 : 120),
      status: 'queued',
      deliveryPending: true,
      attemptId: crypto.randomBytes(8).toString('hex'),
      runToken: crypto.randomBytes(16).toString('hex'),
      revision: 1,
      recoveryFrom: null,
      recoveryReason: null,
      recoveringSince: null,
      recoveryDeadlineAt: null,
      waitingReason: null,
      unknownReason: null,
      warnings: Array.isArray(input.warnings) ? input.warnings : [],
      preflight: input.preflight || null,
      routeTier: input.routeTier || null,
      circuitState: input.circuitState || null,
      routeFallback: input.routeFallback || null,
      routeAttempt: Number.isInteger(input.routeAttempt) ? input.routeAttempt : 0,
      capabilityPacks: Array.isArray(input.capabilityPacks) ? input.capabilityPacks : [],
      capabilityHint: input.capabilityHint || '',
      capabilitySchemas: Array.isArray(input.capabilitySchemas) ? input.capabilitySchemas : [],
      modelTier: input.modelTier || 'default',
      modelRecommendation: input.modelRecommendation || null,
      webhookUrl: input.webhookUrl || '',
      webhookDelivery: null,
      webhookDispatchedRevision: null,
      createdAt: new Date(now).toISOString(),
      createdAtMs: now,
      updatedAt: new Date(now).toISOString(),
      lastActivityAt: new Date(now).toISOString(),
      lastActivityAtMs: now,
      timeoutRequestedAt: null,
      startedAt: null,
      startedAtMs: null,
      finishedAt: null,
      exitCode: null,
      output: '',
      outputOriginalLength: 0,
      truncatedOutput: false,
      error: null,
      errorCode: null,
      errorSuggestion: null,
      resultSummary: null,
      resultMeta: input.routeTier ? {
        routeTier: input.routeTier,
        circuitState: input.circuitState || 'closed',
        routeFallback: input.routeFallback || null,
        modelTier: input.modelTier || 'default'
      } : null,
      finalAnswer: '',
      finalAnswerSource: 'none',
      finalAnswerMeta: { reason: 'not_completed' },
      idempotencyKey: input.idempotencyKey || null,
      idempotencyFingerprint: input.idempotencyFingerprint || null
    };
    this.tasks.set(id, task);
    if (task.idempotencyKey) this.idempotency.set(task.idempotencyKey, task);
    this.prune();
    this.audit('created', task);
    this.persistSoon();
    return task;
  }

  appendOutput(task, data) {
    if (!task || !data || TERMINAL_STATUSES.has(task.status)) return;
    const incoming = String(data);
    task.outputOriginalLength = (task.outputOriginalLength || 0) + incoming.length;
    task.output += incoming;
    if (task.output.length > this.maxOutputChars) {
      task.output = truncateOutputHeadTail(task.output, this.maxOutputChars).text;
      task.truncatedOutput = true;
    }
    this.markActivity(task, 'output');
    this.persistSoon();
  }

  markActivity(task, source = 'activity') {
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    const now = Date.now();
    task.lastActivityAtMs = now;
    task.lastActivityAt = new Date(now).toISOString();
    task.activitySource = source;
    this.persistSoon();
  }

  transition(task, status, patch = {}) {
    if (!task || !VALID_STATUSES.has(status)) return;
    if (TERMINAL_STATUSES.has(task.status)) return;
    const before = JSON.stringify([
      task.status, task.resultMeta, task.sessionId, task.error, task.waitingReason,
      task.recoveryFrom, task.recoveryReason, task.recoveryDeadlineAt, task.unknownReason,
      task.finalAnswer, task.finalAnswerSource, task.finalAnswerMeta,
      task.errorCode, task.errorSuggestion, task.warnings, task.timeoutRequestedAt
    ]);
    task.status = status;
    Object.assign(task, patch);
    task.updatedAt = new Date().toISOString();
    const after = JSON.stringify([
      task.status, task.resultMeta, task.sessionId, task.error, task.waitingReason,
      task.recoveryFrom, task.recoveryReason, task.recoveryDeadlineAt, task.unknownReason,
      task.finalAnswer, task.finalAnswerSource, task.finalAnswerMeta,
      task.errorCode, task.errorSuggestion, task.warnings, task.timeoutRequestedAt
    ]);
    if (before !== after) task.revision = (task.revision || 0) + 1;
    if (status === 'running' && !task.startedAt) {
      task.startedAt = new Date().toISOString();
      task.startedAtMs = Date.now();
    }
    if (TERMINAL_STATUSES.has(status)) {
      task.finishedAt = new Date().toISOString();
      this.clearTimer(task.id);
      this.audit(status, task);
    }
    this.persistSoon();
    for (const listener of this.listeners) listener(task);
  }

  touch(task) {
    if (!task) return;
    task.revision = (task.revision || 0) + 1;
    task.updatedAt = new Date().toISOString();
    this.persistSoon();
    for (const listener of this.listeners) listener(task);
  }

  scheduleTimeout(task, onTimeout, extraMs = 30_000, delayMs = null) {
    this.clearTimer(task.id);
    const timer = setTimeout(() => {
      this.timers.delete(task.id);
      onTimeout(task);
    }, delayMs ?? (task.timeoutSec * 1000 + extraMs));
    timer.unref?.();
    this.timers.set(task.id, timer);
  }

  clearTimer(id) {
    if (this.timers.has(id)) clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  prune() {
    if (this.tasks.size <= 500) return;
    const ordered = [...this.tasks.values()].sort((a, b) => b.createdAtMs - a.createdAtMs);
    for (const old of ordered.slice(500)) {
      if (TERMINAL_STATUSES.has(old.status)) {
        this.tasks.delete(old.id);
        if (old.idempotencyKey) this.idempotency.delete(old.idempotencyKey);
        this.clearTimer(old.id);
      }
    }
  }

  persistSoon() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try { atomicWrite(this.file, JSON.stringify([...this.tasks.values()])); } catch (error) {
        console.error('[glcacs] task persistence failed:', error.message);
      }
    }, 250);
    this.persistTimer.unref?.();
  }

  flush() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    atomicWrite(this.file, JSON.stringify([...this.tasks.values()]));
  }

  audit(event, task) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.appendFileSync(this.auditFile, JSON.stringify({
        time: new Date().toISOString(),
        event,
        id: task.id,
        target: task.target,
        deviceId: task.deviceId,
        kind: task.kind,
        agent: task.agent,
        status: task.status,
        exitCode: task.exitCode,
        error: task.error
      }) + '\n');
    } catch {}
  }
}

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
}

function sendJson(res, statusCode, value) {
  securityHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendError(res, statusCode, code, message, extra = {}) {
  sendJson(res, statusCode, { error: { code, message, ...extra } });
}

async function readJsonBody(req, maxBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function bearerFrom(req) {
  const value = req.headers.authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

export function createControlServer(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const config = options.config || loadConfig(rootDir);
  const dataDir = options.dataDir || process.env.GLCACS_DATA_DIR || path.join(rootDir, 'data');
  const secrets = options.secrets || loadSecrets(dataDir, options.env || process.env,(config.expectedDevices || []).map(d=>d.id));
  validateDeviceKeys(secrets);
  const recoveryGraceMs = Math.max(50, Number(config.recoveryGraceMs || process.env.GLCACS_RECOVERY_GRACE_MS || 60_000));
  const store = new TaskStore(dataDir, config.maxOutputChars || 2_000_000, recoveryGraceMs);
  const bridges = new Map();
  const individual = Object.keys(secrets.deviceTokens || {}).length > 0;
  const grants = new Map();
  function grantFile(deviceId, fileId) {
    if (!/^[a-f0-9]{16}$/.test(fileId)) return;
    const key=deviceId + ':' + fileId;
    const active=grants.get(key) || new Set();
    grants.set(key,active);
    const grant={expiresAt:Date.now()+35000};
    active.add(grant);
    return () => {
      active.delete(grant);
      if(!active.size && grants.get(key)===active) grants.delete(key);
    };
  }
  function trustedDevice(deviceId, token) {
    if (!individual) return Boolean(secrets.bridgeToken) && safeEqual(token, secrets.bridgeToken);
    const expected = Object.hasOwn(secrets.deviceTokens, deviceId) && secrets.deviceTokens[deviceId];
    return typeof expected === 'string' && expected.length > 0 && safeEqual(expected, token) && !ops.revoked(deviceId,token);
  }
  const bridgeSockets = new Map();
  const authFailures = new Map();
  const recoveryTimers = new Map();
  const timeoutFallbackTimers = new Map();
  const timeoutAnchors = new Map();
  const routeBreaker = new CircuitBreaker({
    failureThreshold: Number(config.circuitFailureThreshold || 2),
    cooldownMs: Number(config.circuitCooldownMs || 30_000)
  });
  const timeoutGraceMs = Math.max(0, Number(config.timeoutGraceMs ?? 30_000));
  const timeoutFallbackMs = Math.max(100, Number(config.timeoutFallbackMs ?? 15_000));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  let server = null;

  function resolveTarget(target) {
    const needle = String(target || '').trim().toLowerCase();
    if (!needle) return null;
    const defined = (config.expectedDevices || []).find(d =>
      [d.id, d.label, ...(d.aliases || [])].some(x => x && String(x).toLowerCase() === needle));
    if (defined) {
      const bridge = bridges.get(defined.id);
      return { online: Boolean(bridge), bridge: bridge || null, id: defined.id, label: defined.label || defined.id };
    }
    const connected = [...bridges.values()];
    for (const bridge of connected) {
      const names = (individual ? [bridge.info.deviceId] : [bridge.info.deviceId, bridge.info.name, bridge.info.hostname, ...(bridge.info.aliases || [])])
        .filter(Boolean).map((v) => String(v).toLowerCase());
      if (names.includes(needle)) return { online: true, bridge, id: bridge.info.deviceId, label: bridge.info.name || bridge.info.deviceId };
    }
    return null;
  }

  function sendToBridge(bridge, message) {
    if (bridge && bridge.ws.readyState === WebSocket.OPEN) {
      bridge.ws.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  function wireTask(task) {
    return {
      id: task.id,
      kind: task.kind,
      agent: task.agent,
      agentPreset: task.agentPreset || undefined,
      command: task.command,
      prompt: task.kind === 'agent' && task.capabilityHint
        ? `${task.prompt}\n\n${task.capabilityHint}`
        : task.prompt,
      cwd: task.cwd || undefined,
      timeoutSec: task.timeoutSec,
      sessionId: task.sessionId || undefined,
      sessionTitle: task.sessionTitle || undefined,
      requireSessionId: Boolean(task.sessionId && task.idempotencyKey?.startsWith('ops.')),
      model: task.model || undefined,
      modelProvider: task.modelProvider || undefined,
      reasoningEffort: task.reasoningEffort || undefined,
      mode: task.mode || 'queue',
      files: Array.isArray(task.files) ? task.files : [],
      attemptId: task.attemptId,
      runToken: task.runToken,
      recoveryFrom: task.recoveryFrom || undefined,
      waitingReason: task.waitingReason || undefined,
      routeTier: task.routeTier || undefined,
      circuitState: task.circuitState || undefined,
      capabilityPacks: task.capabilityPacks || []
    };
  }

  function matchesAttempt(task, message) {
    return Boolean(task && message && message.attemptId === task.attemptId && message.runToken === task.runToken);
  }

  function clearRecoveryTimer(taskId) {
    const timer = recoveryTimers.get(taskId);
    if (timer) clearTimeout(timer);
    recoveryTimers.delete(taskId);
  }

  function scheduleRecoveryExpiry(task) {
    clearRecoveryTimer(task.id);
    const deadlineMs = Date.parse(task.recoveryDeadlineAt || '') || (Date.now() + recoveryGraceMs);
    const delayMs = Math.max(20, deadlineMs - Date.now());
    const timer = setTimeout(() => {
      recoveryTimers.delete(task.id);
      if (task.status !== 'recovering') return;
      const reason = task.recoveryReason || 'bridge_unavailable';
      const error = task.error || `Task state unknown after recovery deadline (${reason})`;
      const classified = classifyTaskError({ status: 'failed', error, output: task.output, kind: task.kind });
      store.transition(task, 'unknown', {
        error,
        ...classified,
        unknownReason: reason
      });
    }, delayMs);
    timer.unref?.();
    recoveryTimers.set(task.id, timer);
  }

  function beginRecovery(task, reason) {
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    store.clearTimer(task.id);
    clearTimeoutFallback(task.id);
    timeoutAnchors.delete(task.id);
    const now = Date.now();
    const previous = ['queued', 'running', 'waiting_human'].includes(task.status)
      ? task.status
      : (task.recoveryFrom || 'running');
    store.transition(task, 'recovering', {
      recoveryFrom: previous,
      recoveryReason: reason,
      recoveringSince: task.recoveringSince || new Date(now).toISOString(),
      recoveryDeadlineAt: new Date(now + recoveryGraceMs).toISOString(),
      error: null
    });
    scheduleRecoveryExpiry(task);
  }

  function clearTimeoutFallback(taskId) {
    const timer = timeoutFallbackTimers.get(taskId);
    if (timer) clearTimeout(timer);
    timeoutFallbackTimers.delete(taskId);
  }

  function requestTaskTimeout(task, bridge) {
    if (!task || TERMINAL_STATUSES.has(task.status) || timeoutFallbackTimers.has(task.id)) return;
    task.timeoutRequestedAt = new Date().toISOString();
    store.touch(task);
    sendToBridge(bridge, {
      type: 'task.cancel',
      id: task.id,
      attemptId: task.attemptId,
      runToken: task.runToken,
      reason: 'timeout'
    });
    const timer = setTimeout(() => {
      timeoutFallbackTimers.delete(task.id);
      if (TERMINAL_STATUSES.has(task.status)) return;
      const error = `Task exceeded ${task.timeoutSec}s idle timeout`;
      const classified = classifyTaskError({ status: 'timeout', error, output: task.output, kind: task.kind });
      const partial = task.kind === 'agent' ? extractPartialText(task.output) : '';
      store.transition(task, 'timeout', {
        error,
        ...classified,
        timeoutRequestedAt: task.timeoutRequestedAt,
        ...(partial ? {
          finalAnswer: partial.slice(0, 50_000),
          finalAnswerSource: 'server.output.partial_timeout',
          finalAnswerMeta: { partial: true, reason: 'task_timeout', source: 'output_fallback' }
        } : {})
      });
    }, timeoutFallbackMs);
    timer.unref?.();
    timeoutFallbackTimers.set(task.id, timer);
  }

  function armTaskTimeout(task, bridge) {
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    const anchorKey = task.kind === 'agent'
      ? `${task.lastActivityAtMs || 0}:${task.startedAtMs || 0}`
      : `${task.startedAtMs || task.createdAtMs || 0}`;
    if (timeoutAnchors.get(task.id) === anchorKey && store.timers.has(task.id)) return;
    timeoutAnchors.set(task.id, anchorKey);
    store.scheduleTimeout(task, (expired) => requestTaskTimeout(expired, bridge), 0, timeoutDelayMs(task, Date.now(), timeoutGraceMs));
  }

  function restoreTaskState(task, status, details = {}) {
    if (!task || TERMINAL_STATUSES.has(task.status)) return;
    if (!['queued', 'running', 'waiting_human', 'unknown'].includes(status)) return;
    clearRecoveryTimer(task.id);
    store.clearTimer(task.id);
    clearTimeoutFallback(task.id);
    timeoutAnchors.delete(task.id);
    const patch = {
      recoveryFrom: null,
      recoveryReason: null,
      recoveringSince: null,
      recoveryDeadlineAt: null,
      waitingReason: status === 'waiting_human' ? (details.reason || task.waitingReason || 'waiting_for_human') : null,
      unknownReason: status === 'unknown' ? (details.reason || 'bridge_run_not_found') : null,
      error: status === 'unknown' ? (details.error || 'Bridge could not confirm the task state') : null
    };
    if (details.sessionId) {
      patch.sessionId = String(details.sessionId);
      patch.resultMeta = { ...(task.resultMeta || {}), externalSessionId: String(details.sessionId) };
    }
    store.transition(task, status, patch);
  }

  function reconcileSnapshot(bridge, runs) {
    if (!Array.isArray(runs)) return;
    for (const run of runs) {
      const task = store.get(String(run?.taskId || run?.id || ''));
      if (!task || task.deviceId !== bridge.info.deviceId || !matchesAttempt(task, run) || TERMINAL_STATUSES.has(task.status)) continue;
      const rawStatus = String(run.status || '').replace(/^accepted$/, 'running');
      const status = ['queued', 'running', 'waiting_human', 'unknown'].includes(rawStatus) ? rawStatus : 'running';
      restoreTaskState(task, status, {
        reason: run.reason || run.waitingReason || run.unknownReason,
        error: run.error,
        sessionId: run.sessionId
      });
      if (status === 'running') armTaskTimeout(task, bridge);
    }
  }

  function dispatch(task, bridge) {
    const redeliverQueued = task.status === 'recovering' && task.recoveryFrom === 'queued';
    if (ops.paused || (task.status !== 'queued' && !redeliverQueued) || task.deliveryPending !== true) return false;
    if (bridge.ws.readyState !== WebSocket.OPEN || bridges.get(bridge.info.deviceId) !== bridge) return false;
    task.deviceId = bridge.info.deviceId;
    task.deviceLabel = bridge.info.name || bridge.info.deviceId;
    // A crash beyond this point permits reconciliation but never automatic replay.
    task.deliveryPending = false;
    store.flush();
    const sent = sendToBridge(bridge, {
      type: 'task.start',
      task: wireTask(task)
    });
    return sent;
  }

  function lowQuotaWarning(snapshot) {
    if (!snapshot || snapshot.stale === true) return null;
    const windows = Object.entries(snapshot.windows || {})
      .filter(([, value]) => Number.isFinite(value?.remainingPercent))
      .sort(([, left], [, right]) => left.remainingPercent - right.remainingPercent);
    if (!windows.length) return null;
    const [name, window] = windows[0];
    const threshold = Math.max(0, Number(config.usageLowPercent ?? 15));
    if (window.remainingPercent > threshold) return null;
    return {
      code: 'opencode_quota_low',
      message: `OpenCode Go 额度偏低（${name} 剩余 ${window.remainingPercent}%）`,
      suggestion: '建议优先改用 ccs-hfut/ 牛福线路，例如 ccs-hfut/GLM-5.3 或 ccs-hfut/DeepSeek-V4.1-Flash。'
    };
  }

  async function createAndDispatch(input, beforeDispatch) {
    const target = String(input.target || '').trim();
    if (!target) throw Object.assign(new Error('target is required'), { statusCode: 400, code: 'target_required' });
    const kind = input.kind || (input.command ? 'command' : 'agent');
    if (kind !== 'command' && kind !== 'agent') throw Object.assign(new Error('kind must be command or agent'), { statusCode: 400 });
    if (kind === 'command' && !String(input.command || '').trim()) throw Object.assign(new Error('command is required'), { statusCode: 400 });
    if (kind === 'agent' && !String(input.prompt || '').trim() && !(input.files || []).length) {
      throw Object.assign(new Error('prompt or files is required for agent tasks'), { statusCode: 400, code: 'prompt_required' });
    }
    const promptText = input.prompt ? String(input.prompt) : '';
    const webhookUrl = await assertWebhookTarget(input.webhookUrl, {
      allowedHosts: Array.isArray(config.webhookAllowedHosts) ? config.webhookAllowedHosts : []
    });
    const agy = input.agent === 'agy' || input.agent === 'agy-app';
    const nativeModel = agy || input.agent === 'dsh';
    const modelRecommendation = kind === 'agent' && !nativeModel
      ? recommendModelForTask(promptText, { requestedModel: input.model || '' })
      : null;
    const model = kind === 'agent'
      ? String(input.model || modelRecommendation?.model || '').trim().slice(0, 200)
      : '';
    if (kind === 'agent' && !nativeModel && isBareProviderModel(model)) {
      throw Object.assign(new Error(`Bare model name is not allowed: ${model}`), {
        statusCode: 400,
        code: 'model_invalid',
        suggestion: 'Use a provider-prefixed model ID, for example ccs-hfut/GLM-5.3.'
      });
    }
    const initialReasoningEffort = kind === 'agent'
      ? resolveReasoningEffort(model, input.reasoningEffort || modelRecommendation?.reasoningEffort || '')
      : '';
    const idemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim().slice(0, 200) : '';
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
      target, kind,
      agent: input.agent || '',
      agentPreset: input.agentPreset || '',
      prompt: input.prompt ? String(input.prompt) : '',
      command: input.command ? String(input.command) : '',
      cwd: input.cwd || '',
      sessionId: input.sessionId || '',
      sessionTitle: input.sessionTitle || '',
      model,
      modelProvider: input.modelProvider || '',
      reasoningEffort: initialReasoningEffort,
      webhookUrl,
      mode: input.mode || input.deliveryMode || 'queue',
      timeoutSec: clampInt(input.timeoutSec, 5, 7200, kind === 'agent' ? 900 : 120),
      files: (Array.isArray(input.files) ? input.files : []).map((f) => typeof f === 'string' ? f : f?.fileId || '')
    })).digest('hex');
    if (idemKey) {
      const existing = store.findByIdempotencyKey(idemKey);
      if (existing) {
        if (existing.idempotencyFingerprint && existing.idempotencyFingerprint !== fingerprint) {
          throw Object.assign(new Error('Idempotency key reused with different task parameters'), { statusCode: 409, code: 'idempotency_conflict' });
        }
        return existing;
      }
    }
    const resolved = resolveTarget(target);
    if (!resolved) throw Object.assign(new Error(`Unknown target: ${target}`), { statusCode: 404, code: 'unknown_target' });
    if (!resolved.online && input.queueOffline !== true) throw Object.assign(new Error(`${resolved.label} is offline`), { statusCode: 409, code: 'target_offline' });
    if (kind === 'agent' && agy) {
      const expected = input.agent === 'agy' ? 'agy-cli' : 'agy-app';
      if (!resolved.online || !resolved.bridge.info.profiles?.some(p => p.name === input.agent && p.adapter === expected && p.available)) {
        throw Object.assign(new Error('设备未启用所选 AGY 入口，请检查桥接与本机应用。'),{statusCode:409,code:'agent_unavailable'});
      }
      if ((model && !/^[a-z0-9][a-z0-9._:-]{0,119}$/i.test(model)) || input.modelProvider ||
          (input.agent==='agy-app' && (input.cwd || input.reasoningEffort || (model && input.sessionId && input.sessionId!=='__new__'))) ||
          (input.reasoningEffort && !['none','low','medium','high','xhigh','max'].includes(input.reasoningEffort))) {
        throw Object.assign(new Error('请核对 AGY 模型或档位。App 续聊沿用原模型和工作区。'),{statusCode:400,code:'invalid_agy_options'});
      }
    }
    const routeSelection = kind === 'agent' && !nativeModel && model
      ? selectTaskRoute(model, routeBreaker, { now: Date.now() })
      : { model, routeTier: null, circuitState: 'closed', routeFallback: null };
    const routedModel = routeSelection.model || model;
    const reasoningEffort = kind === 'agent' && !input.reasoningEffort && routedModel !== model
      ? resolveReasoningEffort(routedModel, '')
      : initialReasoningEffort;
    const capabilityPacks = kind === 'agent'
      ? (Array.isArray(input.capabilityPacks) ? input.capabilityPacks : selectCapabilityPacks(promptText))
      : [];
    const capabilitySchemas = getCapabilitySchemas(capabilityPacks);
    const capabilityHint = kind === 'agent'
      ? (input.capabilityHint || buildCapabilityHint(capabilityPacks))
      : '';
    const warnings = [];
    let pipeAlive = null;
    if (routeSelection.routeFallback) {
      const fromLabel = ROUTE_TIERS.find((tier) => tier.id === routeSelection.routeFallback.from)?.label || routeSelection.routeFallback.from;
      const toLabel = ROUTE_TIERS.find((tier) => tier.id === routeSelection.routeFallback.to)?.label || routeSelection.routeFallback.to;
      warnings.push({
        code: 'route_fallback',
        message: `线路熔断，已从 ${fromLabel} 降级到 ${toLabel}（${routedModel}）。`,
        suggestion: '冷却期后系统会用 half-open 探测原线路，成功则自动恢复。'
      });
    }
    if (kind === 'agent' && !nativeModel && resolved.online) {
      const profiles = Array.isArray(resolved.bridge.info.profiles) ? resolved.bridge.info.profiles : [];
      const codexProfile = profiles.find((profile) => profile.name === 'codex' || profile.adapter === 'codex');
      if (codexProfile && codexProfile.pipePreferred !== false && typeof codexProfile.pipeAlive === 'boolean') {
        pipeAlive = codexProfile.pipeAlive;
        if (!pipeAlive) {
          warnings.push({
            code: 'pipe_stale',
            message: '目标节点 Codex App Pipe 当前不可用，任务将回退 CLI。',
            suggestion: input.sessionId
              ? '如需安全续写 Codex App 历史对话，请先重新打开或重启 Codex App。'
              : '新对话可继续执行；需要 App 原生能力时再刷新 Codex App Pipe。'
          });
        }
      }
      if (/^ccs-opencode\//i.test(routedModel)) {
        let snapshot = usageCache.get('opencode-go')?.data || null;
        if (!snapshot) {
          try {
            snapshot = await Promise.race([
              readOpenCodeUsage(),
              new Promise((resolve) => {
                const timer = setTimeout(() => resolve(null), 1500);
                timer.unref?.();
              })
            ]);
          } catch {}
        }
        const quotaWarning = lowQuotaWarning(snapshot);
        if (quotaWarning) warnings.push(quotaWarning);
      }
    }
    const preflight = {
      checkedAt: new Date().toISOString(),
      bareModelRejected: false,
      reasoningEffort: reasoningEffort || null,
      pipeAlive,
      routeTier: routeSelection.routeTier,
      circuitState: routeSelection.circuitState,
      routeFallback: routeSelection.routeFallback,
      capabilityPacks,
      capabilitySchemas,
      modelTier: modelRecommendation?.tier || 'default',
      modelRecommendation,
      webhookConfigured: Boolean(webhookUrl),
      warnings
    };
    // An async quota probe above may have let another request win the same key.
    const concurrent = idemKey && store.findByIdempotencyKey(idemKey);
    if (concurrent) {
      if (concurrent.idempotencyFingerprint !== fingerprint) throw Object.assign(new Error('Idempotency key conflict'), {statusCode:409,code:'idempotency_conflict'});
      return concurrent;
    }
    if (ops.paused) throw Object.assign(new Error('Dispatch paused'),{statusCode:409,code:'dispatch_paused'});
    if (typeof beforeDispatch === 'function') beforeDispatch();
    const task = store.create({
      ...input, target, kind,
      prompt: input.prompt ? String(input.prompt) : '',
      command: input.command ? String(input.command) : '',
      agent: kind === 'agent' ? (input.agent || '') : null,
      model: routedModel,
      reasoningEffort,
      warnings,
      preflight,
      routeTier: routeSelection.routeTier,
      circuitState: routeSelection.circuitState,
      routeFallback: routeSelection.routeFallback,
      routeAttempt: 0,
      capabilityPacks,
      capabilityHint,
      capabilitySchemas,
      modelTier: modelRecommendation?.tier || 'default',
      modelRecommendation,
      webhookUrl,
      idempotencyKey: idemKey,
      idempotencyFingerprint: fingerprint
    }, resolved);
    if (!resolved.online || !dispatch(task, resolved.bridge)) store.flush();
    return task;
  }

  function scheduleRouteFallback(task, bridge, errorCode) {
    if (!task || task.kind !== 'agent' || !isCircuitFailureCode(errorCode)) return false;
    // No automatic replay after acceptance or when any external effect is possible.
    if (['dsh','agy','agy-app'].includes(task.agent) || task.startedAt || task.output || task.events?.length ||
        task.resultMeta?.externalSessionId || task.idempotencyKey?.startsWith('ops.')) return false;
    if ((task.routeAttempt || 0) >= 2) return false;
    const currentTier = task.routeTier || routeTierForModel(task.model)?.id || null;
    const fallback = selectFallbackRoute(task.model, currentTier, routeBreaker, { now: Date.now() });
    if (!fallback) return false;
    const now = Date.now();
    const routeFallback = {
      ...fallback.routeFallback,
      at: new Date(now).toISOString(),
      previous: task.routeFallback || null
    };
    const fromLabel = ROUTE_TIERS.find((tier) => tier.id === currentTier)?.label || currentTier;
    const toLabel = ROUTE_TIERS.find((tier) => tier.id === fallback.routeTier)?.label || fallback.routeTier;
    const warning = {
      code: 'route_fallback',
      message: `${fromLabel} 连续故障，已自动切换到 ${toLabel}（${fallback.model}）。`,
      suggestion: '当前任务使用同一任务 ID 自动重试一次；冷却后会用 half-open 探测恢复原线路。'
    };
    const warnings = [...(task.warnings || []), warning];
    const routeMeta = {
      routeTier: fallback.routeTier,
      circuitState: fallback.circuitState,
      routeFallback,
      routeAttempt: (task.routeAttempt || 0) + 1
    };
    store.transition(task, 'queued', {
      model: fallback.model,
      reasoningEffort: resolveReasoningEffort(fallback.model, task.reasoningEffort),
      routeTier: fallback.routeTier,
      circuitState: fallback.circuitState,
      routeFallback,
      routeAttempt: routeMeta.routeAttempt,
      deliveryPending: true,
      attemptId: crypto.randomBytes(8).toString('hex'),
      runToken: crypto.randomBytes(16).toString('hex'),
      warnings,
      preflight: { ...(task.preflight || {}), routeTier: fallback.routeTier, circuitState: fallback.circuitState, routeFallback, warnings },
      resultMeta: { ...(task.resultMeta || {}), ...routeMeta },
      error: null,
      errorCode: null,
      errorSuggestion: null,
      resultSummary: null,
      finalAnswer: '',
      finalAnswerSource: 'none',
      finalAnswerMeta: { reason: 'not_completed', routeFallback: true },
      exitCode: null,
      startedAt: null,
      startedAtMs: null,
      finishedAt: null,
      timeoutRequestedAt: null,
      lastActivityAt: new Date(now).toISOString(),
      lastActivityAtMs: now
    });
    const timer = setTimeout(() => {
      if (task.status === 'queued') dispatch(task, bridge);
    }, 250);
    timer.unref?.();
    return true;
  }

  function flushQueuedForBridge(bridge) {
    for (const task of store.tasks.values()) {
      const queuedForDelivery = task.status === 'queued' || (task.status === 'recovering' && task.recoveryFrom === 'queued');
      if (queuedForDelivery && task.deviceId === bridge.info.deviceId) dispatch(task, bridge);
    }
  }

  function reconcileTasksForBridge(bridge) {
    const tasks = [];
    for (const task of store.tasks.values()) {
      if (task.deviceId !== bridge.info.deviceId || TERMINAL_STATUSES.has(task.status)) continue;
      if (task.deliveryPending) continue;
      // Older clients may enqueue any reconciliation labelled "queued".
      // Only task.start authorizes execution. No payload travels here.
      const unconfirmed = task.status === 'queued' || (task.status === 'recovering' && task.recoveryFrom === 'queued');
      tasks.push({
        id: task.id, attemptId: task.attemptId, runToken: task.runToken,
        status: unconfirmed ? 'recovering' : task.status,
        recoveryFrom: unconfirmed ? 'running' : task.recoveryFrom || undefined,
        waitingReason: task.waitingReason || undefined
      });
    }
    if (tasks.length) sendToBridge(bridge, { type: 'runs.reconcile', tasks });
  }

  function webhookPayload(task) {
    return {
      event: 'run.completed',
      id: task.id,
      status: task.status,
      terminal: TERMINAL_STATUSES.has(task.status),
      revision: task.revision || 0,
      target: task.target,
      deviceId: task.deviceId,
      kind: task.kind,
      agent: task.agent || null,
      model: task.model || null,
      routeTier: task.routeTier || null,
      circuitState: task.circuitState || null,
      sessionId: task.sessionId || null,
      createdAt: task.createdAt,
      finishedAt: task.finishedAt,
      error: task.error || null,
      errorCode: task.errorCode || null,
      errorSuggestion: task.errorSuggestion || null,
      finalAnswer: task.finalAnswer || '',
      finalAnswerSource: task.finalAnswerSource || 'none',
      finalAnswerMeta: task.finalAnswerMeta || null
    };
  }

  function dispatchTaskWebhook(task) {
    if (!task?.webhookUrl || task.webhookDelivery?.status === 'sending' || task.webhookDelivery?.status === 'delivered') return;
    task.webhookDispatchedRevision = task.revision || 0;
    task.webhookDelivery = { status: 'sending', attemptedAt: new Date().toISOString() };
    store.persistSoon();
    postWebhook(task.webhookUrl, webhookPayload(task), {
      allowedHosts: Array.isArray(config.webhookAllowedHosts) ? config.webhookAllowedHosts : [],
      timeoutMs: Math.max(100, Number(config.webhookTimeoutMs || 5000))
    }).then((result) => {
      task.webhookDelivery = {
        status: 'delivered',
        httpStatus: result?.status || 0,
        deliveredAt: new Date().toISOString()
      };
      store.audit('webhook_delivered', task);
      store.persistSoon();
    }).catch((error) => {
      task.webhookDelivery = {
        status: 'failed',
        errorCode: error.code || 'webhook_failed',
        failedAt: new Date().toISOString()
      };
      store.audit('webhook_failed', task);
      store.persistSoon();
    });
  }

  store.listeners.add((task) => {
    if (TERMINAL_STATUSES.has(task.status) && task.webhookUrl && task.webhookDispatchedRevision !== (task.revision || 0)) {
      dispatchTaskWebhook(task);
    }
  });
  for (const task of store.tasks.values()) {
    if (TERMINAL_STATUSES.has(task.status) && task.webhookUrl && task.webhookDispatchedRevision === null) {
      dispatchTaskWebhook(task);
    }
  }

  for (const task of store.tasks.values()) {
    if (task.status === 'recovering') scheduleRecoveryExpiry(task);
  }

  function handleBridgeMessage(bridge, raw) {
    bridge.lastSeen = Date.now();
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'ping') {
      if (typeof msg.pipeAlive === 'boolean') {
        const codexProfile = (bridge.info.profiles || []).find((profile) => profile.name === 'codex' || profile.adapter === 'codex');
        if (codexProfile) {
          codexProfile.pipeAlive = msg.pipeAlive;
          codexProfile.pipeCheckedAt = msg.pipeCheckedAt || null;
        }
      }
      reconcileSnapshot(bridge, msg.activeRuns);
      sendToBridge(bridge, { type: 'pong', time: new Date().toISOString() });
      return;
    }
    if (msg.type === 'runs.snapshot') {
      reconcileSnapshot(bridge, msg.activeRuns || msg.runs);
      return;
    }
    if (msg.type === 'profiles' && Array.isArray(msg.profiles)) {
      bridge.info.profiles = msg.profiles.slice(0, 50);
      return;
    }
    if (msg.type === 'harness.response') {
      harnessService?.handleResponse(bridge, msg);
      return;
    }
    const task = msg.id ? store.get(String(msg.id)) : null;
    const taskForBridge = task && task.deviceId === bridge.info.deviceId ? task : null;
    const validAttempt = taskForBridge && matchesAttempt(taskForBridge, msg);
    if (msg.type === 'task.result') {
      if (!taskForBridge || !validAttempt) {
        if (msg.outboxId) sendToBridge(bridge, { type: 'task.result.ack', id: msg.id, outboxId: msg.outboxId, ok: false, stale: true });
        return;
      }
    } else if (taskForBridge && !validAttempt) {
      return;
    } else if (task && !taskForBridge) {
      return;
    }
    if (!taskForBridge) return;
    if (TERMINAL_STATUSES.has(taskForBridge.status)) {
      if (msg.type === 'task.result' && msg.outboxId) acknowledge(bridge,msg);
      return;
    }
    switch (msg.type) {
      case 'task.accepted':
        store.markActivity(taskForBridge, 'accepted');
        restoreTaskState(taskForBridge, 'running');
        armTaskTimeout(taskForBridge, bridge);
        break;
      case 'task.meta':
        if (taskForBridge && msg.meta && typeof msg.meta === 'object') {
          taskForBridge.resultMeta = { ...(taskForBridge.resultMeta || {}), ...msg.meta };
          if (msg.meta.externalSessionId) taskForBridge.sessionId = String(msg.meta.externalSessionId);
          store.markActivity(taskForBridge, 'meta');
          store.touch(taskForBridge);
          armTaskTimeout(taskForBridge, bridge);
        }
        break;
      case 'task.output':
        store.appendOutput(taskForBridge, msg.data);
        armTaskTimeout(taskForBridge, bridge);
        break;
      case 'task.activity':
        store.markActivity(taskForBridge, String(msg.source || 'bridge_activity').slice(0, 40));
        armTaskTimeout(taskForBridge, bridge);
        break;
      case 'task.state': {
        const state = String(msg.status || '');
        if (!['queued', 'running', 'waiting_human', 'unknown'].includes(state)) break;
        restoreTaskState(taskForBridge, state, {
          reason: msg.reason || msg.waitingReason || msg.unknownReason,
          error: msg.error,
          sessionId: msg.meta?.externalSessionId || msg.sessionId
        });
        if (state === 'running') {
          store.markActivity(taskForBridge, 'state_running');
          armTaskTimeout(taskForBridge, bridge);
        }
        break;
      }
      case 'task.result': {
        clearRecoveryTimer(taskForBridge.id);
        clearTimeoutFallback(taskForBridge.id);
        timeoutAnchors.delete(taskForBridge.id);
        const status = TERMINAL_STATUSES.has(msg.status) ? msg.status : 'failed';
        if (Array.isArray(msg.events)) taskForBridge.events = msg.events.slice(0, 2000);
        const rawAnswer = typeof msg.finalAnswer === 'string' ? msg.finalAnswer.trim() : '';
        const rawSource = typeof msg.finalAnswerSource === 'string' ? msg.finalAnswerSource.trim() : '';
        const maxAnswerChars = 50_000;
        const partialAnswer = msg.finalAnswerMeta?.partial === true;
        const providedMeta = msg.finalAnswerMeta && typeof msg.finalAnswerMeta === 'object' ? msg.finalAnswerMeta : {};
        const extractedAnswer = taskForBridge.kind === 'agent'
          ? extractFinalAnswer({
              providedAnswer: rawAnswer,
              providedSource: rawSource,
              providedMeta,
              partial: partialAnswer,
              status,
              events: Array.isArray(msg.events) ? msg.events : taskForBridge.events,
              output: taskForBridge.output
            })
          : null;
        const answerEligible = Boolean(extractedAnswer?.text && extractedAnswer?.source && extractedAnswer.source !== 'none');
        const finalAnswer = answerEligible ? extractedAnswer.text.slice(0, maxAnswerChars) : '';
        const finalAnswerSource = answerEligible ? extractedAnswer.source : 'none';
        let noAnswerReason = null;
        if (!answerEligible) {
          if (taskForBridge.kind === 'command') noAnswerReason = 'command_output_only';
          else if (status !== 'succeeded') noAnswerReason = `task_${status}`;
          else if (rawAnswer && !rawSource) noAnswerReason = 'missing_source';
          else noAnswerReason = 'extraction_unavailable';
        }
        const finalAnswerMeta = answerEligible
          ? {
              ...(extractedAnswer.meta || {}),
              ...(extractedAnswer.text.length > maxAnswerChars ? { truncated: true, originalLength: extractedAnswer.text.length } : {})
            }
          : {
              ...providedMeta,
              reason: noAnswerReason
            };
        const errorText = msg.error || (status === 'succeeded' ? null : taskForBridge.error);
        const classifiedError = classifyTaskError({
          status,
          error: errorText,
          output: `${taskForBridge.output || ''}\n${msg.summary || ''}\n${rawAnswer}`,
          kind: taskForBridge.kind,
          exitCode: Number.isInteger(msg.exitCode) ? msg.exitCode : null
        });
        const circuitTier = taskForBridge.routeTier || routeTierForModel(taskForBridge.model)?.id || null;
        if (circuitTier) {
          if (status === 'succeeded') routeBreaker.recordSuccess(circuitTier);
          else if (isCircuitFailureCode(classifiedError.errorCode)) routeBreaker.recordFailure(circuitTier, Date.now());
          else routeBreaker.releaseProbe(circuitTier);
        }
        taskForBridge.circuitState = circuitTier ? routeBreaker.state(circuitTier) : taskForBridge.circuitState;
        if (status === 'failed' && !rawAnswer && !msg.meta?.externalSessionId &&
            scheduleRouteFallback(taskForBridge, bridge, classifiedError.errorCode)) {
          acknowledge(bridge,msg);
          break;
        }
        const routeMeta = circuitTier ? {
          routeTier: circuitTier,
          circuitState: routeBreaker.state(circuitTier),
          routeFallback: taskForBridge.routeFallback || null,
          routeAttempt: taskForBridge.routeAttempt || 0
        } : {};
        store.transition(taskForBridge, status, {
          exitCode: Number.isInteger(msg.exitCode) ? msg.exitCode : (status === 'succeeded' ? 0 : null),
          error: errorText,
          errorCode: classifiedError.errorCode,
          errorSuggestion: classifiedError.errorSuggestion,
          resultSummary: msg.summary ? String(msg.summary).slice(0, 20_000) : null,
          circuitState: routeMeta.circuitState || taskForBridge.circuitState || null,
          resultMeta: { ...(taskForBridge.resultMeta || {}), ...routeMeta, ...(msg.meta || {}) },
          finalAnswer,
          finalAnswerSource,
          finalAnswerMeta,
          recoveryFrom: null,
          recoveryReason: null,
          recoveringSince: null,
          recoveryDeadlineAt: null,
          waitingReason: null,
          unknownReason: null,
          timeoutRequestedAt: null
        });
        acknowledge(bridge,msg);
        break;
      }
    }
  }

  function acknowledge(bridge,msg) {
    try { store.flush(); }
    catch {
      // Keep the terminal envelope in the bridge outbox until disk is writable again.
      bridge.ws.close(4010,'persistence unavailable');
      return;
    }
    if (msg.outboxId) sendToBridge(bridge, {type:'task.result.ack', id:msg.id, outboxId:msg.outboxId, ok:true});
  }

  wss.on('connection', (ws) => {
    let bridge = null;
    const helloTimer = setTimeout(() => {
      if (!bridge) ws.close(4401, 'hello timeout');
    }, 10_000);
    helloTimer.unref?.();

    ws.on('message', (raw) => {
      if (!bridge) {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { ws.close(4400, 'bad json'); return; }
        if (msg?.type !== 'hello' || !trustedDevice(String(msg.deviceId || msg.hostname || '').trim().slice(0, 100), msg.token)) {
          ws.close(4401, 'unauthorized');
          return;
        }
        clearTimeout(helloTimer);
        const deviceId = String(msg.deviceId || msg.hostname || '').trim().slice(0, 100);
        if (!deviceId) { ws.close(4400, 'deviceId required'); return; }
        const info = {
          deviceId,
          version: typeof msg.version === 'string' ? msg.version.slice(0,32) : null,
          capabilities: Array.isArray(msg.capabilities) ? msg.capabilities.filter(n => typeof n === 'string').slice(0,32) : [],
          projects: Array.isArray(msg.projects) ? msg.projects.filter(n => typeof n === 'string').slice(0,64) : [],
          name: String(msg.name || deviceId).slice(0, 100),
          hostname: String(msg.hostname || '').slice(0, 100),
          platform: String(msg.platform || '').slice(0, 50),
          aliases: Array.isArray(msg.aliases) ? msg.aliases.map(String).slice(0, 30) : [],
          defaultCwd: String(msg.defaultCwd || ''),
          profiles: Array.isArray(msg.profiles) ? msg.profiles.slice(0, 50) : []
        };
        const previous = bridges.get(deviceId);
        if (previous && previous.ws !== ws) previous.ws.close(4009, 'replaced by new connection');
        bridge = { info, ws, lastSeen: Date.now() };
        bridges.set(deviceId, bridge);
        bridgeSockets.set(ws, bridge);
        ops.rememberDevice(bridge);
        sendToBridge(bridge, { type: 'hello.ack', ok: true, serverTime: new Date().toISOString() });
        reconcileSnapshot(bridge, msg.activeRuns);
        flushQueuedForBridge(bridge);
        reconcileTasksForBridge(bridge);
        return;
      }
      if (bridges.get(bridge.info.deviceId) === bridge) handleBridgeMessage(bridge, raw);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      bridgeSockets.delete(ws);
      if (!bridge || bridges.get(bridge.info.deviceId)?.ws !== ws) return;
      bridges.delete(bridge.info.deviceId);
      ops.rememberDevice(bridge);
      harnessService?.handleBridgeClosed(bridge.info.deviceId);
      for (const task of store.tasks.values()) {
        if (task.deviceId === bridge.info.deviceId && ['running', 'queued', 'waiting_human'].includes(task.status)) {
          beginRecovery(task, 'bridge_disconnected');
        }
      }
    });

    ws.on('error', () => {});
  });

  const staleInterval = setInterval(() => {
    for (const [key, active] of grants) {
      for (const grant of active) if(grant.expiresAt<Date.now())active.delete(grant);
      if (!active.size) grants.delete(key);
    }
    const cutoff = Date.now() - 90_000;
    for (const bridge of bridges.values()) {
      if (bridge.lastSeen < cutoff) bridge.ws.terminate();
    }
  }, 30_000);
  staleInterval.unref?.();

  function requireAuth(req, res) {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (authFailures.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= 20) {
      sendError(res, 429, 'rate_limited', 'Too many failed authentication attempts');
      return false;
    }
    if (safeEqual(bearerFrom(req), secrets.consoleToken)) return true;
    recent.push(now);
    authFailures.set(ip, recent);
    sendError(res, 401, 'unauthorized', 'Bearer token required');
    return false;
  }

  function requireBridgeOrConsoleAuth(req, res, fileId) {
    const bearer = bearerFrom(req);
    if (safeEqual(bearer, secrets.consoleToken)) return true;
    if (!individual && trustedDevice('', bearer)) return true;
    for (const id of bridges.keys()) {
      if (!trustedDevice(id, bearer)) continue;
      if ([...(grants.get(id + ':' + fileId) || [])].some(g=>g.expiresAt>Date.now())) return true;
      if ([...store.tasks.values()].some(task => task.deviceId === id && !TERMINAL_STATUSES.has(task.status)
          && task.files?.some(f => f.fileId === fileId))) return true;
      sendError(res, 403, 'file_not_granted', 'File unavailable for this device');
      return false;
    }
    return requireAuth(req, res);
  }

  function requireScope(req, res, scope) {
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (authFailures.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= 20) {
      sendError(res, 429, 'rate_limited', 'Too many failed authentication attempts');
      return false;
    }
    const bearer = bearerFrom(req);
    if (safeEqual(bearer, secrets.consoleToken)) return true;
    if (scope === 'devices:read' && secrets.devicesToken && safeEqual(bearer, secrets.devicesToken)) return true;
    if (scope !== 'devices:read' && secrets.apiToken && safeEqual(bearer, secrets.apiToken)) return true;
    if (scope === 'runs:read' && secrets.runsToken && safeEqual(bearer, secrets.runsToken)) return true;
    if (scope === 'usage:read' && secrets.usageToken && safeEqual(bearer, secrets.usageToken)) return true;
    const knownReadToken = (secrets.devicesToken && safeEqual(bearer, secrets.devicesToken))
      || (secrets.apiToken && safeEqual(bearer, secrets.apiToken))
      || (secrets.runsToken && safeEqual(bearer, secrets.runsToken))
      || (secrets.usageToken && safeEqual(bearer, secrets.usageToken));
    if (knownReadToken) {
      sendError(res, 403, 'insufficient_scope', `Token does not grant ${scope}`);
      return false;
    }
    recent.push(now);
    authFailures.set(ip, recent);
    sendError(res, 401, 'unauthorized', 'Bearer token required');
    return false;
  }

  const files = new FileStore(dataDir);
  const presets = new PresetStore(dataDir);
  const harnessService = new HarnessService({
    files,
    requireAuth,
    requireBridgeOrConsoleAuth,
    sendToBridge,
    createTask: createAndDispatch,
    waitReceipt(task, seconds) {
      const ready = () => TERMINAL_STATUSES.has(task.status) || ['unknown','waiting_human'].includes(task.status)
        || (!seconds && task.resultMeta?.accepted);
      if (ready()) return;
      return new Promise(resolve => {
        const finish = () => { clearTimeout(timer);store.listeners.delete(check);resolve(); };
        const check = changed => { if (changed.id===task.id && ready()) finish(); };
        const timer=setTimeout(finish,(seconds || 6)*1000);
        timer.unref?.();
        store.listeners.add(check);
      });
    },
    publicTask: publicSummary,
    resolveBridge: (target) => {
      const r = resolveTarget(target);
      return r ? { online: r.online, bridge: r.bridge, id: r.id } : null;
    },
    defaultAgentFor: (target, explicit) => {
      if (explicit) return explicit;
      const r = resolveTarget(target);
      const id = String(r?.bridge?.info?.deviceId || r?.id || target || '').toLowerCase();
      return id.includes('dn2101') || id.includes('android') || id.includes('dsh') ? 'dsh' : 'codex';
    }
  });

  const usageCacheMs = Math.max(500, Number(config.usageCacheMs || 45_000));
  const usageCache = new Map();
  const usagePending = new Map();

  function runSummary(task) {
    const summary = {
      id: task.id,
      status: task.status,
      terminal: TERMINAL_STATUSES.has(task.status),
      revision: task.revision || 0,
      target: task.target,
      deviceId: task.deviceId,
      deviceLabel: task.deviceLabel || task.deviceId,
      kind: task.kind,
      agent: task.agent || null,
      mode: task.mode || 'queue',
      model: task.model || null,
      sessionId: task.sessionId || null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt || task.createdAt,
      startedAt: task.startedAt || null,
      finishedAt: task.finishedAt || null,
      lastActivityAt: task.lastActivityAt || task.updatedAt || task.createdAt,
      hasFinalAnswer: Boolean(task.finalAnswer),
      finalAnswerChars: typeof task.finalAnswer === 'string' ? task.finalAnswer.length : 0,
      error: task.error || null,
      errorCode: task.errorCode || null,
      errorSuggestion: task.errorSuggestion || null,
      warnings: Array.isArray(task.warnings) ? task.warnings : [],
      timeoutRequestedAt: task.timeoutRequestedAt || null,
      routeTier: task.routeTier || null,
      circuitState: task.circuitState || null,
      routeFallback: task.routeFallback || null,
      routeAttempt: task.routeAttempt || 0,
      capabilityPacks: Array.isArray(task.capabilityPacks) ? task.capabilityPacks : [],
      capabilitySchemas: Array.isArray(task.capabilitySchemas) ? task.capabilitySchemas : [],
      modelTier: task.modelTier || 'default',
      modelRecommendation: task.modelRecommendation || null,
      webhookDelivery: task.webhookDelivery || null
    };
    if (task.waitingReason) summary.waitingReason = task.waitingReason;
    if (task.unknownReason) summary.unknownReason = task.unknownReason;
    if (task.recoveryReason) {
      summary.recovery = {
        from: task.recoveryFrom || null,
        reason: task.recoveryReason,
        since: task.recoveringSince || null,
        deadlineAt: task.recoveryDeadlineAt || null
      };
    }
    return summary;
  }

  function runResult(task, includeEvents = false) {
    return {
      id: task.id,
      status: task.status,
      terminal: TERMINAL_STATUSES.has(task.status),
      revision: task.revision || 0,
      finalAnswer: task.finalAnswer || '',
      finalAnswerSource: task.finalAnswerSource || 'none',
      finalAnswerMeta: task.finalAnswerMeta || null,
      error: task.error || null,
      errorCode: task.errorCode || null,
      errorSuggestion: task.errorSuggestion || null,
      warnings: Array.isArray(task.warnings) ? task.warnings : [],
      preflight: task.preflight || null,
      routeTier: task.routeTier || null,
      circuitState: task.circuitState || null,
      routeFallback: task.routeFallback || null,
      capabilityPacks: Array.isArray(task.capabilityPacks) ? task.capabilityPacks : [],
      capabilitySchemas: Array.isArray(task.capabilitySchemas) ? task.capabilitySchemas : [],
      modelTier: task.modelTier || 'default',
      modelRecommendation: task.modelRecommendation || null,
      webhookDelivery: task.webhookDelivery || null,
      resultSummary: task.resultSummary || null,
      resultMeta: task.resultMeta || null,
      eventsCount: Array.isArray(task.events) ? task.events.length : 0,
      ...(includeEvents ? { events: Array.isArray(task.events) ? task.events : [] } : {})
    };
  }

  function taskEtag(task, suffix = 'run') {
    return `W/"${task.id}-${task.revision || 0}-${suffix}"`;
  }

  function sendTaskJson(req, res, task, value, suffix = 'run') {
    const etag = taskEtag(task, suffix);
    securityHeaders(res);
    res.setHeader('ETag', etag);
    const ifNoneMatch = String(req.headers['if-none-match'] || '');
    if (ifNoneMatch.split(',').map((value) => value.trim()).includes(etag)) {
      res.writeHead(304);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  }

  async function readOpenCodeUsage() {
    const provider = 'opencode-go';
    const cached = usageCache.get(provider);
    if (cached && Date.now() - cached.cachedAtMs < usageCacheMs) {
      return { ...cached.data, cached: true, stale: false };
    }
    if (usagePending.has(provider)) return usagePending.get(provider);
    const pending = (async () => {
      try {
        const data = await harnessService.callBridge(config.usageTarget || 'mac', 'usage.read', { provider }, 15_000);
        const entry = { data: { ...data, provider }, cachedAtMs: Date.now() };
        usageCache.set(provider, entry);
        return { ...entry.data, cached: false, stale: false };
      } catch {
        if (cached) return { ...cached.data, cached: true, stale: true, staleReason: 'ccswitch_unavailable' };
        throw Object.assign(new Error('OpenCode Go usage is unavailable'), { statusCode: 502, code: 'usage_unavailable' });
      } finally {
        usagePending.delete(provider);
      }
    })();
    usagePending.set(provider, pending);
    return pending;
  }

  async function handleV1Api(req, res, url) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendError(res, 405, 'method_not_allowed', 'Only GET is supported');
    }
    if (url.pathname === '/api/v1/devices') {
      if (!requireScope(req, res, 'devices:read')) return;
      return sendJson(res, 200, devicesView());
    }
    const requiredScope = url.pathname.startsWith('/api/v1/usage') ? 'usage:read' : 'runs:read';
    if (!requireScope(req, res, requiredScope)) return;

    if (url.pathname === '/api/v1/usage' || url.pathname === '/api/v1/usage/opencode-go') {
      const provider = url.searchParams.get('provider') || 'opencode-go';
      if (provider !== 'opencode-go') return sendError(res, 400, 'unsupported_provider', 'Only opencode-go is supported');
      return sendJson(res, 200, await readOpenCodeUsage());
    }

    if (url.pathname === '/api/v1/runs') {
      const activeOnly = ['1', 'true'].includes(String(url.searchParams.get('active') || '').toLowerCase());
      const statusFilter = url.searchParams.get('status') || '';
      const updatedAfterRaw = url.searchParams.get('updatedAfter') || '';
      let updatedAfterMs = 0;
      if (updatedAfterRaw) {
        updatedAfterMs = /^\d+$/.test(updatedAfterRaw) ? Number(updatedAfterRaw) : Date.parse(updatedAfterRaw);
        if (!Number.isFinite(updatedAfterMs)) return sendError(res, 400, 'bad_updated_after', 'updatedAfter must be epoch ms or ISO time');
      }
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      const items = [...store.tasks.values()]
        .filter((task) => !activeOnly || !TERMINAL_STATUSES.has(task.status))
        .filter((task) => !statusFilter || task.status === statusFilter)
        .filter((task) => !updatedAfterMs || (Date.parse(task.updatedAt || task.createdAt) || 0) > updatedAfterMs)
        .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt) || b.createdAtMs) - (Date.parse(a.updatedAt || a.createdAt) || a.createdAtMs))
        .slice(0, limit)
        .map(runSummary);
      return sendJson(res, 200, { items, count: items.length, serverTime: new Date().toISOString() });
    }

    const match = url.pathname.match(/^\/api\/v1\/runs\/([a-f0-9]+)(\/result|\/wait)?$/);
    if (!match) return sendError(res, 404, 'not_found', 'Endpoint not found');
    const task = store.get(match[1]);
    if (!task) return sendError(res, 404, 'run_not_found', 'Run not found');
    const sub = match[2] || '';

    if (!sub) return sendTaskJson(req, res, task, runSummary(task));
    if (sub === '/result') {
      const includeEvents = ['1', 'true', 'events', 'all'].includes(String(url.searchParams.get('include') || '').toLowerCase());
      return sendTaskJson(req, res, task, runResult(task, includeEvents), includeEvents ? 'result-events' : 'result');
    }

    const afterRevision = Number(url.searchParams.get('afterRevision') ?? task.revision);
    const timeoutSec = clampInt(url.searchParams.get('timeoutSec'), 1, 30, 25);
    const wakeStatus = (candidate) => TERMINAL_STATUSES.has(candidate.status) || ['waiting_human', 'unknown'].includes(candidate.status);
    let timedOut = false;
    if (!(task.revision > afterRevision || wakeStatus(task))) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          store.listeners.delete(onChange);
          resolve();
        };
        const onChange = (changed) => {
          if (changed.id === task.id && ((changed.revision || 0) > afterRevision || wakeStatus(changed))) finish();
        };
        const timer = setTimeout(() => { timedOut = true; finish(); }, timeoutSec * 1000);
        timer.unref?.();
        store.listeners.add(onChange);
        if ((task.revision || 0) > afterRevision || wakeStatus(task)) finish();
      });
    }
    return sendTaskJson(req, res, task, { ...runSummary(task), waited: true, timedOut }, 'wait');
  }

  function deviceStatus() {
    const expected = config.expectedDevices || [];
    const known = new Map();
    for (const item of expected) {
      known.set(item.id, {
        id: item.id,
        deviceId: item.id,
        label: item.label || item.id,
        platform: item.platform || '',
        aliases: item.aliases || [],
        lastSeen: ops.ledger.get('seen',item.id)?.lastSeen || null,
        online: false,
        profiles: [],
        pipeAlive: null,
        defaultCwd: ''
      });
    }
    for (const bridge of bridges.values()) {
      const profiles = Array.isArray(bridge.info.profiles) ? bridge.info.profiles : [];
      const codexProfile = profiles.find((profile) => profile.name === 'codex' || profile.adapter === 'codex');
      known.set(bridge.info.deviceId, {
        ...bridge.info,
        id: bridge.info.deviceId,
        label: bridge.info.name || bridge.info.deviceId,
        online: true,
        profiles,
        pipeAlive: typeof codexProfile?.pipeAlive === 'boolean' ? codexProfile.pipeAlive : null,
        lastSeen: new Date(bridge.lastSeen).toISOString()
      });
    }
    const devices = [...known.values()];
    return { ok: true, onlineCount: devices.filter((d) => d.online).length, devices };
  }

  function devicesView() {
    const { devices, onlineCount } = deviceStatus();
    return { onlineCount, sampledAt: new Date().toISOString(), devices: devices.map(d => ({
      id: d.id, label: (config.expectedDevices || []).find(s => s.id === d.id)?.label || d.id,
      platform: d.platform, online: d.online, version: d.version || null,
      lastSeen: d.lastSeen || null, pipeAlive: d.pipeAlive, projects: d.projects || [],
      capabilities: d.capabilities || [], identity: !individual ? 'shared' : !secrets.deviceTokens[d.id] ? 'disabled' :
        ops.revoked(d.id,secrets.deviceTokens[d.id]) ? 'revoked' : 'individual',
      profiles: (d.profiles || []).filter(p => p && typeof p.name === 'string').map(p =>
        ({ name: p.name, available: p.available === true && (p.name==='agy'?p.adapter==='agy-cli':p.name!=='agy-app'||p.adapter==='agy-app'), pipeAlive: p.pipeAlive ?? null }))
    })) };
  }

  // A paired Termux bridge can stay online while the DSH Go process is stopped.
  // Share a short-lived, read-only probe across tabs. Never pass the model catalog
  // or bridge error payload on to a scoped operator.
  const dshProbes = new WeakMap();
  const ops = new Operations({
    async dshReadiness(id) {
      const target = resolveTarget(id);
      if (!target?.online) return 'offline';
      const { bridge } = target;
      const cached = dshProbes.get(bridge);
      if (cached && cached.expires > Date.now()) return cached.state;
      const state = harnessService.callBridge(id, 'models.list', { agent: 'dsh' }, 6500)
        .then(() => 'ready', error => {
          if (error.code === 'DSH_AUTH_REQUIRED') return 'pairing_required';
          if (error.code === 'bridge_timeout') return 'timeout';
          return 'unavailable';
        });
      const entry = { state, expires: Infinity };
      dshProbes.set(bridge, entry);
      entry.expires = Date.now() + ((await state) === 'ready' ? 5000 : 1000);
      return state;
    },
    dataDir, config, devicesView, files, grantFile, requireAuth, sendJson, readJsonBody, bearerFrom,
    resume() { for (const b of bridges.values()) flushQueuedForBridge(b); },
    deviceCredential: id => individual && typeof id==='string' && Object.hasOwn(secrets.deviceTokens,id) && secrets.deviceTokens[id],
    detach(id) {
      for (const key of grants.keys()) if(key.startsWith(id+':')) grants.delete(key);
      const b=bridges.get(id);
      if (b) b.ws.close(4401,'credential revoked');
    },
    createTask:createAndDispatch, getTask:key=>store.get(key), findTask:key=>store.findByIdempotencyKey(key),
    cancelTask(key) {
      const t=store.get(key);
      if (!t || TERMINAL_STATUSES.has(t.status)) return;
      const b=bridges.get(t.deviceId);
      if (b) sendToBridge(b,{type:'task.cancel',id:t.id,reason:'user'});
      else if(t.status==='queued') store.transition(t,'cancelled',{error:'Workflow cancelled'});
    },
    isAdmin: token => !!token && safeEqual(token, secrets.consoleToken),
    isReadToken: token => [secrets.runsToken, secrets.usageToken, secrets.devicesToken, secrets.apiToken].some(k => k && safeEqual(token,k)),
    attention: () => [...store.tasks.values()].filter(t => ['waiting_human','unknown'].includes(t.status))
      .map(t => ({ id: t.id, target: t.deviceId, status: t.status, since: t.updatedAt })),
    call: (device, name, args) => harnessService.callBridge(device, 'capability.run', { name, args }, 30000)
  });

  async function handleApi(req, res, url) {
    if (url.pathname === '/api/v1/ops' || url.pathname.startsWith('/api/v1/ops/')) return ops.handle(req,res,url);
    if (url.pathname.startsWith('/api/harness') || url.pathname.startsWith('/api/files') || url.pathname.startsWith('/api/bridge-files/')) {
      await harnessService.handle(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/api/v1/')) {
      await handleV1Api(req, res, url);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'GLCACS', version:'2.1.0', uptimeSec: Math.round(process.uptime()), onlineCount: bridges.size });
    }
    if (!requireAuth(req, res)) return;

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, deviceStatus());
    }
    if (req.method === 'GET' && url.pathname === '/api/presets') {
      return sendJson(res, 200, { presets: presets.list() });
    }
    if (req.method === 'POST' && url.pathname === '/api/presets') {
      const input = await readJsonBody(req);
      const resolved = resolveTarget(String(input.target || '').trim());
      if (!resolved) return sendError(res, 404, 'unknown_target', `Unknown target: ${input.target || ''}`);
      const result = presets.save({ ...input, target: resolved.id });
      return sendJson(res, result.updated ? 200 : 201, result);
    }
    const presetMatch = url.pathname.match(/^\/api\/presets\/([a-f0-9]{16})$/);
    if (presetMatch && req.method === 'DELETE') {
      if (!presets.delete(presetMatch[1])) return sendError(res, 404, 'preset_not_found', 'Preset not found');
      return sendJson(res, 200, { ok: true, id: presetMatch[1] });
    }
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      return sendJson(res, 200, {
        tasks: store.list({
          limit: url.searchParams.get('limit'),
          status: url.searchParams.get('status') || undefined,
          target: url.searchParams.get('target') || undefined
        })
      });
    }
    if (req.method === 'POST' && (url.pathname === '/api/tasks' || url.pathname === '/api/dispatch')) {
      const input = await readJsonBody(req);
      const idemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim().slice(0, 200) : '';
      const existingBefore = idemKey ? store.findByIdempotencyKey(idemKey) : null;
      const task = await createAndDispatch(input);
      return sendJson(res, 201, { task: publicSummary(task), detail: `/api/tasks/${task.id}`, deduplicated: Boolean(existingBefore && existingBefore.id === task.id) });
    }
    const match = url.pathname.match(/^\/api\/tasks\/([a-f0-9]+)(\/cancel|\/wait)?$/);
    if (match) {
      const task = store.get(match[1]);
      if (!task) return sendError(res, 404, 'task_not_found', 'Task not found');
      const sub = match[2] || '';
      if (!sub && req.method === 'GET') return sendJson(res, 200, { task: publicTask(task) });
      if (sub === '/cancel' && req.method === 'POST') {
        if (TERMINAL_STATUSES.has(task.status)) return sendJson(res, 200, { task: publicTask(task) });
        const bridge = bridges.get(task.deviceId);
        if (bridge) sendToBridge(bridge, { type: 'task.cancel', id: task.id, reason: 'user' });
        else store.transition(task, 'cancelled', { error: 'Cancelled while bridge offline' });
        return sendJson(res, 200, { task: publicTask(task) });
      }
      if (sub === '/wait' && req.method === 'GET') {
        const timeoutMs = clampInt(url.searchParams.get('timeoutSec'), 1, 300, 60) * 1000;
        if (TERMINAL_STATUSES.has(task.status)) return sendJson(res, 200, { task: publicTask(task) });
        await new Promise((resolve) => {
          const finish = () => { clearTimeout(timer); store.listeners.delete(onDone); resolve(); };
          const timer = setTimeout(finish, timeoutMs);
          timer.unref?.();
          const onDone = (changed) => {
            if (changed.id === task.id && TERMINAL_STATUSES.has(changed.status)) finish();
          };
          store.listeners.add(onDone);
        });
        return sendJson(res, 200, { task: publicTask(store.get(task.id)) });
      }
    }
    return sendError(res, 404, 'not_found', 'Endpoint not found');
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(res, 405, 'method_not_allowed', 'Method not allowed');
    }
    const fileName = ['/','/ops','/ops/','/ops.html'].includes(url.pathname) ? 'index.html' : url.pathname.slice(1);
    const allowed = new Set(['index.html', 'app.js', 'styles.css', 'lucide-subset.js',
      'ops.css','ops.js','diagram.js','antonio-latin.woff2','OFL-antonio.txt',
      'glcacs.svg', 'glcacs-icon.svg', 'apple-touch-icon.png']);
    if (!allowed.has(fileName)) {
      securityHeaders(res);
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const full = path.join(PUBLIC_DIR, fileName);
    fs.readFile(full, (err, data) => {
      if (err) {
        securityHeaders(res);
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      securityHeaders(res);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      if (req.method === 'HEAD') res.end();
      else res.end(data);
    });
  }

  server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch {
      return sendError(res, 400, 'bad_url', 'Invalid URL');
    }
    try {
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else serveStatic(req, res, url);
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, error.statusCode || 500, {
          error: {
            code: error.code || 'request_error',
            message: error.message || 'Internal error',
            ...(error.suggestion ? { suggestion: error.suggestion } : {})
          }
        });
      }
      else res.end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch {}
    if (pathname !== '/ws/bridge') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  return {
    server,
    config,
    secrets,
    dataDir,
    ops,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    close() {
      for (const timer of store.timers.values()) clearTimeout(timer);
      for (const timer of recoveryTimers.values()) clearTimeout(timer);
      for (const timer of timeoutFallbackTimers.values()) clearTimeout(timer);
      recoveryTimers.clear();
      timeoutFallbackTimers.clear();
      timeoutAnchors.clear();
      clearInterval(staleInterval);
      ops.close();
      for (const ws of bridgeSockets.keys()) ws.terminate();
      store.flush();
      return new Promise((resolve) => {
        wss.close(() => server.close(() => resolve()));
      });
    }
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const control = createControlServer();
  control.listen().then((address) => {
    console.log(`[glcacs] listening on http://${control.config.host}:${address.port}`);
    console.log('[glcacs] console /ops • use the local access file to sign in');
    console.log(`[glcacs] bridge token file: ${path.join(control.dataDir, 'secrets.json')}`);
  }).catch((error) => {
    console.error('[glcacs] failed to start:', error);
    process.exit(1);
  });

  const shutdown = async () => {
    await control.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
