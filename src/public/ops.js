import { updateConsole, refreshConsole } from './app.js';
const $ = (id) => document.getElementById(id);
const all = (selector) => [...document.querySelectorAll(selector)];
const esc = (text) =>
  String(text ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
const rendered = new Map();
const render = (id, html) => {
  if (rendered.get(id) === html) return;
  $(id).innerHTML = html;
  rendered.set(id, html);
};
const empty = (text) => '<p class="empty">' + esc(text) + '</p>';
const time = (value) =>
  !value
    ? '暂无'
    : new Date(value).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
const size = (bytes) =>
  bytes >= 1024 ** 3
    ? (bytes / 1024 ** 3).toFixed(1) + ' GiB'
    : bytes >= 1024 ** 2
      ? (bytes / 1024 ** 2).toFixed(1) + ' MiB'
      : bytes + ' B';
const states = {
  running: '运行中',
  queued: '排队中',
  recovering: '恢复中',
  waiting_human: '等待人工',
  succeeded: '已完成',
  unknown: '待核对',
  failed: '失败',
  cancelled: '已取消',
  timeout: '已超时',
};
const kinds = {
  runtime: '通用委托',
  network: '单个公网域名连通性',
  inbox: '免管理端审批交接本人附件',
  compose: '多步执行',
  migrate: 'ccSwitch 配置迁移',
  rollback: '撤销配置导入',
  briefing: '三端晨检',
  hardware: '硬件巡检',
  git: 'Git 项目对照',
  verify: '跨端验件',
  handoff: '文件交接',
  release: '三端交付',
  collaborate: '智能体协作',
};
const areas = { personal: '个人', project: '项目', device: '设备', experience: '经验' };
const status = (state) =>
  '<span class="status ' + esc(state) + '">' + esc(states[state] || state) + '</span>';
const issues = {
  planner_limit: '规划请求过于频繁或已用完本小时额度。请稍后再试，或跳过模型规划。',
  planner_invalid: '模型没有生成可执行的计划。请补充目标和节点后重试。',
  planner_unavailable: '规划不可用或计划未通过校验。现仅预览本机执行申请，需管理员批准。',
  invalid_dependencies: '步骤引用了无效的前序结果。',
  device_mismatch: '目标里提到的设备与选中的节点不一致。',
  invalid_proposal: '步骤格式无效，未执行。',
  invalid_service: '请在目标中填写一个完整的公网域名或已登记的别名。',
  comparison_failed: '两步的实际结果不同，请展开证据核对。',
  draft_expired: '这份预览已使用或已过期。请先查看最近委托，再决定是否重新预览。',
  attachment_unused: '没有可处理附件的步骤，请明确说明要如何使用附件。',
  compute_file_too_large: '隔离计算仅接收 96 KiB 以内的 UTF-8 文本。',
  target_offline: '目标设备离线或未独立配对，请检查设备状态。',
  capability_changed: '设备提供的能力已变化，请重新预览。',
  too_many_drafts: '未使用的计划过多，请稍后再试。',
  native_review_required: '这类目标需申请本机执行，请提交原始目标。',
  pair_not_found: '配对码无效、已使用或过期，请重新发起配对。',
  pair_limit: '当前配对请求过多，请稍后重试。',
  pair_already_approved: '此设备已经批准。',
  invalid_unit: '交付单位无效。',
  manifest_invalid: '清单、源文件、预览、成品或预期单位不一致，已停止交付。',
  select_three_nodes: '请为三端交付选定三个不同的设备。',
  dispatch_paused: '控制机已暂停派发。',
  invalid_targets: '请选用授权范围内的有效节点，不要重复选同一台设备。',
  choose_workflow_template: '未能识别目标，请直接选择执行流程。',
  unknown_file: '请先选择流程和附件。',
  invalid_project_id: '请先选择 Git 项目对照并填写项目 ID。',
  need_two_agents: '需要两个在线且已就绪的智能体。',
  select_source_and_destination: '请选定验件端与接收端。',
  no_registered_project: '在线节点中未找到该项目，请确认项目 ID 已登记。',
  insufficient_scope: '当前手机无权使用该流程、设备、会话或附件。请管理员在「访问管理 → 授权记录」编辑范围。',
  migration_unconfigured: '尚未登记迁移路线。请先在控制机配置与目标机匹配的专用接收端。',
  migration_requires_nodes: '源端和接收端均需要以独立身份在线。',
  route_mismatch: '目标、方向或操作与登记路线不符。仅支持新增指定配置，保留现有供应商。',
  use_migration_adapter: '请使用 ccSwitch 配置迁移。文件交接仅写入收件箱，不能导入配置。',
  sensitive_goal_requires_adapter: '请填写任务，凭据迁移请使用专用流程，勿把密钥发给智能体。',
  ambiguous_device: '一个步骤只允许一个设备。请将每个节点的指令单独写一行。',
  choose_step_device: '请明确每一步的节点，例如“先让 Windows 检查日志，然后让 Mac 分析结果”。',
  invalid_session_target: '续接会话时请明确选择一个授权节点和匹配的原生会话。',
  invalid_clause_count: '请提供 1 至 8 个步骤。',
  agent_unavailable: '目标节点的智能体未就绪，请检查节点或更换设备。',
  invalid_policy_devices: '请至少选择一台已登记设备。',
  invalid_policy_templates: '请至少选择一项流程。连通性检查需启用通用委托，免审批交接需同时启用文件交接。',
  invalid_policy_sessions: '请核对会话 ID、设备和智能体，并启用通用委托或多步执行。',
  provider_identical: 'Mac 已有相同配置，本次未写入。',
  provider_conflict: 'Mac 已有同名配置，已阻止覆盖。',
  source_changed: '源配置已变化，请重新预览。',
  destination_changed: '目标状态已变化，请重新预览。',
  peer_unavailable: '未收到接收端回执，请核对原操作。',
  collaboration_needs_goal_and_two_nodes: '请输入目标，自动选端或选定两个不同的节点。',
  approval_invalid: '审批已过期或已被处理，请刷新。',
  plan_changed: '执行条件已变，请重新预览。',
  approval_changed: '帮我批准设置或授权已更改，请刷新并重新预览。',
  invalid_approval_setting: '请核对帮我批准设置。',
  file_changed: '文件已变，请重新上传。',
  memory_changed: '记忆已更新，请取消后重新规划。',
  edit_conflict: '这条记忆已更改，请重新打开后编辑。',
  sensitive_input: '内容可能含有凭据，请移除后重试。',
  destination_not_ready: '目标节点没有启用收件能力。',
  need_two_file_nodes: '至少需要两个可验件的节点。',
  too_many_workflows: '当前运行中的委托过多，请等待部分完成。',
  invalid_grant: '授权时长或用途无效。',
};
const storageKey = 'glcacs.consoleToken';
const fragment = new URLSearchParams(location.hash.slice(1));
let key = fragment.get('key') || sessionStorage.getItem(storageKey) || '';
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
const base = '/api/v1/ops';
let state,
  selected,
  details,
  page = 'direct',
  draft,
  editNote,
  activeVoice;
let seq = 0,
  detailSeq = 0,
  revision = 0,
  online = false,
  timer,
  notifying = false;
const seen = new Set();
let more = [],
  hasMore = false;
let uploadedFiles = new WeakMap();
const admin = () => state?.role === 'admin';

function message(text = '', bad = true) {
  clearTimeout(timer);
  $('message').textContent = text;
  $('message').hidden = !text;
  $('message').classList.toggle('error', bad);
  if (text)
    timer = setTimeout(() => {
      $('message').hidden = true;
    }, 9000);
}
function signOut() {
  key = '';
  sessionStorage.removeItem(storageKey);
  location.replace(location.pathname);
}
async function request(route = '', body, method = body === undefined ? 'GET' : 'POST') {
  const file = body instanceof FormData;
  const headers = { Authorization: 'Bearer ' + key };
  if (!file && body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(file ? route : base + route, {
      method,
      headers,
      cache: 'no-store',
      redirect: 'error',
      body: file ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(file ? 120000 : route === '/plans' ? 41000 : 14000),
    });
  } catch {
    throw new Error('未收到控制机响应。请检查网络，重试原委托将使用相同编号。');
  }
  if (res.status === 401 || (res.status === 403 && route === '')) {
    if (state) signOut();
    sessionStorage.removeItem(storageKey);
    throw new Error('访问密钥无效、已过期或权限不足。');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const code = data?.error?.code;
    throw new Error(issues[code] || '请求未完成 · ' + (code || res.status));
  }
  return data;
}
async function work(fn, button) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    message();
    await fn();
  } catch (err) {
    message(err.message);
  } finally {
    if (button) button.disabled = false;
  }
}
function changeScreen(next) {
  if (page === 'access' && next !== page) wipeGrant();
  if (next==='direct' && !canChat()) next='home';
  page = next;
  $('frame').dataset.screen=page;
  all('[data-page]').forEach((el) => el.setAttribute('aria-pressed', String(el.dataset.page === page)));
  all('[data-view]').forEach((el) => {
    el.hidden = el.dataset.view !== page;
  });
  if(page==='direct')refreshConsole();
  $('notices-panel').hidden = true;
  const tab = document.querySelector('[data-page="' + page + '"]');
  $('title').textContent = tab.lastChild.textContent;
  $('eyebrow').textContent = {
    direct: 'AGENT LINK',
    home: 'MISSION CONTROL',
    history: 'ACTIVITY LOG',
    hardware: 'TELEMETRY',
    memory: 'MEMORY BANK',
    rules: 'AUTOMATION',
    access: 'ACCESS CONTROL',
  }[page];
  $('detail').hidden = !selected || !['home', 'history'].includes(page);
  window.scrollTo(0, 0);
}
function options(id, opts) {
  const select = $(id);
  const value = select.value;
  const html = opts.map(([k, v]) => '<option value="' + esc(k) + '">' + esc(v) + '</option>').join('');
  if (select.innerHTML === html) return;
  select.innerHTML = html;
  if (opts.some(([k]) => k === value)) select.value = value;
}
const glyphs = {
  win: '<rect x="3" y="4" width="41" height="28" rx="3"/><path d="M3 25h41M19 32l-2 6h13l-2-6M11 38h25M10 11l4 4-4 4m8 0h8M35 28h4"/>',
  mac: '<path d="M6 30V8q0-3 3-3h29q3 0 3 3v22M2 31h44l-3 5H5zM19 31l1 2h7l1-2M11 24l7-8 5 5 6-9 7 12H11z"/>',
  phone:
    '<rect x="12" y="2" width="24" height="38" rx="4"/><path d="M20 6h8M20 36h8M16 22h4l3-7 4 11 2-4h3"/>',
};
const identityLabel = (id) =>
  ({ individual: '独立身份', shared: '共享身份', revoked: '已撤权' })[id] || '未授权';
