import { mountIcons } from './lucide-subset.js';
const $ = (id) => document.getElementById(id);
import { drawDiagram } from './diagram.js';
let shell = null,
  token = '';
const phone = () => shell?.data.role !== 'admin';
const state = {
  historySeq: 0,
  routeSeq: 0,
  phoneSeq: 0,
  submitting: false,
  draftSeq: 0,
  phoneReplyTo: null,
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
  pendingUploads: null,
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
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  let response;
  try {
    response = await fetch(path, {
      ...fetchOptions,
      signal: controller?.signal || externalSignal,
      headers: {
        ...(fetchOptions.body && !(fetchOptions.body instanceof FormData)
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(fetchOptions.headers || {}),
      },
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
    shell.signOut();
    throw new Error('Unauthorized');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || `HTTP ${response.status}`);
    error.code = data.error?.code || `http_${response.status}`;
    error.suggestion =
      data.error?.suggestion ||
      (response.status === 503 ? '服务暂时不可用，按钮已恢复，可直接重试并使用同一幂等键。' : '');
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
  try {
    ok = document.execCommand('copy');
  } catch {}
  area.remove();
  return ok;
}

function setBadge(node, text, cls) {
  node.textContent = text;
  node.className = `status-pill ${cls}`;
}
const STATUS_TEXT = {
  online: '在线',
  offline: '离线',
  queued: '排队中',
  running: '运行中',
  waiting_human: '等待人工',
  recovering: '恢复中',
  unknown: '状态未知',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  timeout: '超时',
};
function deviceIcon(device) {
  const p = `${device.platform || ''} ${device.id || ''}`.toLowerCase();
  if (p.includes('android') || p.includes('dn2101') || p.includes('phone')) return 'smartphone';
  if (p.includes('darwin') || p.includes('mac')) return 'laptop';
  return 'monitor';
}
function currentDevice() {
  const id = $('target-select').value;
  return state.status.devices.find((d) => d.id === id) || state.status.devices[0];
}
const deviceLabel = (d) => (d.label || d.id).replace(/^Android\s*\(DSH Go\)$/i, 'Android');
const agentLabels = { agy: 'AGY CLI', 'agy-app': 'AGY App', codex: 'Codex', dsh: 'DSH Go' };
const profile = () => currentDevice()?.profiles?.find((p) => p.name === $('agent-select').value);
const agentLabel = (p) => agentLabels[p?.name] || p?.label || p?.name || '智能体';
const available = (p) => !!(p?.available || p?.pipeAlive);
const context = () => [$('target-select').value, currentAgentName()].join(':');
const active = () => shell?.canChat && !$('direct').hidden && !document.hidden;
function syncAgentOptions(preferred = '') {
  const select = $('agent-select');
  const previous = preferred || select.value;
  const profiles = (currentDevice()?.profiles || []).filter(
    (p) => p.name && (!phone() || agentLabels[p.name])
  );
  const usable = profiles.filter(available);
  select.replaceChildren(...profiles.map((p) => el('option', { value: p.name, text: agentLabel(p) })));
  const keep = profiles.find((p) => p.name === previous && (available(p) || p.historyAvailable || preferred));
  select.value = keep?.name || usable[0]?.name || profiles[0]?.name || '';
  const choices = $('channels');
  choices.replaceChildren();
  for (const p of profiles) {
    const label = agentLabel(p);
    const button = el(
      'button',
      {
        type: 'button',
        'data-channel': p.name,
        title: p.reason || label,
        'aria-pressed': String(state.kind === 'agent' && select.value === p.name),
        ...(available(p) || p.historyAvailable ? {} : { disabled: 'disabled' }),
      },
      [label + (available(p) ? '' : p.historyAvailable ? ' · 只读' : ' · 离线')]
    );
    button.onclick = () => {
      if (state.kind === 'agent' && select.value === p.name) return;
      select.value = p.name;
      applyKindUi('agent');
      resetRoute();
      syncAgentOptions(p.name);
      ensureContextLoaded(true);
    };
    choices.append(button);
  }
  if (!phone()) {
    const term = el(
      'button',
      { type: 'button', 'data-channel': 'command', 'aria-pressed': String(state.kind === 'command') },
      [icon('terminal'), '终端命令']
    );
    term.onclick = () => {
      if (state.kind === 'command') return;
      applyKindUi('command');
      resetRoute();
      syncAgentOptions();
    };
    choices.append(term);
  }
  if (!choices.childElementCount) choices.append(el('span', { class: 'muted', text: '没有可用的智能体' }));
  mountIcons(choices);
  syncControls();
}

function syncControls() {
  const phoneMode = phone(),
    dev = currentDevice(),
    p = profile(),
    command = state.kind === 'command';
  const app = p?.name === 'agy-app',
    cli = p?.name === 'agy';
  const continued = !!state.phoneReplyTo || $('session-select').value !== '__new__';
  const dsh = !command && dev?.online && p?.name === 'dsh';
  const warning =
    dsh && state.dshStatus !== 'ready'
      ? !available(p)
        ? 'pairing_required'
        : state.dshStatus || 'checking'
      : '';
  $('app-readiness').hidden = !warning;
  $('app-warning').textContent = readinessText[warning] || '';
  $('retry-app').hidden = warning === 'checking';
  const blocked =
    !dev?.online || shell?.data.paused || (!command && !available(p)) || (phoneMode && command) || !!warning;
  const waiting = phoneMode ? state.phonePending : state.watchTaskId && !continued && state.kind === 'agent';
  $('run-button').disabled = !!blocked || state.submitting || !!waiting;
  $('run-button').title = waiting ? '等待当前回合。需要另开会话可选“新对话”。' : '';
  $('options').hidden = phoneMode;
  $('agent-options').hidden = command;
  $('session-controls').hidden = command;
  $('prompt-field').hidden = command;
  $('command-field').hidden = !command;
  $('attach').hidden = command;
  $('run-button').querySelector('span').textContent = command ? '执行' : '发送';
  $('new-thread').hidden = command;
  $('tab-task-detail').disabled = !state.selectedId;
  $('tab-session-history').hidden = command;
  $('tab-session-history').disabled = !continued && !$('session-title-input').value.trim();
  $('session-count-label').title = $('session-count-label').textContent;
  $('model-select').disabled = app && continued;
  $('model-custom-input').disabled = app && continued;
  $('reasoning-effort-select').hidden = app;
  $('cwd-input').disabled = !command && app;
  $('cwd-input').closest('div').hidden = !command && app;
  $('provider-field').hidden = app || cli;
  $('delivery-mode-select').options[1].textContent = app ? '优先排队' : '插队';
  $('cancel-session-button').textContent = app ? '停止跟踪' : '取消当前轮';
  $('cancel-button').ariaLabel = $('cancel-button').title =
    state.selectedTask?.agent === 'agy-app' ? '停止跟踪（App 仍可继续执行）' : '取消选中任务';
  for (const opt of $('reasoning-effort-select').options)
    opt.hidden = cli && ['minimal', 'ultra'].includes(opt.value);
  $('channel-note').textContent = app
    ? continued
      ? 'App 续聊沿用原模型。停止跟踪不会中断本机 App。'
      : 'App 使用原生工作区。指定目录请选 AGY CLI。'
    : !phoneMode && $('model-custom-input').value.trim()
      ? '指定模型 · ' + $('model-custom-input').value.trim()
      : '';
  const sid = $('session-select').value;
  const title =
    state.sessions.find((item) => item.sessionId === sid)?.title ||
    $('session-select').selectedOptions[0]?.textContent;
  const caption = command
    ? '终端命令'
    : phone() && state.phoneReplyTo
      ? '继续当前对话'
      : continued
        ? title || '继续对话'
        : $('session-title-input').value.trim() || '新建对话';
  $('thread-caption').textContent = caption;
  $('thread-caption').title = caption;
  $('standby-title').textContent = dev?.label
    ? deviceLabel(dev) + '　/　' + (command ? '终端' : agentLabel(p))
    : '等待设备';
  $('standby-copy').textContent = shell?.data.paused
    ? '已暂停派发'
    : !dev?.online
      ? '设备离线，请切换在线设备。'
      : !command && !available(p)
        ? '该智能体尚未就绪。'
        : command
          ? '命令将在所选设备上执行。'
          : phoneMode
            ? '直接发送消息，或从跨端委托安排多台设备。'
            : '直接输入消息，或选择一条历史对话继续。';
  if (warning && !shell?.data.paused) {
    $('standby-copy').textContent =
      warning === 'checking' ? '正在核对本机连接。' : '消息草稿会保留，恢复连接后手动发送。';
  }
  $('route-label').textContent = dev?.id || 'NO DEVICE';
  $('route-state').textContent = blocked ? 'STANDBY' : command ? 'TERMINAL READY' : 'LINK READY';
  $('standby').classList.toggle('blocked', blocked);
  drawDiagram($('system-diagram'), state.status.devices, dev?.id);
}

function renderDevices() {
  const select = $('target-select');
  const previous = select.value;
  const devices = state.status.devices;
  select.replaceChildren(
    ...devices.map((device) => el('option', { value: device.id, text: device.label || device.id }))
  );
  select.value =
    devices.find((d) => d.id === previous)?.id || devices.find((d) => d.online)?.id || devices[0]?.id || '';
  const list = $('device-list');
  list.replaceChildren();
  for (const device of devices) {
    const selected = select.value === device.id;
    const card = el(
      'button',
      {
        type: 'button',
        class: 'device-card' + (selected ? ' selected' : ''),
        'data-device-id': device.id,
        title: device.id + ' · ' + (device.online ? '在线' : '离线'),
        'aria-pressed': String(selected),
      },
      [
        icon(deviceIcon(device)),
        el('span', {
          class: 'device-name',
          text: deviceLabel(device),
        }),
        el('span', {
          class: 'diode ' + (device.online ? 'online' : 'offline'),
          'aria-label': device.online ? '在线' : '离线',
        }),
      ]
    );
    card.onclick = () => {
      if (select.value === device.id) return;
      select.value = device.id;
      select.dispatchEvent(new Event('change'));
    };
    list.append(card);
  }
  $('online-summary').textContent = (state.status.onlineCount || 0) + ' / ' + devices.length + ' 在线';
  setBadge(
    $('connection-badge'),
    (state.status.onlineCount || 0) + ' 台在线',
    state.status.onlineCount ? 'online' : 'offline'
  );
  mountIcons(list);
}
function closeIndex() {
  $('desk').classList.remove('show-index');
  $('toggle-index').setAttribute('aria-expanded', 'false');
}
function browse(jobs) {
  $('browse-tasks').setAttribute('aria-pressed', String(jobs));
  $('browse-sessions').setAttribute('aria-pressed', String(!jobs));
  $('dialog-index').hidden = jobs;
  $('job-index').hidden = !jobs;
}
function drawSessions() {
  const node = $('session-list');
  node.replaceChildren();
  for (const s of state.sessions) {
    const chosen = s.sessionId === $('session-select').value;
    const caption = s.title || s.sessionId;
    const row = el(
      'button',
      {
        type: 'button',
        class: 'session-row',
        'aria-pressed': String(chosen),
        title: caption,
        'data-thread': s.sessionId,
      },
      [
        el('span', { class: 'session-title', text: caption }),
        el('span', {
          class: 'session-info',
          text: [
            s.running ? '运行中' : '',
            s.updatedAt ? formatTime(s.updatedAt) : '',
            s.sessionId.slice(0, 8),
          ]
            .filter(Boolean)
            .join('  ·  '),
        }),
      ]
    );
    row.onclick = () => {
      if (state.kind === 'command') {
        applyKindUi('agent');
        syncAgentOptions();
      }
      $('session-select').value = s.sessionId;
      $('session-select').dispatchEvent(new Event('change'));
      closeIndex();
    };
    node.append(row);
  }
  if (!node.childElementCount)
    node.append(
      el('p', { class: 'empty-list', text: phone() ? '没有预先绑定的会话，可直接新建。' : '没有匹配的对话' })
    );
  $('more-sessions').hidden = !state.sessionsHasMore;
  $('more-sessions').textContent = '加载更多　' + state.sessions.length + ' / ' + state.sessionsTotal;
  syncControls();
}
function clearReadout() {
  state.historySeq++;
  state.historyItems = [];
  state.historyTranscript = '';
  state.historySessionId = '';
  state.historyBeforeSeq = null;
  state.watchTaskId = null;
  state.selectedId = null;
  state.selectedTask = null;
  state.phoneId = null;
  state.phoneReplyTo = null;
  state.phonePending = false;
  state.draftSeq++;
  state.phoneSeq++;
  state.phoneRevision = null;
  state.pendingPhone = null;
  state.pendingSubmission = null;
  clearInterval(state.historyPollTimer);
  $('session-history-transcript').textContent = '';
  $('session-state-output').textContent = '';
  $('pending-questions-box').replaceChildren();
  $('phone-result').replaceChildren();
  $('form-message').textContent = '';
  setRightView('standby');
}
function resetRoute() {
  clearTimeout(state.sessionDebounceTimer);
  state.sessionSearchController?.abort();
  state.sessionSearchSeq++;
  state.routeSeq++;
  state.dshStatus = null;
  state.probe = null;
  state.nextProbe = 0;
  state.contextKey = '';
  state.sessions = [];
  state.sessionsTotal = 0;
  state.sessionsHasMore = false;
  state.models = [];
  state.lastSessionSelection = '__new__';
  state.reusedFiles = [];
  state.pendingUploads = null;
  $('files-input').value = '';
  renderFileSummary();
  for (const key of [
    'session-title-input',
    'session-search-input',
    'model-custom-input',
    'provider-input',
    'reasoning-effort-select',
    'cwd-input',
  ])
    $(key).value = '';
  $('delivery-mode-select').value = 'queue';
  $('model-select').replaceChildren(el('option', { value: '', text: '默认模型' }));
  $('session-count-label').textContent = '';
  clearReadout();
  renderSessionOptions('__new__');
  browse(state.kind === 'command' || (phone() && !shell.data.policy?.sessions?.length));
  closeIndex();
}

function updateCwdPlaceholder() {
  const device = currentDevice();
  $('cwd-input').placeholder =
    device?.defaultCwd || (device?.id === 'dn2101' ? '/data/data/com.termux/files/home' : '默认目录');
}
function formatTime(value) {
  if (!value) return '-';
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
}
function formatPerformance(performance) {
  const labels = [
    ['processLaunch', '进程启动'],
    ['processReady', '进程就绪'],
    ['authConfigLoaded', '认证/配置'],
    ['firstEvent', '首个事件'],
    ['firstTool', '首个工具'],
    ['completed', '完成'],
  ];
  return labels
    .filter(([key]) => Number.isFinite(performance?.stages?.[key]))
    .map(([key, label]) => `${label} ${performance.stages[key]}ms`)
    .join(' · ');
}
function renderTaskList() {
  const list = $('task-list');
  const signature = JSON.stringify([
    state.selectedId,
    ...state.rerunInFlight,
    state.tasks.map((t) => [t.id, t.status, t.errorCode, t.sessionId]),
  ]);
  if (state.listKey === signature) return;
  state.listKey = signature;
  list.replaceChildren();
  if (!state.tasks.length) {
    list.append(el('div', { class: 'empty-list', text: '暂无任务' }));
    return;
  }
  for (const task of state.tasks) {
    const preview = task.kind === 'command' ? task.command : task.prompt || '';
    const selected = task.id === state.selectedId;
    const row = el(
      'button',
      {
        type: 'button',
        class: `task-row${selected ? ' selected' : ''}`,
        'data-task-id': task.id,
      },
      [
        el('div', { class: 'task-row-top' }, [
          el('span', { class: 'task-id', text: task.id }),
          el('span', { class: `status-pill ${task.status}`, text: STATUS_TEXT[task.status] || task.status }),
        ]),
        el('div', { class: 'task-preview', text: `${task.deviceId || task.target} · ${preview}` }),
        el('div', {
          class: 'task-time',
          text: `${task.kind === 'command' ? '命令' : task.agent || 'agent'} · ${formatTime(task.createdAt)}${task.errorCode ? ` · ${task.errorCode}` : ''}`,
        }),
      ]
    );
    row.addEventListener('click', () => selectTask(task.id));
    const reuseButton = el('button', {
      type: 'button',
      class: 'task-action',
      'data-action': 'reuse',
      'aria-label': `复用任务 ${task.id} 参数`,
      text: '复用参数',
    });
    reuseButton.addEventListener('click', (event) => {
      event.stopPropagation();
      reuseTask(task.id).catch((error) => {
        $('form-message').className = 'form-message error-text';
        $('form-message').textContent = `复用失败：${error.message}`;
      });
    });
    const rerunButton = el('button', {
      type: 'button',
      class: 'task-action',
      'data-action': 'rerun',
      'aria-label': `一键重跑任务 ${task.id}`,
      text: '一键重跑',
      ...(state.rerunInFlight.has(task.id) ? { disabled: 'disabled' } : {}),
    });
    rerunButton.addEventListener('click', (event) => {
      event.stopPropagation();
      rerunTask(task.id, rerunButton);
    });
    const item = el('div', { class: `task-list-item${selected ? ' selected' : ''}` }, [
      row,
      el('div', { class: 'task-row-actions' }, [reuseButton, rerunButton]),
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
      finalPre.textContent =
        task.status === 'waiting_human'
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
      finalSource.textContent =
        task.finalAnswerSource && task.finalAnswerSource !== 'none'
          ? `${sourcePrefix}来源：${task.finalAnswerSource}`
          : '';
      copyFinal.disabled = false;
    } else {
      finalPre.hidden = true;
      finalPre.textContent = '';
      finalEmpty.hidden = false;
      finalEmpty.textContent =
        task.status === 'succeeded'
          ? '未能可靠提取最终答复，请展开下方过程日志查看原文。'
          : `任务状态为“${STATUS_TEXT[task.status] || task.status}”，没有最终答复。`;
      finalSource.textContent = '';
      copyFinal.disabled = true;
    }
  }
  const eventCount = Array.isArray(task.events) ? task.events.length : 0;
  processMeta.textContent = eventCount
    ? `${eventCount} 个结构化事件${task.output ? ` · ${task.output.length} 字符原文` : ''}`
    : task.output
      ? `${task.output.length} 字符原文`
      : '';
  const meta = $('detail-meta');
  meta.replaceChildren();
  const sessionId = task.resultMeta?.externalSessionId || task.sessionId || '';
  const pairs = [
    ['设备', task.deviceLabel || task.deviceId],
    ['类型', task.kind === 'command' ? '终端命令' : `智能体 / ${task.agent || '默认'}`],
    ['创建时间', formatTime(task.createdAt)],
    ['完成时间', formatTime(task.finishedAt)],
    ['退出码', task.exitCode === null || task.exitCode === undefined ? '-' : String(task.exitCode)],
    ['超时上限', `${task.timeoutSec} 秒`],
  ];
  if (sessionId) pairs.push(['外部会话', sessionId]);
  const performanceText = formatPerformance(task.resultMeta?.performance);
  if (performanceText) pairs.push(['分段耗时', performanceText]);
  if (task.routeTier)
    pairs.push([
      '模型线路',
      `${task.routeTier} · circuit ${task.circuitState || 'closed'}${task.routeFallback ? ` · fallback ${task.routeFallback.from}→${task.routeFallback.to}` : ''}`,
    ]);
  if (task.modelTier && task.modelTier !== 'default') pairs.push(['模型层级', task.modelTier]);
  if (Array.isArray(task.capabilityPacks) && task.capabilityPacks.length)
    pairs.push(['快路径能力包', task.capabilityPacks.join(' · ')]);
  if (task.webhookDelivery) pairs.push(['完成回调', task.webhookDelivery.status]);
  if (Array.isArray(task.warnings) && task.warnings.length) {
    pairs.push([
      '预检提醒',
      task.warnings
        .map((warning) => `${warning.code}: ${warning.message} ${warning.suggestion || ''}`.trim())
        .join('；'),
    ]);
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
    ? [
        task.errorCode ? `[${task.errorCode}]` : '',
        task.error,
        task.errorSuggestion ? `建议：${task.errorSuggestion}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';
}
function currentAgentName() {
  const value = $('agent-select').value;
  if (value) return value;
  return ($('target-select').value || '').toLowerCase().includes('dn2101') ? 'dsh' : 'codex';
}
function setRightView(view) {
  state.rightView = view;
  $('standby').hidden = view !== 'standby';
  $('phone-result').hidden = view !== 'phone';
  $('readout').scrollTop = 0;
  syncControls();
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
    option = el('option', {
      value: sessionId,
      text: `${title || sessionId.slice(0, 12)} · ${sessionId.slice(0, 8)}`,
    });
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
    select.append(
      el('option', { value: item.sessionId, text: `${item.title || shortId}${flags} · ${shortId}` })
    );
  }
  const keep =
    selectedValue &&
    selectedValue !== '__new__' &&
    !state.sessions.some((s) => s.sessionId === selectedValue);
  if (keep) {
    select.append(
      el('option', {
        value: selectedValue,
        text: `${selectedText || selectedValue}${selectedText ? '（当前）' : ''}`,
      })
    );
  }
  if (state.sessionsHasMore) {
    select.append(
      el('option', {
        value: '__load_more__',
        text: `加载更多（已显示 ${state.sessions.length} / 共 ${state.sessionsTotal}）`,
      })
    );
  }
  if ([...select.options].some((o) => o.value === selectedValue)) select.value = selectedValue;
  else select.value = '__new__';
  drawSessions();
}
async function loadSessions({ append = false } = {}) {
  const target = $('target-select').value;
  if (phone()) return phoneSessions();
  if (!target || !profile() || !currentDevice()?.online) return;
  const agent = currentAgentName();
  const query = $('session-search-input').value.trim();
  const select = $('session-select');
  if (append && (state.sessionsLoading || !state.sessionsHasMore)) return;
  if (state.sessionSearchController) state.sessionSearchController.abort();
  const controller = new AbortController();
  state.sessionSearchController = controller;
  const seq = ++state.sessionSearchSeq;
  const offset = append ? state.sessions.length : 0;
  const limit = 50;
  state.sessionsLoading = true;
  $('session-count-label').textContent = append ? '正在加载更多历史对话…' : '正在检索历史对话…';
  try {
    const data = await api(
      `/api/harness/sessions?target=${encodeURIComponent(target)}&agent=${encodeURIComponent(agent)}&query=${encodeURIComponent(query)}&limit=${limit}&offset=${offset}`,
      { signal: controller.signal }
    );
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
    const previous =
      select.value && select.value !== '__load_more__'
        ? select.value
        : state.lastSessionSelection || '__new__';
    const previousText = select.selectedOptions[0]?.textContent || '';
    state.lastSessionSelection = previous;
    renderSessionOptions(previous, previousText.replace(/ · [a-f0-9]{8}.*$/i, ''));
    const shown = state.sessions.length;
    $('session-count-label').textContent = '已显示 ' + shown + ' / ' + state.sessionsTotal + ' 条';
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
  if (phone() || !available(profile())) return;
  const seq = state.routeSeq;
  const target = $('target-select').value;
  if (!target) return;
  try {
    const data = await api(
      `/api/harness/models?target=${encodeURIComponent(target)}&agent=${encodeURIComponent(currentAgentName())}`
    );
    if (seq !== state.routeSeq) return;
    state.models = data.models || [];
    const select = $('model-select');
    const previous = select.value;
    select.replaceChildren(
      el('option', { value: '', text: data.defaultModel ? '默认 · ' + data.defaultModel : '默认模型' })
    );
    for (const m of state.models) {
      select.append(
        el('option', { value: m.id, text: m.label && m.label !== m.id ? m.label + ' · ' + m.id : m.id })
      );
    }
    if ([...select.options].some((o) => o.value === previous)) select.value = previous;
    applyReasoningDefaultForModel({ clearUnsupported: false });
  } catch (error) {
    if (seq !== state.routeSeq) return;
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
    : /^ccs-opencode\/glm-5\.3(?:-fast)?$/i.test(modelId)
      ? 'max'
      : '';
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
  const seq = state.routeSeq;
  $('permission-field').hidden = !isDsh;
  if (!isDsh) return;
  try {
    const target = $('target-select').value;
    const data = await api(`/api/harness/permissions?target=${encodeURIComponent(target)}&agent=dsh`);
    if (seq !== state.routeSeq) return;
    const select = $('permission-select');
    select.replaceChildren();
    for (const option of data.options || []) {
      select.append(
        el('option', {
          value: option.value,
          text: `${option.name || option.value}${data.defaultPreset === option.value ? '（默认）' : ''}`,
        })
      );
    }
  } catch {}
}
const readinessText = {
  checking: '正在检查 DSH Go 本机服务…',
  offline: 'Android 桥接已离线，等待重连。',
  pairing_required: 'DSH Go 需要配对，请在管理端核对授权。',
  timeout: 'DSH Go 未及时响应，请确认手机本机服务正在运行。',
  unavailable: 'Android 在线，DSH Go 未连接。请在手机打开 DSH Go 本机模式，再重新检查。',
  unknown: '暂时无法确认 DSH Go 状态，请检查控制机连接。',
};

async function checkDsh(force = false) {
  if (state.kind !== 'agent' || currentAgentName() !== 'dsh' || !currentDevice()?.online) return;
  if (state.probe) return state.probe;
  if (!force && Date.now() < (state.nextProbe || 0)) return;
  const seq = state.routeSeq;
  const wasReady = state.dshStatus === 'ready';
  if (!wasReady) {
    state.dshStatus = 'checking';
    syncControls();
  }
  const target = encodeURIComponent($('target-select').value);
  state.probe = (async () => {
    let result;
    try {
      result = (await shell.request('/readiness?agent=dsh&target=' + target)).state;
    } catch {
      result = 'unknown';
    }
    if (seq !== state.routeSeq) return;
    state.dshStatus = result;
    state.nextProbe = Date.now() + (result === 'ready' ? 30000 : 12000);
    state.probe = null;
    syncControls();
    if (phone()) return;
    if (result !== 'ready') {
      $('session-count-label').textContent = 'DSH Go 未连接';
      return;
    }
    if (force || !wasReady) await loadAgentContext(true);
  })();
  return state.probe;
}
$('retry-app').onclick = () => checkDsh(true);
async function ensureContextLoaded(force = false) {
  if (phone()) phoneSessions();
  if (state.kind === 'agent' && currentAgentName() === 'dsh') return checkDsh(force);
  if (!phone()) return loadAgentContext(force);
}
async function loadAgentContext(force = false) {
  if (!currentDevice()?.online || !profile() || state.kind === 'command') return;
  const key = `${$('target-select').value}:${currentAgentName()}`;
  if (!force && (state.contextKey === key || state.contextLoading)) return;
  state.contextLoading = true;
  state.contextKey = key;
  try {
    await Promise.allSettled([loadSessions(), loadModels(), loadPermissions()]);
  } finally {
    state.contextLoading = false;
  }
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
      const sessionLabel =
        preset.sessionTitle || (preset.sessionId ? preset.sessionId.slice(0, 8) : '新对话');
      const summary = [
        preset.target,
        preset.agent || 'agent',
        sessionLabel,
        preset.model || '默认模型',
        preset.mode === 'steer' ? '插队' : '排队',
      ].join(' / ');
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
  for (const radio of document.querySelectorAll('input[name="kind"]'))
    radio.checked = radio.value === state.kind;
  browse(state.kind === 'command');
  $('session-controls').hidden = state.kind !== 'agent';
  $('prompt-field').hidden = state.kind !== 'agent';
  $('command-field').hidden = state.kind !== 'command';
  if (resetTimeout) $('timeout-input').value = state.kind === 'agent' ? '900' : '120';
  syncControls();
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
  if (selected.length)
    parts.push(
      `新选择 ${selected.length} 个文件：${selected
        .slice(0, 3)
        .map((f) => f.name)
        .join('、')}${selected.length > 3 ? '…' : ''}`
    );
  if (reused.length)
    parts.push(
      `沿用历史附件 ${reused.length} 个：${reused
        .slice(0, 3)
        .map((f) => f.name || f.fileId)
        .join('、')}${reused.length > 3 ? '…' : ''}`
    );
  $('file-summary').textContent = parts.join('，');
  $('clear-files').hidden = parts.length === 0;
}
async function applyParamsToForm(
  params,
  { preservePrompt = false, clearAttachments = false, message = '' } = {}
) {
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
  if (kind === 'agent' && params.agent && currentAgentName() !== params.agent)
    throw Error('此设备不提供原智能体。');
  resetRoute();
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
      $('reasoning-effort-select').value = [...$('reasoning-effort-select').options].some(
        (option) => option.value === effort
      )
        ? effort
        : '';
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
    if (!clearAttachments && Object.hasOwn(params, 'files') && Array.isArray(params.files))
      state.reusedFiles = [...params.files];
    else state.reusedFiles = [];
    $('files-input').value = '';
    renderFileSummary();
  }
  drawSessions();
  closeIndex();
  if ($('options-dialog').open) $('options-dialog').close();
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
  state.rerunInFlight.add(taskId);
  if (button) button.disabled = true;
  const formMessage = $('form-message');
  try {
    const { task } = await api(`/api/tasks/${taskId}`);
    const kind = task.kind === 'command' || (!task.kind && task.command) ? 'command' : 'agent';
    if (kind === 'command') {
      const commandPreview = String(task.command || '').slice(0, 180);
      if (!window.confirm(`即将重新执行终端命令，可能产生重复副作用。\n\n${commandPreview}\n\n确认继续？`))
        return;
    }
    const payload = {
      target: task.deviceId || task.target,
      kind,
      agent: kind === 'command' ? undefined : task.agent || undefined,
      prompt: kind === 'command' ? undefined : task.prompt || '',
      command: kind === 'command' ? task.command || '' : undefined,
      cwd: task.cwd || undefined,
      timeoutSec: task.timeoutSec || undefined,
      sessionId: kind === 'command' ? undefined : task.sessionId || undefined,
      sessionTitle: kind === 'command' ? undefined : task.sessionTitle || undefined,
      model: task.model || undefined,
      modelProvider: task.modelProvider || undefined,
      reasoningEffort: task.reasoningEffort || undefined,
      mode: task.mode || 'queue',
      files: kind === 'command' ? undefined : Array.isArray(task.files) ? task.files : [],
      idempotencyKey: undefined,
    };
    const fingerprint = JSON.stringify(payload);
    const existingKey = state.rerunKeys.get(taskId);
    const idempotencyKey = existingKey?.fingerprint === fingerprint ? existingKey.key : newIdempotencyKey();
    state.rerunKeys.set(taskId, { fingerprint, key: idempotencyKey });
    payload.idempotencyKey = idempotencyKey;
    const data = await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 30_000,
    });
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
function drawMessages(container) {
  const batch = document.createDocumentFragment();
  let logs;
  for (const item of state.historyItems) {
    const kind = item.kind || item.role;
    if (kind === 'user' || kind === 'assistant' || kind === 'agent') {
      logs = null;
      const mine = kind === 'user';
      const by = mine ? '你' : agentLabel(profile());
      const label = [by, item.timestamp ? formatTime(item.timestamp) : '', item.interrupted ? '已中断' : '']
        .filter(Boolean)
        .join(' · ');
      batch.append(
        el('article', { class: 'chat-line ' + (mine ? 'mine' : 'reply') }, [
          el('strong', { text: label }),
          el('div', { class: 'chat-body', text: item.text || '' }),
        ])
      );
    } else {
      if (!logs) {
        logs = el('details', { class: 'chat-events' }, [el('summary')]);
        batch.append(logs);
      }
      const tag = [item.name, kind].filter(Boolean).join(' · ') || '事件';
      logs.append(el('pre', { text: tag + '\n' + (item.text || '') }));
      logs.firstChild.textContent = '过程与工具调用 · ' + (logs.childElementCount - 1);
    }
  }
  if (!batch.childElementCount)
    batch.append(el('div', { class: 'chat-body', text: state.historyTranscript }));
  container.replaceChildren(batch);
}
function renderHistory(data, append = false) {
  const previous = state.historyTranscript;
  const first = !state.historySessionId;
  state.historySessionId = data.sessionId || data.session?.sessionId || state.historySessionId;
  state.historyItems = append ? [...(data.items || []), ...state.historyItems] : data.items || [];
  state.historyTranscript =
    append && state.historyTranscript
      ? `${data.transcript || ''}\n\n────────\n\n${state.historyTranscript}`
      : data.transcript || '(该会话暂无可见消息)';
  state.historyBeforeSeq = data.nextBeforeSeq ?? data.items?.[0]?.seq ?? null;
  state.lastHistoryRunning = Boolean(data.state?.running);
  const selectedOption = $('session-select').selectedOptions[0]?.textContent || '';
  const title =
    data.session?.title ||
    (selectedOption ? selectedOption.split(' · ')[0] : '') ||
    state.historySessionId ||
    '对话记录';
  $('history-session-title').textContent = title;
  if (
    $('session-select').value === '__new__' &&
    $('session-title-input').value.trim() &&
    state.historySessionId
  ) {
    ensureSessionOption(state.historySessionId, title);
    $('session-select').value = state.historySessionId;
    state.lastSessionSelection = state.historySessionId;
    $('session-title-input').value = '';
    drawSessions();
  }
  const transcript = $('session-history-transcript');
  const box = $('readout');
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 36;
  const height = box.scrollHeight;
  if (first || append || previous !== state.historyTranscript || !data.transcript) drawMessages(transcript);
  if (append) box.scrollTop += box.scrollHeight - height;
  else if (first || nearEnd)
    requestAnimationFrame(() => {
      if (state.rightView !== 'session-history') return;
      const last = transcript.querySelector('.chat-line:last-child');
      const top = last
        ? last.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
        : box.scrollHeight;
      box.scrollTop = Math.min(box.scrollHeight, Math.max(0, top - 12));
    });
  $('older-history-button').disabled = !data.hasMore;
  const model = data.session?.model || data.session?.modelProvider || '';
  $('history-status').textContent =
    `会话 ${state.historySessionId || '-'} · ${state.historyItems.length} 条记录${model ? ` · 模型 ${model}` : ''}${data.state ? ` · ${data.state.running ? '运行中' : '空闲'}` : ''}`;
}
async function loadSessionHistory({ append = false, silent = false, switchView = true } = {}) {
  if (phone()) return;
  const seq = ++state.historySeq;
  const target = $('target-select').value;
  const selected = $('session-select').value;
  const sessionId = selected && selected !== '__new__' ? selected : append ? state.historySessionId : '';
  const title = sessionId
    ? ''
    : $('session-title-input').value.trim() ||
      (selected === '__new__' ? state.historyTitleFallback || '' : '');
  if (!sessionId && !title) {
    if (!silent)
      $('history-status').textContent = '请先在下拉框选择历史对话，或输入对话标题（例如“云运动”）。';
    if (switchView) setRightView('session-history');
    return null;
  }
  const params = new URLSearchParams({ target, agent: currentAgentName(), limit: '120' });
  if (sessionId) params.set('sessionId', sessionId);
  if (title) params.set('title', title);
  if (append && state.historyBeforeSeq) params.set('beforeSeq', String(state.historyBeforeSeq));
  const data = await api(`/api/harness/history?${params.toString()}`);
  if (seq !== state.historySeq) return;
  renderHistory(data, append);
  if (sessionId || data.sessionId) loadSessionState(sessionId || data.sessionId).catch(() => {});
  if (switchView) setRightView('session-history');
  return data;
}
async function loadSessionState(sessionId) {
  if (phone()) return;
  const seq = state.historySeq;
  const sid =
    sessionId ||
    ($('session-select').value !== '__new__' ? $('session-select').value : state.historySessionId);
  if (!sid) return;
  const params = new URLSearchParams({
    target: $('target-select').value,
    agent: currentAgentName(),
    sessionId: sid,
  });
  const data = await api(`/api/harness/state?${params.toString()}`);
  if (seq !== state.historySeq) return;
  state.lastHistoryRunning = Boolean(data.running);
  const concise =
    currentAgentName() === 'dsh'
      ? {
          running: data.running,
          queue: data.state?.queue || [],
          pendingInput: data.state?.pendingInput || [],
          pendingQuestions: (data.pendingQuestions || []).slice(0, 5),
        }
      : {
          running: data.running,
          activeTasks: data.activeTasks || [],
          queue: data.queue || [],
          selectedModel: data.selectedModel || null,
        };
  $('session-state-output').textContent = JSON.stringify(concise, null, 2).slice(0, 12_000);
  renderPendingQuestions(concise.pendingQuestions || []);
}
function renderPendingQuestions(groups) {
  const box = $('pending-questions-box');
  box.replaceChildren();
  for (const group of groups || []) {
    const card = el('div', { class: 'question-card' }, [
      el('h4', { text: `待回答 / 审批（${String(group.callId || '').slice(0, 10)}）` }),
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
          body: JSON.stringify({
            target: $('target-select').value,
            sessionId: state.historySessionId,
            callId: group.callId,
            answers,
          }),
        });
        card.textContent = '已提交回答';
        setTimeout(() => {
          loadSessionState().catch(() => {});
          loadSessionHistory({ silent: true, switchView: false }).catch(() => {});
        }, 800);
      } catch (error) {
        card.textContent = `回答失败：${error.message}`;
      }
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
  renderTargets(data);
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
  if (data.task.id !== state.selectedId) return;
  state.selectedTask = data.task;
  // Bind a new conversation as soon as its receipt arrives. A second message
  // should queue/steer this conversation, not silently create another one.
  const receipt = data.task.resultMeta?.externalSessionId || data.task.sessionId;
  if (
    receipt &&
    state.watchTaskId === data.task.id &&
    state.kind === 'agent' &&
    currentAgentName() === data.task.agent &&
    $('target-select').value === (data.task.deviceId || data.task.target) &&
    $('session-select').value === '__new__'
  ) {
    ensureSessionOption(receipt, data.task.prompt?.slice(0, 40));
    $('session-select').value = receipt;
    state.lastSessionSelection = receipt;
    $('session-title-input').value = '';
    drawSessions();
  }
  renderDetail();
  if (
    state.watchTaskId === data.task.id &&
    ['succeeded', 'failed', 'cancelled', 'timeout'].includes(data.task.status)
  ) {
    state.watchTaskId = null;
    const ext = data.task.resultMeta?.externalSessionId || data.task.sessionId || '';
    await loadSessions().catch(() => {});
    if (
      state.selectedId !== data.task.id ||
      state.kind !== 'agent' ||
      currentAgentName() !== data.task.agent ||
      $('target-select').value !== (data.task.deviceId || data.task.target)
    )
      return;
    if (ext) {
      ensureSessionOption(ext, data.task.prompt.slice(0, 40));
      $('session-select').value = ext;
      state.lastSessionSelection = ext;
      $('session-title-input').value = '';
    }
    drawSessions();
    syncControls();
    $('form-message').textContent =
      data.task.status === 'succeeded'
        ? ext
          ? '已完成，可在当前对话继续发送。'
          : '已完成，未返回会话 ID。'
        : `本轮未成功（${data.task.status}）：${data.task.error || '查看输出详情'}`;
    loadSessionHistory({ silent: true, switchView: false }).catch(() => {});
  }
}
async function selectTask(id) {
  state.selectedId = id;
  if (state.watchTaskId !== id) state.watchTaskId = null;
  browse(true);
  closeIndex();
  setRightView('task');
  if (state.selectedTask?.id !== id) {
    state.selectedTask = null;
    renderDetail();
  }
  renderTaskList();
  await refreshSelectedTask();
}
async function refreshAll(force = false) {
  if (state.busy || !token) return;
  state.busy = true;
  try {
    if (force || !state.lastStatus || Date.now() - state.lastStatus > 6500) {
      await refreshStatus();
      state.lastStatus = Date.now();
    }
    await Promise.all([refreshTasks(), ensureContextLoaded(force)]);
    if (!state.presetsLoaded) await loadPresets();
  } catch (error) {
    if (error.message !== 'Unauthorized') $('connection-badge').textContent = '连接异常';
  } finally {
    state.busy = false;
  }
}
function phoneSessions() {
  const node = currentDevice();
  const bound = (shell.data.policy?.sessions || []).filter(
    (s) => s.device === node?.id && s.agent === profile()?.name
  );
  state.sessions = bound.map((s) => ({ sessionId: s.id, title: '已授权会话 · ' + s.id.slice(0, 8) }));
  state.sessionsTotal = bound.length;
  state.sessionsHasMore = false;
  $('session-count-label').textContent = bound.length + ' 条已授权会话';
  renderSessionOptions(state.lastSessionSelection);
}
function drawPhoneJobs() {
  const list = $('task-list');
  const tasks = shell.data.workflows || [];
  list.replaceChildren();
  for (const job of tasks) {
    const button = el(
      'button',
      { class: 'session-row', type: 'button', 'aria-pressed': String(job.id === state.phoneId) },
      [
        el('span', { class: 'session-title', text: job.goal || job.template }),
        el('span', {
          class: 'session-info',
          text: (STATUS_TEXT[job.status] || job.status) + ' · ' + formatTime(job.createdAt),
        }),
      ]
    );
    button.onclick = () => {
      closeIndex();
      showPhoneJob(job.id).catch(showError);
    };
    list.append(button);
  }
  if (!tasks.length) list.append(el('p', { class: 'empty-list', text: '暂无委托记录' }));
}
function showError(error) {
  $('form-message').className = 'form-message error-text';
  $('form-message').textContent = apiErrorText(error);
}
async function showPhoneJob(id) {
  if (state.phoneId !== id) {
    state.phoneReplyTo = null;
    state.phonePending = true;
    syncControls();
  }
  state.phoneId = id;
  const requestId = ++state.phoneSeq;
  let job;
  try {
    job = await shell.request('/workflows/' + id);
  } catch (error) {
    if (requestId === state.phoneSeq) {
      state.phonePending = false;
      syncControls();
    }
    throw error;
  }
  if (state.phoneId !== id || requestId !== state.phoneSeq || !phone()) return;
  if (
    state.phoneRevision === job.revision &&
    state.displayedJob === id &&
    !!state.sourceCanContinue === !!job.canContinue
  )
    return;
  state.sourceCanContinue = job.canContinue;
  state.displayedJob = id;
  const step = job.steps?.find((s) => s.action === 'agent.execute');
  const answer = step?.result?.answer;
  state.phoneReplyTo =
    job.canContinue &&
    step?.target === $('target-select').value &&
    step.agent === currentAgentName() &&
    $('session-select').value === '__new__'
      ? id
      : null;
  state.phonePending =
    !!step?.direct && ['queued', 'running', 'recovering', 'waiting_human', 'unknown'].includes(job.status);
  const box = $('phone-result');
  state.phoneRevision = job.revision;
  box.replaceChildren(
    el('div', { class: 'row' }, [
      el('strong', { text: STATUS_TEXT[job.status] || job.status }),
      el('button', { type: 'button', 'data-job': id, text: '查看完整记录' }),
    ]),
    el('p', { class: 'plain', text: job.goal })
  );
  if (answer) {
    const copy = el('button', { type: 'button', text: '复制最终回复' });
    copy.onclick = async () => {
      copy.textContent = (await copyText(answer)) ? '已复制' : '复制失败';
    };
    box.append(el('pre', { class: 'final-answer-text', text: answer }), copy);
  } else if (job.status === 'waiting_human')
    box.append(el('p', { class: 'caution', text: '此步骤需要人工处理，请查看完整记录。' }));
  else if (job.status === 'failed')
    box.append(el('p', { class: 'caution', text: '未能完成，请查看完整记录。' }));
  else if (job.status === 'succeeded') box.append(el('p', { text: '委托已完成，点击完整记录查看报告。' }));
  if (job.canContinue && !state.phoneReplyTo) {
    const device = state.status.devices.find((d) => d.id === step.target);
    const channel = device?.profiles.find((p) => p.name === step.agent);
    if (device?.online && available(channel)) {
      const resume = el('button', {
        type: 'button',
        text: '切至 ' + device.label + ' / ' + agentLabel(channel) + ' 继续',
      });
      resume.onclick = () => {
        $('target-select').value = step.target;
        renderDevices();
        resetRoute();
        syncAgentOptions(step.agent);
        ensureContextLoaded();
        showPhoneJob(id).catch(showError);
        $('prompt-input').focus();
      };
      box.append(resume);
    }
  } else if (state.phonePending) {
    box.append(el('p', { class: 'muted', text: '正在跟踪这轮委托。可点「新对话」另开一轮。' }));
  }
  setRightView('phone');
  drawPhoneJobs();
}
async function sendPhone() {
  if (!shell.canChat || !phone() || state.kind !== 'agent') throw Error('当前授权不可用');
  const seq = state.draftSeq;
  const input = {
    template: 'runtime',
    planner: 'local',
    goal: $('prompt-input').value.trim(),
    targets: [$('target-select').value],
    agent: currentAgentName(),
  };
  if (!input.goal) throw Error('请输入消息。');
  if (state.phoneReplyTo) input.previousWorkflowId = state.phoneReplyTo;
  else if ($('session-select').value !== '__new__') input.sessionId = $('session-select').value;
  if ($('files-input').files.length) input.fileId = await shell.upload('files-input');
  if (seq !== state.draftSeq) return;
  const key = formSubmissionKey(input);
  let draft = state.pendingPhone?.key === key ? state.pendingPhone.draft : null;
  if (!draft) {
    const plan = await shell.request('/plans', input);
    if (seq !== state.draftSeq) return;
    if (!plan.draftId || plan.steps[0]?.agent !== input.agent || plan.steps[0]?.target !== input.targets[0])
      throw Error('执行端发生变化，请重新选择。');
    draft = { template: 'runtime', draftId: plan.draftId, planHash: plan.planHash, idempotencyKey: key };
    state.pendingPhone = { key, draft };
  }
  const job = await shell.request('/workflows', draft);
  state.pendingPhone = null;
  state.pendingSubmission = null;
  if (seq !== state.draftSeq) return;
  if ($('prompt-input').value.trim() === input.goal) $('prompt-input').value = '';
  $('files-input').value = '';
  renderFileSummary();
  await showPhoneJob(job.id);
}

let lastDevices = '',
  phoneBusy = false;
export function updateConsole(next) {
  const first = !shell;
  const changed =
    first ||
    shell.data.grantRevision !== next.data.grantRevision ||
    shell.data.role !== next.data.role ||
    shell.data.autoApproval?.revision !== next.data.autoApproval?.revision;
  shell = next;
  token = next.key;
  const data = next.data;
  setBadge($('connection-badge'), data.onlineCount + ' 台在线', data.onlineCount ? 'online' : 'offline');
  if (changed) {
    lastDevices = '';
    state.pendingPhone = null;
    state.pendingSubmission = null;
    state.phoneSeq++;
    state.status = data;
    $('prompt-input').maxLength = phone() ? 3000 : 100000;
    $('files-input').multiple = !phone();
    $('direct').classList.toggle('scoped', phone());
    $('browse-tasks').textContent = phone() ? '我的委托' : '任务队列';
    if (!first) resetRoute();
  }
  if (!next.canChat) return;
  if (phone()) {
    state.status = data;
    renderTargets(data);
    drawPhoneJobs();
    const recent = data.workflows.find((j) => j.id === state.phoneId);
    if (!phoneBusy && recent && recent.revision !== state.phoneRevision) refreshConsole();
  } else if (changed) renderTargets(data);
  syncControls();
}
function renderTargets(data) {
  const signature = JSON.stringify(
    data.devices.map((d) => [
      d.id,
      d.online,
      d.label,
      d.profiles?.map((p) => [p.name, p.available, p.pipeAlive, p.historyAvailable]),
    ])
  );
  if (signature === lastDevices) return;
  lastDevices = signature;
  const prev = context();
  renderDevices();
  syncAgentOptions();
  updateCwdPlaceholder();
  if (prev !== context() || (!phone() && !state.contextKey)) resetRoute();
  if (phone()) ensureContextLoaded();
}
export async function refreshConsole(force = false) {
  if (!shell?.canChat || !active()) return;
  if (phone()) {
    checkDsh(force);
    if (state.phoneId && !phoneBusy && !state.submitting) {
      phoneBusy = true;
      try {
        await showPhoneJob(state.phoneId);
      } catch (e) {
        showError(e);
      } finally {
        phoneBusy = false;
      }
    }
    return;
  }
  await refreshAll(force);
}
function chooseThread() {
  clearReadout();
  state.reusedFiles = [];
  state.pendingUploads = null;
  $('files-input').value = '';
  renderFileSummary();
  state.lastSessionSelection = $('session-select').value;
  $('session-title-input').value = '';
  drawSessions();
  if (state.lastSessionSelection === '__new__' || phone()) return;
  $('history-session-title').textContent = $('thread-caption').textContent;
  $('history-status').textContent = '正在读取对话…';
  setRightView('session-history');
  loadSessionHistory({ switchView: false }).catch((e) => {
    $('history-status').textContent = '读取失败 · ' + e.message;
  });
}
$('target-select').addEventListener('change', () => {
  renderDevices();
  syncAgentOptions();
  resetRoute();
  updateCwdPlaceholder();
  ensureContextLoaded(true);
});
$('agent-select').addEventListener('change', () => {
  applyKindUi('agent');
  resetRoute();
  syncAgentOptions();
  ensureContextLoaded(true);
});
$('toggle-index').onclick = () => {
  const open = $('desk').classList.toggle('show-index');
  $('toggle-index').setAttribute('aria-expanded', String(open));
  if (open) $('close-index').focus();
};
$('close-index').onclick = () => {
  closeIndex();
  $('toggle-index').focus();
};
$('browse-tasks').onclick = () => browse(true);
$('browse-sessions').onclick = () => {
  if (state.kind === 'command') {
    applyKindUi('agent');
    syncAgentOptions();
    ensureContextLoaded();
  }
  browse(false);
};
$('new-thread').onclick = () => {
  $('session-select').value = '__new__';
  chooseThread();
  closeIndex();
  if (!phone()) browse(false);
  $('prompt-input').focus();
};
$('more-sessions').onclick = () => loadSessions({ append: true });
$('options').onclick = () => {
  $('option-feedback').textContent = '';
  $('options-dialog').showModal();
};
new MutationObserver(() => {
  if ($('options-dialog').open) $('option-feedback').textContent = $('form-message').textContent;
}).observe($('form-message'), { childList: true });
$('close-options').onclick = () => $('options-dialog').close();
$('options-dialog').onclose = syncControls;
$('attach').onclick = () => $('files-input').click();
$('clear-files').onclick = () => {
  $('files-input').value = '';
  state.reusedFiles = [];
  state.pendingUploads = null;
  renderFileSummary();
};
$('task-form').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if (!$('run-button').disabled) $('task-form').requestSubmit();
  }
});
document.addEventListener('keydown', (event) => {
  if (active() && event.key === 'Escape' && !$('options-dialog').open) closeIndex();
});
$('tab-task-detail').addEventListener('click', () => {
  setRightView('task');
  browse(true);
});
$('tab-session-history').addEventListener('click', () => {
  browse(false);
  setRightView('session-history');
  loadSessionHistory({ switchView: false }).catch(showError);
});
$('refresh-sessions-button').addEventListener('click', () => loadSessions());
$('load-models-button').addEventListener('click', () => loadModels());
$('model-select').addEventListener('change', () => applyReasoningDefaultForModel({ clearUnsupported: true }));
$('model-custom-input').addEventListener('change', () =>
  applyReasoningDefaultForModel({ clearUnsupported: true })
);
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
  chooseThread();
});
$('load-history-button').addEventListener('click', () => {
  $('options-dialog').close();
  if ($('session-title-input').value.trim()) {
    $('session-select').value = '__new__';
    state.lastSessionSelection = '__new__';
    clearReadout();
    drawSessions();
  }
  loadSessionHistory().catch(showError);
});
$('refresh-history-button').addEventListener('click', () =>
  loadSessionHistory({ switchView: false }).catch(() => {})
);
$('older-history-button').addEventListener('click', () =>
  loadSessionHistory({ append: true, switchView: false }).catch(() => {})
);
$('session-state-button').addEventListener('click', async () => {
  try {
    if ($('session-select').value === '__new__') await loadSessionHistory({ switchView: true });
    await loadSessionState();
    setRightView('session-history');
  } catch (error) {
    $('history-status').textContent = `状态查询失败：${error.message}`;
  }
});
$('cancel-session-button').addEventListener('click', async () => {
  const sid = $('session-select').value !== '__new__' ? $('session-select').value : state.historySessionId;
  if (!sid) {
    $('form-message').textContent = '请先选择要取消的会话';
    return;
  }
  try {
    await api('/api/harness/cancel', {
      method: 'POST',
      body: JSON.stringify({ target: $('target-select').value, agent: currentAgentName(), sessionId: sid }),
    });
    $('form-message').textContent =
      currentAgentName() === 'agy-app' ? '已请求停止跟踪，App 仍可继续执行。' : '已请求取消该会话当前轮';
    setTimeout(() => {
      loadSessionHistory({ silent: true, switchView: false }).catch(() => {});
    }, 1000);
  } catch (error) {
    $('form-message').textContent = `取消失败：${error.message}`;
  }
});
$('files-input').addEventListener('change', () => {
  const files = [...$('files-input').files];
  if (files.length) state.reusedFiles = [];
  renderFileSummary();
});
$('refresh-presets-button').addEventListener('click', () => loadPresets($('preset-select').value));
$('save-preset-button').addEventListener('click', async () => {
  const name = $('preset-name-input').value.trim();
  if (!name) {
    $('form-message').className = 'form-message error-text';
    $('form-message').textContent = '请填写预设名称';
    return;
  }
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
    timeoutSec: Number($('timeout-input').value) || 900,
  };
  try {
    const data = await api('/api/presets', { method: 'POST', body: JSON.stringify(payload) });
    $('preset-name-input').value = '';
    await loadPresets(data.preset.id);
    $('preset-select').value = data.preset.id;
    $('form-message').className = 'form-message';
    $('form-message').textContent =
      `${data.updated ? '已更新' : '已保存'}预设“${data.preset.name}”（不含附件和密钥）。`;
  } catch (error) {
    $('form-message').className = 'form-message error-text';
    $('form-message').textContent = `保存预设失败：${error.message}`;
  }
});
$('apply-preset-button').addEventListener('click', async () => {
  const preset = state.presets.find((p) => p.id === $('preset-select').value);
  if (!preset) {
    $('form-message').textContent = '请先选择一个预设';
    return;
  }
  try {
    await applyParamsToForm(preset, {
      preservePrompt: true,
      clearAttachments: true,
      message: `已应用预设“${preset.name}”（尚未执行，未附带文件）。`,
    });
  } catch (error) {
    $('form-message').className = 'form-message error-text';
    $('form-message').textContent = `应用预设失败：${error.message}`;
  }
});
$('delete-preset-button').addEventListener('click', async () => {
  const preset = state.presets.find((p) => p.id === $('preset-select').value);
  if (!preset) {
    $('form-message').textContent = '请先选择要删除的预设';
    return;
  }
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
  if (!sid) {
    $('form-message').textContent = '请先选择要设置权限的 DSH 会话';
    return;
  }
  try {
    await api('/api/harness/permissions', {
      method: 'POST',
      body: JSON.stringify({
        target: $('target-select').value,
        sessionId: sid,
        preset: $('permission-select').value,
      }),
    });
    $('form-message').textContent = `已将会话权限预设设为 ${$('permission-select').value}`;
    loadSessionState(sid).catch(() => {});
  } catch (error) {
    $('form-message').textContent = `权限设置失败：${error.message}`;
  }
});
$('status-filter').addEventListener('change', () => refreshTasks().catch(() => {}));

$('task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const formMessage = $('form-message');
  formMessage.className = 'form-message';
  formMessage.textContent = '';
  if (state.submitting || $('run-button').disabled) return;
  state.submitting = true;
  const route = state.draftSeq;
  $('run-button').disabled = true;
  $('run-button').setAttribute('aria-busy', 'true');
  try {
    if (phone()) return await sendPhone();
    if (!$('timeout-input').checkValidity()) throw Error('请在执行设置里填写 5 至 7200 秒的超时时间。');
    if (state.kind === 'command') {
      const payload = {
        target: $('target-select').value,
        kind: 'command',
        command: $('command-input').value,
        cwd: $('cwd-input').value.trim() || undefined,
        timeoutSec: Number($('timeout-input').value) || undefined,
      };
      payload.idempotencyKey = formSubmissionKey(payload);
      const data = await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 30_000,
      });
      if (route !== state.draftSeq) return;
      state.pendingSubmission = null;
      formMessage.textContent = `命令已提交，任务 ID：${data.task.id}`;
      if ($('command-input').value === payload.command) $('command-input').value = '';
      setRightView('task');
      await refreshTasks();
      if (route !== state.draftSeq) return;
      await selectTask(data.task.id);
      return;
    }
    const fileIds = (state.reusedFiles || []).map((f) => f.fileId).filter(Boolean);
    const selectedFiles = [...$('files-input').files];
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
      timeoutSec: Number($('timeout-input').value) || 900,
    };
    if (body.agent === 'agy-app') {
      if (sessionId || body.sessionTitle) body.model = '';
      body.reasoningEffort = undefined;
      body.cwd = undefined;
    }
    if (body.agent === 'agy' || body.agent === 'agy-app') body.modelProvider = '';
    if (selectedFiles.length) {
      const signature = selectedFiles
        .map((file) => `${file.name}:${file.size}:${file.lastModified}`)
        .join('|');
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
    if (route !== state.draftSeq) throw Error('已切换设备或对话，尚未发送。');
    body.idempotencyKey = formSubmissionKey(body);
    const data = await api('/api/harness/messages', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: 30_000,
    });
    if (route !== state.draftSeq) return;
    state.pendingSubmission = null;
    state.pendingUploads = null;
    if ($('prompt-input').value === body.text) $('prompt-input').value = '';
    if (
      selectedFiles.length === $('files-input').files.length &&
      selectedFiles.every((f, i) => f === $('files-input').files[i])
    )
      $('files-input').value = '';
    state.reusedFiles = [];
    renderFileSummary();
    if (data.taskId) {
      state.watchTaskId = data.taskId;
      const warningText = warningSummary(data.task?.warnings);
      formMessage.textContent = `已提交（${data.mode === 'steer' ? '插队' : '排队'}），任务 ID：${data.taskId}。完成后会自动选中对应会话。${warningText ? ` ${warningText}` : ''}`;
      setRightView('task');
      await refreshTasks();
      if (route !== state.draftSeq) return;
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
    state.submitting = false;
    syncControls();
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
async function pollTerminal() {
  if (
    active() &&
    !$('options-dialog').open &&
    (!phone() || state.phonePending || currentAgentName() === 'dsh')
  )
    await refreshConsole();
  setTimeout(pollTerminal, document.hidden ? 10000 : state.watchTaskId || state.phonePending ? 1700 : 5000);
}
setTimeout(pollTerminal, 2400);
document.addEventListener('visibilitychange', () => {
  if (active()) refreshConsole();
});
