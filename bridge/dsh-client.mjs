import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class DshError extends Error {
  constructor(message, code = 'dsh_error') {
    super(message);
    this.code = code;
  }
}

function collectCookies(headers, jar) {
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
  for (const line of values) {
    const pair = String(line).split(';', 1)[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
}

function jarHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function extractAssistantText(value) {
  const pieces = [];
  const reasoningPieces = [];
  const toolPieces = [];
  const otherPieces = [];
  const events = [];
  let maxSeq = 0;

  function classifyContent(message) {
    const content = message?.content;
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (!Array.isArray(content)) return [];
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return { type: 'other', data: part };
      return part;
    }).filter(Boolean);
  }

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    const eventType = node.type === 'event' ? node.event?.type : (node.type || node.event?.type);
    const seq = Number(node.seq ?? node.event?.seq ?? 0);
    if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
    if (eventType === 'assistant/message') {
      const data = node.data || node.event?.data || node.payload || node;
      for (const part of classifyContent(data.message || data)) {
        if (typeof part === 'string') {
          pieces.push(part);
          continue;
        }
        const type = String(part?.type || '').toLowerCase();
        if (type === 'text' && typeof part.text === 'string' && part.text) {
          pieces.push(part.text);
          events.push({ kind: 'assistant', text: part.text });
        } else if (type === 'reasoning' || type === 'thinking') {
          if (typeof part.text === 'string' && part.text) {
            reasoningPieces.push(part.text);
            events.push({ kind: 'reasoning', text: part.text });
          }
        } else if (type.includes('tool') || type === 'function' || type === 'function_call' || type === 'functionCall') {
          toolPieces.push(part);
          events.push({ kind: 'tool', name: type, data: { ...part } });
        } else {
          otherPieces.push(part);
          events.push({ kind: 'other', type, data: { ...part } });
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'stream' || key === 'usage' || key === 'projections') continue;
      visit(child);
    }
  }

  visit(value);
  return {
    text: pieces.join('\n\n'),
    pieces: [...pieces],
    lastText: pieces.at(-1) || '',
    maxSeq,
    reasoningPieces: [...reasoningPieces],
    toolPieces: [...toolPieces],
    otherPieces: [...otherPieces],
    events
  };
}

