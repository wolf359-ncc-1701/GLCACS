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
  busy: false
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
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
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
  if (!task) {
    setBadge($('detail-status'), '空闲', 'neutral');
    $('detail-title').textContent = '未选择任务';
    $('detail-meta').replaceChildren();
    $('detail-input-wrap').hidden = true;
    $('task-output').textContent = '选择左侧任务或提交新任务查看结果。';
    $('detail-error').hidden = true;
    return;
  }
  setBadge($('detail-status'), STATUS_TEXT[task.status] || task.status, task.status);
  $('detail-title').textContent = `${task.deviceId || task.target} · ${task.id}`;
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
  const stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 80;
  pre.textContent = task.output || (task.status === 'queued' ? '任务正在排队…' : '等待输出…');
  if (stick) pre.scrollTop = pre.scrollHeight;
  $('detail-error').hidden = !task.error;
  $('detail-error').textContent = task.error || '';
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
    $('prompt-field').hidden = state.kind !== 'agent';
    $('command-field').hidden = state.kind !== 'command';
    $('timeout-input').value = state.kind === 'agent' ? '900' : '120';
  });
}
$('target-select').addEventListener('change', () => {
  renderDevices();
  syncAgentOptions();
  updateCwdPlaceholder();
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
  const payload = {
    target: $('target-select').value,
    kind: state.kind,
    agent: state.kind === 'agent' ? $('agent-select').value : undefined,
    prompt: state.kind === 'agent' ? $('prompt-input').value.trim() : undefined,
    command: state.kind === 'command' ? $('command-input').value : undefined,
    cwd: $('cwd-input').value.trim() || undefined,
    timeoutSec: Number($('timeout-input').value) || undefined
  };
  $('run-button').disabled = true;
  try {
    const data = await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
    formMessage.textContent = `任务已提交，任务 ID：${data.task.id}`;
    if (state.kind === 'agent') $('prompt-input').value = '';
    else $('command-input').value = '';
    await refreshTasks();
    await selectTask(data.task.id);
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
  if (state.selectedId) await navigator.clipboard?.writeText(state.selectedId);
});
mountIcons();
renderDevices();
if (!token) showAuth();
else refreshAll();
setInterval(refreshAll, 1800);
