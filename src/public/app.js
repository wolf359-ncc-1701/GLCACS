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
  finalAnswerCopiedTimer: null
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
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  if (response.status === 401) {
    sessionStorage.removeItem(SESSION_KEY);
    showAuth('访问密钥无效，请重新输入。');
    throw new Error('Unauthorized');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `HTTP ${response.status}`);
  return data;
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
function renderTaskList() {
  const list = $('task-list');
  list.replaceChildren();
  if (!state.tasks.length) {
    list.append(el('div', { class: 'empty-list', text: '暂无任务' }));
    return;
  }
  for (const task of state.tasks) {
    const preview = task.kind === 'command' ? task.command : (task.prompt || '');
    const row = el('button', {
      type: 'button',
      class: `task-row${task.id === state.selectedId ? ' selected' : ''}`,
      'data-task-id': task.id
    }, [
      el('div', { class: 'task-row-top' }, [
        el('span', { class: 'task-id', text: task.id }),
        el('span', { class: `status-pill ${task.status}`, text: STATUS_TEXT[task.status] || task.status })
      ]),
      el('div', { class: 'task-preview', text: `${task.deviceId || task.target} · ${preview}` }),
      el('div', { class: 'task-time', text: `${task.kind === 'command' ? '命令' : (task.agent || 'agent')} · ${formatTime(task.createdAt)}` })
    ]);
    row.addEventListener('click', () => selectTask(task.id));
    list.append(row);
  }
}
function renderDetail() {
  const task = state.selectedTask;
  $('cancel-button').hidden = !task || !['queued', 'running'].includes(task.status);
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
    const waiting = task.status === 'queued' || task.status === 'running';
    if (waiting) {
      finalPre.hidden = false;
      finalPre.textContent = '任务执行中，完成后会在这里显示最终答复…';
      finalEmpty.hidden = true;
      finalSource.textContent = '';
      copyFinal.disabled = true;
    } else if (answer) {
      finalPre.hidden = false;
      finalPre.textContent = answer;
      finalEmpty.hidden = true;
      finalSource.textContent = task.finalAnswerSource && task.finalAnswerSource !== 'none' ? `来源：${task.finalAnswerSource}` : '';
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
  $('detail-error').textContent = task.error || '';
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
    select.append(option);
  }
}
async function loadSessions() {
  const target = $('target-select').value;
  if (!target) return;
  const agent = currentAgentName();
  const query = $('session-search-input').value.trim();
  const select = $('session-select');
  const previous = select.value || '__new__';
  try {
    const data = await api(`/api/harness/sessions?target=${encodeURIComponent(target)}&agent=${encodeURIComponent(agent)}&query=${encodeURIComponent(query)}&limit=80`);
    state.sessions = data.items || [];
    select.replaceChildren(el('option', { value: '__new__', text: '新建对话（默认）' }));
    for (const item of state.sessions) {
      const shortId = String(item.sessionId || '').slice(0, 8);
      const flags = item.running ? ' [运行中]' : '';
      select.append(el('option', { value: item.sessionId, text: `${item.title || shortId}${flags} · ${shortId}` }));
    }
    if ([...select.options].some((o) => o.value === previous)) select.value = previous;
    $('session-count-label').textContent = `共匹配 ${data.total ?? state.sessions.length} 个历史对话${query ? `（关键词：${query}）` : ''}`;
  } catch (error) {
    $('session-count-label').textContent = `历史对话未加载：${error.message}`;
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
  } catch (error) {
    $('model-select').replaceChildren(el('option', { value: '', text: `模型加载失败：${error.message}` }));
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
  } catch (error) {
    if (error.message !== 'Unauthorized') $('connection-badge').textContent = '连接异常';
  } finally {
    state.busy = false;
  }
}
for (const radio of document.querySelectorAll('input[name="kind"]')) {
  radio.addEventListener('change', (event) => {
    state.kind = event.target.value;
    $('agent-field').hidden = state.kind !== 'agent';
    $('session-controls').hidden = state.kind !== 'agent';
    $('prompt-field').hidden = state.kind !== 'agent';
    $('command-field').hidden = state.kind !== 'command';
    $('timeout-input').value = state.kind === 'agent' ? '900' : '120';
    $('run-button').querySelector('span').textContent = state.kind === 'command' ? '运行命令' : '发送 / 运行消息';
  });
}
$('target-select').addEventListener('change', () => {
  renderDevices();
  syncAgentOptions();
  updateCwdPlaceholder();
  $('session-select').value = '__new__';
  $('session-title-input').value = '';
  ensureContextLoaded(true);
});
$('agent-select').addEventListener('change', () => {
  $('session-select').value = '__new__';
  ensureContextLoaded(true);
});
$('tab-task-detail').addEventListener('click', () => setRightView('task'));
$('tab-session-history').addEventListener('click', () => setRightView('session-history'));
$('refresh-sessions-button').addEventListener('click', () => ensureContextLoaded(true));
$('load-models-button').addEventListener('click', () => loadModels());
$('search-sessions-button').addEventListener('click', () => loadSessions());
$('session-search-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); loadSessions(); }
});
$('session-select').addEventListener('change', () => {
  if ($('session-select').value !== '__new__') {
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
  $('file-summary').textContent = files.length ? `已选择 ${files.length} 个文件：${files.slice(0, 3).map((f) => f.name).join('、')}${files.length > 3 ? '…' : ''}` : '';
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
  try {
    if (state.kind === 'command') {
      const payload = { target: $('target-select').value, kind: 'command', command: $('command-input').value, cwd: $('cwd-input').value.trim() || undefined, timeoutSec: Number($('timeout-input').value) || undefined };
      const data = await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
      formMessage.textContent = `命令已提交，任务 ID：${data.task.id}`;
      $('command-input').value = '';
      setRightView('task');
      await refreshTasks();
      await selectTask(data.task.id);
      return;
    }
    const fileIds = [];
    const selectedFiles = [...$('files-input').files];
    if (selectedFiles.length) {
      const fd = new FormData();
      for (const file of selectedFiles) fd.append('files', file, file.name);
      const uploaded = await api('/api/files', { method: 'POST', body: fd });
      for (const f of uploaded.files || []) fileIds.push(f.fileId);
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
      files: fileIds,
      cwd: $('cwd-input').value.trim() || undefined,
      timeoutSec: Number($('timeout-input').value) || 900
    };
    const data = await api('/api/harness/messages', { method: 'POST', body: JSON.stringify(body) });
    $('prompt-input').value = '';
    $('files-input').value = '';
    $('file-summary').textContent = '';
    if (data.taskId) {
      state.watchTaskId = data.taskId;
      formMessage.textContent = `已提交（${data.mode === 'steer' ? '插队' : '排队'}），任务 ID：${data.taskId}。完成后会自动选中对应会话。`;
      setRightView('task');
      await refreshTasks();
      await selectTask(data.taskId);
    } else {
      const sid = data.sessionId || sessionId;
      ensureSessionOption(sid, `DSH 会话 ${String(sid).slice(0, 8)}`);
      if (sid) $('session-select').value = sid;
      $('session-title-input').value = '';
      formMessage.textContent = `已发送到 DSH 会话（${data.mode || body.mode}）${sid ? `：${sid}` : ''}，右侧自动刷新回复。`;
      setRightView('session-history');
      await loadSessionHistory({ silent: true, switchView: true }).catch(() => {});
      if (sid) startHistoryPolling(sid);
    }
  } catch (error) {
    formMessage.className = 'form-message error-text';
    formMessage.textContent = `提交失败：${error.message}`;
  } finally {
    $('run-button').disabled = false;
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
