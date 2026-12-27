import crypto from 'node:crypto';
import { extractAssistantText } from './dsh-client.mjs';
const SAFE_RPC_METHODS = new Set([
  'session/list', 'session/search', 'session/create', 'session/rename', 'session/fork',
  'session/selectModel', 'session/prompt', 'session/updateQueue', 'session/cancel',
  'session/events', 'session/page', 'session/state', 'session/projections', 'session/wait',
  'session/attachment', 'skills/list', 'models/catalog', 'userQuestions/answer',
  'permissionPresets/catalog', 'permissionPresets/set', 'fileUploads/upload'
]);
function truncate(value, max = 12_000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > max ? `${text.slice(0, max)}\n...[truncated]` : text;
}
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => typeof p === 'string' ? p : (p?.text || (p?.type === 'image' ? '[图片]' : ''))).filter(Boolean).join('\n');
}
function assistantContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((p) => typeof p === 'string' || !p?.type || p.type === 'text').map((p) => typeof p === 'string' ? p : (p?.text || '')).filter(Boolean).join('\n');
}
function findPendingQuestions(projections) {
  const stack = [{ node: projections, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== 'object' || depth > 8) continue;
    if (Array.isArray(node.active) && node.active.some((q) => Array.isArray(q?.questions) && q?.callId)) return node.active;
    for (const value of Object.values(node)) if (value && typeof value === 'object') stack.push({ node: value, depth: depth + 1 });
  }
  return [];
}
export class DshHarness {
  constructor({ client, readFile, ensureAuth }) {
    this.client = client;
    this.readFile = readFile;
    this.ensureAuth = ensureAuth || (() => client.ensureAuth());
    this.catalogCache = null;
    this.catalogAt = 0;
  }
  async catalog() {
    if (this.catalogCache && Date.now() - this.catalogAt < 30_000) return this.catalogCache;
    this.catalogCache = await this.client.rpc('models/catalog', {});
    this.catalogAt = Date.now();
    return this.catalogCache;
  }
  async listModels() {
    const catalog = await this.catalog();
    const models = [];
    for (const group of catalog.groups || []) {
      for (const m of group.models || []) {
        models.push({
          id: m.id,
          label: m.name || m.id,
          provider: group.id,
          providerLabel: group.name || group.id,
          reasoningEfforts: (m.reasoning?.efforts || []).map((e) => e.id),
          defaultEffort: m.reasoning?.defaultEffort || ''
        });
      }
    }
    return { defaultModel: catalog.default?.model || '', defaultProvider: catalog.default?.provider || '', defaultReasoningEffort: catalog.default?.reasoningEffort || '', models, routableProviders: catalog.routableProviders || [], failures: catalog.failures || [] };
  }
  async resolveModel(query, providerHint = '') {
    const catalog = await this.listModels();
    if (!query && !providerHint) return { provider: catalog.defaultProvider, model: catalog.defaultModel, reasoningEffort: catalog.defaultReasoningEffort || undefined };
    const q = String(query || '').toLowerCase();
    let candidates = catalog.models;
    if (providerHint) candidates = candidates.filter((m) => m.provider === providerHint);
    const found = candidates.find((m) => m.id.toLowerCase() === q && (!providerHint || m.provider === providerHint))
      || candidates.find((m) => m.id.toLowerCase().endsWith('/' + q))
      || candidates.find((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
    if (found) return { provider: found.provider, model: found.id, reasoningEffort: found.defaultEffort || undefined, label: found.label };
    return { provider: providerHint || catalog.defaultProvider, model: String(query), reasoningEffort: undefined, unresolved: true };
  }
  async applyModel(sessionId, payload) {
    if (!payload.model && !payload.modelProvider && !payload.reasoningEffort) return null;
    let provider = payload.modelProvider || '';
    let model = payload.model || '';
    let reasoningEffort = payload.reasoningEffort || '';
    if (model) {
      const resolved = await this.resolveModel(model, provider);
      provider = resolved.provider;
      model = resolved.model;
      if (!reasoningEffort) reasoningEffort = resolved.reasoningEffort || '';
    }
    if (!provider || !model) throw new Error('Model selection requires model (and resolvable provider)');
    const request = { sessionId, provider, model };
    if (reasoningEffort) request.reasoningEffort = reasoningEffort;
    const result = await this.client.rpc('session/selectModel', { request });
    return result.selected || request;
  }
  async buildContent(sessionId, text, files = []) {
    const content = [];
    if (String(text || '').trim()) content.push({ type: 'text', text: String(text) });
    for (const file of files || []) {
      if (!this.readFile) throw new Error('File transfer is not available on this bridge');
      const buf = await this.readFile(file);
      const mime = file.mimeType || 'application/octet-stream';
      if (mime.startsWith('image/')) {
        if (buf.length > 15 * 1024 * 1024) throw new Error(`Image too large for inline DSH prompt: ${file.name}`);
        content.push({ type: 'image', mediaType: mime, data: buf.toString('base64'), ...(file.name ? { name: file.name } : {}) });
      } else {
        if (buf.length > 30 * 1024 * 1024) throw new Error(`File too large for DSH upload: ${file.name}`);
        const uploaded = await this.client.rpc('fileUploads/upload', {
          agentId: sessionId,
          request: { data: buf.toString('base64'), name: file.name }
        });
        content.push({ type: 'file', receiptId: uploaded.receiptId });
      }
    }
    return content;
  }
  normalizeSummary(s) {
    const proj = s.projections?.values || {};
    const title = s.title || s.name || proj.title || proj.sessionTitle || s.firstUserMessage || s.preview || `Session ${String(s.sessionId || '').slice(0, 8)}`;
    return {
      sessionId: s.sessionId,
      title: String(title).slice(0, 160),
      cwd: s.cwd || '',
      model: proj.model?.model || s.model || '',
      modelProvider: proj.model?.provider || s.modelProvider || '',
      updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : '',
      running: Boolean(s.running),
      blank: Boolean(s.blank),
      agentAvailable: s.agentAvailable !== false
    };
  }
  normalizeEvents(records) {
    const items = [];
    const sorted = [...(records || [])].sort((a, b) => Number(a?.event?.seq ?? 0) - Number(b?.event?.seq ?? 0));
    for (const entry of sorted) {
      const ev = entry.event || entry;
      const data = ev.data || {};
      const seq = Number(ev.seq || 0);
      const timestamp = ev.time ? new Date(ev.time).toISOString() : (ev.timestamp || '');
      const base = { seq, timestamp };
      if (ev.type === 'user/message') {
        const msg = data.message || data;
        const text = contentText(msg.content);
        if (text.trimStart().startsWith('<system-reminder>')) continue;
        if (msg.source?.kind && !['user', 'user-rpc'].includes(msg.source.kind)) continue;
        if (text.trim()) items.push({ ...base, kind: 'user', role: 'user', text, source: msg.source?.kind || '' });
      } else if (ev.type === 'assistant/message') {
        const msg = data.message || data;
        const text = assistantContentText(msg.content);
        if (text.trim()) items.push({ ...base, kind: 'assistant', role: 'assistant', text, interrupted: Boolean(data.interrupted) });
      } else if (ev.type === 'tool/call') {
        items.push({ ...base, kind: 'tool_call', name: data.name || 'tool', callId: data.callId || '', text: truncate(data.arguments || '{}') });
      } else if (ev.type === 'tool/result') {
        const out = data.message || data.result || data.output || data;
        items.push({ ...base, kind: 'tool_result', callId: data.callId || '', text: contentText(out.content) || truncate(out) });
      } else if (ev.type === 'approval/asked' || ev.type === 'approval/decided' || ev.type === 'turn/end' || ev.type === 'turn/error') {
        items.push({ ...base, kind: 'event', name: ev.type, text: truncate(data, 4000) });
      }
    }
    return items;
  }
  formatTranscript(items) {
    return items.map((it) => `[#${it.seq} ${it.kind}${it.name ? ':' + it.name : ''}]\n${it.text || ''}`).join('\n\n');
  }
  async handle(action, payload = {}) {
    await this.ensureAuth();
    switch (action) {
      case 'sessions.list': {
        const rawMap = new Map();
        let cursor = payload.cursor || '';
        let pagesFetched = 0;
        while (pagesFetched < 50 && rawMap.size < 10_000) {
          const listValue = await this.client.rpc('session/list', { _request: cursor ? { cursor } : {} });
          const batch = Array.isArray(listValue) ? listValue : (listValue?.items || []);
          for (const s of batch) if (s?.sessionId) rawMap.set(s.sessionId, s);
          pagesFetched += 1;
          const next = !Array.isArray(listValue) && listValue ? (listValue.nextCursor || listValue.cursor || '') : '';
          if (!next || next === cursor || batch.length === 0) break;
          cursor = next;
        }
        const rawItems = [...rawMap.values()];
        let items = rawItems.map((s) => this.normalizeSummary(s));
        const q = String(payload.query || '').trim().toLowerCase();
        if (q) {
          let searchHits = new Map();
          try {
            const searchValue = await this.client.rpc('session/search', { request: { query: String(payload.query) } });
            for (const hit of searchValue?.items || []) searchHits.set(hit.sessionId, hit.snippet || '');
          } catch {}
          const known = new Set(items.map((i) => i.sessionId));
          for (const s of rawItems) {
            if (!known.has(s.sessionId) && searchHits.has(s.sessionId)) items.push(this.normalizeSummary(s));
          }
          items = items.filter((i) => i.title.toLowerCase().includes(q) || searchHits.has(i.sessionId));
          for (const item of items) if (searchHits.has(item.sessionId)) item.snippet = searchHits.get(item.sessionId);
        }
        const limit = Math.min(200, Math.max(1, Number(payload.limit) || 60));
        const offset = Math.max(0, Number(payload.offset) || 0);
        const page = items.slice(offset, offset + limit);
        return { items: page, total: items.length, limit, offset, hasMore: offset + page.length < items.length, pagesFetched };
      }
      case 'sessions.history': {
        const sessionId = payload.sessionId;
        if (!sessionId) throw new Error('sessionId is required');
        const limit = Math.min(200, Math.max(1, Number(payload.limit) || 80));
        const request = { address: { kind: 'session', sessionId }, maxMessages: limit };
        if (payload.beforeSeq !== undefined && payload.beforeSeq !== '') request.beforeSeq = Number(payload.beforeSeq);
        const page = await this.client.rpc('session/events', { request });
        let state = null;
        try { state = await this.client.rpc('session/state', { request: { sessionId } }); } catch {}
        const items = this.normalizeEvents(page?.records || []);
        return { sessionId, items, transcript: this.formatTranscript(items), cursor: page?.cursor, hasMore: Boolean(page?.hasMore), state };
      }
      case 'sessions.create': {
        const request = {};
        if (payload.cwd) request.cwd = payload.cwd;
        if (payload.agentPreset) request.agentPreset = payload.agentPreset;
        const created = await this.client.rpc('session/create', { request });
        let selected = null;
        if (payload.model || payload.modelProvider) selected = await this.applyModel(created.sessionId, payload);
        return { sessionId: created.sessionId, agentPreset: created.agentPreset || null, selectedModel: selected };
      }
      case 'messages.send': {
        let sessionId = payload.sessionId || '';
        let created = null;
        if (!sessionId) {
          const request = {};
          if (payload.cwd) request.cwd = payload.cwd;
          if (payload.agentPreset) request.agentPreset = payload.agentPreset;
          created = await this.client.rpc('session/create', { request });
          sessionId = created.sessionId;
        }
        let selected = null;
        if (payload.model || payload.modelProvider || payload.reasoningEffort) {
          try { selected = await this.applyModel(sessionId, payload); } catch (error) {
            if (!payload.ignoreModelError) throw error;
          }
        }
        const content = await this.buildContent(sessionId, payload.text || payload.prompt || '', payload.files || []);
        if (!content.length) throw new Error('Message requires text/prompt or files');
        let mode = payload.mode === 'steer' ? 'steer' : 'queue';
        if (mode === 'steer') {
          try {
            const beforeState = await this.client.rpc('session/state', { request: { sessionId } });
            if ((beforeState?.pendingInput || []).length) {
              await this.client.rpc('session/cancel', { request: { sessionId } });
              for (let i = 0; i < 10; i++) {
                await new Promise((r) => setTimeout(r, 250));
                const nextState = await this.client.rpc('session/state', { request: { sessionId } });
                if (!nextState?.running) break;
              }
              mode = 'queue';
            }
          } catch {}
        }
        let cursor=0, otherTurn=false;
        if (payload.onAccepted) {
          try {
            const state=await this.client.rpc('session/state',{request:{sessionId}});
            cursor=Number(state.cursor)||0;
            otherTurn=Boolean(state.running || state.queue?.length);
          } catch { otherTurn=true; }
        }
        const requestId=crypto.randomUUID();
        const receipt = await this.client.rpc('session/prompt', {
          request: {
            requestId,
            sessionId,
            mode,
            content
          }
        });
        const result = { accepted: Boolean(receipt?.accepted !== false), sessionId, mode, requestedMode: payload.mode || mode, selectedModel: selected, created: Boolean(created) };
        if (!result.accepted) throw new Error('DSH rejected session prompt');
        payload.onAccepted?.({ ...result,requestId });
        let lastAssistantText = '';
        const waitSec = Number(payload.waitSec || 0);
        if (waitSec > 0) {
          const idleTimeoutMs = Math.min(7200, waitSec) * 1000;
          let lastActivityAt = Date.now();
          let state = null;
          let pieces = [];
          let events = [];
          const seenEventKeys = new Set();
          let paused=false, failures=0, correlated=false;
          while (Date.now() - lastActivityAt < idleTimeoutMs) {
            if (payload.signal?.aborted) {
              await this.client.cancelSession(sessionId);
              result.cancelled = true;
              break;
            }
            const remain = Math.max(500, Math.min(15_000, lastActivityAt + idleTimeoutMs - Date.now()));
            try {
              const w = await this.client.rpc('session/wait', { request: { sessionId, timeoutMs: remain } });
              state = w.state;
              failures=0;
              const records = [...(w.output?.records || [])].sort((a,b)=>Number(a.event?.seq||0)-Number(b.event?.seq||0))
                .filter(record=>{
                  const e=record.event || record;
                  const tag=e.requestId || e.data?.requestId;
                  if(tag && tag!==requestId) return false;
                  if(e.seq && Number(e.seq)<=cursor)return false;
                  if(tag===requestId && e.type==='assistant/message')correlated=true;
                  if(!tag && (correlated || otherTurn || payload.ambiguous?.()))return false;
                  return true;
                });
              const ex = extractAssistantText(records);
              if(records.length)cursor=Math.max(cursor,...records.map(r=>Number(r.event?.seq || r.seq || 0)));
              if (ex.text) pieces.push(ex.text);
              for (const event of ex.events) {
                const key = event.kind + ':' + (event.text || JSON.stringify(event.data || ''));
                if (seenEventKeys.has(key)) continue;
                seenEventKeys.add(key);
                if(events.length<1000)events.push(event);
                lastActivityAt=Date.now();
                if(!paused)payload.onActivity?.('dsh-wait');
              }
              if (ex.lastText) lastAssistantText = ex.lastText;
              if(w.reason==='input-required' && payload.onState){
                if(!paused)payload.onState('waiting_human','input-required');
                paused=true;
                await new Promise(r=>setTimeout(r,750));
                lastActivityAt=Date.now();
                continue;
              }
              if(paused){paused=false;payload.onState('running');payload.onActivity?.('dsh-resumed');}
              if (w.reason === 'idle' || w.reason === 'input-required') {
                result.stopReason=w.reason;
                if(payload.onAccepted && !correlated && (otherTurn || payload.ambiguous?.()))result.ambiguous=true;
                break;
              }
            } catch(error) {
              if (error.code==='session/wait-timeout')continue;
              if (++failures>=3){result.ambiguous=true;break;}
              await new Promise(r=>setTimeout(r,300*failures));
            }
          }
          result.state = state;
          result.text = pieces.join('\n\n');
          result.events = events.slice(0, 1000);
          result.timedOut = !result.cancelled && !result.stopReason;
        }
        const answer = !result.cancelled && result.stopReason === 'idle' ? lastAssistantText.trim() : '';
        const partial = result.timedOut ? (lastAssistantText || result.text || '').trim() : '';
        result.finalAnswer = answer || partial;
        result.finalAnswerSource = answer
          ? 'dsh.assistant_message'
          : partial ? 'dsh.assistant_message.partial_timeout' : 'none';
        result.finalAnswerMeta = answer
          ? { adapter: 'dsh', sessionId, stopReason: 'idle', sourceEvent: 'assistant/message' }
          : partial
            ? { adapter: 'dsh', sessionId, partial: true, reason: 'task_timeout', stopReason: 'timeout' }
            : { reason: result.cancelled ? 'cancelled' : result.stopReason === 'input-required' ? 'input_required' : result.stopReason ? 'incomplete' : 'not_waited' };
        return result;
      }
      case 'sessions.cancel':
        return this.client.rpc('session/cancel', { request: { sessionId: payload.sessionId } });
      case 'sessions.model':
        return this.applyModel(payload.sessionId, payload);
      case 'sessions.rename':
        return this.client.rpc('session/rename', { request: { sessionId: payload.sessionId, title: String(payload.title || '') } });
      case 'sessions.fork':
        return this.client.rpc('session/fork', { request: { sessionId: payload.sessionId, ...(payload.atSeq !== undefined ? { atSeq: Number(payload.atSeq) } : {}) } });
      case 'sessions.state': {
        const state = await this.client.rpc('session/state', { request: { sessionId: payload.sessionId } });
        let projections = null;
        try { projections = await this.client.rpc('session/projections', { request: { sessionId: payload.sessionId } }); } catch {}
        return { sessionId: payload.sessionId, running: Boolean(state?.running), state, projections, pendingQuestions: findPendingQuestions(projections) };
      }
      case 'queue.update': {
        const action = typeof payload.action === 'string' ? { kind: payload.action, text: payload.text || '' } : { ...payload.action };
        if (action.text && !action.content) { action.content = [{ type: 'text', text: action.text }]; delete action.text; }
        if (typeof action.content === 'string') action.content = [{ type: 'text', text: action.content }];
        const request = { sessionId: payload.sessionId, itemId: payload.itemId, action };
        return this.client.rpc('session/updateQueue', { request });
      }
      case 'models.list':
        return this.listModels();
      case 'models.select':
        return this.applyModel(payload.sessionId, payload);
      case 'skills.list':
        return this.client.rpc('skills/list', { request: { sessionId: payload.sessionId } });
      case 'questions.pending': {
        const stateResult = await this.handle('sessions.state', payload);
        return { sessionId: payload.sessionId, pendingInput: stateResult.state?.pendingInput || [], questions: stateResult.pendingQuestions || [], state: stateResult.state };
      }
      case 'questions.answer': {
        let answers = payload.answers;
        if (Array.isArray(answers)) answers = { answers };
        else if (answers && Array.isArray(answers.answers)) answers = answers;
        else if (answers && Array.isArray(answers.selected)) answers = { answers: [answers] };
        return this.client.rpc('userQuestions/answer', { agentId: payload.sessionId, callId: payload.callId, answer: answers });
      }
      case 'permissions.catalog':
        return this.client.rpc('permissionPresets/catalog', {});
      case 'permissions.set':
        return this.client.rpc('permissionPresets/set', { request: { sessionId: payload.sessionId, preset: payload.preset } });
      case 'dsh.rpc':
        if (!SAFE_RPC_METHODS.has(payload.method)) throw new Error(`DSH RPC method is not in the allowed list: ${payload.method}`);
        return this.client.rpc(payload.method, payload.args || {});
      default:
        throw new Error(`Unsupported DSH harness action: ${action}`);
    }
  }
}
