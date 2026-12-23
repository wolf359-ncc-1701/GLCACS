import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export class CodexAppPipe {
  constructor(options = {}) {
    this.explicitPipePath = options.pipePath || process.env.CODEX_APP_TOOLS_PIPE_PATH || '';
    this.pipePath = this.explicitPipePath;
    this.token = options.token || process.env.CODEX_APP_TOOLS_TOKEN || '';
    this.getFallbackThreadId = options.getFallbackThreadId || (async () => '');
    this.socket = null;
    this.connecting = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.toolsCache = null;
  }
  discoverPipePath(force = false) {
    if (this.explicitPipePath) return this.explicitPipePath;
    if (!force && this.pipePath) {
      if (process.platform === 'win32') {
        try {
          const base = this.pipePath.split('\\').pop();
          const names = fs.readdirSync('//./pipe/');
          if (names.includes(base)) return this.pipePath;
        } catch {}
        this.pipePath = '';
        this.toolsCache = null;
      } else if (fs.existsSync(this.pipePath)) {
        return this.pipePath;
      } else {
        this.pipePath = '';
        this.toolsCache = null;
      }
    }
    if (force) {
      this.pipePath = '';
      this.toolsCache = null;
    }
    if (process.platform === 'win32') {
      try {
        const names = fs.readdirSync('//./pipe/').filter((n) => n.startsWith('codex-app-tools-'));
        if (names.length) {
          this.pipePath = '\\\\.\\pipe\\' + names[0];
          return this.pipePath;
        }
      } catch {}
    } else {
      for (const dir of [...new Set([process.env.TMPDIR, os.tmpdir(), '/tmp'].filter(Boolean))]) {
        try {
          const names = fs.readdirSync(dir).filter((n) => n.startsWith('codex-app-tools') && n.endsWith('.sock'));
          if (names.length) {
            this.pipePath = dir.replace(/\/$/, '') + '/' + names[0];
            return this.pipePath;
          }
        } catch {}
      }
    }
    return '';
  }
  connect(timeoutMs = 5000, retried = false) {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    const pipePath = this.discoverPipePath(retried);
    if (!pipePath) return Promise.reject(new Error('Codex app tools pipe not found (is Codex App running?)'));
    this.connecting = new Promise((resolve, reject) => {
      const socket = net.createConnection(pipePath);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Timed out connecting to Codex app tools pipe')); }, timeoutMs);
      socket.on('connect', () => {
        clearTimeout(timer);
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.connecting = null;
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('close', () => {
          if (this.socket !== socket) return;
          this.socket = null;
          for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Codex app tools pipe closed')); }
          this.pending.clear();
        });
        socket.on('error', () => {});
        resolve(socket);
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        this.connecting = null;
        try { socket.destroy(); } catch {}
        if (!retried && !this.explicitPipePath && (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED')) {
          this.pipePath = '';
          this.toolsCache = null;
          this.connect(timeoutMs, true).then(resolve, reject);
          return;
        }
        reject(err);
      });
    });
    return this.connecting;
  }
  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32LE(0);
      if (len > MAX_FRAME_BYTES) { this.socket?.destroy(); return; }
      if (this.buffer.length < 4 + len) break;
      const raw = this.buffer.subarray(4, 4 + len).toString('utf8');
      this.buffer = this.buffer.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      const item = this.pending.get(msg.id);
      if (!item) continue;
      clearTimeout(item.timer);
      this.pending.delete(msg.id);
      if (msg.error) item.reject(Object.assign(new Error(msg.error.message || 'App pipe error'), { code: msg.error.code }));
      else item.resolve(msg.result);
    }
  }
  async call(method, params, timeoutMs = 30_000) {
    const socket = await this.connect();
    const id = this.nextId++;
    const payload = { id, jsonrpc: '2.0', ...(this.token ? { token: this.token } : {}), method, params };
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const frame = Buffer.alloc(4 + body.length);
    frame.writeUInt32LE(body.length, 0);
    body.copy(frame, 4);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex App pipe call timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(frame, (err) => { if (err) { clearTimeout(timer); this.pending.delete(id); reject(err); } });
    });
  }
  async listTools() {
    if (this.toolsCache) return this.toolsCache;
    const res = await this.call('tools/list', { threadStartKind: 'all' });
    this.toolsCache = res?.tools || [];
    return this.toolsCache;
  }
  async callTool(name, args = {}, timeoutMs = 60_000) {
    const tools = await this.listTools();
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Codex App tool is not available: ${name}`);
    const callerThreadId = this.callerThreadId || await this.getFallbackThreadId();
    const params = {
      arguments: args,
      callerSource: 'codex',
      callId: crypto.randomUUID(),
      ...(tool.namespace ? { namespace: tool.namespace } : {}),
      threadId: callerThreadId,
      tool: name,
      turnId: crypto.randomUUID()
    };
    const result = await this.call('tools/call', params, timeoutMs);
    const items = result?.contentItems || result?.content || [];
    const texts = items.map((i) => i.text || '').filter(Boolean);
    const text = texts.join('\n');
    let payload = null;
    try { payload = text ? JSON.parse(text) : (result?.structuredContent ?? result); } catch { payload = result?.structuredContent ?? result; }
    if (result?.success === false || result?.isError) {
      throw new Error(payload?.error || payload?.message || text || `Codex App tool failed: ${name}`);
    }
    return payload ?? result;
  }
  close() {
    if (this.socket) try { this.socket.destroy(); } catch {}
    this.socket = null;
  }
}
export function formatAppTurn(turn) {
  const events = [];
  const lines = [];
  for (const item of turn?.items || []) {
    const type = item.type || '';
    if (type === 'functionCallOutput' || type === 'functionCall') {
      const raw = String(item.output?.text ?? item.output ?? item.arguments ?? '');
      if (raw.includes('<codex_delegation>')) continue;
    }
    if (type === 'userMessage') {
      const text = (item.content || []).map((c) => c.text || '').filter(Boolean).join('\n');
      if (text.trim()) { events.push({ kind: 'user', text }); lines.push(`[用户]\n${text}`); }
    } else if (type === 'agentMessage') {
      if (item.text?.trim()) { events.push({ kind: 'assistant', text: item.text }); lines.push(`[助手回复${item.phase ? ':' + item.phase : ''}]\n${item.text}`); }
    } else if (type === 'commandExecution') {
      const out = typeof item.output === 'string' ? item.output : (item.output?.text || '');
      const text = `[工具 shell] ${item.command || ''}\n${out}`.trim() + (item.exitCode !== undefined ? `\n(exit ${item.exitCode}, status ${item.status})` : '');
      events.push({ kind: 'tool', name: 'shell', command: item.command, exitCode: item.exitCode });
      lines.push(text);
    } else if (type === 'reasoning') {
      const summary = (item.summary || []).filter(Boolean).join('\n');
      if (summary) { events.push({ kind: 'reasoning', text: summary }); }
    } else {
      events.push({ kind: 'tool_or_item', type });
      lines.push(`[${type}] ${JSON.stringify(item).slice(0, 4000)}`);
    }
  }
  return { events, text: lines.join('\n\n') };
}
