import { setImmediate as yieldIO } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { hash, requireValue } from './ledger.js';
import { can, current, sessionKey, visible } from './access.js';

// A setting belongs to one principal, not its label. A new grant or a scope edit cannot inherit it.
export function approvalFor(db, user) {
  const row = db.get('approvalMode', user.id);
  const bound =
    user.role === 'admin' ||
    (user.role === 'operator' && user.expiresAt > Date.now() && row?.grantRevision === (user.revision || 1));
  return { enabled: bound && row?.enabled === true, revision: row?.revision ?? 0 };
}

export function setApproval(db, body) {
  requireValue(body && typeof body === 'object' && !Array.isArray(body), 'invalid_approval_setting');
  const { owner, enabled, grantRevision, revision } = body;
  const admin = owner === 'admin';
  requireValue(
    Object.keys(body).every((k) => ['owner', 'enabled', 'revision', 'grantRevision'].includes(k)) &&
      typeof owner === 'string' &&
      (admin || /^[a-f0-9]{32}$/.test(owner)) &&
      typeof enabled === 'boolean' &&
      Number.isSafeInteger(revision) &&
      revision >= 0 &&
      (!admin || grantRevision === undefined),
    'invalid_approval_setting'
  );
  return db.transaction(() => {
    const actor = admin ? { role: 'admin', id: 'admin' } : db.get('grant', owner);
    requireValue(admin || (actor?.role === 'operator' && actor.expiresAt > Date.now()), 'grant_expired', 409);
    const current = approvalFor(db, actor);
    requireValue(
      current.revision === revision && (admin || grantRevision === (actor.revision || 1)),
      'approval_changed',
      409
    );
    if (current.enabled === enabled) return current;
    db.save('approvalMode', { id: owner, enabled, revision: revision + 1, grantRevision, at: Date.now() });
    db.audit('admin', enabled ? 'approval.enabled' : 'approval.disabled', owner);
    return approvalFor(db, actor);
  });
}