export class DshClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || 'http://127.0.0.1:3080').replace(/\/+$/, '');
    this.token = options.token || '';
    this.sessionFile = options.sessionFile ? path.resolve(options.sessionFile) : '';
    this.cwd = options.cwd || '';
    this.cookie = options.cookie || '';
    this.jar = new Map();
    if (this.cookie) {
      for (const part of this.cookie.split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0) this.jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
      }
    }
    if (this.sessionFile) this.loadSessionFile();
  }

  loadSessionFile() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
      if (typeof saved.cookie === 'string') this.setCookieHeader(saved.cookie);
    } catch {}
  }

  setCookieHeader(header) {
    this.cookie = header;
    this.jar.clear();
    for (const part of header.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) this.jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  }

  persistSession() {
    this.cookie = jarHeader(this.jar);
    if (!this.sessionFile) return;
    fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
    fs.writeFileSync(this.sessionFile, JSON.stringify({ cookie: this.cookie, savedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(this.sessionFile, 0o600); } catch {}
  }

  hasCredentials() {
    return Boolean(this.cookie || this.token || this.sessionFile);
  }

  async ensureAuth(signal) {
    if (this.cookie || this.jar.size > 0) {
      const check = await fetch(`${this.baseUrl}/`, {
        method: 'HEAD',
        headers: { cookie: jarHeader(this.jar) },
        redirect: 'manual',
        signal
      });
      if (check.status !== 401 && check.status !== 403) {
        collectCookies(check.headers, this.jar);
        return true;
      }
      this.jar.clear();
    }
    if (this.token) return this.exchangeToken(signal);
    return false;
  }

  async exchangeToken(signal) {
    let rawToken = String(this.token || '').trim();
    try {
      const parsed = new URL(rawToken);
      const fromUrl = parsed.searchParams.get('token');
      if (fromUrl) rawToken = fromUrl;
    } catch {}
    let url = `${this.baseUrl}/?token=${encodeURIComponent(rawToken)}`;
    for (let i = 0; i < 5; i++) {
      const response = await fetch(url, {
        headers: { ...(this.jar.size ? { cookie: jarHeader(this.jar) } : {}) },
        redirect: 'manual',
        signal
      });
      collectCookies(response.headers, this.jar);
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        url = new URL(response.headers.get('location'), url).href;
        continue;
      }
      if (response.status === 401 || response.status === 403) throw new DshError('DSH login token was rejected', 'DSH_AUTH_REQUIRED');
      const cookie = jarHeader(this.jar);
      if (!cookie) throw new DshError('DSH token exchange returned no session cookie', 'DSH_AUTH_REQUIRED');
      this.cookie = cookie;
      this.persistSession();
      return true;
    }
    throw new DshError('Too many redirects exchanging DSH token', 'DSH_AUTH_REQUIRED');
  }

  async rpc(method, args, signal) {
    const rpcId = crypto.randomUUID();
    const response = await fetch(`${this.baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: new URL(this.baseUrl).origin,
        ...(this.jar.size ? { cookie: jarHeader(this.jar) } : {})
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method,
        payload: { args }
      }),
      signal
    });
    if (response.status === 401 || response.status === 403) {
      throw new DshError('DSH Web session is not authorized; run dsh-pair again or configure a fresh token', 'DSH_AUTH_REQUIRED');
    }
    if (!response.ok) throw new DshError(`DSH transport error HTTP ${response.status}`, 'DSH_TRANSPORT');
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    let envelope;
    if (contentType.startsWith('multipart/form-data')) {
      const form = await response.formData();
      envelope = JSON.parse(String(form.get('metadata') || '{}'));
    } else {
      envelope = await response.json();
    }
    if (envelope.rpcId !== rpcId) throw new DshError('DSH RPC response id mismatch', 'DSH_PROTOCOL');
    if (!envelope.result?.ok) {
      const err = envelope.result?.error || {};
      throw new DshError(err.message || 'DSH RPC call failed', err.code || 'DSH_RPC');
    }
    return envelope.result.value;
  }

  async cancelSession(sessionId) {
    if (!sessionId) return;
    try { await this.rpc('session/cancel', { request: { sessionId } }); } catch {}
  }

  async runPrompt({ prompt, sessionId = '', cwd = '', timeoutSec = 900, onOutput = () => {}, onActivity = () => {}, signal }) {
    if (this.sessionFile) this.loadSessionFile();
    if (!(await this.ensureAuth(signal))) {
      throw new DshError('DSH is not paired yet. Run bridge/dsh-pair.mjs and approve the code in DSH Settings -> Remote connection.', 'DSH_AUTH_REQUIRED');
    }
    let activeSession = sessionId;
    if (!activeSession) {
      const request = {};
      const sessionCwd = cwd || this.cwd;
      if (sessionCwd) request.cwd = sessionCwd;
      const created = await this.rpc('session/create', { request }, signal);
      activeSession = created.sessionId;
    }
    const meta = { externalSessionId: activeSession };
    if (signal?.aborted) {
      await this.cancelSession(activeSession);
      return { status: 'cancelled', sessionId: activeSession, meta, error: 'Cancelled before prompt admission', finalAnswer: '', finalAnswerSource: 'none', finalAnswerMeta: { reason: 'cancelled', stopReason: 'cancelled' } };
    }

    const initialState = await this.rpc('session/state', { request: { sessionId: activeSession } }, signal);
    let afterSeq = initialState.cursor || 0;
    await this.rpc('session/prompt', {
      request: {
        requestId: crypto.randomUUID(),
        sessionId: activeSession,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }]
      }
    }, signal);

    let lastActivityAt = Date.now();
    const seenTexts = [];
    const events = [];
    const seenEventKeys = new Set();
    let lastAssistantText = '';
    while (Date.now() - lastActivityAt < timeoutSec * 1000) {
      if (signal?.aborted) {
        await this.cancelSession(activeSession);
        return { status: 'cancelled', sessionId: activeSession, meta, error: 'Cancelled by user', finalAnswer: '', finalAnswerSource: 'none', finalAnswerMeta: { reason: 'cancelled', stopReason: 'cancelled' } };
      }
      const remaining = Math.max(500, Math.min(25_000, lastActivityAt + timeoutSec * 1000 - Date.now()));
      let waited;
      try {
        waited = await this.rpc('session/wait', {
          request: { sessionId: activeSession, timeoutMs: remaining, afterSeq, maxMessages: 50 }
        }, signal);
      } catch (error) {
        if (signal?.aborted) {
          await this.cancelSession(activeSession);
          return { status: 'cancelled', sessionId: activeSession, meta, error: 'Cancelled by user', finalAnswer: '', finalAnswerSource: 'none', finalAnswerMeta: { reason: 'cancelled', stopReason: 'cancelled' } };
        }
        if (error.code === 'session/wait-timeout') continue;
        throw error;
      }
      const records = [...(waited?.output?.records || [])].sort((a, b) => {
        const left = Number(a?.event?.seq ?? a?.seq ?? 0);
        const right = Number(b?.event?.seq ?? b?.seq ?? 0);
        return left - right;
      });
      const extracted = extractAssistantText(records);
      if (records.length) {
        lastActivityAt = Date.now();
        onActivity('dsh-wait');
      }
      for (const event of extracted.events) {
        const key = `${event.kind}:${event.text || JSON.stringify(event.data || '')}`;
        if (seenEventKeys.has(key)) continue;
        seenEventKeys.add(key);
        events.push(event);
      }
      for (const piece of extracted.pieces) {
        if (!piece || seenTexts.includes(piece)) continue;
        seenTexts.push(piece);
        lastAssistantText = piece;
        onOutput(piece + '\n');
      }
      afterSeq = Math.max(afterSeq, Number(waited?.state?.cursor || 0), extracted.maxSeq);

      if (waited.reason === 'idle') {
        const answer = lastAssistantText.trim();
        return {
          status: 'succeeded',
          exitCode: 0,
          sessionId: activeSession,
          summary: seenTexts.join('\n\n') || '(DSH turn completed without assistant text)',
          meta: { ...meta, stopReason: 'idle' },
          events: events.slice(0, 1000),
          finalAnswer: answer,
          finalAnswerSource: answer ? 'dsh.assistant_message' : 'none',
          finalAnswerMeta: answer
            ? { adapter: 'dsh', sessionId: activeSession, stopReason: 'idle', sourceEvent: 'assistant/message' }
            : { reason: 'no_assistant_message', stopReason: 'idle' }
        };
      }
      if (waited.reason === 'input-required') {
        const pending = (waited.state?.pendingInput || []).join(', ');
        const note = `[DSH paused and is waiting for input${pending ? `: ${pending}` : ''}. Reuse session ${activeSession} to continue.]`;
        onOutput(`${note}\n`);
        return {
          status: 'waiting_human',
          exitCode: null,
          sessionId: activeSession,
          summary: [...seenTexts, note].join('\n\n'),
          meta: { ...meta, stopReason: 'input-required' },
          events: events.slice(0, 1000),
          finalAnswer: '',
          finalAnswerSource: 'none',
          finalAnswerMeta: { reason: 'input_required', stopReason: 'input-required' }
        };
      }
    }
    await this.cancelSession(activeSession);
    const partial = lastAssistantText.trim();
    return {
      status: 'timeout',
      sessionId: activeSession,
      meta: { ...meta, stopReason: 'timeout' },
      events: events.slice(0, 1000),
      error: `DSH task exceeded ${timeoutSec}s idle timeout`,
      finalAnswer: partial,
      finalAnswerSource: partial ? 'dsh.assistant_message.partial_timeout' : 'none',
      finalAnswerMeta: partial
        ? { adapter: 'dsh', sessionId: activeSession, partial: true, reason: 'task_timeout', stopReason: 'timeout' }
        : { reason: 'timeout', stopReason: 'timeout' }
    };
  }
}

export async function pairDsh({ baseUrl = 'http://127.0.0.1:3080', token = '', sessionFile, onCode = () => {}, timeoutMs = 300_000 } = {}) {
  baseUrl = baseUrl.replace(/\/+$/, '');
  const client = new DshClient({ baseUrl, token, sessionFile });
  if (token) {
    await client.exchangeToken();
    return { ok: true, method: 'token' };
  }
  const credential = {
    id: crypto.randomUUID(),
    secret: crypto.randomBytes(32).toString('base64url')
  };
  const base = `${baseUrl}/`;
  const postPairing = async (operation) => {
    const response = await fetch(new URL(`pairing/${operation}`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credential),
      cache: 'no-store'
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, body, headers: response.headers };
  };

  const requestReply = await postPairing('request');
  if (requestReply.status !== 200 || !requestReply.body?.code) {
    throw new DshError(`DSH pairing request failed (HTTP ${requestReply.status})`, 'DSH_PAIR_FAILED');
  }
  const code = String(requestReply.body.code);
  onCode(code, Math.ceil((requestReply.body.expiresInMs || 300_000) / 1000));
  const deadline = Date.now() + Math.min(timeoutMs, requestReply.body.expiresInMs || timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, requestReply.body.pollIntervalMs || 2000));
    const statusReply = await postPairing('status');
    if (statusReply.status !== 200) continue;
    collectCookies(statusReply.headers, client.jar);
    if (statusReply.body?.status === 'completed') {
      client.cookie = jarHeader(client.jar);
      client.persistSession();
      const check = await fetch(base, { headers: { cookie: client.cookie } });
      if (check.status === 200) return { ok: true, method: 'pairing' };
      throw new DshError('Pairing completed but session cookie was rejected', 'DSH_AUTH_REQUIRED');
    }
    if (['denied', 'cancelled', 'expired'].includes(statusReply.body?.status)) {
      throw new DshError(`DSH pairing ended with status: ${statusReply.body.status}`, 'DSH_PAIR_ENDED');
    }
  }
  await postPairing('cancel').catch(() => {});
  throw new DshError('DSH pairing timed out before approval', 'DSH_PAIR_TIMEOUT');
}
