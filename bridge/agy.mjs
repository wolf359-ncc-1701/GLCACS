import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgyStore, validId } from './agy-store.mjs';

const validModel = /^[a-z0-9][a-z0-9._:-]{0,119}$/i;
const efforts = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const binOptions = { windowsHide: true, shell: false };
const argsFor = (profile) => (Array.isArray(profile.args) ? profile.args : []);
const abortStatus = (record) => (record.termination === 'timeout' ? 'timeout' : 'cancelled');
const appModels = ['flash_lite', 'flash', 'pro'].map((id, i) => ({
  id,
  label: ['Flash Lite', 'Flash', 'Pro'][i],
}));

// Only consult the signed-in user's local App discovery directory. Never return or log
// a daemon record, environment, raw stdout, or an execFile Error (contains argv).
function desktopEnv(home) {
  const dir = path.join(home, 'daemon');
  let files;
  try {
    files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith('.json'))
      .map((f) => path.join(dir, f.name))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  } catch {
    return null;
  }
  for (const file of files) {
    try {
      if (fs.statSync(file).size > 8192) continue;
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (
        entry.subclientType !== 'hub' ||
        !Number.isInteger(entry.pid) ||
        entry.pid < 1 ||
        !Number.isInteger(entry.httpPort) ||
        entry.httpPort < 1 ||
        entry.httpPort > 65535 ||
        typeof entry.csrfToken !== 'string' ||
        !entry.csrfToken
      )
        continue;
      process.kill(entry.pid, 0);
      return {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:' + entry.httpPort,
        ANTIGRAVITY_CSRF_TOKEN: entry.csrfToken,
      };
    } catch {}
  }
  return null;
}

function exec(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { ...binOptions, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8', ...options },
      (err, out) => (err ? reject(new Error('AGY 原生接口未完成请求，请检查登录及应用状态。')) : resolve(out))
    );
  });
}

export function parseModels(output) {
  const models = [];
  for (const line of output.split(/\r?\n/)) {
    const [id, label] = line.trim().split(/\t+/);
    if (validModel.test(id) && label && !/^(id|model)$/i.test(id) && !models.some((m) => m.id === id))
      models.push({ id, label: label.slice(0, 120) });
  }
  return models;
}

// Read-only ACP playback for CLI conversations not yet indexed by Antigravity.
// Never prompt or grant a tool permission during history retrieval.
async function replay(command, args, cwd, sessionId) {
  const child = spawn(command, [...args, 'acp', '--stdio', '--disable-telemetry'], { ...binOptions, cwd });
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const timer = setTimeout(() => child.kill(), 14000);
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => child.stdout.destroy());
  const items = [];
  let bytes = 0;
  try {
    send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'GLCACS', version: '2.1' } },
    });
    for await (const line of createInterface({ input: child.stdout })) {
      if ((bytes += line.length) > 16_000_000) break;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.method && msg.id != null) {
        send({ id: msg.id, error: { code: -32601, message: 'History is read only' } });
        continue;
      }
      if (msg.id === 1) {
        if (!msg.result?.agentCapabilities?.loadSession) break;
        send({ id: 2, method: 'session/load', params: { sessionId, cwd, mcpServers: [] } });
      } else if (msg.method === 'session/update' && msg.params?.sessionId === sessionId) {
        const u = msg.params.update;
        const role =
          u?.sessionUpdate === 'user_message_chunk'
            ? 'user'
            : u?.sessionUpdate === 'agent_message_chunk'
              ? 'assistant'
              : '';
        if (!role || u.content?.type !== 'text' || typeof u.content.text !== 'string') continue;
        if (items.at(-1)?.role === role)
          items.at(-1).text = (items.at(-1).text + u.content.text).slice(0, 50000);
        else items.push({ seq: items.length + 1, role, text: u.content.text.slice(0, 50000) });
      } else if (msg.id === 2) {
        if (!msg.result || (msg.result.sessionId && msg.result.sessionId !== sessionId)) break;
        return items;
      }
    }
    throw new Error('AGY CLI 无法回放此会话。');
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  }
}

function errorText(value) {
  const s = typeof value === 'string' ? value : value?.message || '';
  if (/quota|429|exhausted/i.test(s)) return 'AGY 模型额度不足，请换用可用模型。';
  if (/permission_denied|forbidden|403/i.test(s)) return 'AGY 拒绝了请求，请核对模型权限。';
  if (/login|unauthenticated|401/i.test(s)) return '请在本机登录 AGY。';
  return 'AGY 未返回成功结果，请查看本机对话状态。';
}

