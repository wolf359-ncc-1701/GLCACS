import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
const base = process.env.GLCACS_API_URL || 'http://127.0.0.1:18787';
const h = { Authorization: `Bearer ${secrets.consoleToken}`, 'Content-Type': 'application/json' };
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + detail : ''}`);
  if (!ok) failed += 1;
}
async function api(method, p, body) {
  const r = await fetch(base + p, { method, headers: h, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${p} HTTP ${r.status}: ${JSON.stringify(data.error || data)}`);
  return data;
}
async function waitTask(id, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { task } = await api('GET', `/api/tasks/${id}`);
    if (['succeeded', 'failed', 'cancelled', 'timeout'].includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Task timeout client-side: ${id}`);
}
const command = await api('POST', '/api/tasks', { target: 'windows', command: 'Write-Output FINAL_CONTRACT_COMMAND_OK', timeoutSec: 30 });
const commandDone = await waitTask(command.task.id, 40_000);
check('command-contract', commandDone.status === 'succeeded' && commandDone.output.includes('FINAL_CONTRACT_COMMAND_OK') && commandDone.finalAnswer === '' && commandDone.finalAnswerSource === 'none' && commandDone.finalAnswerMeta?.reason === 'command_output_only' && commandDone.error === null && Array.isArray(commandDone.events), `task=${commandDone.id}`);
const list = await api('GET', '/api/harness/sessions?target=windows&agent=codex&query=' + encodeURIComponent('ALBATROSS') + '&limit=10');
const testSession = (list.items || []).find((s) => s.title?.includes('ALBATROSS'))?.sessionId || '';
const codex = await api('POST', '/api/harness/messages', {
  target: 'windows', agent: 'codex', text: '只回复 FINAL_CONTRACT_CODEX_OK，不要使用任何工具。',
  model: 'ccs-opencode/deepseek-v4.1-flash', mode: 'queue', timeoutSec: 180,
  ...(testSession ? { sessionId: testSession } : {})
});
const codexDone = await waitTask(codex.taskId, 200_000);
check('codex-final-answer', codexDone.status === 'succeeded' && codexDone.finalAnswer.includes('FINAL_CONTRACT_CODEX_OK') && (codexDone.finalAnswerSource === 'codex-app.assistant_message.final_answer' || codexDone.finalAnswerSource === 'codex-app.assistant_message.last_message' || codexDone.finalAnswerSource === 'codex-cli.assistant_message') && codexDone.finalAnswerMeta?.adapter && Array.isArray(codexDone.events) && codexDone.error === null, `task=${codexDone.id} source=${codexDone.finalAnswerSource} meta=${JSON.stringify(codexDone.finalAnswerMeta)}`);
const dsh = await api('POST', '/api/tasks', { target: 'android', agent: 'dsh', prompt: '只回复 FINAL_CONTRACT_DSH_OK，不要解释，不要使用工具。', timeoutSec: 180 });
const dshDone = await waitTask(dsh.task.id, 200_000);
check('dsh-final-answer', dshDone.status === 'succeeded' && dshDone.finalAnswer.includes('FINAL_CONTRACT_DSH_OK') && dshDone.finalAnswerSource === 'dsh.assistant_message' && dshDone.finalAnswerMeta?.adapter === 'dsh' && Array.isArray(dshDone.events) && dshDone.error === null, `task=${dshDone.id} source=${dshDone.finalAnswerSource}`);
process.exit(failed ? 1 : 0);
