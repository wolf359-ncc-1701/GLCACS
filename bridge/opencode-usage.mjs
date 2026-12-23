import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_ENDPOINT = 'https://opencode.ai/zen/go/v1/usage';
const WINDOW_NAMES = ['rolling', 'weekly', 'monthly'];

function findCredential(settings) {
  const auth = settings?.auth || {};
  const candidates = [
    auth.OPENAI_API_KEY,
    auth.OPENCODE_API_KEY,
    auth.OPENCODE_GO_API_KEY,
    auth.apiKey,
    settings?.apiKey
  ];
  return candidates.find((value) => typeof value === 'string' && value.trim())?.trim() || '';
}

function finitePercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.min(100, Math.round(number * 10) / 10));
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const usedPercent = finitePercent(raw.percent);
  return {
    status: typeof raw.status === 'string' ? raw.status.slice(0, 32) : 'unknown',
    usedPercent,
    remainingPercent: usedPercent === null ? null : Math.max(0, Math.round((100 - usedPercent) * 10) / 10),
    resetsAt: typeof raw.resetsAt === 'string' ? raw.resetsAt : null
  };
}

export function normalizeOpenCodeUsage(payload, checkedAt = new Date().toISOString()) {
  const usage = payload?.usage && typeof payload.usage === 'object' ? payload.usage : {};
  const windows = {};
  for (const name of WINDOW_NAMES) {
    const normalized = normalizeWindow(usage[name]);
    if (normalized) windows[name] = normalized;
  }
  return {
    provider: 'opencode-go',
    source: 'ccswitch-local',
    checkedAt,
    stale: false,
    windows
  };
}

export async function readCcSwitchOpenCodeUsage(options = {}) {
  const dbPath = options.dbPath || path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
  const endpoint = options.endpoint || process.env.GLCACS_OPENCODE_USAGE_URL || DEFAULT_ENDPOINT;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 10_000));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rows;
  try {
    rows = db.prepare(`
      SELECT app_type, settings_config
      FROM providers
      WHERE lower(name) = 'opencode go'
      ORDER BY CASE WHEN app_type = 'codex' THEN 0 ELSE 1 END, is_current DESC
    `).all();
  } finally {
    db.close();
  }

  let credential = '';
  for (const row of rows) {
    try {
      credential = findCredential(JSON.parse(row.settings_config));
      if (credential) break;
    } catch {}
  }
  if (!credential) throw new Error('OpenCode Go credential not found in ccSwitch');

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${credential}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new Error(`OpenCode usage request failed: ${error.name || 'network_error'}`);
  }
  if (!response.ok) throw new Error(`OpenCode usage HTTP ${response.status}`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('OpenCode usage returned invalid JSON');
  }
  const checkedAt = typeof options.now === 'function' ? options.now() : new Date().toISOString();
  return normalizeOpenCodeUsage(payload, checkedAt);
}