function device(d) {
  const glyph = /android|phone|dn2101/i.test(d.platform + ' ' + d.id)
    ? 'phone'
    : /darwin|mac/i.test(d.platform + ' ' + d.id)
      ? 'mac'
      : 'win';
  const agents = d.profiles
    .filter((p) => p.available || p.pipeAlive)
    .map((p) => ({agy:'AGY CLI','agy-app':'AGY App',codex:'Codex',dsh:'DSH'}[p.name]||p.name))
    .join(' · ');
  const access = identityLabel(d.identity);
  return (
    '<article class="node ' +
    (d.online ? 'live' : '') +
    '"><div class="row"><svg aria-hidden="true" viewBox="0 0 48 42">' +
    glyphs[glyph] +
    '</svg><span class="led">' +
    (d.online ? '在线' : '离线') +
    '</span></div><h3>' +
    esc(d.label) +
    '</h3>' +
    '<div class="node-desc">' +
    esc(d.id) +
    ' · ' +
    access +
    '</div><div class="node-foot">' +
    esc(d.online ? agents || '无就绪智能体' : '上次连接 ' + time(d.lastSeen)) +
    (d.version ? '<small>V' + esc(d.version) + '</small>' : '') +
    '</div></article>'
  );
}
function jobs(rows) {
  return (
    rows
      .map(
        (j) =>
          '<button class="job ' +
          (j.id === selected ? 'chosen' : '') +
          '" data-job="' +
          esc(j.id) +
          '">' +
          '<span class="row"><strong>' +
          esc(kinds[j.template]) +
          '</strong>' +
          status(j.status) +
          '</span>' +
          '<span class="goal">' +
          esc(j.goal) +
          '</span><span class="row minor">' +
          time(j.createdAt) +
          '<span>' +
          j.progress +
          ' / ' +
          j.total +
          ' 步</span></span></button>'
      )
      .join('') ||
    '<div class="start"><svg viewBox="0 0 240 110" aria-hidden="true"><path d="M18 25h38l17 17h41l16-16h90M18 55h202M18 85h90l16-16h42l16 16h38"/>' +
      '<path d="M58 50v10m6-10v10m106-10v10m6-10v10"/><circle cx="109" cy="42" r="4"/><circle cx="137" cy="69" r="4"/>' +
      '<circle cx="18" cy="25" r="5"/><circle cx="18" cy="55" r="5"/><circle cx="18" cy="85" r="5"/>' +
      '<circle cx="220" cy="26" r="5"/><circle cx="220" cy="55" r="5"/><circle cx="220" cy="85" r="5"/></svg>' +
      '<strong>还没有委托</strong><p>从一次只读晨检开始，查看各端状态和待处理事项。</p><button data-quick="briefing">填入晨检目标 ↗</button></div>'
  );
}
function meters(devices) {
  return (
    devices
      .map((d) => {
        const systemHeadroom = Number.isFinite(d.systemFreePercent);
        const used = Math.round(
          100 - (systemHeadroom ? d.systemFreePercent : (d.freeBytes * 100) / d.totalBytes)
        );
        return (
          '<article class="reading"><div class="row"><strong>' +
          esc(d.id) +
          '</strong><small>' +
          (d.stale ? '已过期 · ' : '') +
          time(d.sampledAt) +
          '</small></div>' +
          '<meter aria-label="内存占用" value="' +
          used +
          '" max="100"></meter>内存占用 ' +
          used +
          '%' +
          (systemHeadroom ? ' · 系统空闲比例 ' + d.systemFreePercent + '%' : '') +
          ' · 原始空闲 ' +
          size(d.freeBytes) +
          '<p>' +
          (d.logicalCpus ? d.logicalCpus + ' 逻辑核心' : '核心数未检测') +
          ' · 运行 ' +
          (d.uptimeSec / 3600).toFixed(1) +
          ' 小时 · 电池 ' +
          (d.batteryPercent === null ? '未检测' : d.batteryPercent + '%') +
          '</p></article>'
        );
      })
      .join('') || empty('尚未获得采样，先执行一次硬件巡检。')
  );
}
function drawNotices() {
  const unread = state.notices.filter((n) => !n.read);
  $('inbox').textContent = '通知' + (unread.length ? ' · ' + unread.length : '');
  render(
    'notices',
    state.notices
      .map(
        (n) =>
          '<article class="record"><div class="row"><strong>' +
          esc(n.title) +
          '</strong>' +
          status(n.status) +
          '</div><p>' +
          esc(n.text) +
          '</p><div class="actions"><small>' +
          time(n.at) +
          '</small><button data-job="' +
          esc(n.workflowId) +
          '">查看委托</button>' +
          (admin() && n.delivery?.status === 'failed'
            ? '<button data-retry="' + n.id + '">重试通知</button>'
            : '') +
          (n.read ? '' : '<button data-read="' + esc(n.id) + '">标为已读</button>') +
          '</div></article>'
      )
      .join('') || empty('暂无通知。')
  );
  if (notifying && window.Notification?.permission === 'granted') {
    for (const n of unread)
      if (!seen.has(n.id)) {
        try {
          new Notification('GLCACS · ' + n.title, { body: states[n.status], tag: n.id });
        } catch {
          notifying = false;
        }
      }
  }
  state.notices.forEach((n) => seen.add(n.id));
}
const defaults = ['briefing', 'hardware', 'collaborate'];
const allowed = (k) => admin() || state.policy?.templates?.includes(k);
let scopeTarget = null;
function showScope(g) {
  if (!admin() || !g || g.role !== 'operator') return;
  scopeTarget = g;
  const p = g.policy || { templates: defaults, devices: state.devices.map((d) => d.id), sessions: [] };
  $('scope-title').textContent = '编辑授权 · ' + g.label;
  const box = (k, v, checked) =>
    '<label><input type="checkbox" value="' +
    esc(k) +
    '" ' +
    (checked ? 'checked' : '') +
    ' />' +
    esc(v) +
    '</label>';
  $('scope-devices').innerHTML = state.devices
    .map((d) => box(d.id, d.label + ' · ' + d.id, p.devices.includes(d.id)))
    .join('');
  $('scope-templates').innerHTML = [
    'briefing',
    'hardware',
    'collaborate',
    'git',
    'verify',
    'handoff',
    'compose',
    'runtime',
    'network',
    'inbox',
    'migrate',
  ]
    .map((k) => box(k, kinds[k], p.templates.includes(k)))
    .join('');
  $('scope-sessions').value = (p.sessions || []).map((s) => [s.device, s.agent, s.id].join(' ')).join('\n');
  $('scope-form').hidden = false;
  $('scope-form').scrollIntoView({ block: 'start' });
}
$('close-scope').onclick = () => {
  scopeTarget = null;
  $('scope-form').hidden = true;
};
form('scope-form', 'save-scope', async () => {
  const g = scopeTarget;
  if (!g) return;
  const checked = (id) => all('#scope-' + id + ' input:checked').map((el) => el.value);
  const sessions = $('scope-sessions')
    .value.split(/\r?\n/)
    .filter((x) => x.trim())
    .map((line) => {
      const row = line.trim().split(/\s+/);
      if (row.length !== 3) throw new Error(issues.invalid_policy_sessions);
      return { device: row[0], agent: row[1], id: row[2] };
    });
  const policy = { devices: checked('devices'), templates: checked('templates'), sessions };
  if (!confirm('保存「' + g.label + '」的授权？将停止该授权的未完成委托。')) return;
  await request('/grants/' + g.id, { revision: g.revision || 1, policy }, 'PUT');
  $('close-scope').click();
  await refresh();
  message('授权范围已更新，手机刷新即可生效。', false);
});
function drawScope() {
  const blocked = [];
  for (const opt of $('template').options) {
    if (!opt.value) continue;
    if (!opt.dataset.title) opt.dataset.title = opt.textContent;
    opt.disabled = !allowed(opt.value) || (opt.value === 'runtime' && !state.runtime);
    opt.hidden = opt.value === 'release' && !admin();
    const text = opt.dataset.title + (opt.disabled ? ' · 未授权' : '');
    if (opt.textContent !== text) opt.textContent = text;
    if (opt.disabled && !opt.hidden) blocked.push(kinds[opt.value]);
  }
  if ($('template').selectedOptions[0]?.disabled) {
    $('template').value = '';
    resetPreview();
    layoutComposer();
  }
  $('scope-note').hidden = admin();
  $('scope-note').textContent = blocked.length
    ? '未授权 · ' + blocked.join('、') + '。请管理员在「访问管理 → 授权记录」编辑范围。'
    : state.runtime || state.autoApproval?.enabled
      ? '仅可在授权范围内操作。敏感操作须由管理员批准。'
      : '文件写入、配置迁移及智能体调用须由管理员批准。';
  $('sample').disabled = !allowed('hardware');
  options('bound-session', [
    ['', '新建会话'],
    ...(state.policy?.sessions || []).map((s) => [s.id, s.device + ' · ' + s.agent + ' · ' + s.id]),
  ]);
  $('session-field').hidden = !admin();
  $('bound-field').hidden = admin() || !state.policy?.sessions?.length;
}
function drawState() {
  $('role').textContent = admin() ? '管理员' : '手机授权';
  $('count').textContent = state.onlineCount + ' / ' + state.devices.length;
  $('lastseen').textContent = time(state.sampledAt);
  render('nodes', state.devices.map(device).join('') || empty('未登记设备。'));
  const total = admin() ? state.attention.length : state.attention.count;
  $('attention').hidden = total === 0;
  $('attention').textContent =
    total + ' 个终端任务等待人工或待核对。' + (admin() ? '前往「终端与对话」查看。' : '请联系管理员查看。');
  render('recent', jobs(state.workflows.slice(0, 4)));
  drawHistory();
  $('paused').hidden = !state.paused;
  $('submit-job').disabled = state.paused || submitting;
  $('instant').disabled = state.paused || submitting || planning;
  render('meters', meters(state.telemetry || []));
  render(
    'sensors',
    state.sensors
      .map(
        (s) =>
          '<article class="record"><div class="row"><strong>' +
          esc(s.id) +
          '</strong>' +
          (s.stale ? status('已过期') : '当前读数') +
          '</div><p>' +
          esc(s.value) +
          ' ' +
          esc(s.unit) +
          ' · ' +
          time(s.sampledAt) +
          '</p></article>'
      )
      .join('') || empty('尚未接入外部读数。管理员可在访问管理中为单个传感器授权。')
  );
  const opts = [['', '自动选择'], ...state.devices.map((d) => [d.id, d.label + (d.online ? '' : ' · 离线')])];
  for (const field of ['source', 'destination', 'recipient', 'worker']) options(field, opts);
  drawScope();
  if (admin()) drawAdmin();
  drawNotices();
}

