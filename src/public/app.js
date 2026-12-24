import { mountIcons } from './lucide-subset.js';
const $ = (id) => document.getElementById(id);
const SESSION_KEY = 'glcacs.consoleToken';
let token = sessionStorage.getItem(SESSION_KEY) || '';
const hashKey = new URLSearchParams(location.hash.slice(1)).get('key');
if (hashKey) {
  token = hashKey;
  sessionStorage.setItem(SESSION_KEY, token);
  history.replaceState(null, '', location.pathname + location.search);
}
const state = {
  status: { devices: [], onlineCount: 0 },
  tasks: [],
  selectedId: null,
  selectedTask: null,
  kind: 'agent',
  busy: false,
  contextKey: '',
  contextLoading: false,
  sessions: [],
  models: [],
  historyItems: [],
  historyTranscript: '',
  historyBeforeSeq: null,
  historySessionId: '',
  rightView: 'task',
  historyPollTimer: null,
  watchTaskId: null,
  historyPollRounds: 0,
  renderedTaskId: null,
  finalAnswerCopiedTimer: null,
  sessionsTotal: 0,
  sessionsHasMore: false,
  sessionsLoading: false,
  sessionSearchController: null,
  sessionSearchSeq: 0,
  lastSessionSelection: '__new__',
  sessionDebounceTimer: null,
  presets: [],
  presetsLoaded: false,
  reusedFiles: [],
  rerunInFlight: new Set(),
  rerunKeys: new Map(),
  pendingSubmission: null,
  pendingUploads: null
};
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child) node.append(child instanceof Node ? child : document.createTextNode(child));
  }
  return node;
}
function icon(name) {
  return el('i', { 'data-lucide': name });
}
async function api(path, options = {}) {
  const { timeoutMs = 0, signal: externalSignal, ...fetchOptions } = options;
  const controller = timeoutMs ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  const onExternalAbort = () => controller?.abort();
  if (controller && externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (controller && timeoutMs) {
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  }
  let response;
  try {
    response = await fetch(path, {
      ...fetchOptions,
      signal: controller?.signal || externalSignal,
      headers: {
        ...(fetchOptions.body && !(fetchOptions.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(fetchOptions.headers || {})
      }
    });
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      timeoutError.code = 'request_timeout';
      timeoutError.suggestion = '按钮已恢复，可直接重试；系统会复用同一幂等键避免重复任务。';
      throw timeoutError;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
  if (response.status === 401) {
    sessionStorage.removeItem(SESSION_KEY);
    showAuth('访问密钥无效，请重新输入。');
    throw new Error('Unauthorized');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || `HTTP ${response.status}`);
    error.code = data.error?.code || `http_${response.status}`;
    error.suggestion = data.error?.suggestion || (response.status === 503 ? '服务暂时不可用，按钮已恢复，可直接重试并使用同一幂等键。' : '');
    error.status = response.status;
    throw error;
  }
  return data;
}

function apiErrorText(error) {
  return [error?.message || String(error), error?.code ? `[${error.code}]` : '', error?.suggestion || '']
    .filter(Boolean)
    .join(' · ');
}

function warningSummary(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return '';
  return `预检提醒：${warnings.map((warning) => `${warning.message || warning.code}${warning.suggestion ? `（${warning.suggestion}）` : ''}`).join('；')}`;
}

function formSubmissionKey(payload) {
  const fingerprint = JSON.stringify({ ...payload, idempotencyKey: undefined });
  if (state.pendingSubmission?.fingerprint === fingerprint) return state.pendingSubmission.key;
  const key = payload.idempotencyKey || newIdempotencyKey();
  state.pendingSubmission = { fingerprint, key, createdAt: Date.now() };
  return key;
}
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  area.remove();
  return ok;
}
function showAuth(message = '') {
  $('auth-modal').hidden = false;
  $('auth-error').textContent = message;
  setTimeout(() => $('access-key-input').focus(), 50);
}
function hideAuth() {
  $('auth-modal').hidden = true;
  $('auth-error').textContent = '';
}
function setBadge(node, text, cls) {
  node.textContent = text;
  node.className = `status-pill ${cls}`;
}
const STATUS_TEXT = {
  online: '在线', offline: '离线', queued: '排队中', running: '运行中',
  waiting_human: '等待人工', recovering: '恢复中', unknown: '状态未知',
  succeeded: '已完成', failed: '失败', cancelled: '已取消', timeout: '超时'
};
function deviceIcon(device) {
  const p = `${device.platform || ''} ${device.id || ''}`.toLowerCase();
  if (p.includes('android') || p.includes('dn2101')) return 'smartphone';
  if (p.includes('darwin') || p.includes('mac')) return 'laptop';
  return 'monitor';
}
function currentDevice() {
  const id = $('target-select').value;
  return state.status.devices.find((d) => d.id === id) || state.status.devices[0];
}
function syncAgentOptions(preferred = '') {
  const select = $('agent-select');
  const previous = preferred || select.value;
  select.replaceChildren();
  const device = currentDevice();
  const profiles = (device?.profiles || []).filter((p) => p.name);
  if (!profiles.length) {
    select.append(el('option', { value: state.kind === 'command' ? '' : 'codex', text: state.kind === 'command' ? 'Shell' : 'Codex（设备未连接）' }));
    return;
  }
  for (const profile of profiles) {
    select.append(el('option', {
      value: profile.name,
      text: profile.available ? profile.label || profile.name : `${profile.label || profile.name}（未就绪）`,
      disabled: !profile.available ? 'disabled' : undefined
    }));
  }
  const match = [...select.options].find((o) => o.value === previous && !o.disabled)
    || [...select.options].find((o) => !o.disabled);
  if (match) select.value = match.value;
}
function renderDevices() {
  const select = $('target-select');
  const previous = select.value;
  select.replaceChildren();
  const list = $('device-list');
  list.replaceChildren();
  for (const device of state.status.devices) {
    select.append(el('option', { value: device.id, text: `${device.label} (${device.id})` }));
    const selected = previous ? previous === device.id : state.status.devices[0]?.id === device.id;
    const card = el('button', {
      type: 'button',
      class: `device-card${selected ? ' selected' : ''}`,
      'data-device-id': device.id,
      'aria-pressed': selected ? 'true' : 'false'
    }, [
      el('span', { class: 'device-icon' }, [icon(deviceIcon(device))]),
      el('span', { class: 'device-text' }, [
        el('span', { class: 'device-name', text: device.label || device.id }),
        el('span', { class: 'device-id', text: device.id })
      ]),
      el('span', { class: `status-pill ${device.online ? 'online' : 'offline'}`, text: device.online ? '在线' : '离线' })
    ]);
    card.addEventListener('click', () => {
      select.value = device.id;
      renderDevices();
      syncAgentOptions();
      updateCwdPlaceholder();
    });
    list.append(card);
  }
  if (previous && state.status.devices.some((d) => d.id === previous)) select.value = previous;
  $('online-summary').textContent = `${state.status.onlineCount || 0} / ${state.status.devices.length} 在线`;
  setBadge($('connection-badge'), `${state.status.onlineCount || 0} 台在线`, state.status.onlineCount ? 'online' : 'offline');
  mountIcons(list);
}
function updateCwdPlaceholder() {
  const device = currentDevice();
  $('cwd-input').placeholder = device?.defaultCwd || (device?.id === 'dn2101' ? '/data/data/com.termux/files/home' : '默认目录');
}
function formatTime(value) {
  if (!value) return '-';
  try { return new Date(value).toLocaleString('zh-CN', { hour12: false }); } catch { return value; }
}
function formatPerformance(performance) {
  const labels = [
    ['processLaunch', '进程启动'],
    ['processReady', '进程就绪'],
    ['authConfigLoaded', '认证/配置'],
    ['firstEvent', '首个事件'],
    ['firstTool', '首个工具'],
    ['completed', '完成']
  ];
  return labels
    .filter(([key]) => Number.isFinite(performance?.stages?.[key]))
    .map(([key, label]) => `${label} ${performance.stages[key]}ms`)
    .join(' · ');
}
function renderTaskList() {
  const list = $('task-list');
  list.replaceChildren();
  if (!state.tasks.length) {
    list.append(el('div', { class: 'empty-list', text: '暂无任务' }));
    return;
  }
  for (const task of state.tasks) {
    const preview = task.kind === 'command' ? task.command : (task.prompt || '');
    const selected = task.id === state.selectedId;
    const row = el('button', {
      type: 'button',
      class: `task-row${selected ? ' selected' : ''}`,
      'data-task-id': task.id
    }, [
      el('div', { class: 'task-row-top' }, [
        el('span', { class: 'task-id', text: task.id }),
        el('span', { class: `status-pill ${task.status}`, text: STATUS_TEXT[task.status] || task.status })
      ]),
      el('div', { class: 'task-preview', text: `${task.deviceId || task.target} · ${preview}` }),
      el('div', { class: 'task-time', text: `${task.kind === 'command' ? '命令' : (task.agent || 'agent')} · ${formatTime(task.createdAt)}${task.errorCode ? ` · ${task.errorCode}` : ''}` })
    ]);
    row.addEventListener('click', () => selectTask(task.id));
    const reuseButton = el('button', {
      type: 'button', class: 'task-action', 'data-action': 'reuse',
      'aria-label': `复用任务 ${task.id} 参数`, text: '复用参数'
    });
    reuseButton.addEventListener('click', (event) => {
      event.stopPropagation();
      reuseTask(task.id).catch((error) => {
        $('form-message').className = 'form-message error-text';
        $('form-message').textContent = `复用失败：${error.message}`;
      });
    });
    const rerunButton = el('button', {
      type: 'button', class: 'task-action', 'data-action': 'rerun',
      'aria-label': `一键重跑任务 ${task.id}`, text: '一键重跑',
      ...(state.rerunInFlight.has(task.id) ? { disabled: 'disabled' } : {})
    });
    rerunButton.addEventListener('click', (event) => {
      event.stopPropagation();
      rerunTask(task.id, rerunButton);
    });
    const item = el('div', { class: `task-list-item${selected ? ' selected' : ''}` }, [
      row,
      el('div', { class: 'task-row-actions' }, [reuseButton, rerunButton])
    ]);
    list.append(item);
  }
}
function renderDetail() {
  const task = state.selectedTask;
  $('cancel-button').hidden = !task || ['succeeded', 'failed', 'cancelled', 'timeout'].includes(task.status);
  $('copy-id-button').disabled = !task;
  const finalPanel = $('final-answer-panel');
  const finalPre = $('final-answer');
  const finalEmpty = $('final-answer-empty');
  const finalSource = $('final-answer-source');
  const copyFinal = $('copy-final-answer-button');
  const copyFinalLabel = $('copy-final-answer-label');
  const processDetails = $('process-log-disclosure');
  const processTitle = $('process-log-title');
  const processMeta = $('process-log-meta');
  if (!task) {
    setBadge($('detail-status'), '空闲', 'neutral');
    $('detail-title').textContent = '未选择任务';
    $('detail-meta').replaceChildren();
    $('detail-input-wrap').hidden = true;
    finalPanel.hidden = true;
    finalPre.textContent = '';
    finalEmpty.hidden = true;
    finalSource.textContent = '';
    copyFinal.disabled = true;
    processDetails.open = false;
    processTitle.textContent = '过程日志与工具调用';
    processMeta.textContent = '';
    state.renderedTaskId = null;
    if (state.finalAnswerCopiedTimer) clearTimeout(state.finalAnswerCopiedTimer);
    copyFinalLabel.textContent = '复制最终回复';
    $('task-output').textContent = '选择左侧任务或提交新任务查看结果。';
    $('detail-error').hidden = true;
    return;
  }
  const taskChanged = state.renderedTaskId !== task.id;
  if (taskChanged) {
    state.renderedTaskId = task.id;
    processDetails.open = task.kind === 'command';
    if (state.finalAnswerCopiedTimer) clearTimeout(state.finalAnswerCopiedTimer);
    state.finalAnswerCopiedTimer = null;
    copyFinalLabel.textContent = '复制最终回复';
  }
  setBadge($('detail-status'), STATUS_TEXT[task.status] || task.status, task.status);
  $('detail-title').textContent = `${task.deviceId || task.target} · ${task.id}`;
  const isCommand = task.kind === 'command';
  if (isCommand) {
    finalPanel.hidden = true;
    finalPre.textContent = '';
    finalEmpty.hidden = true;
    finalSource.textContent = '';
    copyFinal.disabled = true;
    processTitle.textContent = '命令输出（非智能体最终答复）';
  } else {
    finalPanel.hidden = false;
    processTitle.textContent = '过程日志与工具调用';
    const answer = typeof task.finalAnswer === 'string' ? task.finalAnswer.trim() : '';
    const waiting = ['queued', 'running', 'waiting_human', 'recovering', 'unknown'].includes(task.status);
    if (waiting) {
      finalPre.hidden = false;
      finalPre.textContent = task.status === 'waiting_human'
        ? '任务正在等待人工处理，完成后会在这里显示最终答复…'
        : task.status === 'recovering' || task.status === 'unknown'
          ? '正在等待桥接恢复并确认任务状态…'
          : '任务执行中，完成后会在这里显示最终答复…';
      finalEmpty.hidden = true;
      finalSource.textContent = '';
      copyFinal.disabled = true;
    } else if (answer) {
      finalPre.hidden = false;
      finalPre.textContent = answer;
      finalEmpty.hidden = true;
      const sourcePrefix = task.finalAnswerMeta?.partial ? '阶段性答复 · ' : '';
      finalSource.textContent = task.finalAnswerSource && task.finalAnswerSource !== 'none' ? `${sourcePrefix}来源：${task.finalAnswerSource}` : '';
      copyFinal.disabled = false;
    } else {
      finalPre.hidden = true;
      finalPre.textContent = '';
      finalEmpty.hidden = false;
      finalEmpty.textContent = task.status === 'succeeded'
        ? '未能可靠提取最终答复，请展开下方过程日志查看原文。'
        : `任务状态为“${STATUS_TEXT[task.status] || task.status}”，没有最终答复。`;
      finalSource.textContent = '';
      copyFinal.disabled = true;
    }
  }
  const eventCount = Array.isArray(task.events) ? task.events.length : 0;
  processMeta.textContent = eventCount
    ? `${eventCount} 个结构化事件${task.output ? ` · ${task.output.length} 字符原文` : ''}`
    : (task.output ? `${task.output.length} 字符原文` : '');
  const meta = $('detail-meta');
  meta.replaceChildren();
  const sessionId = task.resultMeta?.externalSessionId || task.sessionId || '';
  const pairs = [
    ['设备', task.deviceLabel || task.deviceId],
    ['类型', task.kind === 'command' ? '终端命令' : `智能体 / ${task.agent || '默认'}`],
    ['创建时间', formatTime(task.createdAt)],
    ['完成时间', formatTime(task.finishedAt)],
    ['退出码', task.exitCode === null || task.exitCode === undefined ? '-' : String(task.exitCode)],
    ['超时上限', `${task.timeoutSec} 秒`]
  ];
  if (sessionId) pairs.push(['外部会话', sessionId]);
  const performanceText = formatPerformance(task.resultMeta?.performance);
  if (performanceText) pairs.push(['分段耗时', performanceText]);
  if (task.routeTier) pairs.push(['模型线路', `${task.routeTier} · circuit ${task.circuitState || 'closed'}${task.routeFallback ? ` · fallback ${task.routeFallback.from}→${task.routeFallback.to}` : ''}`]);
  if (task.modelTier && task.modelTier !== 'default') pairs.push(['模型层级', task.modelTier]);
  if (Array.isArray(task.capabilityPacks) && task.capabilityPacks.length) pairs.push(['快路径能力包', task.capabilityPacks.join(' · ')]);
  if (task.webhookDelivery) pairs.push(['完成回调', task.webhookDelivery.status]);
  if (Array.isArray(task.warnings) && task.warnings.length) {
    pairs.push(['预检提醒', task.warnings.map((warning) => `${warning.code}: ${warning.message} ${warning.suggestion || ''}`.trim()).join('；')]);
  }
  for (const [key, value] of pairs) {
    meta.append(el('div', {}, [el('dt', { text: key }), el('dd', { text: value })]));
  }
  $('detail-input-wrap').hidden = false;
  $('detail-input-label').textContent = task.kind === 'command' ? '终端命令' : '智能体指令';
  $('detail-input').textContent = task.kind === 'command' ? task.command : task.prompt;
  const pre = $('task-output');
  const stick = processDetails.open && pre.scrollHeight - pre.scrollTop - pre.clientHeight < 80;
  pre.textContent = task.output || (task.status === 'queued' ? '任务正在排队…' : '等待输出…');
  if (stick) pre.scrollTop = pre.scrollHeight;
  $('detail-error').hidden = !task.error;
  $('detail-error').textContent = task.error
    ? [task.errorCode ? `[${task.errorCode}]` : '', task.error, task.errorSuggestion ? `建议：${task.errorSuggestion}` : ''].filter(Boolean).join('\n')
    : '';
}
function currentAgentName() {
  const value = $('agent-select').value;
  if (value) return value;
  return ($('target-select').value || '').toLowerCase().includes('dn2101') ? 'dsh' : 'codex';
}
function setRightView(view) {
  state.rightView = view;
  $('task-view-panel').hidden = view !== 'task';
  $('session-history-panel').hidden = view !== 'session-history';
  $('tab-task-detail').classList.toggle('active', view === 'task');
  $('tab-session-history').classList.toggle('active', view === 'session-history');
  $('tab-task-detail').setAttribute('aria-selected', view === 'task' ? 'true' : 'false');
  $('tab-session-history').setAttribute('aria-selected', view === 'session-history' ? 'true' : 'false');
}
function ensureSessionOption(sessionId, title = '') {
  if (!sessionId) return;
  const select = $('session-select');
  let option = [...select.options].find((o) => o.value === sessionId);
  if (!option) {
    option = el('option', { value: sessionId, text: `${title || sessionId.slice(0, 12)} · ${sessionId.slice(0, 8)}` });
    const loadMore = [...select.options].find((o) => o.value === '__load_more__');
    if (loadMore) select.insertBefore(option, loadMore);
    else select.append(option);
  }
}
function renderSessionOptions(selectedValue, selectedText = '') {
  const select = $('session-select');
  select.replaceChildren(el('option', { value: '__new__', text: '新建对话（默认）' }));
  for (const item of state.sessions) {
    const shortId = String(item.sessionId || '').slice(0, 8);
    const flags = item.running ? ' [运行中]' : '';
    select.append(el('option', { value: item.sessionId, text: `${item.title || shortId}${flags} · ${shortId}` }));
  }
  const keep = selectedValue && selectedValue !== '__new__' && !state.sessions.some((s) => s.sessionId === selectedValue);
  if (keep) {
    select.append(el('option', {
      value: selectedValue,
      text: `${selectedText || selectedValue}${selectedText ? '（当前）' : ''}`
    }));
  }
  if (state.sessionsHasMore) {
    select.append(el('option', {
      value: '__load_more__',
      text: `加载更多（已显示 ${state.sessions.length} / 共 ${state.sessionsTotal}）`
    }));
  }
  if ([...select.options].some((o) => o.value === selectedValue)) select.value = selectedValue;
  else select.value = '__new__';
}
async function loadSessions({ append = false } = {}) {
  const target = $('target-select').value;
  if (!target) return;
  const agent = currentAgentName();
  const query = $('session-search-input').value.trim();
  const select = $('session-select');
  if (append && (state.sessionsLoading || !state.sessionsHasMore)) return;
  const previous = select.value && select.value !== '__load_more__' ? select.value : state.lastSessionSelection || '__new__';
  const previousText = select.selectedOptions[0]?.textContent || '';
  if (state.sessionSearchController) state.sessionSearchController.abort();
  const controller = new AbortController();
  state.sessionSearchController = controller;
  const seq = ++state.sessionSearchSeq;
  const offset = append ? state.sessions.length : 0;
  const limit = 50;
  state.sessionsLoading = true;
  $('session-count-label').textContent = append ? '正在加载更多历史对话…' : '正在检索历史对话…';
  try {
    const data = await api(`/api/harness/sessions?target=${encodeURIComponent(target)}&agent=${encodeURIComponent(agent)}&query=${encodeURIComponent(query)}&limit=${limit}&offset=${offset}`, { signal: controller.signal });
    if (seq !== state.sessionSearchSeq) return;
    const incoming = Array.isArray(data.items) ? data.items : [];
    if (append) {
      const known = new Set(state.sessions.map((s) => s.sessionId));
      state.sessions = [...state.sessions, ...incoming.filter((s) => !known.has(s.sessionId))];
    } else {
      state.sessions = incoming;
    }
    state.sessionsTotal = Number.isFinite(Number(data.total)) ? Number(data.total) : state.sessions.length;
    state.sessionsHasMore = Boolean(data.hasMore);
    state.lastSessionSelection = previous;
    renderSessionOptions(previous, previousText.replace(/ · [a-f0-9]{8}.*$/i, ''));
    const shown = state.sessions.length;
    $('session-count-label').textContent = `共匹配 ${state.sessionsTotal} 个历史对话（已显示 ${shown}${state.sessionsHasMore ? '，可加载更多' : ''}${query ? `，关键词：${query}` : ''}）`;
  } catch (error) {
    if (error.name === 'AbortError' || seq !== state.sessionSearchSeq) return;
    $('session-count-label').textContent = `历史对话未加载：${error.message}`;
  } finally {
    if (seq === state.sessionSearchSeq) {
      state.sessionsLoading = false;
      if (state.sessionSearchController === controller) state.sessionSearchController = null;
    }
  }
}
async function loadModels() {
  const target = $('target-select').value;
  if (!target) return;
  try {
    const data = await api(`/api/harness/models?target=${encodeURIComponent(target)}&agent=${encodeURIComponent(currentAgentName())}`);
    state.models = data.models || [];
    const select = $('model-select');
    const previous = select.value;
    select.replaceChildren(el('option', { value: '', text: `默认模型（${data.defaultModel || '配置默认'}）` }));
    for (const m of state.models) {
      select.append(el('option', { value: m.id, text: `${m.label || m.id} · ${m.id}` }));
    }
    if ([...select.options].some((o) => o.value === previous)) select.value = previous;
    applyReasoningDefaultForModel({ clearUnsupported: false });
  } catch (error) {
    $('model-select').replaceChildren(el('option', { value: '', text: `模型加载失败：${error.message}` }));
  }
}

function applyReasoningDefaultForModel({ clearUnsupported = false } = {}) {
  const select = $('reasoning-effort-select');
  if (!select) return;
  const modelId = $('model-custom-input').value.trim() || $('model-select').value;
  const model = state.models.find((item) => item.id === modelId);
  const forcedFallback = /^ccs-hfut\/glm-5\.3(?:-flash)?$/i.test(modelId)
    ? 'high'
    : /^ccs-opencode\/glm-5\.3(?:-fast)?$/i.test(modelId) ? 'max' : '';
  const required = Boolean(model?.reasoningRequired || forcedFallback);
  if (required) {
    const preferred = model?.reasoningEffort || forcedFallback;
    if ([...select.options].some((option) => option.value === preferred)) select.value = preferred;
    return;
  }
  if (clearUnsupported && select.value) {
    const supported = Array.isArray(model?.reasoningEfforts) ? model.reasoningEfforts : [];
    if (supported.length && !supported.includes(select.value)) select.value = '';
  }
}
async function loadPermissions() {
  const isDsh = currentAgentName() === 'dsh';
  $('permission-field').hidden = !isDsh;
  if (!isDsh) return;
  try {
    const target = $('target-select').value;
    const data = await api(`/api/harness/permissions?target=${encodeURIComponent(target)}&agent=dsh`);
    const select = $('permission-select');
    select.replaceChildren();
    for (const option of data.options || []) {
      select.append(el('option', { value: option.value, text: `${option.name || option.value}${data.defaultPreset === option.value ? '（默认）' : ''}` }));
    }
  } catch {}
}
async function ensureContextLoaded(force = false) {
  const key = `${$('target-select').value}:${currentAgentName()}`;
  if (!force && (state.contextKey === key || state.contextLoading)) return;
  state.contextLoading = true;
  state.contextKey = key;
  try { await Promise.allSettled([loadSessions(), loadModels(), loadPermissions()]); } finally { state.contextLoading = false; }
}
async function loadPresets(selectedId = '') {
  try {
    const data = await api('/api/presets');
    state.presets = data.presets || [];
    state.presetsLoaded = true;
    const select = $('preset-select');
    const previous = selectedId || select.value;
    select.replaceChildren(el('option', { value: '', text: state.presets.length ? '选择预设' : '暂无预设' }));
    for (const preset of state.presets) {
      const sessionLabel = preset.sessionTitle || (preset.sessionId ? preset.sessionId.slice(0, 8) : '新对话');
      const summary = [preset.target, preset.agent || 'agent', sessionLabel, preset.model || '默认模型', preset.mode === 'steer' ? '插队' : '排队'].join(' / ');
      select.append(el('option', { value: preset.id, text: `${preset.name} · ${summary}` }));
    }
    if ([...select.options].some((o) => o.value === previous)) select.value = previous;
  } catch {}
}
function newIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}
function applyKindUi(kind, { resetTimeout = true } = {}) {
  state.kind = kind === 'command' ? 'command' : 'agent';
  for (const radio of document.querySelectorAll('input[name="kind"]')) radio.checked = radio.value === state.kind;
  $('agent-field').hidden = state.kind !== 'agent';
  $('session-controls').hidden = state.kind !== 'agent';
  $('prompt-field').hidden = state.kind !== 'agent';
  $('command-field').hidden = state.kind !== 'command';
  if (resetTimeout) $('timeout-input').value = state.kind === 'agent' ? '900' : '120';
  $('run-button').querySelector('span').textContent = state.kind === 'command' ? '运行命令' : '发送 / 运行消息';
  if (state.kind === 'command') {
    state.reusedFiles = [];
    $('files-input').value = '';
    renderFileSummary();
  }
}
function renderFileSummary() {
  const selected = [...$('files-input').files];
  const reused = state.reusedFiles || [];
  const parts = [];
  if (selected.length) parts.push(`新选择 ${selected.length} 个文件：${selected.slice(0, 3).map((f) => f.name).join('、')}${selected.length > 3 ? '…' : ''}`);
  if (reused.length) parts.push(`沿用历史附件 ${reused.length} 个：${reused.slice(0, 3).map((f) => f.name || f.fileId).join('、')}${reused.length > 3 ? '…' : ''}`);
  $('file-summary').textContent = parts.join('；');
}
async function applyParamsToForm(params, { preservePrompt = false, clearAttachments = false, message = '' } = {}) {
  const kind = params.kind === 'command' ? 'command' : 'agent';
  applyKindUi(kind, { resetTimeout: false });
  let target = params.target || params.deviceId || $('target-select').value;
  const device = state.status.devices.find((d) => d.id === target || (d.aliases || []).includes(target));
  if (device) target = device.id;
  if (![...$('target-select').options].some((o) => o.value === target)) {
    $('target-select').append(el('option', { value: target, text: target }));
  }
  $('target-select').value = target;
  renderDevices();
  syncAgentOptions(params.agent || '');
  updateCwdPlaceholder();
  state.contextKey = '';
  await ensureContextLoaded(true);
  syncAgentOptions(params.agent || '');
  if (Object.hasOwn(params, 'cwd')) $('cwd-input').value = params.cwd || '';
  if (params.timeoutSec) $('timeout-input').value = params.timeoutSec;
  if (kind === 'command') {
    if (Object.hasOwn(params, 'command')) $('command-input').value = params.command || '';
    state.reusedFiles = [];
    $('files-input').value = '';
    renderFileSummary();
  } else {
    if (!preservePrompt && Object.hasOwn(params, 'prompt')) $('prompt-input').value = params.prompt || '';
    if (params.mode) $('delivery-mode-select').value = params.mode === 'steer' ? 'steer' : 'queue';
    if (Object.hasOwn(params, 'model')) {
      const model = params.model || '';
      if (model && [...$('model-select').options].some((o) => o.value === model)) {
        $('model-select').value = model;
        $('model-custom-input').value = '';
      } else {
        $('model-select').value = '';
        $('model-custom-input').value = model;
      }
    }
    if (Object.hasOwn(params, 'modelProvider')) $('provider-input').value = params.modelProvider || '';
    if (Object.hasOwn(params, 'reasoningEffort')) {
      const effort = params.reasoningEffort || '';
      $('reasoning-effort-select').value = [...$('reasoning-effort-select').options].some((option) => option.value === effort) ? effort : '';
    }
    applyReasoningDefaultForModel({ clearUnsupported: false });
    if (params.sessionId && params.sessionId !== '__new__') {
      const found = state.sessions.find((s) => s.sessionId === params.sessionId);
      ensureSessionOption(params.sessionId, params.sessionTitle || found?.title || '当前选择');
      $('session-select').value = params.sessionId;
      state.lastSessionSelection = params.sessionId;
      $('session-title-input').value = '';
    } else if (params.sessionTitle) {
      $('session-select').value = '__new__';
      state.lastSessionSelection = '__new__';
      $('session-title-input').value = params.sessionTitle;
    } else {
      $('session-select').value = '__new__';
      state.lastSessionSelection = '__new__';
      $('session-title-input').value = '';
    }
    if (!clearAttachments && Object.hasOwn(params, 'files') && Array.isArray(params.files)) state.reusedFiles = [...params.files];
    else state.reusedFiles = [];
    $('files-input').value = '';
    renderFileSummary();
  }
  if (message) {
    $('form-message').className = 'form-message';
    $('form-message').textContent = message;
  }
}
async function reuseTask(taskId) {
  const { task } = await api(`/api/tasks/${taskId}`);
  await applyParamsToForm(task, { message: `已复用任务 ${taskId} 的参数（尚未执行）。` });
}
async function rerunTask(taskId, button = null) {
  if (state.rerunInFlight.has(taskId)) return;
  const formMessage = $('form-message');
  try {
    const { task } = await api(`/api/tasks/${taskId}`);
    const kind = task.kind === 'command' || (!task.kind && task.command) ? 'command' : 'agent';
    if (kind === 'command') {
      const commandPreview = String(task.command || '').slice(0, 180);
      if (!window.confirm(`即将重新执行终端命令，可能产生重复副作用。\n\n${commandPreview}\n\n确认继续？`)) return;
    }
    state.rerunInFlight.add(taskId);
    if (button) button.disabled = true;
    const payload = {
      target: task.deviceId || task.target,
      kind,
      agent: kind === 'command' ? undefined : (task.agent || undefined),
      prompt: kind === 'command' ? undefined : (task.prompt || ''),
      command: kind === 'command' ? (task.command || '') : undefined,
      cwd: task.cwd || undefined,
      timeoutSec: task.timeoutSec || undefined,
      sessionId: kind === 'command' ? undefined : (task.sessionId || undefined),
      sessionTitle: kind === 'command' ? undefined : (task.sessionTitle || undefined),
      model: task.model || undefined,
      modelProvider: task.modelProvider || undefined,
      reasoningEffort: task.reasoningEffort || undefined,
      mode: task.mode || 'queue',
      files: kind === 'command' ? undefined : (Array.isArray(task.files) ? task.files : []),
      idempotencyKey: undefined
    };
    const fingerprint = JSON.stringify(payload);
    const existingKey = state.rerunKeys.get(taskId);
    const idempotencyKey = existingKey?.fingerprint === fingerprint ? existingKey.key : newIdempotencyKey();
    state.rerunKeys.set(taskId, { fingerprint, key: idempotencyKey });
    payload.idempotencyKey = idempotencyKey;
    const data = await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 30_000 });
    state.rerunKeys.delete(taskId);
    formMessage.className = 'form-message';
    const warningText = warningSummary(data.task.warnings);
    formMessage.textContent = `重跑任务已提交，任务 ID：${data.task.id}${data.deduplicated ? '（幂等命中，未重复执行）' : ''}${warningText ? `。${warningText}` : ''}`;
    setRightView('task');
    await refreshTasks();
    await selectTask(data.task.id);
  } catch (error) {
    formMessage.className = 'form-message error-text';
    formMessage.textContent = `重跑失败：${apiErrorText(error)}`;
  } finally {
    state.rerunInFlight.delete(taskId);
    if (button) button.disabled = false;
  }
}
function renderHistory(data, append = false) {
  state.historySessionId = data.sessionId || data.session?.sessionId || state.historySessionId;
  state.historyItems = append ? [...(data.items || []), ...state.historyItems] : (data.items || []);
  state.historyTranscript = append && state.historyTranscript ? `${data.transcript || ''}\n\n────────\n\n${state.historyTranscript}` : (data.transcript || '(该会话暂无可见消息)');
  state.historyBeforeSeq = data.nextBeforeSeq ?? data.items?.[0]?.seq ?? null;
  state.lastHistoryRunning = Boolean(data.state?.running);
  const selectedOption = $('session-select').selectedOptions[0]?.textContent || '';
  const title = data.session?.title || (selectedOption ? selectedOption.split(' · ')[0] : '') || state.historySessionId || '对话记录';
  $('history-session-title').textContent = title;
  $('session-history-transcript').textContent = state.historyTranscript;
  $('older-history-button').disabled = !data.hasMore;
  const model = data.session?.model || data.session?.modelProvider || '';
  $('history-status').textContent = `会话 ${state.historySessionId || '-'} · ${state.historyItems.length} 条记录${model ? ` · 模型 ${model}` : ''}${data.state ? ` · ${data.state.running ? '运行中' : '空闲'}` : ''}`;
}
async function loadSessionHistory({ append = false, silent = false, switchView = true } = {}) {
  const target = $('target-select').value;
  const selected = $('session-select').value;
  const sessionId = selected && selected !== '__new__' ? selected : (append ? state.historySessionId : '');
  const title = sessionId ? '' : ($('session-title-input').value.trim() || (selected === '__new__' ? state.historyTitleFallback || '' : ''));
  if (!sessionId && !title) {
    if (!silent) $('history-status').textContent = '请先在下拉框选择历史对话，或输入对话标题（例如“云运动”）。';
    if (switchView) setRightView('session-history');
    return null;
  }
  const params = new URLSearchParams({ target, agent: currentAgentName(), limit: '120' });
  if (sessionId) params.set('sessionId', sessionId);
  if (title) params.set('title', title);
  if (append && state.historyBeforeSeq) params.set('beforeSeq', String(state.historyBeforeSeq));
  const data = await api(`/api/harness/history?${params.toString()}`);
  renderHistory(data, append);
  if (sessionId || data.sessionId) loadSessionState(sessionId || data.sessionId).catch(() => {});
  if (switchView) setRightView('session-history');
  return data;
}
async function loadSessionState(sessionId) {
  const sid = sessionId || ($('session-select').value !== '__new__' ? $('session-select').value : state.historySessionId);
  if (!sid) return;
  const params = new URLSearchParams({ target: $('target-select').value, agent: currentAgentName(), sessionId: sid });
  const data = await api(`/api/harness/state?${params.toString()}`);
  state.lastHistoryRunning = Boolean(data.running);
  const concise = currentAgentName() === 'dsh'
    ? { running: data.running, queue: data.state?.queue || [], pendingInput: data.state?.pendingInput || [], pendingQuestions: (data.pendingQuestions || []).slice(0, 5) }
    : { running: data.running, activeTasks: data.activeTasks || [], queue: data.queue || [], selectedModel: data.selectedModel || null };
  $('session-state-output').textContent = JSON.stringify(concise, null, 2).slice(0, 12_000);
  renderPendingQuestions(concise.pendingQuestions || []);
}
function renderPendingQuestions(groups) {
  const box = $('pending-questions-box');
  box.replaceChildren();
  for (const group of groups || []) {
    const card = el('div', { class: 'question-card' }, [
      el('h4', { text: `待回答 / 审批（${String(group.callId || '').slice(0, 10)}）` })
    ]);
    const selects = [];
    for (const q of group.questions || []) {
      const select = el('select');
      select.append(el('option', { value: '', text: `请选择：${q.question || q.id}` }));
      for (const opt of q.options || []) {
        const label = opt.label || String(opt);
        select.append(el('option', { value: label, text: label }));
      }
      const custom = el('input', { type: 'text', placeholder: '补充说明（可选）' });
      card.append(el('label', { text: q.question || q.id }), select, custom);
      selects.push({ id: q.id, select, custom });
    }
    const submit = el('button', { type: 'button', class: 'small-button', text: '提交回答' });
    submit.addEventListener('click', async () => {
      const answers = [];
      for (const row of selects) {
        const selected = row.select.value ? [row.select.value] : [];
        const customText = row.custom.value.trim();
        if (!selected.length && !customText) return;
        answers.push({ id: row.id, selected, ...(customText ? { custom: customText } : {}) });
      }
      submit.disabled = true;
      try {
        await api('/api/harness/questions/answer', {
          method: 'POST',
          body: JSON.stringify({ target: $('target-select').value, sessionId: state.historySessionId, callId: group.callId, answers })
        });
        card.textContent = '已提交回答';
        setTimeout(() => { loadSessionState().catch(() => {}); loadSessionHistory({ silent: true, switchView: false }).catch(() => {}); }, 800);
      } catch (error) { card.textContent = `回答失败：${error.message}`; }
    });
    card.append(submit);
    box.append(card);
  }
}
function startHistoryPolling(sessionId) {
  if (state.historyPollTimer) clearInterval(state.historyPollTimer);
  state.historyPollRounds = 0;
  state.historyPollTimer = setInterval(async () => {
    state.historyPollRounds += 1;
    try {
      const currentSid = $('session-select').value;
      if (sessionId && currentSid !== sessionId) return;
      await loadSessionHistory({ silent: true, switchView: false });
      await loadSessionState(sessionId);
      if ((state.historyPollRounds >= 4 && !state.lastHistoryRunning) || state.historyPollRounds >= 40) {
        clearInterval(state.historyPollTimer);
        state.historyPollTimer = null;
      }
    } catch {}
  }, 3000);
}

