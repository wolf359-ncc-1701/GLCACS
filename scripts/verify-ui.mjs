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

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  mobile.on('pageerror', (e) => errors.push(`mobile pageerror: ${e.message}`));
  await mobile.goto(`${base}/#key=${encodeURIComponent(secrets.consoleToken)}`, { waitUntil: 'networkidle' });
  await mobile.waitForFunction(() => document.querySelectorAll('.device-card').length === 3);
  const overflowMobile = await mobile.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  await mobile.screenshot({ path: path.join(outDir, 'mobile-dashboard.png'), fullPage: true });
  if (overflowMobile > 1) throw new Error(`Mobile horizontal overflow: ${overflowMobile}px`);
  if (errors.length) throw new Error(`Browser errors: ${errors.join('; ')}`);
  console.log(`UI_VERIFIED screenshots=${outDir} mobileOverflow=${overflowMobile} desktopOverflow=${overflowDesktop} sessionSelector=OK deepseekModels=${deepseekOptions}`);
} finally {
  await browser.close();
}