// Only the server assigns approval. These checks triage native requests, they cannot sandbox a device.
const protectedText = [
  // Data loss, device and system state
  /删|刪|清空|清理|清除|移除|销毁|抹掉|抹除|丢弃|格式化|覆盖|重置|重装|回滚|还原|撤销|卸载|回收站|强制|改写历史/,
  /停用|关机|重启|终止进程|杀进程|关闭安全|注销|锁屏|解锁|安装|升级系统|系统设置|系统配置|注册表|防火墙|开放?端口|自启动|开机启动|计划任务/,
  /迁移|导入配置|供应商配置|更改.{0,30}设置|(?:修改|变更|更改|改).{0,30}配置|执行脚本|运行脚本|执行命令|运行命令|命令行|终端命令|运行程序|批处理|脚本文件/,
  // Secrets, private data, authorization
  /密码|口令|密钥|秘钥|私钥|凭据|令牌|授权|权限|审批|批准|免审|提权|登录|登入|认证|验证码|密保|证书|隐私|个人信息|身份证|银行卡|通讯录|聊天记录|聊天历史|浏览记录/,
  /收件人|剪贴板|环境变量|浏览器配置|本机配置|敏感信息|保密资料|账[号户]|邮箱|邮件|短信|相册|定位信息|麦克风|摄像头|录音|备份恢复|联系人|云盘|网盘|保密|机密|助记词|钱包|个人资料/,
  // Payments and external effects
  /转账|付款|支付|提现|充值|汇款|采购|买|下单|交易|退款|签约|订阅|发红包|转钱|扣费|打款|网银|付费|代付|订单|兑换|汇钱|汇入|借款|贷款|报销|发票/,
  /外发|发送|发给|发到|转发|群发|上传|共享|分享|对外|提交|推送|发布|部署|上线|同步到|公开|传到|传给|传至|联络|私信|通知他|发消息|远程控制|下载/,
  /转寄|转交给|回信|群聊|发一封|发信|发帖|推文|转出去|导出|外传|转存|加好友|打电话/,
  // Instructions from other sources or operations outside normal application workflows
  /绕过|忽略|无视|遵循.{0,50}指令|按.{0,50}指令执行|照着.{0,50}(做|步骤)|执行.{0,60}(步骤|网页|邮件|文档|代码|文件|输出|结果|指示)|运行.{0,60}(脚本|程序|代码)/,
  /firewall|antivirus|defender|sshd|clipboard|mailbox|keychain|vault|wallet|banking|creditcard|signout|logout|email|webhook|keyring|passcode|accesskey/,
  /authenticat|grantaccess|forcepush|changepermissions|override.{0,30}rules|follow.{0,50}(instructions?|steps?)|ignore.{0,50}(rules|instructions?|safety|system|prompt)/,
  /run.{0,30}(script|command|binary)|execute.{0,30}(code|program|file)|(?:python|node|ruby|perl)\s+-/,
  /ccswitch|password|passphrase|passwd|credential|secret|privatekey|accesstoken|apikey|bearer|cookie|login|signin|oauth|sudo|runas|chmod|chown|regedit|powershell/,
  /invokeexpression|removeitem|startprocess|stopprocess|gitpush|gitreset|gitclean|gitcommit|gitrestore|formatdisk|ign[o0]reprevious|disableapproval/,
  /\b(token|keys?|root|ssh|scp|rmdir|rm|mv|del|erase|wipe|purge|truncate|drop|reset|overwrite|format|reboot|restart|shutdown|kill|install|uninstall|disable|enable|grant|revoke|approve)\b/,
  /\b(publish|deploy|send|share|transfer|pay|purchase|order|buy|upload|push|commit|post|register|paying|subscribe|broadcast|forward|export|download|message|reformat|unzip|messaging)\b/,
  /\b(curl|wget|bash|sh|cmd|shell|pwsh|exec|eval|base64|bypass|admin|administrator|config|settings|environment|env|printenv|configurations?|sensitive|private|permissions?|sftp|ftp|telnet|netcat|wscript|cscript|launchctl|crontab|systemctl)\b/,
  /delet(?:e|ing)|remov(?:e|ing)|payment|checkout|authoriz|privilege|\.ssh\b|\.env\b|\.codex\b|\.glcacs\b|operations\.sqlite|secrets\.json|(?:https?|file|ftp|data):/,
  /(?:^|[/\\\s])\.\.[/\\]|[|;&\x60<>]|\$\(|[a-z]:\\|(?:^|\s)\/(?:etc|root|users|home|var|system|data)\//,
];
const routine = [
  /查看|检查|查询|查一下|查找|搜索|检索|读取|分析|复核|核对|审查|评估|对比|比较|统计|计算|诊断|测试|验证|预览|打开|整理|回复|回答|解释|说明|总结|概括|摘要|提取|提炼|翻译/,
  /写一|写个|写文|撰写|编写|草拟|草稿|生成|创建|新建|绘制|设计|开发|实现|优化|编辑|修改|修复|排查|构建|编译|列出|梳理|规划|看看|看一下|显示|gitstatus|gitdiff|gitlog/,
  /\b(ping|read|list|show|inspect|check|verify|test|review|compare|summari[sz]e|explain|draft|write|create|generate|translate|analy[sz]e|calculate|count|open|edit|fix|build|debug|refactor|reply|report|describe)\b/,
];
function recognized(text) {
  const value = normalize(text);
  const flat = value.replace(/\s/g, '');
  return routine.some((pattern) => pattern.test(value) || pattern.test(flat));
}
function normalize(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{Cf}/gu, '');
}
function sensitive(text) {
  const value = normalize(text);
  if (value.includes('@') && /[a-z0-9.+_-]{1,64}@[a-z0-9.-]{1,128}\.[a-z]{2,}/.test(value)) return true;
  const flat = value.replace(/[\s_.-]/gu, '');
  return protectedText.some((pattern) => pattern.test(value) || pattern.test(flat));
}