function drawHistory() {
  const rows = [...new Map([...more, ...state.workflows].map((row) => [row.id, row])).values()];
  const recent = new Set(state.workflows.map((j) => j.id));
  render('jobs', jobs([...state.workflows, ...rows.filter((j) => !recent.has(j.id))]));
  $('more-jobs').hidden = more.length ? !hasMore : state.workflows.length < 80;
}
$('more-jobs').onclick = () =>
  work(async () => {
    const data = await request('/workflows?offset=' + (state.workflows.length + more.length) + '&limit=80');
    more.push(...data.items);
    hasMore = data.hasMore;
    drawHistory();
  }, $('more-jobs'));
function drawApprovals() {
  const owners = [
    { id: 'admin', label: '管理端', autoApproval: state.autoApproval },
    ...state.grants.filter((g) => g.role === 'operator' && g.expiresAt > state.sampledAt),
  ];
  render(
    'approval-list',
    owners.map(({ id, label, autoApproval, expiresAt }) => {
      const note = id === 'admin' ? '管理端发起的委托' : '手机 · ' + time(expiresAt) + ' 到期';
      const on = autoApproval?.enabled === true;
      return (
        '<div class="approval-toggle"><div><strong>' + esc(label) + '</strong><small>' +
        esc(note) + '</small></div><button type="button" role="switch" aria-checked="' +
        on + '" aria-label="' + esc(label + ' · 帮我批准') + '" data-auto-owner="' + esc(id) +
        '"' + (autoApproval ? '' : ' disabled') + '>' + (on ? '已开启' : '已关闭') + '</button></div>'
      );
    }).join('')
  );
}
async function toggleApproval(owner) {
  const grant = owner === 'admin' ? null : state.grants.find((g) => g.id === owner);
  const mode = owner === 'admin' ? state.autoApproval : grant?.autoApproval;
  if (!mode) throw new Error(issues.approval_changed);
  const result = await request('/approvals', {
    owner, enabled: !mode.enabled, revision: mode.revision,
    ...(grant ? { grantRevision: grant.revision || 1 } : {}),
  });
  await refresh();
  message((grant?.label || '管理端') + ' · 帮我批准已' + (result.enabled ? '开启' : '关闭'), false);
  all('[data-auto-owner]').find((el) => el.dataset.autoOwner === owner)?.focus({ preventScroll: true });
}
function drawAdmin() {
  drawApprovals();
  $('toggle-pause').textContent = state.paused ? '恢复派发' : '暂停派发';
  render(
    'bindings',
    state.devices
      .map(
        (d) =>
          '<article class="record"><div class="row"><strong>' +
          esc(d.label) +
          ' · ' +
          identityLabel(d.identity) +
          '</strong>' +
          (d.identity === 'individual'
            ? '<button class="danger" data-revoke="' + esc(d.id) + '">撤销设备凭据</button>'
            : '') +
          '</div><p>' +
          esc(d.id) +
          ' · ' +
          (d.online ? '在线' : '离线') +
          ' · 最近连接 ' +
          time(d.lastSeen) +
          '</p></article>'
      )
      .join('')
  );
  const m = state.metrics;
  const pair = (name, value) =>
    '<div><small>' + esc(name) + '</small><strong>' + esc(value) + '</strong></div>';
  render(
    'metrics',
    pair('完成 / 已结束', m.succeeded + ' / ' + m.ended) +
      pair('完整采集或验件', m.complete) +
      pair('误报 / 人工复核', m.falsePositives + ' / ' + m.reviewed) +
      pair('人工 / 自动批准', m.approvalCount + ' / ' + (m.autoApprovalCount || 0)) +
      pair('平均用时', m.meanDurationMs == null ? '—' : (m.meanDurationMs / 1000).toFixed(1) + ' s') +
      pair('已计量 tokens', m.measuredCalls ? m.tokens : '—') +
      pair('估算费用', m.estimatedCost == null ? '—' : m.estimatedCost.toFixed(4) + ' ' + state.costUnit) +
      '<p>工作流共 ' +
      m.total +
      ' 条。智能体调用 ' +
      m.agentCalls +
      ' 次，其中 ' +
      m.measuredCalls +
      ' 次返回用量，' +
      m.pricedCalls +
      ' 次有配置单价。未计量部分不计入估算。</p>'
  );
  options('context', [
    ['', '不附加'],
    ...state.memory.map((m) => [m.id, areas[m.space] + ' · ' + m.title + ' / V' + m.revision]),
  ]);
  drawNotes();
  render(
    'rules-list',
    state.rules
      .map((r) => {
        const label =
          r.trigger === 'daily'
            ? '每天 ' + r.at
            : r.trigger === 'offline'
              ? '节点离线'
              : r.sensorId + ' > ' + r.above;
        return (
          '<article class="record"><div class="row"><strong>' +
          esc(label) +
          '</strong><button data-remove="rules" data-id="' +
          r.id +
          '">停用并删除</button></div>' +
          '<p>' +
          esc(kinds[r.template]) +
          ' · ' +
          (r.error
            ? '触发失败'
            : r.lastJob
              ? '<button data-job="' + r.lastJob + '">最近记录 ↗</button>'
              : '等待触发') +
          '</p></article>'
        );
      })
      .join('') || empty('暂无规则，默认不自动执行。')
  );
  render(
    'grants',
    state.grants
      .map(
        (g) =>
          '<article class="record"><div class="row"><strong>' +
          esc(g.label) +
          '</strong><button data-remove="grants" data-id="' +
          g.id +
          '">撤销</button></div><p>' +
          (g.role === 'sensor'
            ? '传感器 · ' + esc(g.sensorId)
            : '手机 · ' + esc((g.policy?.templates || defaults).map((k) => kinds[k]).join('、'))) +
          ' · ' +
          time(g.expiresAt) +
          (g.expiresAt <= state.sampledAt ? ' 已过期' : ' 到期') +
          '</p>' +
          (g.role === 'operator' && g.expiresAt > state.sampledAt
            ? '<button data-policy="' + esc(g.id) + '">编辑范围</button>'
            : '') +
          '</article>'
      )
      .join('') || empty('尚未签发临时授权。')
  );
  render(
    'audit',
    state.audit
      .map(
        (a) =>
          '<div class="audit-line"><small>' +
          time(a.at) +
          '</small><code>' +
          esc(a.event) +
          '</code><span>' +
          esc(a.actor) +
          '</span><code>' +
          esc(a.subject) +
          '</code></div>'
      )
      .join('') || empty('暂无操作记录。')
  );
}
function drawNotes() {
  const term = $('search').value.trim().toLowerCase();
  render(
    'notes',
    state.memory
      .filter((m) =>
        [m.title, m.text, m.source, m.space, areas[m.space]].join(' ').toLowerCase().includes(term)
      )
      .map(
        (m) =>
          '<article class="record"><div class="row"><strong>' +
          esc(m.title) +
          '</strong><small>' +
          areas[m.space] +
          ' / V' +
          m.revision +
          '</small></div><p class="plain">' +
          esc(m.text) +
          '</p><small>' +
          esc(m.source) +
          ' · ' +
          time(m.updatedAt) +
          '</small><div class="actions"><button data-edit="' +
          m.id +
          '">编辑</button>' +
          '<button data-remove="memory" data-id="' +
          m.id +
          '" data-revision="' +
          m.revision +
          '">删除</button></div></article>'
      )
      .join('') || empty('没有匹配的记忆。')
  );
}
const describe = {
  'data.compute': '隔离计算',
  'network.check': '连通性检查 · 3 次 ICMP',
  'result.compare': '比对两步结果',
  'model.reply': '模型直接作答 · 未调用设备',
  'agent.run': '分析目标',
  'agent.execute': '按批准指令执行',
  'ccswitch.inspect': '检查源配置、目标数据库和本机路由',
  'ccswitch.apply': '备份并导入 · 不切换当前供应商',
  'ccswitch.verify': '回读配置与路由状态',
  'ccswitch.rollback': '撤销本次新增配置',
  'agent.review': '独立复核',
  'device.health': '采集设备指标',
  'git.inspect': '只读检查项目',
  'artifact.inspect': '读取附件并校验',
  'inbox.accept': '写入专用收件箱',
  'inbox.receipt': '回读并核对收件回执',
};
const needsReview = (s) => s.approval && s.approvalMode !== 'auto' && !s.approved;
function reviewReason(reason) {
  return {
    sensitive: '涉及敏感操作或文件',
    sensitive_context: '前序结果可能含敏感内容，需先核对',
    private_context: '使用已有会话、记忆或交给智能体的附件',
    protected_action: '超出常规授权范围',
    planner_fallback: '规划未通过校验',
    unavailable: '设备、身份或能力无法确认',
    mode_changed: '帮我批准设置或手机授权已变更',
    approval_changed: '派发前授权条件发生变化',
    uncertain: '无法确定是常规操作',
  }[reason] || '请核对本次操作';
}
function stepApproval(s) {
  if (s.approved?.by === 'policy') return '<small class="step-approval">已自动批准</small>';
  if (s.approved) return '<small>已人工批准</small>';
  if (s.approvalMode === 'manual') return '<small class="caution">需审批 · ' + esc(reviewReason(s.approvalReason)) + '</small>';
  if (s.approvalMode === 'auto') return '<small class="step-approval">自动批准 · 派发前复查</small>';
  return '';
}
function steps(plan) {
  return (
    '<ol class="steps">' +
    plan.steps
      .map((s, i) => {
        const label =
          (s.action.startsWith('report.') ? '生成报告' : describe[s.action] || s.action) +
          (s.role ? ' · ' + { source: '源文件', preview: '预览', artifact: '成品' }[s.role] : '');
        const evidence = s.result
          ? '<details><summary>查看证据</summary><pre>' +
            esc(JSON.stringify(s.result, null, 2)) +
            '</pre></details>'
          : '';
        const attempt = s.attempts
          ? '<small>尝试 ' + s.attempts + ' 次' + (s.taskId ? ' · 任务 ' + esc(s.taskId) : '') + '</small>'
          : '';
        return (
          '<li><div class="step-index">' +
          String(i + 1).padStart(2, '0') +
          '</div><div><div class="row"><strong>' +
          esc(label) +
          '</strong>' +
          (s.status ? status(s.status) : s.approval && !s.approvalMode ? status('需审批') : '') +
          '</div><code>' +
          esc(s.target) +
          (s.agent ? ' / ' + esc(s.agent) : '') +
          ' · ' +
          esc(s.action) +
          '</code>' +
          stepApproval(s) +
          (plan.template === 'runtime' && s.dependsOn.length && !s.action.startsWith('report.')
            ? '<small>取自步骤 ' + s.dependsOn.map((i) => i + 1).join('、') + '</small>'
            : '') +
          (s.readsFile ? '<small>读取上传的原件</small>' : '') +
          (s.code ? '<details><summary>查看计算代码</summary><pre>' + esc(s.code) + '</pre></details>' : '') +
          (s.args?.host ? '<p>域名 ' + esc(s.args.host) + '</p>' : '') +
          (s.args?.projectId ? '<p>项目 ' + esc(s.args.projectId) + '</p>' : '') +
          (s.instruction ? '<p class="plain">' + esc(s.instruction) + '</p>' : '') +
          (s.sessionId ? '<code>续接会话 · ' + esc(s.sessionId) + '</code>' : '') +
          (s.error ? '<p class="caution">' + esc(issues[s.error] || s.error) + '</p>' : '') +
          attempt +
          evidence +
          '</div></li>'
        );
      })
      .join('') +
    '</ol>'
  );
}
function references(p) {
  let html = '';
  if (p.template === 'runtime') {
    const labels = {
      local: '申请本机执行',
      model: '模型规划',
      structured: '指定步骤',
      fallback: '待人工确认',
    };
    html +=
      '<div class="reference"><strong>' +
      esc(labels[p.planner]) +
      '</strong>' +
      (p.plannerUsage ? '<code>' + esc(p.plannerUsage.model) + '</code>' : '') +
      (p.warning ? '<p class="caution">' + esc(issues[p.warning] || p.warning) + '</p>' : '') +
      (p.id
        ? ''
        : '<p>' +
          (p.steps.some(needsReview)
            ? '有步骤需要管理员确认，提交后会在对应步骤暂停。'
            : p.steps.some((s) => s.approvalMode === 'auto')
              ? '帮我批准已开启。提交后按步骤复查并自动批准。'
              : '确认后可直接执行。') +
          ' 预览有效至 ' +
          time(p.expiresAt) +
          '</p>') +
      '</div>';
  }
  if (p.steps.some((s) => s.confirm))
    html +=
      '<p class="caution">仅交接本人上传的原件，写入目标专用收件箱，不覆盖、不打开。请核对文件和目标。</p>';
  if (p.route) {
    const r = p.route;
    html +=
      '<div class="reference"><strong>' +
      esc(r.name) +
      ' · Codex</strong><p>' +
      esc(r.source) +
      ' → ' +
      esc(r.destination) +
      '</p>' +
      (p.template === 'rollback'
        ? '<p>仅移除未被改动且未启用的新增项。原备份保留。</p>'
        : '<p>先只读检查。批准后通过 SSH 传输本项和凭据，备份目标库，按需运行同版图片路由（仅本机 15722 端口）。不切换供应商，不调用模型。</p>') +
      (p.steps[0].result?.router
        ? '<strong>图片路由 · ' + (p.steps[0].result.router === 'ready' ? '就绪' : '需启动') + '</strong>'
        : '') +
      '</div>';
  }
  if (p.file)
    html +=
      '<div class="reference"><strong>' +
      esc(p.file.name) +
      ' · ' +
      size(p.file.size) +
      '</strong><code>SHA-256　' +
      esc(p.file.sha256) +
      '</code></div>';
  if (p.bundle) {
    html += '<p>清单单位 · ' + esc(p.bundle.unit) + '</p>';
    for (const f of [p.bundle.source, p.bundle.preview, p.bundle.manifest])
      html +=
        '<div class="reference">' +
        esc(f.name) +
        ' · ' +
        size(f.size) +
        '<code>' +
        esc(f.sha256) +
        '</code></div>';
  }
  if (p.memory?.length)
    html +=
      '<div class="reference">附加记忆 · ' +
      p.memory.map((m) => esc(m.title) + ' V' + m.revision).join('、') +
      '</div>';
  if (p.unavailable.length)
    html += '<p class="caution">未纳入计划 · ' + esc(p.unavailable.join('、')) + '</p>';
  return html;
}
function showDecision(j) {
  const a = j.approval;
  const action = (name, label, kind = '') =>
    '<button class="' +
    kind +
    '" data-decision="' +
    name +
    '" data-workflow="' +
    j.id +
    '" data-approval="' +
    esc(a?.id) +
    '">' +
    label +
    '</button>';
  if (j.status === 'succeeded' && admin()) {
    const label = { verified: '已人工核验', false_positive: '已标记误报' }[j.evaluation?.outcome] || '待复核';
    return (
      '<div class="actions"><small>' +
      label +
      '</small><button data-verdict="verified" data-workflow="' +
      j.id +
      '">核验通过</button><button data-verdict="false_positive" data-workflow="' +
      j.id +
      '">标记误报</button>' +
      (j.template === 'migrate' ? '<button data-undo="' + esc(j.id) + '">预览撤销导入</button>' : '') +
      '</div>'
    );
  }
  if (['timeout', 'failed', 'cancelled', 'succeeded'].includes(j.status)) return '';
  if (j.status === 'unknown')
    return (
      '<p class="caution">结果无法确认，未自动重发。' +
      (admin() ? '只核对原任务或收件回执。' : '请管理员核对。') +
      '</p>' +
      (admin()
        ? '<div class="actions">' +
          action('reconcile', '核对原操作') +
          action('abandon', '人工关闭', 'danger') +
          '</div>'
        : '')
    );
  const cancel = action('cancel', '停止后续步骤', 'danger');
  const why = a?.reason ? '<p class="caution">等待管理员确认 · ' + esc(reviewReason(a.reason)) + '</p>' : '';
  if (!a || !admin()) return why + '<div class="actions">' + cancel + '</div>';
  const agent = a.action.startsWith('agent.');
  const draft =
    a.action === 'agent.review'
      ? '<p>将转发以下初稿</p><pre>' + esc(j.steps[0].result.answer) + '</pre>'
      : '';
  const context = j.memory
    .map((m) => state.memory.find((r) => r.id === m.id && r.revision === m.revision))
    .map((m) =>
      m
        ? '<p class="plain">' + esc(m.title) + ' · ' + esc(m.text) + '</p>'
        : '<p class="caution">记忆已变更，请重新预览。</p>'
    )
    .join('');
  return (
    '<article class="approval"><h3>确认本次操作</h3>' + why + '<p><strong>' +
    esc(a.target) +
    ' / ' +
    esc(a.action) +
    '</strong> · ' +
    time(a.expiresAt) +
    ' 前有效</p>' +
    (j.route
      ? '<p>请确认以上配置、目标和路由。仅允许本次操作。</p>'
      : a.action === 'agent.execute'
        ? '<p>节点将按本机权限执行下列指令，可能改动文件并产生费用。先前结果会作为参考交给后续节点。</p>' +
          steps(j)
        : agent
          ? '<p>将把目标、已选记忆及适用的初稿交给该端智能体，可能产生模型费用。该端仍按本地权限运行，请核查内容来源。</p>' +
            context +
            draft
          : '<p>将把以上文件写入接收端专用收件箱，文件名为操作编号，不自动打开。</p>') +
    '<code>操作编号　' +
    esc(a.operationId) +
    '</code><div class="actions">' +
    action('approve', '批准本次操作', 'approve') +
    (j.template !== 'runtime' && !j.autoApprovalRevision && j.steps.filter(needsReview).length > 1
      ? action('plan', '批准整单 · 含后续步骤')
      : '') +
    action('reject', '拒绝并结束') +
    '</div></article>'
  );
}
function drawDetail(j) {
  const report = j.steps.at(-1).result;
  const rows = report?.devices;
  const content =
    (j.template === 'briefing' || j.template === 'hardware') && rows?.length
      ? '<div class="readings">' + meters(rows) + '</div>'
      : j.template === 'runtime' && report
        ? '<div class="row"><h3>' +
          (j.steps[0].action === 'model.reply' ? '模型回复' : '执行结果') +
          '</h3><button id="copy-result">复制结果</button></div><pre id="runtime-answer">' +
          esc(report.answer) +
          '</pre>' +
          (report.truncated ? '<small>结果较长，完整内容见步骤证据。</small>' : '')
        : report?.answer
          ? '<h3>' +
            (j.template === 'compose' ? '执行回复' : '复核意见') +
            '</h3><p class="plain">' +
            esc(report.answer) +
            '</p>'
          : j.template === 'git' && rows?.length
            ? '<p>' +
              (rows.length > 1 ? (report.sameCommit ? '提交一致' : '未确认提交一致') : '仅有一端数据') +
              '</p>' +
              rows
                .map(
                  (d) =>
                    '<code>' + esc(d.id) + ' · ' + esc(d.branch) + ' · ' + esc(d.head || '无提交') + '</code>'
                )
                .join('')
            : '';
  render(
    'detail',
    '<div class="row"><h2>' +
      esc(kinds[j.template]) +
      '</h2><button id="close-job">收起详情</button></div>' +
      '<div class="actions">' +
      status(j.status) +
      '<small>' +
      time(j.createdAt) +
      ' · ' +
      esc(j.owner === 'admin' ? '管理员' : '手机授权') +
      '</small></div>' +
      '<h3 class="outcome">' +
      esc(j.summary) +
      '</h3><p class="plain">' +
      esc(j.goal) +
      '</p>' +
      references(j) +
      showDecision(j) +
      content +
      '<details class="trace"><summary>步骤与证据 · ' +
      j.steps.length +
      '</summary>' +
      steps(j) +
      '<code>委托编号　' +
      esc(j.id) +
      '</code><code>计划摘要　' +
      esc(j.planHash) +
      '</code></details>'
  );
  if ($('copy-result'))
    $('copy-result').onclick = () =>
      work(async () => {
        await navigator.clipboard.writeText(report.answer);
        message('已复制结果', false);
      }, $('copy-result'));
  $('detail').hidden = !['history', 'home'].includes(page);
}
async function showJob(id, focus = false) {
  const current = ++detailSeq;
  selected = id;
  const job = await request('/workflows/' + id);
  if (current !== detailSeq || selected !== id) return;
  if (details?.id !== id || details.revision !== job.revision) {
    details = job;
    drawDetail(job);
  }
  if (focus) {
    if (!['home','history'].includes(page)) changeScreen('history');
    $('detail').hidden = false;
    $('detail').focus({ preventScroll: true });
    $('detail').scrollIntoView({ block: 'start' });
  }
}
const canChat=()=>admin() || Boolean(state?.runtime && allowed('runtime'));
async function refresh() {
  const current = ++seq;
  const data = await request();
  if (current !== seq) return;
  if (!state) {
    sessionStorage.setItem(storageKey, key);
    $('login-key').value = '';
    $('frame').hidden = $('session').hidden = false;
    $('login').hidden = true;
    all('[data-admin]').forEach((el) => {
      el.hidden = data.role !== 'admin';
    });
  }
  if (state && state.grantRevision !== data.grantRevision) {
    resetPreview();
    uploadedFiles = new WeakMap();
    detailSeq++;
    selected = null;
    details = null;
    more = [];
    hasMore = false;
    $('detail').hidden = true;
    render('detail', '');
    $('composer').reset();
    $('scope-note').hidden = false;
  }
  const signedIn=!state;
  const modeChanged = state && state.autoApproval?.revision !== data.autoApproval?.revision;
  if (modeChanged) resetPreview();
  const change = !state || modeChanged || state.grantRevision !== data.grantRevision || state.version !== data.version;
  state = data;
  if (change) layoutComposer();
  online = true;
  $('link').textContent = 'LINK ONLINE';
  drawState();
  const chat=canChat();
  document.querySelector('[data-page="direct"]').hidden=!chat;
  updateConsole({data,key,request,signOut,upload,canChat:chat});
  if(signedIn || (!chat && page==='direct'))changeScreen(chat?'direct':'home');
  if (selected && !document.hidden && !details?.approval && ['home', 'history'].includes(page)) {
    if (state.workflows.find((j) => j.id === selected)?.revision !== details?.revision)
      await showJob(selected);
  } else if (
    details?.approval &&
    state.workflows.find((j) => j.id === selected)?.revision !== details.revision
  ) {
    await showJob(selected);
  }
}
async function poll() {
  try {
    if (state && key && (!document.hidden || notifying)) await refresh();
  } catch (e) {
    if (online) message(e.message);
    $('link').textContent = 'LINK LOST · 正在重连';
    online = false;
  } finally {
    setTimeout(poll, document.hidden ? 15000 : selected ? 2200 : 5000);
  }
}
let planning = false,
  submitting = false;
