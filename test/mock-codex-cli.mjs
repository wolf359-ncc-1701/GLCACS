import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk.toString('utf8');
const isResume = args.includes('resume');
const sessionId = isResume ? args[args.length - 1] : 'thread-mock-new';
const home = process.env.MOCK_CODEX_HOME;
const logFile = process.env.MOCK_CODEX_LOG;
const appendLog = (event) => fs.appendFileSync(logFile, JSON.stringify({ event, sessionId, prompt, ts: Date.now(), args }) + '\n');
const rollDir = path.join(home, 'sessions', '2026', '12', '23');
fs.mkdirSync(rollDir, { recursive: true });
const rollFile = path.join(rollDir, `rollout-mock-${sessionId}.jsonl`);
fs.appendFileSync(rollFile, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n');
appendLog('start');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: sessionId }) + '\n');
if (prompt.includes('SLOW')) await new Promise((r) => setTimeout(r, 15_000));
let extra = '';
const m = prompt.match(/-> ([^\r\n]+)\r?\n?$/);
if (m) {
  const filePath = m[1].trim();
  if (fs.existsSync(filePath)) extra = ` ATTACHMENT=${fs.readFileSync(filePath, 'utf8').trim()}`;
}
const text = `MOCK_REPLY ${prompt.slice(0, 50).replace(/\s+/g, ' ')}${extra}`;
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\n');
appendLog('end');
process.exit(0);
