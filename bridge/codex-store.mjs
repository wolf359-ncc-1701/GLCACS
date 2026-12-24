import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
const MAX_TOOL_CHARS = 20_000;
export function cleanPath(value) {
  if (!value || typeof value !== 'string') return '';
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8);
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}
function truncate(value, max = MAX_TOOL_CHARS) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '', null, 0);
  return text.length > max ? `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]` : text;
}
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (typeof part.text === 'string') return part.text;
    if (part.type === 'image' || part.type === 'input_image') return '[图片附件]';
    return '';
  }).filter(Boolean).join('\n');
}
function cleanUserText(text) {
  return text
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .replace(/<app-context>[\s\S]*?<\/app-context>/g, '')
    .replace(/<\/?user_instructions>/g, '')
    .trim();
}
function outputText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.output === 'string') return value.output;
    const t = contentText(value.content);
    if (t) return t;
  }
  return truncate(value, MAX_TOOL_CHARS);
}
export class CodexStore {
  constructor(options = {}) {
    this.codexHome = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    this.rolloutCache = new Map();
  }
  dbCandidates() {
    const list = [];
    for (const [dir, priority] of [[this.codexHome, 20], [path.join(this.codexHome, 'sqlite'), 5]]) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch {}
      for (const name of names) {
        if (/^state_\d+\.sqlite$/.test(name)) {
          const full = path.join(dir, name);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch {}
          list.push({ file: full, score: priority + Math.min(1, mtime / 1e15), mtime });
        }
      }
    }
    return list.sort((a, b) => b.score - a.score);
  }
  queryThreadRows() {
    let DatabaseSync;
    return import('node:sqlite').then(async ({ DatabaseSync: DS }) => {
      DatabaseSync = DS;
      const byId = new Map();
      for (const candidate of this.dbCandidates()) {
        let db;
        try {
          db = new DatabaseSync(candidate.file, { readOnly: true });
          const cols = db.prepare('PRAGMA table_info(threads)').all().map((r) => r.name);
          if (!cols.includes('id') || !cols.includes('title')) { db.close(); continue; }
          const wanted = ['id', 'title', 'name', 'first_user_message', 'preview', 'cwd', 'model', 'model_provider', 'rollout_path', 'archived', 'is_pinned', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms', 'recency_at_ms', 'tokens_used', 'reasoning_effort']
            .filter((c) => cols.includes(c));
          const rows = db.prepare(`SELECT ${wanted.map((c) => `"${c}"`).join(',')} FROM threads`).all();
          for (const row of rows) {
            if (!byId.has(row.id)) byId.set(row.id, row);
          }
          db.close();
        } catch {
          try { db?.close(); } catch {}
        }
      }
      return [...byId.values()];
    });
  }
  normalizeRow(row) {
    const updatedMs = Number(row.recency_at_ms || row.updated_at_ms || (row.updated_at ? row.updated_at * 1000 : 0));
    const createdMs = Number(row.created_at_ms || (row.created_at ? row.created_at * 1000 : 0));
    const label = row.name || row.title || row.first_user_message || row.preview || row.id;
    return {
      sessionId: String(row.id),
      title: String(label || '').replace(/\s+/g, ' ').slice(0, 160),
      name: row.name || null,
      rawTitle: row.title || '',
      preview: String(row.first_user_message || row.preview || '').slice(0, 240),
      cwd: cleanPath(row.cwd || ''),
      model: row.model || '',
      modelProvider: row.model_provider || '',
      reasoningEffort: row.reasoning_effort || '',
      updatedAt: updatedMs ? new Date(updatedMs).toISOString() : '',
      createdAt: createdMs ? new Date(createdMs).toISOString() : '',
      updatedAtMs: updatedMs,
      archived: Boolean(row.archived),
      pinned: Boolean(row.is_pinned),
      rolloutPath: cleanPath(row.rollout_path || '')
    };
  }
  async listSessions({ limit = 60, offset = 0, query = '', includeArchived = false } = {}) {
    const rows = await this.queryThreadRows();
    let items = rows.map((r) => this.normalizeRow(r));
    if (!includeArchived) items = items.filter((s) => !s.archived);
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      items = items.filter((s) => [s.title, s.name, s.rawTitle, s.preview, s.cwd, s.sessionId].filter(Boolean).some((v) => String(v).toLowerCase().includes(q)));
    }
    items.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAtMs - a.updatedAtMs));
    const start = Math.max(0, Number(offset) || 0);
    const take = Math.min(200, Math.max(1, Number(limit) || 60));
    const page = items.slice(start, start + take);
    return { items: page, total: items.length, limit: take, offset: start, hasMore: start + take < items.length };
  }
  async findSession(sessionIdOrTitle, options = {}) {
    if (!sessionIdOrTitle) return null;
    const needle = String(sessionIdOrTitle).trim().toLowerCase();
    const rows = await this.queryThreadRows();
    const all = rows.map((r) => this.normalizeRow(r));
    const exactId = all.find((s) => s.sessionId.toLowerCase() === needle);
    const found = exactId
      || all.find((s) => s.name && s.name.toLowerCase() === needle)
      || all.find((s) => s.title.toLowerCase() === needle)
      || (options.fuzzy ? all.find((s) => s.title.toLowerCase().includes(needle)) : null);
    if (found) found.rolloutPath = this.locateRollout(found);
    return found || null;
  }
  locateRollout(session) {
    if (session.rolloutPath && fs.existsSync(session.rolloutPath)) return session.rolloutPath;
    if (this.rolloutCache.has(session.sessionId)) return this.rolloutCache.get(session.sessionId);
    const needle = session.sessionId.toLowerCase();
    for (const rootName of ['sessions', 'archived_sessions']) {
      const root = path.join(this.codexHome, rootName);
      const stack = [{ dir: root, depth: 0 }];
      while (stack.length) {
        const { dir, depth } = stack.pop();
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory() && depth < 4) stack.push({ dir: full, depth: depth + 1 });
          else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.toLowerCase().includes(needle)) {
            this.rolloutCache.set(session.sessionId, full);
            return full;
          }
        }
      }
    }
    return '';
  }
  formatTranscript(items) {
    return items.map((it) => {
      const tag = `#${it.seq} ${it.kind}${it.name ? `:${it.name}` : ''}${it.role && it.role !== it.kind ? `(${it.role})` : ''}`;
      const raw = String(it.text ?? it.input ?? it.output ?? '');
      const cap = it.kind === 'tool_result' ? 2500 : 6000;
      const body = raw.length > cap ? `${raw.slice(0, cap)}\n...[已省略 ${raw.length - cap} 字符，完整内容可通过 API items 获取]` : raw;
      return `[${tag}]${body ? `\n${body}` : ''}`;
    }).join('\n\n');
  }
  async readHistory({ sessionId, sessionTitle, limit = 120, beforeSeq, includeReasoning = true, includeSystem = false } = {}) {
    const session = await this.findSession(sessionId || sessionTitle);
    if (!session) throw new Error(`Codex session not found: ${sessionId || sessionTitle}`);
    const file = session.rolloutPath || this.locateRollout(session);
    if (!file || !fs.existsSync(file)) throw new Error(`Rollout file not found for session ${session.sessionId}`);
    const items = [];
    const seenIds = new Set();
    let latestModel = session.model || '';
    let latestProvider = session.modelProvider || '';
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let lineIndex = 0;
    for await (const line of rl) {
      lineIndex++;
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const p = obj.payload || {};
      const seq = Number(p.ordinal ?? obj.ordinal ?? lineIndex);
      const base = { seq, timestamp: obj.timestamp || '' };
      if (obj.type === 'turn_context' && p.model) {
        latestModel = p.model;
        latestProvider = p.model_provider || p.model_provider_id || latestProvider;
        continue;
      }
      if (obj.type !== 'response_item') continue;
      const push = (item) => {
        if (item.id && seenIds.has(item.id)) return;
        if (item.id) seenIds.add(item.id);
        items.push({ ...base, ...item });
      };
      if (p.type === 'message') {
        const role = p.role || 'user';
        if (!includeSystem && role !== 'user' && role !== 'assistant') continue;
        const text = role === 'user' ? cleanUserText(contentText(p.content)) : contentText(p.content);
        if (text.trim()) push({ id: p.id, kind: role === 'assistant' ? 'assistant' : 'user', role, text });
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        push({
          id: p.id,
          kind: 'tool_call',
          name: p.name || (p.type === 'local_shell_call' ? 'shell' : 'tool'),
          callId: p.call_id || p.id,
          text: truncate(p.arguments ?? p.input ?? JSON.stringify(p.action || {})),
          status: p.status || ''
        });
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        push({ id: p.id, kind: 'tool_result', callId: p.call_id || '', text: outputText(p.output) });
      } else if (p.type === 'reasoning' && includeReasoning) {
        const summary = (p.summary || []).map((s) => s.text || '').filter(Boolean).join('\n');
        if (summary.trim()) push({ id: p.id, kind: 'reasoning', text: summary });
      }
    }
    const ascending = items.sort((a, b) => a.seq - b.seq);
    const before = Number(beforeSeq);
    const filtered = Number.isFinite(before) && beforeSeq !== undefined && beforeSeq !== null && beforeSeq !== ''
      ? ascending.filter((it) => it.seq < before)
      : ascending;
    const take = Math.min(500, Math.max(1, Number(limit) || 120));
    const page = filtered.slice(-take);
    const resolvedSession = { ...session, model: latestModel || session.model, modelProvider: latestProvider || session.modelProvider, rolloutPath: file };
    return {
      session: resolvedSession,
      items: page,
      transcript: this.formatTranscript(page),
      totalLoaded: ascending.length,
      hasMore: page.length > 0 && (page[0].seq > 0) && (filtered.length > take || page[0].seq > 1),
      nextBeforeSeq: page[0]?.seq
    };
  }
  readConfig() {
    let text = '';
    try { text = fs.readFileSync(path.join(this.codexHome, 'config.toml'), 'utf8'); } catch {}
    const topPart = text.split(/^\s*\[/m)[0] || text;
    const scalar = (key) => {
      const m = topPart.match(new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^\\s#]+))`, 'm'));
      return m ? (m[1] || m[2] || m[3] || '').trim() : '';
    };
    const providers = [...text.matchAll(/^\s*\[model_providers\.([^\]."]+)\]/gm)].map((m) => m[1]);
    return {
      model: scalar('model'),
      modelProvider: scalar('model_provider'),
      reasoningEffort: scalar('model_reasoning_effort'),
      catalogPath: scalar('model_catalog_json'),
      providers: [...new Set(providers)]
    };
  }
  async listModels() {
    const cfg = this.readConfig();
    const found = new Map();
    const addModel = (id, label = '', source = '', provider = '', reasoningEffort = '', reasoningEfforts = []) => {
      if (!id || typeof id !== 'string') return;
      const efforts = [...new Set((Array.isArray(reasoningEfforts) ? reasoningEfforts : []).map((entry) => {
        const value = typeof entry === 'string' ? entry : entry?.effort;
        return typeof value === 'string' ? value.trim().toLowerCase() : '';
      }).filter(Boolean))];
      if (!found.has(id)) {
        found.set(id, {
          id,
          label: label || id,
          provider: provider || cfg.modelProvider || 'custom',
          source,
          reasoningEffort,
          reasoningEfforts: efforts,
          reasoningRequired: Boolean(efforts.length && !efforts.includes('none') && reasoningEffort)
        });
      }
    };
    const configuredCatalog = cfg.catalogPath ? (path.isAbsolute(cfg.catalogPath) ? cfg.catalogPath : path.join(this.codexHome, cfg.catalogPath)) : '';
    const catalogFiles = [configuredCatalog, path.join(this.codexHome, 'cc-switch-model-catalog.json'), path.join(this.codexHome, 'models_cache.json')].filter(Boolean);
    for (const file of catalogFiles) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const item of data.models || []) {
          const slug = item.slug || item.id || item.model;
          addModel(
            slug,
            item.display_name || item.name || slug,
            path.basename(file),
            '',
            item.default_reasoning_level || item.default_reasoning_effort || '',
            item.supported_reasoning_levels || []
          );
        }
      } catch {}
    }
    for (const row of await this.queryThreadRows()) {
      if (row.model) addModel(row.model, row.model, 'threads', row.model_provider || '');
    }
    if (cfg.model) addModel(cfg.model, cfg.model, 'config');
    const models = [...found.values()].sort((a, b) => Number(a.id.startsWith('ccs-opencode/deepseek') === false) - Number(b.id.startsWith('ccs-opencode/deepseek') === false));
    return { defaultModel: cfg.model, defaultProvider: cfg.modelProvider, reasoningEffort: cfg.reasoningEffort, providers: cfg.providers, models };
  }
  async resolveModel(query) {
    const catalog = await this.listModels();
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { id: catalog.defaultModel, provider: catalog.defaultProvider, label: catalog.defaultModel, default: true };
    const models = catalog.models;
    const exact = models.find((m) => m.id.toLowerCase() === q) || models.find((m) => m.label.toLowerCase() === q);
    if (exact) return { ...exact, requested: query };
    const matches = models.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q))
      .sort((a, b) => Number(b.id.toLowerCase().startsWith(q)) - Number(a.id.toLowerCase().startsWith(q)) || a.id.length - b.id.length);
    if (matches[0]) return { ...matches[0], requested: query, fuzzy: true, alternatives: matches.slice(0, 5).map((m) => m.id) };
    return { id: String(query).trim(), provider: catalog.defaultProvider, label: String(query).trim(), unresolved: true, requested: query };
  }
}