function resetPreview() {
  revision++;
  draft = null;
  $('plan').hidden = $('submit-job').hidden = true;
  if (state) $('instant').hidden = !canInstant();
}
function usesRuntime() {
  return Boolean(
    state?.runtime && ($('template').value === 'runtime' || (!$('template').value && state.runtime.planner))
  );
}
function canInstant() {
  return usesRuntime() || (state?.autoApproval?.enabled &&
    !['migrate','release'].includes($('template').value));
}
function layoutComposer() {
  const kind = $('template').value;
  $('routing').hidden = !['handoff', 'collaborate', 'release'].includes(kind);
  const general = usesRuntime();
  $('run-options').hidden = !general && kind !== 'compose';
  $('run-options').open = kind === 'compose' || kind === 'runtime';
  $('options-caption').textContent = general ? '指定节点、会话或附件' : '指定节点或会话';
  $('runtime-extra').hidden = !general;
  const auto = state?.autoApproval?.enabled === true;
  $('auto-note').hidden = !auto;
  $('auto-note').textContent = auto
    ? '常规操作直接执行，敏感步骤仍需管理员确认。'
    : '';
  $('instant').hidden = !canInstant() || !!draft;
  $('preview').classList.toggle('primary', !canInstant());
  $('runtime-services').textContent = state?.runtime?.services?.length
    ? '已登记服务 · ' + state.runtime.services.join('、')
    : '';
  $('runtime-services').hidden = !state?.runtime?.services?.length;
  $('template').options[0].textContent = state?.runtime?.planner ? '自动 · 按目标规划' : '从目标识别流程';
  $('bundle-fields').hidden = $('recipient-field').hidden = kind !== 'release';
  $('context-field').hidden = kind !== 'collaborate' || !admin();
  $('project-field').hidden = kind !== 'git';
  $('file-field').hidden = !['verify', 'handoff', 'release'].includes(kind);
  $('guidance').textContent = general
    ? state.runtime.planner && $('planner').value !== 'local'
      ? '规划模型会收到目标与可用工具，可能计费。' + (auto ? '需要审批时先停在预览。' : '只读与隔离计算可直接执行，需本机权限时先停在预览。')
      : auto ? '不调用规划模型。需要审批时先停在预览。' : '不调用规划模型。提交后由管理员确认本机执行权限。'
    : {
        release:
          '预览会上传四个文件至控制机。第一端读取源文件和成品，第二端读取预览和成品，第三端批准后仅接收成品。',
        handoff:
          auto && allowed('inbox')
            ? '预览时上传原件。直接执行会校验并写入目标专用收件箱，随后回读。不覆盖、不打开。'
            : !admin() && allowed('inbox')
            ? '预览时上传附件。确认后第一端校验，第二端写入专用收件箱并回读。'
            : '预览会上传附件至控制机。第一端校验，批准后第二端写入收件箱，随后回读核验。',
        verify: '预览会上传附件至控制机。执行时各在线节点读取同一份附件并比对摘要，不写入收件箱。',
        collaborate: auto ? '仅分析与复核。初稿会交给第二端复核，含敏感信息时暂停。' : '仅分析与复核，不负责写入。管理员可逐步批准或批准整单。',
        compose:
          '每行一个节点和动作，最多八步。例如“先让 Windows 整理日志，然后让 Mac 复核结果”。智能体会按本地权限执行。跨端结果会传给后续节点。',
        migrate: state.route
          ? '仅新增「' +
            state.route.name +
            '」 · ' +
            state.route.source +
            ' → ' +
            state.route.destination +
            '。请勿粘贴凭据。'
          : '此范围内没有可用的登记路线。',
        git:
          '只读已登记的项目。可用 ID · ' +
          ([...new Set(state.devices.flatMap((d) => d.projects))].join('、') || '暂无'),
      }[kind] || (auto ? '直接执行会先检查计划，需要审批时停在预览。' : '先预览设备与步骤。需要写入文件或调用智能体时，另行审批。');
}
async function upload(id) {
  const file = $(id).files[0];
  if (!file?.size || file.size > 50 * 1024 * 1024)
    throw new Error('请为每个文件栏选择非空且不超过 50 MiB 的文件。');
  if (!uploadedFiles.has(file)) {
    const form = new FormData();
    form.append('files', file);
    const response = await request(admin() ? '/api/files' : base + '/uploads', form);
    uploadedFiles.set(file, response.files[0].fileId);
  }
  return uploadedFiles.get(file);
}
async function preview(direct = false) {
  if (planning || submitting) return;
  planning = true;
  $('preview').disabled = $('instant').disabled = true;
  $('planning').hidden = false;
  $('submit-job').hidden = true;
  try {
    await prepare(direct);
  } finally {
    planning = false;
    $('planning').hidden = true;
    $('preview').disabled = false;
    $('instant').disabled = !!state?.paused;
    $('submit-job').hidden = !draft;
  }
}
async function prepare(direct) {
  if (!online) throw new Error('请等待控制机重新连接。');
  const stamp = revision;
  const input = { goal: $('goal').value.trim(), template: $('template').value };
  if (usesRuntime()) {
    if (!input.goal) throw Error('请输入希望完成的目标。');
    if ($('planner').value === 'local') input.planner = 'local';
    if ($('runtime-file').files.length) input.fileId = await upload('runtime-file');
  }
  if (input.template === 'compose' || usesRuntime()) {
    const id = admin() ? $('worker-session').value.trim() : $('bound-session').value;
    const node = $('worker').value || state.policy?.sessions?.find((s) => s.id === id)?.device;
    if (id) input.sessionId = id;
    if (node) input.targets = [node];
  }
  if (!$('routing').hidden) input.targets = [$('source').value, $('destination').value].filter(Boolean);
  if (!$('context-field').hidden && $('context').value) input.memoryIds = [$('context').value];
  if (!$('project-field').hidden) input.projectId = $('project').value.trim();
  if (!$('file-field').hidden) input.fileId = await upload('attachment');
  if (input.template === 'release') {
    input.targets.push($('recipient').value);
    input.sourceFileId = await upload('source-file');
    input.previewFileId = await upload('preview-file');
    input.manifestFileId = await upload('manifest-file');
    input.expectedUnit = $('unit').value;
  }
  if (stamp !== revision) return;
  const plan = await request('/plans', input);
  if (stamp !== revision) return;
  if (plan.question) {
    resetPreview();
    render(
      'plan',
      '<h3>还需要一条信息</h3><p class="plain">' +
        esc(plan.question) +
        '</p><small>请在任务目标中补充，尚未派发。</small>'
    );
    $('plan').hidden = false;
    $('plan').scrollIntoView({ block: 'nearest' });
    return;
  }
  const idempotencyKey =
    draft?.planHash === plan.planHash
      ? draft.idempotencyKey
      : [...crypto.getRandomValues(new Uint8Array(16))].map((n) => n.toString(16).padStart(2, '0')).join('');
  draft = {
    ...(plan.draftId ? { template: 'runtime', draftId: plan.draftId } : input),
    planHash: plan.planHash,
    idempotencyKey,
  };
  const guarded = plan.steps.some(needsReview);
  const confirmInbox = plan.steps.some((s) => s.confirm);
  if (confirmInbox && plan.draftId) draft.confirmInbox = true;
  $('submit-job').textContent = guarded ? '提交审批' : confirmInbox ? '确认交接原附件' : '确认派发';
  $('instant').hidden = true;
  render(
    'plan',
    '<div class="row"><h3>' +
      esc(kinds[plan.template]) +
      '</h3><small>限时 ' +
      Math.ceil(plan.budgetSec / 60) +
      ' 分钟</small></div>' +
      references(plan) +
      steps(plan)
  );
  $('plan').hidden = $('submit-job').hidden = false;
  if (direct && !guarded && !confirmInbox) {
    $('planning').textContent = '正在派发…';
    try {
      await dispatch();
    } finally {
      $('planning').textContent = '正在生成计划…';
    }
  } else $('plan').scrollIntoView({ block: 'nearest' });
}
async function dispatch() {
  if (!draft || submitting || state.paused) return;
  const current = draft;
  submitting = true;
  $('submit-job').disabled = true;
  let job;
  try {
    job = await request('/workflows', current);
  } catch (e) {
    if (current === draft) $('submit-job').textContent = '重试同一派发';
    throw e;
  } finally {
    submitting = false;
    $('submit-job').disabled = state.paused;
  }
  if (current === draft) {
    $('composer').reset();
    resetPreview();
    layoutComposer();
  }
  await showJob(job.id, true);
  await refresh();
}

