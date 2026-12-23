import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
const base = process.env.GLCACS_BASE_URL || 'http://127.0.0.1:18787';
const outDir = path.join(root, 'runtime', 'screenshots');
fs.mkdirSync(outDir, { recursive: true });
const candidates = [
  process.env.PLAYWRIGHT_BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);
const executablePath = candidates.find((p) => fs.existsSync(p));
if (!executablePath) throw new Error('No local Edge/Chrome executable found');
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  await page.goto(`${base}/#key=${encodeURIComponent(secrets.consoleToken)}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('auth-modal').hidden);
  await page.waitForFunction(() => document.querySelectorAll('.device-card').length === 3);
  const ids = await page.$$eval('#target-select option', (opts) => opts.map((o) => o.value));
  if (ids.some((id) => !id || id === 'undefined')) throw new Error(`Bad target options: ${ids.join(',')}`);
  await page.screenshot({ path: path.join(outDir, 'desktop-dashboard.png'), fullPage: true });

  await page.click('.device-card[data-device-id="mac"]');
  await page.check('input[name="kind"][value="command"]');
  await page.fill('#command-input', 'printf UI_MAC_OK');
  await page.click('#run-button');
  await page.waitForFunction(() => document.getElementById('form-message').textContent.includes('任务 ID：'));
  await page.waitForFunction(() => document.getElementById('detail-status').textContent === '已完成', { timeout: 30_000 });
  await page.waitForFunction(() => document.getElementById('task-output').textContent.includes('UI_MAC_OK'), { timeout: 10_000 });
  const commandUi = await page.evaluate(() => ({
    finalHidden: document.getElementById('final-answer-panel').hidden,
    logOpen: document.getElementById('process-log-disclosure').open,
    logTitle: document.getElementById('process-log-title').textContent
  }));
  if (!commandUi.finalHidden || !commandUi.logOpen || !commandUi.logTitle.includes('命令输出')) {
    throw new Error(`Command task UI contract failed: ${JSON.stringify(commandUi)}`);
  }
  const overflowDesktop = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  await page.screenshot({ path: path.join(outDir, 'desktop-task-complete.png'), fullPage: true });
  if (overflowDesktop > 1) throw new Error(`Desktop horizontal overflow: ${overflowDesktop}px`);

  await page.selectOption('#target-select', 'desktop-pl0iie1');
  await page.check('input[name="kind"][value="agent"]');
  await page.fill('#session-search-input', '云运动');
  await page.click('#search-sessions-button');
  await page.waitForFunction(() => document.getElementById('session-count-label').textContent.includes('关键词'));
  await page.waitForFunction(() => document.querySelectorAll('#model-select option').length > 1);
  const options = await page.$$eval('#session-select option', (opts) => opts.filter((o) => o.value !== '__new__').map((o) => ({ value: o.value, text: o.textContent })));
  const exactYun = options.find((o) => o.text.startsWith('云运动'));
  if (!exactYun) throw new Error(`Could not find 云运动 in session selector: ${JSON.stringify(options)}`);
  const deepseekOptions = await page.$$eval('#model-select option', (opts) => opts.filter((o) => o.value.toLowerCase().includes('deepseek')).length);
  if (deepseekOptions < 1) throw new Error('Model selector did not contain DeepSeek options');
  await page.selectOption('#session-select', exactYun.value);
  await page.waitForFunction(() => !document.getElementById('session-history-panel').hidden && document.getElementById('session-history-transcript').textContent.length > 40);
  await page.selectOption('#model-select', 'ccs-opencode/deepseek-v4.1-flash');
  await page.setInputFiles('#files-input', { name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('sample') });
  await page.waitForFunction(() => document.getElementById('file-summary').textContent.includes('sample.txt'));
  await page.screenshot({ path: path.join(outDir, 'desktop-session-history.png'), fullPage: true });
  const overflowHistory = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflowHistory > 1) throw new Error(`Session history view horizontal overflow: ${overflowHistory}px`);

  const contractPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await contractPage.addInitScript(() => {
    window.__copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copiedText = text; } }
    });
  });
  contractPage.on('pageerror', (e) => errors.push(`contract pageerror: ${e.message}`));
  const now = new Date().toISOString();
  const mockTask = {
    id: 'contract-demo', target: 'desktop-pl0iie1', deviceId: 'desktop-pl0iie1', deviceLabel: 'Windows',
    kind: 'agent', agent: 'codex', prompt: 'contract demo prompt', command: '', cwd: 'E:\\agent\\GPT\\GLCACS',
    sessionId: 'sess-demo', sessionTitle: '', model: 'ccs-opencode/deepseek-v4.1-flash', modelProvider: '', reasoningEffort: '',
    mode: 'queue', files: [], events: [{ kind: 'tool', name: 'shell' }, { kind: 'assistant', text: 'CONTRACT_FINAL_ANSWER_OK' }],
    timeoutSec: 900, status: 'succeeded', createdAt: now, createdAtMs: Date.now(), startedAt: now, finishedAt: now,
    exitCode: 0, output: '[functionCall] shell\n[functionCallOutput] ok\nCONTRACT_FINAL_ANSWER_OK', truncatedOutput: false,
    error: null, resultSummary: 'CONTRACT_FINAL_ANSWER_OK', resultMeta: { externalSessionId: 'sess-demo' },
    finalAnswer: 'CONTRACT_FINAL_ANSWER_OK', finalAnswerSource: 'codex-cli.assistant_message',
    finalAnswerMeta: { adapter: 'codex-cli', itemId: 'msg-demo' }
  };
  const mockSummary = { ...mockTask, outputChars: mockTask.output.length, eventsCount: mockTask.events.length };
  delete mockSummary.output;
  delete mockSummary.events;
  await contractPage.route('**/api/tasks**', async (route) => {
    const pathName = new URL(route.request().url()).pathname;
    if (pathName === '/api/tasks') return route.fulfill({ json: { tasks: [mockSummary] } });
    if (pathName === '/api/tasks/contract-demo') return route.fulfill({ json: { task: mockTask } });
    return route.continue();
  });
  await contractPage.goto(`${base}/#key=${encodeURIComponent(secrets.consoleToken)}`, { waitUntil: 'networkidle' });
  await contractPage.waitForSelector('.task-row[data-task-id="contract-demo"]');
  await contractPage.click('.task-row[data-task-id="contract-demo"]');
  await contractPage.waitForFunction(() => document.getElementById('final-answer').textContent === 'CONTRACT_FINAL_ANSWER_OK');
  const finalUi = await contractPage.evaluate(() => ({
    panelHidden: document.getElementById('final-answer-panel').hidden,
    source: document.getElementById('final-answer-source').textContent,
    copyDisabled: document.getElementById('copy-final-answer-button').disabled,
    logOpen: document.getElementById('process-log-disclosure').open,
    rawOutput: document.getElementById('task-output').textContent
  }));
  if (finalUi.panelHidden || finalUi.copyDisabled || finalUi.logOpen || !finalUi.source.includes('codex-cli.assistant_message') || !finalUi.rawOutput.includes('functionCallOutput')) {
    throw new Error(`Agent final answer UI contract failed: ${JSON.stringify(finalUi)}`);
  }
  await contractPage.click('#copy-final-answer-button');
  await contractPage.waitForFunction(() => window.__copiedText === 'CONTRACT_FINAL_ANSWER_OK');
  await contractPage.waitForFunction(() => document.getElementById('copy-final-answer-label').textContent === '已复制');
  await contractPage.screenshot({ path: path.join(outDir, 'desktop-final-answer.png'), fullPage: true });
  const overflowFinal = await contractPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflowFinal > 1) throw new Error(`Final answer view horizontal overflow: ${overflowFinal}px`);
  await contractPage.close();

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  mobile.on('pageerror', (e) => errors.push(`mobile pageerror: ${e.message}`));
  await mobile.goto(`${base}/#key=${encodeURIComponent(secrets.consoleToken)}`, { waitUntil: 'networkidle' });
  await mobile.waitForFunction(() => document.querySelectorAll('.device-card').length === 3);
  const overflowMobile = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  await mobile.screenshot({ path: path.join(outDir, 'mobile-dashboard.png'), fullPage: true });
  if (overflowMobile > 1) throw new Error(`Mobile horizontal overflow: ${overflowMobile}px`);
  if (errors.length) throw new Error(`Browser errors: ${errors.join('; ')}`);
  console.log(`UI_VERIFIED screenshots=${outDir} mobileOverflow=${overflowMobile} desktopOverflow=${overflowDesktop} sessionSelector=OK deepseekModels=${deepseekOptions} finalAnswerPanel=OK processLogFolded=OK copyFinal=OK`);
} finally {
  await browser.close();
}