async function refreshStatus() {
  const data = await api('/api/status');
  state.status = data;
  renderDevices();
  syncAgentOptions();
  updateCwdPlaceholder();
}
async function refreshTasks() {
  const filter = $('status-filter').value;
  const data = await api(`/api/tasks?limit=80${filter ? `&status=${encodeURIComponent(filter)}` : ''}`);
  state.tasks = data.tasks || [];
  renderTaskList();
  if (state.selectedId) await refreshSelectedTask();
}
async function refreshSelectedTask() {
  if (!state.selectedId) return;
  const data = await api(`/api/tasks/${state.selectedId}`);
  state.selectedTask = data.task;
  renderDetail();
  if (state.watchTaskId === data.task.id && ['succeeded', 'failed', 'cancelled', 'timeout'].includes(data.task.status)) {
    state.watchTaskId = null;
    const ext = data.task.resultMeta?.externalSessionId || data.task.sessionId || '';
    await loadSessions().catch(() => {});
    if (ext) {
      ensureSessionOption(ext, data.task.prompt.slice(0, 40));
      $('session-select').value = ext;
      state.lastSessionSelection = ext;
      $('session-title-input').value = '';
    }
    $('form-message').textContent = data.task.status === 'succeeded'
      ? `回复已完成，可继续向当前选中的对话发送下一条消息。`
      : `本轮未成功（${data.task.status}）：${data.task.error || '查看输出详情'}`;
    loadSessionHistory({ silent: true, switchView: false }).catch(() => {});
  }
}
async function selectTask(id) {
  state.selectedId = id;
  renderTaskList();
  await refreshSelectedTask();
}
async function refreshAll() {
  if (state.busy || !token) return;
  state.busy = true;
  try {
    await refreshStatus();
    await refreshTasks();
    await ensureContextLoaded(false);
    if (!state.presetsLoaded) await loadPresets();
  } catch (error) {
    if (error.message !== 'Unauthorized') $('connection-badge').textContent = '连接异常';
  } finally {
    state.busy = false;
  }
}
for (const radio of document.querySelectorAll('input[name="kind"]')) {
  radio.addEventListener('change', (event) => {
    applyKindUi(event.target.value);
  });
}
$('target-select').addEventListener('change', () => {
  renderDevices();
  syncAgentOptions();
  updateCwdPlaceholder();
  if (state.sessionDebounceTimer) clearTimeout(state.sessionDebounceTimer);
  $('session-search-input').value = '';
  state.sessions = [];
  state.sessionsTotal = 0;
  state.sessionsHasMore = false;
  state.lastSessionSelection = '__new__';
  state.contextKey = '';
  $('session-select').replaceChildren(el('option', { value: '__new__', text: '新建对话（默认）' }));
  $('session-select').value = '__new__';
  $('session-title-input').value = '';
  ensureContextLoaded(true);
});
$('agent-select').addEventListener('change', () => {
  if (state.sessionDebounceTimer) clearTimeout(state.sessionDebounceTimer);
  $('session-search-input').value = '';
  state.sessions = [];
  state.sessionsTotal = 0;
  state.sessionsHasMore = false;
  state.lastSessionSelection = '__new__';
  state.contextKey = '';
  $('session-select').replaceChildren(el('option', { value: '__new__', text: '新建对话（默认）' }));
  $('session-select').value = '__new__';
  ensureContextLoaded(true);
});
$('tab-task-detail').addEventListener('click', () => setRightView('task'));
$('tab-session-history').addEventListener('click', () => setRightView('session-history'));
$('refresh-sessions-button').addEventListener('click', () => loadSessions());
$('load-models-button').addEventListener('click', () => loadModels());
$('model-select').addEventListener('change', () => applyReasoningDefaultForModel({ clearUnsupported: true }));
$('model-custom-input').addEventListener('change', () => applyReasoningDefaultForModel({ clearUnsupported: true }));
$('search-sessions-button').addEventListener('click', () => loadSessions());
$('session-search-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    if (state.sessionDebounceTimer) clearTimeout(state.sessionDebounceTimer);
    loadSessions();
  }
});
$('session-search-input').addEventListener('input', () => {
  if (state.sessionDebounceTimer) clearTimeout(state.sessionDebounceTimer);
  state.sessionDebounceTimer = setTimeout(() => {
    state.sessionDebounceTimer = null;
    loadSessions();
  }, 250);
});
$('session-select').addEventListener('change', () => {
  const select = $('session-select');
  if (select.value === '__load_more__') {
    const fallback = state.lastSessionSelection || '__new__';
    select.value = [...select.options].some((o) => o.value === fallback) ? fallback : '__new__';
    loadSessions({ append: true });
    return;
  }
  state.lastSessionSelection = select.value;
  if (select.value !== '__new__') {
    $('session-title-input').value = '';
    loadSessionHistory({ switchView: true }).catch((error) => { $('history-status').textContent = `加载失败：${error.message}`; });
  }
});
$('load-history-button').addEventListener('click', () => loadSessionHistory().catch((error) => { $('history-status').textContent = `加载失败：${error.message}`; }));
$('refresh-history-button').addEventListener('click', () => loadSessionHistory({ switchView: false }).catch(() => {}));
$('older-history-button').addEventListener('click', () => loadSessionHistory({ append: true, switchView: false }).catch(() => {}));
$('session-state-button').addEventListener('click', async () => {
  try {
    if ($('session-select').value === '__new__') await loadSessionHistory({ switchView: true });
    await loadSessionState();
    setRightView('session-history');
  } catch (error) { $('history-status').textContent = `状态查询失败：${error.message}`; }
});
$('cancel-session-button').addEventListener('click', async () => {
  const sid = $('session-select').value !== '__new__' ? $('session-select').value : state.historySessionId;
  if (!sid) { $('form-message').textContent = '请先选择要取消的会话'; return; }
  try {
    await api('/api/harness/cancel', { method: 'POST', body: JSON.stringify({ target: $('target-select').value, agent: currentAgentName(), sessionId: sid }) });
    $('form-message').textContent = '已请求取消该会话当前轮';
    setTimeout(() => { loadSessionHistory({ silent: true, switchView: false }).catch(() => {}); }, 1000);
  } catch (error) { $('form-message').textContent = `取消失败：${error.message}`; }
});
$('files-input').addEventListener('change', () => {
  const files = [...$('files-input').files];
  if (files.length) state.reusedFiles = [];
  renderFileSummary();
});
$('refresh-presets-button').addEventListener('click', () => loadPresets($('preset-select').value));
$('save-preset-button').addEventListener('click', async () => {
  const name = $('preset-name-input').value.trim();
  if (!name) { $('form-message').className = 'form-message error-text'; $('form-message').textContent = '请填写预设名称'; return; }
  const selectedVal = $('session-select').value;
  const payload = {
    name,
    target: $('target-select').value,
    kind: 'agent',
    agent: currentAgentName(),
    sessionId: selectedVal && selectedVal !== '__new__' && selectedVal !== '__load_more__' ? selectedVal : '',
    sessionTitle: selectedVal === '__new__' ? $('session-title-input').value.trim() : '',
    model: $('model-custom-input').value.trim() || $('model-select').value,
    modelProvider: $('provider-input').value.trim(),
    reasoningEffort: $('reasoning-effort-select').value,
    mode: $('delivery-mode-select').value,
    cwd: $('cwd-input').value.trim(),
    timeoutSec: Number($('timeout-input').value) || 900
  };
  try {
    const data = await api('/api/presets', { method: 'POST', body: JSON.stringify(payload) });
    $('preset-name-input').value = '';
    await loadPresets(data.preset.id);
    $('preset-select').value = data.preset.id;
    $('form-message').className = 'form-message';
    $('form-message').textContent = `${data.updated ? '已更新' : '已保存'}预设“${data.preset.name}”（不含附件和密钥）。`;
  } catch (error) {
    $('form-message').className = 'form-message error-text';
    $('form-message').textContent = `保存预设失败：${error.message}`;
  }
});
$('apply-preset-button').addEventListener('click', async () => {
  const preset = state.presets.find((p) => p.id === $('preset-select').value);
  if (!preset) { $('form-message').textContent = '请先选择一个预设'; return; }
  try {
    await applyParamsToForm(preset, { preservePrompt: true, clearAttachments: true, message: `已应用预设“${preset.name}”（尚未执行，未附带文件）。` });
  } catch (error) {
    $('form-message').className = 'form-message error-text';
    $('form-message').textContent = `应用预设失败：${error.message}`;
  }
});
$('delete-preset-button').addEventListener('click', async () => {
  const preset = state.presets.find((p) => p.id === $('preset-select').value);
  if (!preset) { $('form-message').textContent = '请先选择要删除的预设'; return; }
  if (!window.confirm(`确认删除预设“${preset.name}”？`)) return;
  try {
    await api(`/api/presets/${preset.id}`, { method: 'DELETE' });
    await loadPresets('');
    $('form-message').textContent = `已删除预设“${preset.name}”。`;
  } catch (error) {
    $('form-message').className = 'form-message error-text';
    $('form-message').textContent = `删除预设失败：${error.message}`;
  }
});
$('apply-permission-button').addEventListener('click', async () => {
  const sid = $('session-select').value !== '__new__' ? $('session-select').value : state.historySessionId;
  if (!sid) { $('form-message').textContent = '请先选择要设置权限的 DSH 会话'; return; }
  try {
    await api('/api/harness/permissions', { method: 'POST', body: JSON.stringify({ target: $('target-select').value, sessionId: sid, preset: $('permission-select').value }) });
    $('form-message').textContent = `已将会话权限预设设为 ${$('permission-select').value}`;
    loadSessionState(sid).catch(() => {});
  } catch (error) { $('form-message').textContent = `权限设置失败：${error.message}`; }
});
$('status-filter').addEventListener('change', () => refreshTasks().catch(() => {}));
$('header-refresh').addEventListener('click', () => refreshAll());
$('logout-button').addEventListener('click', () => {
  sessionStorage.removeItem(SESSION_KEY);
  token = '';
  showAuth('已清除本页访问密钥。');
});
$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  token = $('access-key-input').value.trim();
  if (!token) return;
  try {
    await api('/api/status');
    sessionStorage.setItem(SESSION_KEY, token);
    $('access-key-input').value = '';
    hideAuth();
    await refreshAll();
  } catch (error) {
    if (error.message !== 'Unauthorized') showAuth(`连接失败：${error.message}`);
  }
});
$('task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const formMessage = $('form-message');
  formMessage.className = 'form-message';
  formMessage.textContent = '';
  $('run-button').disabled = true;
  $('run-button').setAttribute('aria-busy', 'true');
  try {
    if (state.kind === 'command') {
      const payload = {
        target: $('target-select').value, kind: 'command', command: $('command-input').value,
        cwd: $('cwd-input').value.trim() || undefined,
        timeoutSec: Number($('timeout-input').value) || undefined
      };
      payload.idempotencyKey = formSubmissionKey(payload);
      const data = await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 30_000 });
      state.pendingSubmission = null;
      formMessage.textContent = `命令已提交，任务 ID：${data.task.id}`;
      $('command-input').value = '';
      setRightView('task');
      await refreshTasks();
      await selectTask(data.task.id);
      return;
    }
    const fileIds = (state.reusedFiles || []).map((f) => f.fileId).filter(Boolean);
    const selectedFiles = [...$('files-input').files];
    if (selectedFiles.length) {
      const signature = selectedFiles.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join('|');
      let uploadedIds = state.pendingUploads?.signature === signature ? state.pendingUploads.fileIds : null;
      if (!uploadedIds) {
        const fd = new FormData();
        for (const file of selectedFiles) fd.append('files', file, file.name);
        const uploaded = await api('/api/files', { method: 'POST', body: fd, timeoutMs: 120_000 });
        uploadedIds = (uploaded.files || []).map((file) => file.fileId).filter(Boolean);
        state.pendingUploads = { signature, fileIds: uploadedIds };
      }
      fileIds.push(...uploadedIds);
    }
    const selectedVal = $('session-select').value;
    const sessionId = selectedVal && selectedVal !== '__new__' ? selectedVal : '';
    const body = {
      target: $('target-select').value,
      agent: currentAgentName(),
      sessionId,
      sessionTitle: sessionId ? '' : $('session-title-input').value.trim(),
      text: $('prompt-input').value,
      mode: $('delivery-mode-select').value,
      model: $('model-custom-input').value.trim() || $('model-select').value,
      modelProvider: $('provider-input').value.trim(),
      reasoningEffort: $('reasoning-effort-select').value || undefined,
      files: fileIds,
      cwd: $('cwd-input').value.trim() || undefined,
      timeoutSec: Number($('timeout-input').value) || 900
    };
    body.idempotencyKey = formSubmissionKey(body);
    const data = await api('/api/harness/messages', { method: 'POST', body: JSON.stringify(body), timeoutMs: 30_000 });
    state.pendingSubmission = null;
    state.pendingUploads = null;
    $('prompt-input').value = '';
    $('files-input').value = '';
    state.reusedFiles = [];
    renderFileSummary();
    if (data.taskId) {
      state.watchTaskId = data.taskId;
      const warningText = warningSummary(data.task?.warnings);
      formMessage.textContent = `已提交（${data.mode === 'steer' ? '插队' : '排队'}），任务 ID：${data.taskId}。完成后会自动选中对应会话。${warningText ? ` ${warningText}` : ''}`;
      setRightView('task');
      await refreshTasks();
      await selectTask(data.taskId);
    } else {
      const sid = data.sessionId || sessionId;
      ensureSessionOption(sid, `DSH 会话 ${String(sid).slice(0, 8)}`);
      if (sid) {
        $('session-select').value = sid;
        state.lastSessionSelection = sid;
      }
      $('session-title-input').value = '';
      formMessage.textContent = `已发送到 DSH 会话（${data.mode || body.mode}）${sid ? `：${sid}` : ''}，右侧自动刷新回复。`;
      setRightView('session-history');
      await loadSessionHistory({ silent: true, switchView: true }).catch(() => {});
      if (sid) startHistoryPolling(sid);
    }
  } catch (error) {
    formMessage.className = 'form-message error-text';
    formMessage.textContent = `提交失败：${apiErrorText(error)}`;
  } finally {
    $('run-button').disabled = false;
    $('run-button').removeAttribute('aria-busy');
  }
});
$('cancel-button').addEventListener('click', async () => {
  if (!state.selectedId) return;
  try {
    await api(`/api/tasks/${state.selectedId}/cancel`, { method: 'POST' });
    await refreshTasks();
    await refreshSelectedTask();
  } catch (error) {
    $('detail-error').hidden = false;
    $('detail-error').textContent = `取消失败：${error.message}`;
  }
});
$('copy-id-button').addEventListener('click', async () => {
  if (state.selectedId) await copyText(state.selectedId);
});
$('copy-final-answer-button').addEventListener('click', async () => {
  const answer = state.selectedTask?.finalAnswer?.trim();
  if (!answer) return;
  const label = $('copy-final-answer-label');
  const ok = await copyText(answer);
  label.textContent = ok ? '已复制' : '复制失败';
  if (state.finalAnswerCopiedTimer) clearTimeout(state.finalAnswerCopiedTimer);
  state.finalAnswerCopiedTimer = setTimeout(() => {
    label.textContent = '复制最终回复';
    state.finalAnswerCopiedTimer = null;
  }, 1600);
});
mountIcons();
renderDevices();
if (!token) showAuth();
else refreshAll();
setInterval(refreshAll, 1800);