function wipeGrant() {
  $('issued-token').value = '';
  $('issued').hidden = true;
}
function form(id, button, run) {
  $(id).addEventListener('submit', (e) => {
    e.preventDefault();
    work(run, $(button));
  });
}
form('composer', 'preview', preview);
$('instant').onclick = () => work(() => preview(true), $('instant'));
$('planner').onchange = () => {
  resetPreview();
  layoutComposer();
  $('run-options').open = true;
};
$('submit-job').onclick = () => work(dispatch, $('submit-job'));
$('composer').oninput = resetPreview;
$('template').onchange = () => {
  resetPreview();
  layoutComposer();
};
form('memory-form', 'save-note', async () => {
  const saved = await request(
    '/memory' + (editNote ? '/' + editNote.id : ''),
    {
      title: $('note-title').value,
      text: $('note-text').value,
      source: $('source-note').value,
      space: $('space').value,
      revision: editNote?.revision,
    },
    editNote ? 'PUT' : 'POST'
  );
  $('memory-form').reset();
  $('search').value = '';
  message('已保存 ' + saved.title, false);
  await refresh();
});
$('memory-form').onreset = () => {
  editNote = null;
  $('save-note').textContent = '保存记忆';
};
$('search').oninput = drawNotes;
$('trigger').onchange = () => {
  $('at-field').hidden = $('trigger').value !== 'daily';
  $('sensor-fields').hidden = $('trigger').value !== 'threshold';
  $('above').required = $('rule-sensor').required = !$('sensor-fields').hidden;
};
form('rule-form', 'save-rule', async () => {
  const trigger = $('trigger').value;
  const input = { trigger, template: $('safe-template').value };
  if (trigger === 'daily') input.at = $('rule-at').value;
  if (trigger === 'threshold')
    Object.assign(input, { sensorId: $('rule-sensor').value.trim(), above: $('above').valueAsNumber });
  await request('/rules', input);
  message('只读规则已启用。', false);
  await refresh();
});
$('grant-role').onchange = () => {
  const sensor = $('grant-role').value === 'sensor';
  $('grant-sensor-field').hidden = !sensor;
  $('grant-sensor').required = sensor;
  $('hours').max = sensor ? '8760' : '168';
  wipeGrant();
};
form('grant-form', 'issue-grant', async () => {
  wipeGrant();
  const result = await request('/grants', {
    role: $('grant-role').value,
    label: $('grant-label').value,
    hours: $('hours').valueAsNumber,
    sensorId: $('grant-sensor').value.trim(),
  });
  if (page === 'access') {
    $('issued-token').value = result.token;
    $('issued').hidden = false;
    $('issued').scrollIntoView({ block: 'nearest' });
  }
  await refresh();
});
$('forget-key').onclick = wipeGrant;
$('copy-key').onclick = () =>
  work(async () => {
    if (!navigator.clipboard) throw new Error('需要 HTTPS 或本机地址才能复制。');
    await navigator.clipboard.writeText($('issued-token').value);
    message('密钥已复制。请妥善保管，勿粘贴到聊天中。', false);
  });