export class AgyHarness {
  constructor(name, profile, command) {
    this.name = name;
    this.profile = profile;
    this.command = command;
    this.store = new AgyStore(name, profile);
    this.app = this.store.app;
    this.selections = new Map();
    this.playbacks = new Map();
  }
  get available() {
    return !!this.command && (!this.app || !!desktopEnv(this.store.home));
  }
  async models() {
    if (this.app) return { models: appModels, defaultModel: 'App 默认' };
    if (!this.command) return { models: [], defaultModel: 'AGY CLI 离线' };
    if (this.modelCache?.expires > Date.now()) return this.modelCache.data;
    this.loading ??= exec(this.command, [...argsFor(this.profile), 'models'])
      .then((out) => {
        const data = { models: parseModels(out), defaultModel: 'AGY CLI 默认' };
        this.modelCache = { data, expires: Date.now() + 300000 };
        return data;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }
  async handle(action, payload, bridge) {
    const id = payload.sessionId || '';
    if (action === 'sessions.list') return this.store.list(payload);
    if (action === 'models.list') return this.models();
    if (action === 'sessions.create') return { pendingCreation: true, sessionId: null };
    if (action === 'sessions.history')
      return this.store.history(payload, (session) => {
        if (!this.command) throw Error('AGY CLI unavailable');
        if (this.playbacks.has(session.sessionId)) return this.playbacks.get(session.sessionId);
        if (this.playbacks.size >= 2) throw Error('AGY replay busy');
        const cwd = bridge.resolveCwd(session.cwd || '', this.profile);
        const pending = replay(this.command, argsFor(this.profile), cwd, session.sessionId).finally(() =>
          this.playbacks.delete(session.sessionId)
        );
        this.playbacks.set(session.sessionId, pending);
        return pending;
      });
    if (action === 'sessions.model' || action === 'models.select') {
      if (this.app && id) throw Error('App 续聊沿用原模型。');
      const model = String(payload.model || '');
      if (model && !validModel.test(model)) throw Error('无效 AGY 模型');
      if (id) {
        this.store.find(id);
        this.selections.set(id, model);
      }
      return { sessionId: id, model };
    }
    if (action === 'sessions.state' || action === 'sessions.cancel' || action === 'queue.update') {
      const state = bridge.localSessionAction(action, payload);
      const view = state.state || state;
      if (id) {
        const session = this.store.find(id);
        view.running ||= session.running;
        view.selectedModel = this.selections.get(id) || null;
      }
      if (this.app) view.cancelTrackingOnly = true;
      return state;
    }
    throw new Error('AGY 不支持这项会话操作');
  }

  async run(bridge, record) {
    const { task } = record;
    const id = task.sessionId === '__new__' ? '' : task.sessionId;
    const session = id || task.sessionTitle ? this.store.find(id, task.sessionTitle) : null;
    if (task.requireSessionId && (!id || session?.sessionId !== id)) throw Error('session_id_mismatch');
    if (!this.available) throw Error(this.app ? '请先打开 Antigravity App。' : '找不到 AGY CLI。');
    const model = task.model || this.selections.get(session?.sessionId) || '';
    if (model && !validModel.test(model)) throw Error('无效 AGY 模型');
    if (this.app && session && model) throw Error('AGY App 续聊沿用原模型，请清空指定模型。');
    if (task.reasoningEffort && (this.app || !efforts.includes(task.reasoningEffort)))
      throw Error('AGY 不支持该思考档位。');
    if (this.app && task.cwd) throw Error('AGY App 使用原生项目，指定工作目录请用 AGY CLI。');
    const cwd = bridge.resolveCwd(task.cwd || session?.cwd || '', this.profile);
    const receiveId = (sid) => {
      if (!validId(sid) || (record.threadId && record.threadId !== sid))
        throw Error('AGY 返回了意外的对话 ID');
      const key = this.name + ':' + sid;
      record.threadId = sid;
      record.lockKeys.add(key);
      bridge.sessionActive.set(key, task.id);
      bridge.persistActiveRuns();
      bridge.send({
        type: 'task.meta',
        id: task.id,
        meta: { externalSessionId: sid, via: this.app ? 'agy-app' : 'agy-cli', model: model || undefined },
      });
    };
    return bridge.withThreadLock(this.name + ':' + (session?.sessionId || 'new:' + task.id), async () => {
      if (record.controller.signal.aborted) throw Error('已取消');
      const localFiles = await bridge.materializeFiles(task);
      let prompt = task.prompt || '请查看随附文件。';
      if (localFiles.length)
        prompt += '\n\n[本机附件，请按需读取]\n' + localFiles.map((f) => '- ' + f.localPath).join('\n');
      if (record.controller.signal.aborted) throw Error('已取消');
      const context = { bridge, record, model, cwd, session, prompt, receiveId, localFiles };
      const result = await (this.app ? this.desktop(context) : this.cli(context));
      const { status, answer = '', source, events = [], error, usage } = result;
      const partial = status !== 'succeeded' && !!answer;
      bridge.send({
        type: 'task.result',
        id: task.id,
        status,
        exitCode: status === 'succeeded' ? 0 : null,
        finalAnswer: answer,
        finalAnswerSource: answer ? source : 'none',
        finalAnswerMeta: { adapter: source, partial },
        events: events.slice(-500),
        error: error || null,
        summary: answer.slice(0, 8000),
        meta: {
          externalSessionId: record.threadId || undefined,
          via: this.app ? 'agy-app' : 'agy-cli',
          model: model || undefined,
          usage,
          attachments: localFiles.map(({ name, size }) => ({ name, size })),
        },
      });
    });
  }

  async cli({ bridge, record, model, cwd, session, prompt, receiveId, localFiles }) {
    const { task, controller } = record;
    if (session?.running) throw Error('该 AGY CLI 对话正在本机执行，请稍后继续。');
    // Keep cancellation local to this GLCACS turn, not a shared CLI daemon.
    const args = [
      ...argsFor(this.profile),
      '--no-server',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--mode',
      'auto',
    ];
    if (session) args.push('--conversation', session.sessionId);
    if (model) args.push('--model', model);
    if (task.reasoningEffort) args.push('--effort', task.reasoningEffort);
    if (localFiles.length) args.push('--add-dir', path.dirname(localFiles[0].localPath));
    const child = spawn(this.command, args, { ...binOptions, cwd, detached: process.platform !== 'win32' });
    record.child = child;
    const exit = new Promise((resolve) => {
      child.on('error', () => resolve(-1));
      child.once('close', (code) => resolve(code));
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
    const events = [];
    let step,
      delta = '',
      result,
      seen,
      error;
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        if (controller.signal.aborted) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const s = msg.step_update;
        const id = msg.conversation_id || s?.conversation_id || msg.result?.conversation_id;
        if (id && id !== seen) {
          if (session && session.sessionId !== id) throw Error('AGY CLI 未恢复指定会话');
          receiveId(id);
          seen = id;
        }
        bridge.markActivity(record, 'agy');
        if (msg.event === 'result') result = msg.result;
        else if (msg.event === 'error') error = errorText(msg.error);
        else if (msg.event === 'step_update' && s?.step_type === 'tool' && s.state === 'DONE') {
          const tool = String(s.tool_name || s.tool_info?.name || 'tool').slice(0, 120);
          if (events.length < 499) events.push({ kind: 'tool', summary: tool });
          bridge.send({ type: 'task.output', id: task.id, data: '[AGY] ' + tool + '\n' });
        } else if (
          msg.event === 'step_update' &&
          s?.step_type === 'agent_response' &&
          typeof s.text_delta === 'string'
        ) {
          if (step !== s.step_index) {
            step = s.step_index;
            delta = '';
          }
          delta = (delta + s.text_delta).slice(-50000);
          if (s.text_delta)
            bridge.send({ type: 'task.output', id: task.id, data: s.text_delta.slice(0, 20000) });
        }
      }
    } catch (e) {
      child.kill();
      throw e;
    } finally {
      record.child = null;
    }
    const code = await exit;
    const final = typeof result?.response === 'string' ? result.response.trim() : '';
    const success =
      code === 0 && result?.status === 'SUCCESS' && !!final && !!seen && !error && !controller.signal.aborted;
    const status = success ? 'succeeded' : controller.signal.aborted ? abortStatus(record) : 'failed';
    const answer = final || delta.trim();
    if (answer) events.push({ kind: 'assistant', text: answer.slice(0, 50000) });
    const usage = result?.usage;
    return {
      status,
      answer,
      source: success ? 'agy-cli.result' : 'agy-cli.partial',
      events,
      usage:
        usage && Number.isSafeInteger(usage.input_tokens) && Number.isSafeInteger(usage.output_tokens)
          ? {
              inputTokens: usage.input_tokens,
              outputTokens: usage.output_tokens,
              cachedInputTokens: usage.cached_input_tokens || 0,
            }
          : undefined,
      error: success
        ? null
        : controller.signal.aborted
          ? 'AGY CLI 已停止'
          : error || errorText(result?.error),
    };
  }

  async desktop({ bridge, record, model, cwd, session, prompt, receiveId }) {
    const { task, controller } = record;
    const source = 'agy-app.agent_message';
    const env = desktopEnv(this.store.home);
    if (!env) throw Error('请先打开 Antigravity App。');
    if (prompt.length > 24000) throw Error('AGY App 消息过长，请改用附件或 AGY CLI。');
    // The App only supports changing the model on creation. Never impersonate a
    // sidecar or fall back to a different conversation after an uncertain send.
    const prior = session && this.store.find(session.sessionId);
    if (prior?.running) throw Error('本机 App 仍在处理这个会话，请在当前轮完成后重试。');
    const baseline = prior?.stepCount || 0;
    const summary = prompt.match(/^本步骤：([^\r\n]+)/m)?.[1] || prompt;
    const title =
      String(task.sessionTitle || summary)
        .split(/\r?\n/)[0]
        .trim()
        .slice(0, 64) || 'GLCACS';
    const args = [
      ...argsFor(this.profile),
      'agentapi',
      ...(prior
        ? ['send-message', '--', prior.sessionId, prompt]
        : ['new-conversation', ...(model ? ['--model=' + model] : []), '--title=' + title, '--', prompt]),
    ];
    let receipt;
    try {
      receipt = JSON.parse(await exec(this.command, args, { cwd, env })).response;
    } catch {
      throw Error('AGY App 未确认接收，请先核对本机对话，避免重复发送。');
    }
    const sid = prior ? receipt?.sendMessage?.recipientId : receipt?.newConversation?.conversationId;
    if (!validId(sid) || (prior && sid !== prior.sessionId))
      throw Error('AGY App 回执无法关联到该会话，请核对原对话。');
    receiveId(sid);
    let count = baseline,
      waiting = false,
      lastAnswer = '',
      quiet = 0;
    while (!controller.signal.aborted) {
      await delay(850, undefined, { signal: controller.signal }).catch(() => {});
      if (controller.signal.aborted) break;
      let now, snapshot;
      try {
        now = this.store.find(sid);
        if (now.stepCount > baseline && now.idle && !now.running && !now.failed)
          snapshot = this.store.indexed(sid, baseline);
      } catch {
        continue;
      } // Startup delay or a temporarily locked search index.
      if (now.failed) throw Error('AGY App 报告会话已停止。');
      if (now.stepCount !== count) {
        count = now.stepCount;
        bridge.markActivity(record, 'agy-app');
        quiet = 0;
      }
      if (now.waiting !== waiting) {
        waiting = now.waiting;
        bridge.send({
          type: 'task.state',
          id: task.id,
          status: waiting ? 'waiting_human' : 'running',
          reason: waiting ? '请在 AGY App 中处理提示。' : '',
        });
      }
      if (!snapshot || snapshot.steps < now.stepCount) {
        quiet = 0;
        continue;
      }
      const added = snapshot.items.filter((item) => item.seq > baseline);
      const users = added.filter((i) => i.role === 'user');
      if (
        users.length > 1 ||
        (users.length && users[0].text.replace(/\r\n/g, '\n') !== prompt.trim().replace(/\r\n/g, '\n'))
      )
        throw Error('AGY App 有其他输入，无法区分回合，请核对原对话。');
      const text = added.at(-1)?.role === 'assistant' ? added.at(-1).text : '';
      if (!text) {
        if (++quiet >= 5) throw Error('AGY App 已空闲，未找到本轮可验证的回复。');
        continue;
      }
      if (text !== lastAnswer) {
        lastAnswer = text;
        quiet = 0;
        continue;
      }
      return { status: 'succeeded', source, answer: text, events: [{ kind: 'assistant', text }] };
    }
    return {
      status: abortStatus(record),
      source,
      answer: lastAnswer,
      error: '已停止跟踪，AGY App 可能仍在本机运行。',
    };
  }
}
