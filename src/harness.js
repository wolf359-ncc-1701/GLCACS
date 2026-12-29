import crypto from 'node:crypto';
import { parseUploadRequest } from './files.js';
import { buildCapabilityHint, selectCapabilityPacks } from './task-policy.js';
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
function errorInfo(err) {
  return { code: err.code || 'harness_error', message: err.message || String(err) };
}
export class HarnessService {
  constructor(options) {
    this.options = options;
    this.pending = new Map();
  }
  defaultAgent(target, bridge, explicit) {
    if (explicit) return explicit;
    const id = String(bridge?.info?.deviceId || target || '').toLowerCase();
    if (id.includes('dn2101') || id.includes('android')) return 'dsh';
    return 'codex';
  }
  callBridge(target, action, payload = {}, timeoutMs = 90_000) {
    const resolved = this.options.resolveBridge(target);
    if (!resolved || !resolved.online) return Promise.reject(Object.assign(new Error(`${target} bridge is offline`), { statusCode: 409, code: 'target_offline' }));
    const bridge = resolved.bridge;
    if (payload.agent === 'agy' || payload.agent === 'agy-app') {
      const adapter = payload.agent === 'agy' ? 'agy-cli' : 'agy-app';
      if (!bridge.info.profiles?.some(p => p.name === payload.agent && p.adapter === adapter)) {
        return Promise.reject(Object.assign(new Error('此设备未接入指定的 AGY 接口'), {
          statusCode: 409, code: 'agent_unavailable'
        }));
      }
    }
    const requestId = crypto.randomUUID();
    const timeout = Math.min(600_000, Math.max(5000, Number(timeoutMs) || 90_000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(Object.assign(new Error(`Bridge harness call timed out: ${action}`), { statusCode: 504, code: 'bridge_timeout' }));
      }, timeout);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer, deviceId: bridge.info.deviceId });
      if (!this.options.sendToBridge(bridge, { type: 'harness.request', requestId, action, payload })) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(Object.assign(new Error('Bridge socket is not open'), { statusCode: 409 }));
      }
    });
  }
  handleResponse(bridge, msg) {
    const pending = this.pending.get(String(msg.requestId || ''));
    if (!pending || pending.deviceId !== bridge.info.deviceId) return;
    clearTimeout(pending.timer);
    this.pending.delete(String(msg.requestId));
    if (msg.ok) pending.resolve(msg.data);
    else {
      const err = msg.error && typeof msg.error === 'object' ? msg.error : { message: String(msg.error || 'Harness action failed') };
      pending.reject(Object.assign(new Error(err.message), { code: err.code || 'bridge_harness_error', statusCode: 502 }));
    }
  }
  handleBridgeClosed(deviceId) {
    for (const [id, pending] of this.pending) {
      if (pending.deviceId === deviceId) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(Object.assign(new Error('Bridge disconnected during harness call'), { statusCode: 502 }));
      }
    }
  }
  async handle(req, res, url) {
    const method = req.method || 'GET';
    const pathName = url.pathname;
    if (!pathName.startsWith('/api/harness') && !pathName.startsWith('/api/files') && !pathName.startsWith('/api/bridge-files/')) return false;
    const opts = this.options;
    const requireConsole = () => opts.requireAuth(req, res);
    try {
      if (pathName.startsWith('/api/bridge-files/')) {
        const fileId = pathName.split('/').pop();
        if (!opts.requireBridgeOrConsoleAuth(req, res, fileId)) return true;
        const meta = opts.files.get(fileId);
        const filePath = opts.files.blobPath(fileId);
        if (!meta || !filePath) { sendJson(res, 404, { error: { code: 'file_not_found', message: 'File not found' } }); return true; }
        const fs = await import('node:fs');
        res.writeHead(200, {
          'Content-Type': meta.mimeType || 'application/octet-stream',
          'Content-Length': fs.statSync(filePath).size,
          'Cache-Control': 'no-store',
          'X-File-Name': encodeURIComponent(meta.name)
        });
        fs.createReadStream(filePath).pipe(res);
        return true;
      }
      if (!requireConsole()) return true;
      if (pathName === '/api/files') {
        if (method === 'GET') { sendJson(res, 200, { files: opts.files.list() }); return true; }
        if (method === 'POST') {
          const parsed = await parseUploadRequest(req);
          const saved = parsed.files.map((f) => opts.files.saveBuffer(f.name, f.mimeType, f.data));
          sendJson(res, 201, { files: saved });
          return true;
        }
      }
      if (pathName.startsWith('/api/harness')) {
        if (method === 'GET' && pathName === '/api/harness/context') {
          const target = url.searchParams.get('target') || '';
          const agent = opts.defaultAgentFor(target, url.searchParams.get('agent'));
          const [sessions, models] = await Promise.allSettled([
            this.callBridge(target, 'sessions.list', { agent, query: url.searchParams.get('query') || '', limit: Number(url.searchParams.get('limit')) || 50 }),
            this.callBridge(target, 'models.list', { agent })
          ]);
          sendJson(res, 200, {
            target, agent,
            sessions: sessions.status === 'fulfilled' ? sessions.value : { items: [], error: sessions.reason?.message },
            models: models.status === 'fulfilled' ? models.value : { models: [], error: models.reason?.message }
          });
          return true;
        }
        if (method === 'GET' && (pathName === '/api/harness/sessions' || pathName === '/api/harness/models' || pathName === '/api/harness/history' || pathName === '/api/harness/state' || pathName === '/api/harness/skills' || pathName === '/api/harness/permissions' || pathName === '/api/harness/questions/pending')) {
          const target = url.searchParams.get('target') || '';
          const agent = opts.defaultAgentFor(target, url.searchParams.get('agent'));
          const sessionId = url.searchParams.get('sessionId') || '';
          const q = (key) => url.searchParams.get(key);
          if (pathName.endsWith('/sessions')) {
            const data = await this.callBridge(target, 'sessions.list', { agent, query: q('query') || '', limit: Number(q('limit')) || 60, offset: Number(q('offset')) || 0, includeArchived: q('includeArchived') === 'true' });
            sendJson(res, 200, data);
            return true;
          }
          if (pathName.endsWith('/models')) {
            const data = await this.callBridge(target, 'models.list', { agent, sessionId });
            sendJson(res, 200, data);
            return true;
          }
          if (pathName.endsWith('/history')) {
            const data = await this.callBridge(target, 'sessions.history', { agent, sessionId, sessionTitle: q('title') || q('sessionTitle') || '', limit: Number(q('limit')) || 120, beforeSeq: q('beforeSeq') || undefined });
            sendJson(res, 200, data);
            return true;
          }
          if (pathName.endsWith('/state')) {
            const action = agent === 'dsh' ? 'sessions.state' : 'sessions.state';
            const data = await this.callBridge(target, action, { agent, sessionId });
            sendJson(res, 200, data);
            return true;
          }
          if (pathName.endsWith('/skills')) {
            const data = await this.callBridge(target, 'skills.list', { agent, sessionId });
            sendJson(res, 200, data);
            return true;
          }
          if (pathName.endsWith('/permissions')) {
            const data = await this.callBridge(target, 'permissions.catalog', { agent, sessionId });
            sendJson(res, 200, data);
            return true;
          }
          if (pathName.endsWith('/pending')) {
            const data = await this.callBridge(target, 'questions.pending', { agent, sessionId });
            sendJson(res, 200, data);
            return true;
          }
        }
        const m = pathName.match(/^\/api\/harness\/sessions\/([^/]+)(?:\/(history|messages|cancel|model|queue|rename|fork|state))?$/);
        if (m) {
          const pathSessionId = decodeURIComponent(m[1]);
          const sub = m[2] || '';
          if (!sub && method === 'GET') {
            const target = url.searchParams.get('target') || '';
            const agent = opts.defaultAgentFor(target, url.searchParams.get('agent'));
            const data = await this.callBridge(target, 'sessions.history', { agent, sessionId: pathSessionId, limit: Number(url.searchParams.get('limit')) || 120 });
            sendJson(res, 200, data);
            return true;
          }
          if (method === 'POST') {
            const body = await readJson(req);
            const target = body.target || url.searchParams.get('target') || '';
            const agent = opts.defaultAgentFor(target, body.agent);
            const sessionId = pathSessionId === '__new__' ? '' : pathSessionId;
            const result = await this.handlePostAction({ ...body, target, agent, sessionId }, sub || 'messages', url);
            sendJson(res, result.status || 200, result.body);
            return true;
          }
        }
        if (method === 'POST') {
          const body = await readJson(req);
          const routeMap = {
            '/api/harness/sessions': 'create',
            '/api/harness/messages': 'messages',
            '/api/harness/cancel': 'cancel',
            '/api/harness/model': 'model',
            '/api/harness/queue': 'queue',
            '/api/harness/rename': 'rename',
            '/api/harness/fork': 'fork',
            '/api/harness/questions/answer': 'questions/answer',
            '/api/harness/permissions': 'permissions/set',
            '/api/harness/rpc': 'dsh/rpc'
          };
          const sub = routeMap[pathName];
          if (sub) {
            const target = body.target || '';
            const agent = opts.defaultAgentFor(target, body.agent);
            const result = await this.handlePostAction({ ...body, target, agent }, sub, url);
            sendJson(res, result.status || 200, result.body);
            return true;
          }
        }
      }
    } catch (error) {
      if (!res.headersSent) sendJson(res, error.statusCode || 500, { error: errorInfo(error) });
      else res.end();
      return true;
    }
    sendJson(res, 404, { error: { code: 'not_found', message: 'Harness endpoint not found' } });
    return true;
  }
  async handlePostAction(input, sub, url) {
    const opts = this.options;
    const target = input.target;
    if (!target) return { status: 400, body: { error: { code: 'target_required', message: 'target is required' } } };
    const agent = input.agent;
    if (sub === 'create') {
      const data = await this.callBridge(target, 'sessions.create', input);
      return { status: 201, body: data };
    }
    if (sub === 'messages') {
      const files = opts.files.normalizeRefs(input.files || input.attachments || []);
      const text = String(input.text ?? input.prompt ?? '');
      const capabilityPacks = selectCapabilityPacks(text);
      const capabilityHint = buildCapabilityHint(capabilityPacks);
      const mode = (input.mode || input.deliveryMode) === 'steer' ? 'steer' : 'queue';
      const sessionId = input.sessionId === '__new__' ? '' : (input.sessionId || '');
      if (!text.trim() && !files.length) return { status: 400, body: { error: { code: 'empty_message', message: 'text/prompt or files is required' } } };
      const dsh = agent === 'dsh';
      const task = await opts.createTask({
        target,
        kind: 'agent',
        agent,
        prompt: text,
        agentPreset: dsh && typeof input.agentPreset === 'string' ? input.agentPreset : '',
        capabilityPacks,
        capabilityHint,
        sessionId: sessionId || '',
        sessionTitle: input.sessionTitle || input.title || '',
        model: input.model || '',
        modelProvider: input.modelProvider || '',
        reasoningEffort: input.reasoningEffort || '',
        mode,
        deliveryMode: mode,
        files,
        cwd: input.cwd || '',
        timeoutSec: input.timeoutSec || 900,
        webhookUrl: input.webhookUrl || '',
        idempotencyKey: input.idempotencyKey || ''
      });
      const wait = Math.min(120,Math.max(0,Number(input.waitSec) || 0));
      if (dsh) await opts.waitReceipt(task, wait);
      return { status: dsh ? 200 : 201, body: {
        ok:true, accepted: dsh ? !!task.resultMeta?.accepted : true,
        taskId:task.id, sessionId:task.sessionId || sessionId, mode:task.resultMeta?.mode || mode,
        task:opts.publicTask(task), detail:'/api/tasks/' + task.id,
        ...(dsh ? { requestedMode:mode, created:!!task.resultMeta?.created, selectedModel:task.resultMeta?.selectedModel || null } : {}),
        ...(dsh && wait ? { text:task.finalAnswer, finalAnswer:task.finalAnswer, finalAnswerSource:task.finalAnswerSource,
          events:task.events, status:task.status, stopReason:task.finalAnswerMeta?.stopReason || task.waitingReason } : {})
      } };
    }
    if (agent === 'codex'||agent==='agy'||agent==='agy-app') {
      const actionMap = {
        cancel: 'sessions.cancel',
        model: 'sessions.model',
        queue: 'queue.update',
        state: 'sessions.state',
        rename: 'sessions.rename',
        fork: 'sessions.fork'
      };
      if (sub === 'state') return { body: await this.callBridge(target, 'sessions.state', { ...input, agent }) };
      if (actionMap[sub]) return { body: await this.callBridge(target, actionMap[sub], { ...input, agent }) };
      return { status: 400, body: { error: { code: 'unsupported_for_'+agent, message: `${sub} is not supported by ${agent}` } } };
    }
    if (sub === 'questions/answer') return { body: await this.callBridge(target, 'questions.answer', input) };
    if (sub === 'permissions/set') return { body: await this.callBridge(target, 'permissions.set', input) };
    if (sub === 'dsh/rpc') return { body: await this.callBridge(target, 'dsh.rpc', input) };
    const actionMap = {
      cancel: 'sessions.cancel', model: 'sessions.model', queue: 'queue.update',
      rename: 'sessions.rename', fork: 'sessions.fork', history: 'sessions.history', state: 'sessions.state'
    };
    if (actionMap[sub]) return { body: await this.callBridge(target, actionMap[sub], input) };
    return { status: 404, body: { error: { code: 'not_found', message: 'Unknown harness action' } } };
  }
}
