import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
const base = process.env.GLCACS_API_URL || 'http://127.0.0.1:18787';
const headers = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
const onlyArg = process.argv.indexOf('--only');
const only = onlyArg >= 0 ? process.argv[onlyArg + 1] : 'all';
async function api(method, pathName, body) {
  const r = await fetch(base + pathName, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${pathName} -> HTTP ${r.status}: ${JSON.stringify(data.error || data)}`);
  return data;
}
async function waitTask(taskId, timeoutMs = 480_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { task } = await api('GET', `/api/tasks/${taskId}`);
    if (['succeeded', 'failed', 'cancelled', 'timeout'].includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Task ${taskId} did not finish in time`);
}
async function dshHistory(sessionId, limit = 40) {
  return api('GET', `/api/harness/history?target=android&agent=dsh&sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`);
}
async function dshState(sessionId) {
  return api('GET', `/api/harness/state?target=android&agent=dsh&sessionId=${encodeURIComponent(sessionId)}`);
}
async function waitDshText(sessionId, needle, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const h = await dshHistory(sessionId, 50);
    if ((h.transcript || '').includes(needle)) return h;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Timed out waiting for DSH text ${needle} in session ${sessionId}`);
}
let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
  if (!ok) failures += 1;
}
if (only === 'all' || only === 'codex') {
  const sessions = await api('GET', '/api/harness/sessions?target=windows&agent=codex&query=' + encodeURIComponent('云运动') + '&limit=20');
  const exact = (sessions.items || []).find((s) => s.title === '云运动');
  check('codex-search-yun', Boolean(exact), exact ? `id=${exact.sessionId}` : '');
  const models = await api('GET', '/api/harness/models?target=windows&agent=codex');
  const deepseekModels = (models.models || []).filter((m) => m.id.toLowerCase().includes('deepseek'));
  check('codex-deepseek-models', deepseekModels.length > 0, `count=${deepseekModels.length}`);
  if (exact && !process.argv.includes('--skip-yun')) {
    const model = exact.model && exact.model.includes('deepseek') ? exact.model : 'ccs-opencode/deepseek-v4.1-flash';
    const res = await api('POST', '/api/harness/messages', {
      target: 'windows', agent: 'codex', sessionId: exact.sessionId, model, mode: 'queue', timeoutSec: 600,
      text: '请只读检查今天有没有执行/完成云运动。使用工具查看本对话项目里的运行日志、结果 JSON 或计划任务记录，并结合当前日期判断。只汇报结论和关键证据；不要修改配置，不要手动触发跑步或启动新的自动化任务。'
    });
    const done = await waitTask(res.taskId, 600_000);
    check('codex-yun-scenario-deepseek', done.status === 'succeeded' && done.sessionId === exact.sessionId, `task=${done.id} session=${done.sessionId} model=${done.resultMeta?.model || model} tools=${done.events?.length || 0}`);
    console.log('YUN_RESULT=' + JSON.stringify(done.output.slice(-2500)));
  }
  const up = await api('POST', '/api/files', { name: 'codex-secret.txt', mimeType: 'text/plain', dataBase64: Buffer.from('GLCACS_SECRET_CODE=ALBATROSS-8891\n').toString('base64') });
  const fileId = up.files[0].fileId;
  const t1 = await api('POST', '/api/harness/messages', {
    target: 'windows', agent: 'codex', text: '请使用工具读取本次上传的附件文件，并只回复 ALBATROSS- 后面的四位数字，不要解释。',
    files: [fileId], model: 'ccs-opencode/deepseek-v4.1-flash', mode: 'queue', timeoutSec: 400
  });
  const d1 = await waitTask(t1.taskId, 450_000);
  const sid = d1.sessionId || d1.resultMeta?.externalSessionId;
  check('codex-file-attachment-tool', d1.status === 'succeeded' && d1.output.includes('8891') && Boolean(sid), `session=${sid} status=${d1.status}`);
  if (sid) {
    const t2 = await api('POST', '/api/harness/messages', {
      target: 'windows', agent: 'codex', sessionId: sid,
      text: '上一条附件文件里的四位秘密编码是多少？不要调用任何工具，只回复这四位数字。',
      model: 'ccs-opencode/deepseek-v4.1-flash-fast', mode: 'queue', timeoutSec: 300
    });
    const d2 = await waitTask(t2.taskId, 350_000);
    check('codex-resume-memory-model-switch', d2.status === 'succeeded' && d2.sessionId === sid && d2.output.includes('8891'), `session=${d2.sessionId} status=${d2.status}`);
  }
}
if (only === 'all' || only === 'dsh') {
  const created = await api('POST', '/api/harness/sessions', { target: 'android', agent: 'dsh' });
  const sid = created.sessionId;
  check('dsh-create-session', Boolean(sid), `session=${sid}`);
  const up = await api('POST', '/api/files', { name: 'dsh-secret.txt', mimeType: 'text/plain', dataBase64: Buffer.from('DSH_SECRET_TOKEN=MAPLE-5520\n').toString('base64') });
  const fileId = up.files[0].fileId;
  await api('POST', '/api/harness/messages', {
    target: 'android', agent: 'dsh', sessionId: sid, mode: 'queue', files: [fileId],
    text: '请读取本次发送的附件文件内容，并只回复 MAPLE- 后面的四位数字，不要解释。'
  });
  await waitDshText(sid, '5520', 180_000);
  check('dsh-file-upload-native', true, `session=${sid}`);
  await api('POST', '/api/harness/messages', {
    target: 'android', agent: 'dsh', sessionId: sid, mode: 'queue',
    text: '请调用 shell/bash 工具执行 sleep 25 命令（必须真的调用工具等待该命令执行），命令完成后只回复 SLEEP_DONE。'
  });
  let runningSeen = false;
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const st = await dshState(sid);
    if (st.running) { runningSeen = true; break; }
  }
  check('dsh-tool-running-detected', runningSeen, `running=${runningSeen}`);
  if (runningSeen) {
    const queued = await api('POST', '/api/harness/messages', { target: 'android', agent: 'dsh', sessionId: sid, mode: 'queue', text: 'QUEUED_ITEM_TO_REMOVE' });
    let queueItem = null;
    for (let i = 0; i < 10; i++) {
      const st = await dshState(sid);
      queueItem = (st.state?.queue || []).find((q) => JSON.stringify(q).includes('QUEUED_ITEM_TO_REMOVE'));
      if (queueItem) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (queueItem) {
      const upd = await api('POST', '/api/harness/queue', { target: 'android', agent: 'dsh', sessionId: sid, itemId: queueItem.id, action: { kind: 'remove' } });
      check('dsh-native-queue-remove', upd.accepted !== false, `item=${queueItem.id}`);
    } else {
      check('dsh-native-queue-remove', false, 'queue item not visible in state.queue');
    }
    const steer = await api('POST', '/api/harness/messages', {
      target: 'android', agent: 'dsh', sessionId: sid, mode: 'steer',
      text: '插队指令：停止当前等待或 sleep 任务，不要再执行刚才的命令，立即只回复 STEER_LIVE_OK。'
    });
    check('dsh-native-steer-admitted', Boolean(steer.accepted), `mode=${steer.mode}`);
    try {
      await waitDshText(sid, 'STEER_LIVE_OK', 120_000);
      check('dsh-native-steer-output', true);
    } catch (error) {
      check('dsh-native-steer-output', false, error.message);
    }
  }
}
process.exit(failures ? 1 : 0);