$('inbox').onclick = () => {
  $('notices-panel').hidden = !$('notices-panel').hidden;
};
$('notify').onclick = () =>
  work(async () => {
    if (!window.Notification || (await Notification.requestPermission()) !== 'granted') {
      throw new Error('此浏览器未授权通知，可随时查看站内通知。');
    }
    notifying = !notifying;
    $('notify').textContent = notifying ? '关闭本页提醒' : '启用浏览器提醒';
    message(notifying ? '本页打开且可连接控制机时提醒。' : '已关闭本页提醒。', false);
  });
$('voice').onclick = () =>
  work(() => {
    if (activeVoice) return activeVoice.stop();
    const Recognizer = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognizer) throw new Error('当前浏览器不支持语音识别，请使用键盘输入或系统听写。');
    if (!confirm('浏览器可能将语音发送给其识别服务。允许开始一次中文听写？只会填入文字。')) return;
    const recorder = new Recognizer();
    recorder.lang = 'zh-CN';
    recorder.maxAlternatives = 1;
    recorder.onresult = (e) => {
      $('goal').value = ($('goal').value + ' ' + e.results[0][0].transcript).trim().slice(0, 3000);
      resetPreview();
      $('goal').focus();
    };
    recorder.onerror = () => message('识别未完成，请检查麦克风权限，或使用键盘输入。');
    recorder.onend = () => {
      activeVoice = null;
      $('voice').textContent = '语音输入';
    };
    recorder.start();
    activeVoice = recorder;
    $('voice').textContent = '停止听写';
  });
