import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeReasoningEffort } from './task-policy.js';
function cleanString(value, maxLength = 200) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}
function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content);
  fs.renameSync(temp, filePath);
}
function sanitize(input = {}) {
  const name = cleanString(input.name, 80);
  if (!name) throw Object.assign(new Error('Preset name is required'), { statusCode: 400, code: 'preset_name_required' });
  const target = cleanString(input.target, 100);
  if (!target) throw Object.assign(new Error('Preset target is required'), { statusCode: 400, code: 'preset_target_required' });
  const kind = input.kind === 'command' ? 'command' : 'agent';
  const mode = input.mode === 'steer' ? 'steer' : 'queue';
  const timeoutRaw = Number(input.timeoutSec);
  const timeoutSec = Number.isFinite(timeoutRaw) ? Math.min(7200, Math.max(5, Math.round(timeoutRaw))) : 900;
  const reasoningEffort = normalizeReasoningEffort(input.reasoningEffort);
  return {
    name,
    target,
    kind,
    agent: cleanString(input.agent, 50),
    sessionId: cleanString(input.sessionId, 200),
    sessionTitle: cleanString(input.sessionTitle, 160),
    model: cleanString(input.model, 200),
    modelProvider: cleanString(input.modelProvider, 100),
    reasoningEffort,
    mode,
    cwd: cleanString(input.cwd, 500),
    timeoutSec
  };
}
export class PresetStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'presets.json');
    this.presets = [];
    this.load();
  }
  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(saved)) return;
      this.presets = saved.filter((p) => p && p.id && p.name).slice(0, 100);
    } catch {}
  }
  list() {
    return [...this.presets].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }
  save(input) {
    const clean = sanitize(input);
    const now = new Date().toISOString();
    const existing = this.presets.find((p) => String(p.name).toLowerCase() === clean.name.toLowerCase());
    let updated = false;
    let preset;
    if (existing) {
      preset = { ...existing, ...clean, updatedAt: now };
      this.presets = this.presets.map((p) => p.id === existing.id ? preset : p);
      updated = true;
    } else {
      if (this.presets.length >= 100) throw Object.assign(new Error('Preset limit reached'), { statusCode: 400, code: 'preset_limit' });
      preset = { id: crypto.randomBytes(8).toString('hex'), ...clean, createdAt: now, updatedAt: now };
      this.presets.push(preset);
    }
    this.persist();
    return { preset, updated };
  }
  delete(id) {
    const needle = String(id || '');
    const before = this.presets.length;
    this.presets = this.presets.filter((p) => p.id !== needle);
    if (this.presets.length === before) return false;
    this.persist();
    return true;
  }
  persist() {
    atomicWrite(this.file, JSON.stringify(this.presets, null, 2));
    try { fs.chmodSync(this.file, 0o600); } catch {}
  }
}