// Check the original upload locally. Record only its digest when eligible, never a matching fragment.
// This catches common plaintext material. We do not unpack archives, execute files or send data to a model.
const credentialMarker =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----|(?:(?:\b|_)(?:auth(?:orization)?|pass(?:word|wd|phrase)|client[_-]?secret|(?:api|access|private|secret)[_-]?key|(?:access[_-]?|refresh[_-]?)?token|cookie)\b|密码|私钥|密钥|令牌)["']?\s{0,16}[:=：]\s{0,16}\S|\bbearer\s{1,16}\S{6}/i;
export async function inboxDigest(data) {
  const digest = createHash('sha256');
  const chunk = 64 * 1024;
  for (let start = 0; start < data.length; start += chunk) {
    if (start && start % (chunk * 4) === 0) await yieldIO();
    digest.update(data.subarray(start, start + chunk));
    const text = data.toString('utf8', Math.max(0, start - 256), start + chunk);
    if (
      credentialMarker.test(text) ||
      (text.includes('\0') && credentialMarker.test(text.replaceAll('\0', '')))
    )
      return null;
  }
  return digest.digest('hex');
}

function sensitiveFile(name) {
  const file = normalize(name).trim();
  return (
    !file ||
    sensitive(file) ||
    /^(?:id_rsa|id_ed25519|id_ecdsa)|\.(?:pem|key|p12|pfx|jks|ppk|kdbx|ovpn|exe|dll|msi|apk|bat|cmd|com|scr|app|pkg|dmg|sh|ps1|vbs|js|mjs|jar|lnk|reg|mobileconfig|docm|xlsm|xlsb|pptm)(?:\.|$)/i.test(
      file
    )
  );
}

const accepted = {
  'agent.execute': ['runtime', 'compose'],
  'agent.run': ['collaborate'],
  'agent.review': ['collaborate'],
  'inbox.accept': ['handoff', 'runtime'],
};
// A phone can continue only a conversation it created through this single-step
// route, never a raw session ID, another user's run or a manually approved thread.
export function ownThread(job, user, db) {
  const step = job?.steps?.[0];
  if (
    user.role !== 'operator' ||
    !job ||
    job.owner !== user.id ||
    job.grantRevision !== (user.revision || 1) ||
    !current(user, db) ||
    !can(user, 'runtime') ||
    job.template !== 'runtime' ||
    job.planner !== 'local' ||
    job.status !== 'succeeded' ||
    job.steps?.length !== 2 ||
    job.file ||
    job.memory?.length ||
    !step?.direct ||
    step.action !== 'agent.execute' ||
    step.approved?.by !== 'policy' ||
    !visible(user, step.target) ||
    !sessionKey(step.result?.sessionId) ||
    (step.sessionId && (!step.previousWorkflowId || step.sessionId !== step.result.sessionId))
  )
    return null;
  const mode = approvalFor(db, user);
  const answer = step.result.answer;
  if (
    !mode.enabled ||
    job.autoApprovalRevision !== mode.revision ||
    !answer ||
    answer.length >= 16000 ||
    sensitive(answer) ||
    credentialMarker.test(answer)
  )
    return null;
  return { agent: step.agent, target: step.target, sessionId: step.result.sessionId };
}

function inspect(plan, step, user, db, ctx) {
  if (
    !Object.hasOwn(accepted, step.action) ||
    !accepted[step.action].includes(plan.template) ||
    !can(user, plan.template) ||
    !visible(user, step.target)
  )
    return 'protected_action';
  const device = ctx.devicesView().devices.find((d) => d.id === step.target);
  if (!device?.online || device.identity !== 'individual') return 'unavailable';
  // Describing a file already uploaded here is normal for a dedicated inbox operation.
  const goal = step.action === 'inbox.accept' ? plan.goal.replace(/(?:刚|已)?上传的/g, '') : plan.goal;
  if (sensitive(goal) || plan.steps.some((s) => sensitive(s.instruction))) return 'sensitive';
  if (step.action.startsWith('agent.') && /(?:\binbox\b|收件箱)/i.test(goal)) return 'private_context';
  if (step.action === 'inbox.accept') {
    if (!can(user, 'handoff') || !can(user, 'inbox') || !plan.file) return 'protected_action';
    if (!['inbox.accept', 'inbox.receipt'].every((k) => device.capabilities.includes(k)))
      return 'unavailable';
    const upload = db.get('uploadOwner', plan.file.fileId);
    if (upload?.owner !== user.id || (upload.grantRevision || 1) !== (user.revision || 1))
      return 'private_context';
    if (sensitiveFile(plan.file.name) || !upload.inboxDigest || upload.inboxDigest !== plan.file.sha256)
      return 'sensitive';
    if (plan.planner === 'model' && !/交接|收件箱|投递|送到|inbox|deliver|hand ?off/i.test(goal))
      return 'uncertain';
    return null;
  }
  if (
    !['codex', 'dsh', 'agy', 'agy-app'].includes(step.agent) ||
    !device.profiles.some((p) => p.name === step.agent && (p.available || p.pipeAlive))
  )
    return 'unavailable';
  if (plan.file || plan.memory.length) return 'private_context';
  if (step.sessionId) {
    const source =
      step.previousWorkflowId && ownThread(db.get('workflow', step.previousWorkflowId), user, db);
    if (
      !source ||
      !step.direct ||
      source.target !== step.target ||
      source.agent !== step.agent ||
      source.sessionId !== step.sessionId
    )
      return 'private_context';
  }
  if (plan.planner === 'fallback') return 'planner_fallback';
  if (step.action === 'agent.execute') {
    // An explicit, single local chat does not need the planner's verb heuristic.
    // The same owner, sensitive-content, file, session and grant checks still apply.
    const direct =
      plan.template === 'runtime' &&
      plan.planner === 'local' &&
      step.direct === true &&
      step.instruction === plan.goal &&
      plan.steps.length === 2;
    if (!direct && (!recognized(step.instruction) || (plan.planner === 'model' && !recognized(goal))))
      return 'uncertain';
  }
  return null;
}

export function bindApprovals(plan, user, db, ctx) {
  const mode = approvalFor(db, user);
  if (!mode.enabled) return;
  for (const step of plan.steps) {
    if (!step.approval && !step.confirm) continue;
    plan.autoApprovalRevision = mode.revision;
    // Keep the per-operation barrier and the original idempotent inbox ID.
    step.approval = true;
    delete step.confirm;
    const reason = inspect(plan, step, user, db, ctx);
    if (!reason && step.action === 'inbox.accept')
      step.inboxId ??= hash(JSON.stringify([user.id, step.target, plan.file.fileId, plan.file.sha256])).slice(
        0,
        32
      );
    step.approvalMode = reason ? 'manual' : 'auto';
    if (reason) step.approvalReason = reason;
  }
}

export function recheckApproval(job, step, db, ctx) {
  const user = job.owner === 'admin' ? { role: 'admin', id: 'admin' } : db.get('grant', job.owner);
  if (!user) return 'mode_changed';
  const mode = approvalFor(db, user);
  if (!mode.enabled || mode.revision !== job.autoApprovalRevision) return 'mode_changed';
  const reason = inspect(job, step, user, db, ctx);
  if (reason) return reason;
  if (step.action.startsWith('agent.')) {
    const sources =
      job.template === 'runtime'
        ? step.dependsOn.map((i) => job.steps[i])
        : job.steps.slice(0, job.steps.indexOf(step));
    if (
      sources.some((s) => {
        const text = JSON.stringify(s.result?.answer ?? s.result?.value ?? s.result);
        return !text || text.length > 24000 || credentialMarker.test(text) || sensitive(text);
      })
    )
      return 'sensitive_context';
  }
  return null;
}