function quick(kind) {
  changeScreen('home');
  $('goal').value = kinds[kind];
  $('template').value = kind;
  resetPreview();
  layoutComposer();
  $('goal').focus();
}
$('sample').onclick = () => {
  quick('hardware');
  work(preview, $('preview'));
};
$('all-jobs').onclick = () => changeScreen('history');
$('refresh').onclick = () => work(async()=>{await refresh();if(page==='direct') await refreshConsole(true);},$('refresh'));
$('logout').onclick = signOut;
$('toggle-pause').onclick = () =>
  work(async () => {
    const paused = !state.paused;
    if (
      !confirm(
        paused ? '暂停新派发？已经发送的操作可能仍在运行。' : '恢复派发？未发送的排队任务与规则也将恢复。'
      )
    )
      return;
    await request('/control', { paused });
    await refresh();
  }, $('toggle-pause'));
document.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if (d.page) return changeScreen(d.page);
  if (d.autoOwner && admin()) return work(() => toggleApproval(d.autoOwner), button);
  if (d.policy) return showScope(state.grants.find((g) => g.id === d.policy));
  if (d.undo)
    return work(async () => {
      const input = { template: 'rollback', previousId: d.undo };
      const p = await request('/plans', input);
      if (
        !confirm(
          '撤销「' +
            p.route.name +
            '」在 ' +
            p.route.destination +
            ' 的本次导入？仅当未切换且未修改时允许。提交后仍需批准。'
        )
      )
        return;
      const job = await request('/workflows', {
        ...input,
        planHash: p.planHash,
        idempotencyKey: 'undo-' + d.undo,
      });
      await showJob(job.id, true);
      await refresh();
    }, button);
  if (d.revoke)
    return work(async () => {
      if (!confirm('撤销 ' + d.revoke + ' 的当前凭据并断开连接？必须在该设备上配置新凭据才能重新接入。'))
        return;
      await request('/revoke', { deviceId: d.revoke });
      await refresh();
    }, button);
  if (d.retry)
    return work(async () => {
      await request('/notices/' + d.retry + '/retry', {});
      await refresh();
    }, button);
  if (d.verdict)
    return work(async () => {
      await request('/workflows/' + d.workflow + '/evaluate', { outcome: d.verdict });
      await showJob(d.workflow);
      await refresh();
    }, button);
  if (d.quick) return quick(d.quick);
  if (button.id === 'close-job') {
    detailSeq++;
    selected = details = null;
    $('detail').hidden = true;
  }
  if (d.job)
    return work(async () => {
      if (!['history', 'home'].includes(page)) changeScreen('history');
      $('notices-panel').hidden = true;
      await showJob(d.job, true);
    }, button);
  if (d.read)
    return work(async () => {
      await request('/notices/' + d.read + '/read', {});
      await refresh();
    }, button);
  if (d.edit) {
    const m = state.memory.find((n) => n.id === d.edit);
    if (!m) return;
    editNote = m;
    $('space').value = m.space;
    $('note-title').value = m.title;
    $('note-text').value = m.text;
    $('source-note').value = m.source;
    $('save-note').textContent = '更新 V' + m.revision;
    $('note-title').focus();
  }
  if (d.remove)
    return work(async () => {
      if (!confirm('确定' + button.textContent + '这条记录？')) return;
      await request(
        '/' + d.remove + '/' + d.id + (d.revision ? '?revision=' + d.revision : ''),
        undefined,
        'DELETE'
      );
      if (d.remove === 'grants') wipeGrant();
      if (d.id === editNote?.id) $('memory-form').reset();
      await refresh();
    }, button);
  if (d.decision)
    return work(async () => {
      if (d.decision === 'cancel' && !confirm('停止后续派发？已执行的操作可能无法撤回。')) return;
      if (
        d.decision === 'abandon' &&
        !confirm('尚未确认原操作结果。标记为人工关闭，不重发或撤回已执行动作？')
      )
        return;
      const whole = d.decision === 'plan';
      if (
        whole &&
        (!details ||
          details.id !== d.workflow ||
          details.approval?.id !== d.approval ||
          !confirm('批准整份计划？后续已列出的智能体调用会自动执行并接收前序结果，不再逐次询问。'))
      )
        return;
      await request('/workflows/' + d.workflow + '/' + (whole ? 'approve' : d.decision), {
        ...(whole ? { scope: 'plan', planHash: details.planHash } : {}),
        approvalId: d.approval,
        confirm: d.workflow,
      });
      if (selected === d.workflow) await showJob(d.workflow);
      await refresh();
    }, button);
});
async function login() {
  try {
    await refresh();
  } catch (e) {
    $('login').hidden = false;
    throw e;
  }
}
let pairTimer,
  pairRevision = 0;
function stopPair() {
  pairRevision++;
  clearTimeout(pairTimer);
  $('start-pair').hidden = false;
  $('pair').hidden = true;
  $('pair-code').textContent = '';
}
$('stop-pair').onclick = stopPair;
$('start-pair').onclick = () =>
  work(async () => {
    const current = ++pairRevision;
    key = '';
    $('login-key').value = '';
    const pair = await request('/pair/start', {});
    if (current !== pairRevision) return;
    $('pair-code').textContent = pair.code.slice(0, 5) + ' ' + pair.code.slice(5);
    $('pair').hidden = false;
    $('start-pair').hidden = true;
    async function check() {
      if (current !== pairRevision) return;
      try {
        const data = await request('/pair/claim', { claim: pair.claim });
        if (current !== pairRevision) return;
        if (data.status === 'paired') {
          stopPair();
          key = data.token;
          await login();
        } else pairTimer = setTimeout(check, 2000);
      } catch (e) {
        stopPair();
        message(e.message);
      }
    }
    pairTimer = setTimeout(check, 1500);
  }, $('start-pair'));
form('pair-form', 'approve-pair', async () => {
  const code = $('pair-input').value.replace(/\s/g, '');
  const hours = $('pair-hours').valueAsNumber;
  if (!confirm('确认此数字码来自你正操作的浏览器，授予该浏览器 ' + hours + ' 小时的手机权限？')) return;
  await request('/pair/approve', { code, hours, label: $('pair-label').value });
  $('pair-input').value = '';
  message('已批准，等待手机领取。可在授权记录中撤销。', false);
  await refresh();
});
$('login-form').onsubmit = (e) => {
  stopPair();
  e.preventDefault();
  key = $('login-key').value.trim();
  work(login, $('login-form').querySelector('button'));
};
if (key) await work(login);
else $('login').hidden = false;
setTimeout(poll, 1800);
