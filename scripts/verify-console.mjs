import { chromium } from 'playwright-core';
import { rig } from '../test/rig.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const out = path.resolve(process.env.GLCACS_SCREENSHOTS || 'runtime/screenshots/unified');
await fs.mkdir(out, { recursive: true });
let cleanup, browser;
const r = await rig(
  {
    after: (fn) => {
      cleanup = fn;
    },
  },
  {
    config: {
      expectedDevices: [
        { id: 'win', label: 'Windows' },
        { id: 'mac', label: 'Mac' },
        { id: 'phone', label: 'Android (DSH Go)' },
      ],
    },
  }
);
const errors = [],
  sent = [];
let dshUp = false;
const sessions = [
  '跨端文件校验与备份',
  'GLCACS 控制台设计',
  '本周运行报告',
  '检查图像处理服务',
  '同步项目工作区',
  '校对会议记录',
  '计算模型使用情况',
  '检查本地网络',
  '本周任务计划',
  '接入传感器',
];
const finished = '已完成三台设备的文件校验。所有副本的大小和摘要一致。';
try {
  for (const [id, label] of [
    ['win', 'Windows'],
    ['mac', 'Mac'],
    ['phone', 'Android (DSH Go)'],
  ]) {
    const node = await r.connect(id, { name: label, defaultCwd: r.dir });
    const profiles = id === 'win' ? ['codex', 'agy', 'agy-app'] : id === 'mac' ? ['codex'] : ['dsh'];
    node.profileInfo = () =>
      profiles.map((name) => ({ name, available: true, adapter: name === 'agy' ? 'agy-cli' : name }));
    node.send({ type: 'profiles', profiles: node.profileInfo() });
    node.handleHarnessMessage = async ({ requestId, action, payload }) => {
      const { query, agent, sessionId, offset = 0, limit = 50 } = payload;
      if (payload.agent === 'dsh' && action === 'models.list' && !dshUp) {
        return node.send({
          type: 'harness.response',
          ok: false,
          requestId,
          error: { code: 'harness_error', message: 'fetch failed' },
        });
      }
      let data = {};
      if (action === 'sessions.list') {
        const all = Array.from({ length: 62 }, (_, i) => ({
          title:
            (id === 'win' && agent === 'codex' ? '' : agent + ' · ') + (sessions[i] || '历史对话 ' + (i + 1)),
          sessionId: 'c00' + String(10000 + i) + '-aaa1-4000-8000-aaaaaaaaaaaa',
          updatedAt: new Date(Date.UTC(2026, 11, 29, 4, 20) - i * 5400000).toISOString(),
          running: i === 1,
        })).filter((s) => !query || s.title.includes(query));
        data = {
          items: all.slice(offset, offset + limit),
          total: all.length,
          hasMore: offset + limit < all.length,
        };
      }
      if (action === 'models.list')
        data = {
          models: [
            {
              id: agent.startsWith('agy') ? 'gemini-flash' : 'ccs-hfut/GLM-5.3',
              label: agent.startsWith('agy') ? 'Flash' : 'GLM-5.3',
            },
          ],
        };
      if (action === 'sessions.history')
        data = {
          sessionId,
          session: { title: sessions[0] },
          items: [
            { seq: 1, role: 'user', text: '检查测试文件。' },
            { seq: 2, kind: 'tool_call', text: 'read_file' },
            { seq: 3, kind: 'tool_result', text: 'ok' },
            { seq: 4, role: 'assistant', text: finished },
          ],
          transcript: '用户\n检查测试文件。\n\n' + agent + '\n' + finished,
        };
      node.send({ type: 'harness.response', ok: true, data, requestId });
    };
    node.runTask = async ({ task }) => {
      sent.push(task);
      if (task.kind === 'command') node.send({ type: 'task.output', id: task.id, data: 'terminal fixture' });
      node.send({
        type: 'task.result',
        id: task.id,
        status: 'succeeded',
        exitCode: 0,
        finalAnswer: task.kind === 'command' ? '' : finished,
        finalAnswerSource: 'fixture',
        meta: { externalSessionId: task.sessionId || 'c0010000-aaa1-4000-8000-aaaaaaaaaaaa' },
      });
    };
  }
  browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_BROWSER_PATH
      ? { executablePath: process.env.PLAYWRIGHT_BROWSER_PATH }
      : { channel: process.env.GLCACS_BROWSER || 'msedge' }),
    headless: true,
  });
  async function createPage(width, height) {
    const p = await browser.newPage({
      viewport: { width, height },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    p.setDefaultTimeout(6500);
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('request', (req) => {
      if (!req.url().startsWith(r.base + '/')) errors.push('unexpected remote asset');
    });
    return p;
  }
  async function shot(p, name) {
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled', fullPage: true });
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.equal(overflow, 0, name + ' horizontal overflow');
  }
  const page = await createPage(1440, 900);
  await page.goto(r.base + '/#key=admin');
  await page.waitForSelector('#direct:visible');
  await page.waitForSelector('.session-row');
  await shot(page, 'terminal');

  async function desk(p, name) {
    const metrics = await p.evaluate(() => {
      const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
      const overflow = ['#channels', 'nav', '#device-list'].filter((s) => {
        const el = document.querySelector(s);
        return el.scrollWidth > el.clientWidth + 1;
      });
      const box = document.querySelector('#run-button').getBoundingClientRect();
      return {
        unique: ids.length === new Set(ids).size,
        overflow,
        inside: box.bottom <= innerHeight && box.width >= 40 && box.left >= 0 && box.right <= innerWidth,
        width: document.querySelector('#station').getBoundingClientRect().width / innerWidth,
        hash: location.hash,
      };
    });
    assert.ok(
      metrics.unique && metrics.inside && metrics.width > 0.4 && !metrics.overflow.length && !metrics.hash,
      name + JSON.stringify(metrics)
    );
  }
  await desk(page, 'terminal');
  for (const [width, height] of [
    [390, 844],
    [1366, 768],
    [820, 850],
    [320, 720],
    [375, 667],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await shot(page, 'console-' + width);
    await desk(page, String(width));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const channel = async (p, name) => p.click('[data-channel="' + name + '"]');
  const route = async (p, id) => p.click('[data-device-id="' + id + '"]');
  const screen = async (p, name) => p.click('[data-page="' + name + '"]');
  const has = async (p, sel, text, timeout = 7000) =>
    p.waitForFunction(([s, v]) => document.querySelector(s)?.textContent.includes(v), [sel, text], {
      timeout,
    });
  const completed = async (p) => p.waitForSelector('#final-answer-panel:visible #final-answer');
  const fillAndSend = async (p, t) => {
    await p.fill('#prompt-input', t);
    await p.click('#run-button');
    await p.waitForSelector('#run-button:not([aria-busy])');
  };
  await screen(page, 'home');
  await page.waitForSelector('#goal:visible');
  await screen(page, 'direct');
  assert.equal(page.context().pages().length, 1);
  await page.click('#more-sessions');
  await page.waitForFunction(() => document.querySelectorAll('#session-list .session-row').length === 62);
  await page.fill('#session-search-input', '历史对话 60');
  await page.waitForFunction(() => document.querySelectorAll('#session-list .session-row').length === 1);
  await page.click('#session-list .session-row');
  await has(page, '#session-history-transcript', finished);
  assert.equal(await page.locator('.chat-line').count(), 2);
  assert.equal(await page.locator('.chat-events:not([open])').count(), 1);
  await page.fill('#session-search-input', '');
  await page.waitForFunction(() => document.querySelectorAll('#session-list .session-row').length === 50);
  const selected = await page.inputValue('#session-select');
  assert.ok(selected.startsWith('c0010059'));
  await page.selectOption('#model-select', 'ccs-hfut/GLM-5.3');
  assert.equal(await page.inputValue('#reasoning-effort-select'), 'high');
  await page.click('#options');
  await page.fill('#preset-name-input', '测试复用');
  await page.click('#save-preset-button');
  await has(page, '#preset-select', '测试复用');
  await page.click('#close-options');
  await page.click('#new-thread');
  await page.locator('#session-list .session-row').first().click();
  await has(page, '#session-history-transcript', finished);
  await shot(page, 'chat');
  await route(page, 'phone');
  await page.waitForSelector('[data-channel=dsh][aria-pressed=true]');
  assert.equal(await page.locator('[data-channel=agy]').count(), 0);
  await has(page, '#app-warning', 'DSH Go 未连接');
  assert.equal(await page.isDisabled('#run-button'), true);
  await channel(page, 'command');
  assert.equal(await page.isDisabled('#run-button'), false);
  await route(page, 'win');
  await channel(page, 'agy');
  await has(page, '#session-list', 'agy · ');
  await page.locator('#session-list .session-row').first().click();
  await page.selectOption('#model-select', 'gemini-flash');
  await page.selectOption('#reasoning-effort-select', 'low');
  await page.setInputFiles('#files-input', {
    name: 'test.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('test'),
  });
  const keys = [];
  await page.route('**/api/harness/messages', async (request) => {
    const data = request.request().postDataJSON();
    keys.push(data.idempotencyKey);
    if (keys.length === 1) await request.fulfill({ status: 503, json: { error: 'retry' } });
    else await request.continue();
  });
  await fillAndSend(page, 'CLI 复用测试');
  await has(page, '#form-message', '提交失败');
  assert.equal(await page.isEnabled('#run-button'), true);
  assert.equal(await page.inputValue('#prompt-input'), 'CLI 复用测试');
  await page.click('#run-button');
  await completed(page);
  await has(page, '#final-answer', finished);
  assert.ok(keys[0] && keys.length === 2 && keys[1] === keys[0]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agent, 'agy');
  assert.equal(sent[0].model, 'gemini-flash');
  assert.equal(sent[0].reasoningEffort, 'low');
  assert.ok(sent[0].sessionId);
  assert.equal(sent[0].files.length, 1);
  assert.equal(await page.locator('#process-log-disclosure').evaluate((d) => d.open), false);
  await channel(page, 'agy-app');
  await has(page, '#session-list', 'agy-app · ');
  await page.locator('#session-list .session-row').first().click();
  assert.ok(await page.isDisabled('#model-select'));
  assert.ok(!(await page.isVisible('#reasoning-effort-select')));
  await fillAndSend(page, 'App 续聊');
  await completed(page);
  assert.equal(sent.at(-1).agent, 'agy-app');
  assert.ok(!sent.at(-1).model);
  await channel(page, 'command');
  await page.fill('#command-input', 'echo fixture');
  await page.press('#command-input', 'Control+Enter');
  await has(page, '#task-output', 'terminal fixture');
  assert.equal(sent.at(-1).kind, 'command');
  assert.equal(await page.isVisible('#final-answer-panel'), false);
  await page.waitForSelector('#run-button:not([aria-busy])');
  await shot(page, 'shell');
  await channel(page, 'codex');
  await page.click('#options');
  await page.click('#apply-preset-button');
  await page.waitForFunction((s) => document.querySelector('#session-select').value === s, selected);
  if (await page.isVisible('#close-options')) await page.click('#close-options');
  assert.equal(sent.length, 3);
  // Switch conversations while a file is in flight. No turn may be sent to either thread.
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  await page.route('**/api/files', async (req) => {
    await hold;
    await req.continue();
  });
  await page.setInputFiles('#files-input', {
    name: 'draft.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('draft'),
  });
  await page.fill('#prompt-input', '不应提交');
  const uploading = page.waitForRequest('**/api/files');
  await page.click('#run-button');
  await uploading;
  await page.click('#new-thread');
  release();
  await page.waitForSelector('#run-button:not([aria-busy])');
  assert.equal(sent.length, 3);
  assert.equal(await page.inputValue('#session-select'), '__new__');
  await page.click('#options');
  assert.equal(await page.inputValue('#model-select'), 'ccs-hfut/GLM-5.3');
  assert.equal(await page.inputValue('#files-input'), '');
  await page.click('#close-options');
  await channel(page, 'command');
  await page.locator('[data-action=reuse]').first().click();
  await page.waitForFunction(() => document.querySelector('#command-input').value === 'echo fixture');
  assert.equal(sent.length, 3);
  const reruns = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/tasks')
      reruns.push(req.postDataJSON().idempotencyKey);
  });
  let confirmed = false;
  page.once('dialog', async (dialog) => {
    confirmed = dialog.type() === 'confirm';
    await dialog.accept();
  });
  await page.locator('[data-action=rerun]').first().click();
  await has(page, '#form-message', '重跑任务已提交');
  await has(page, '#task-output', 'terminal fixture');
  assert.ok(confirmed && reruns.length === 1 && reruns[0]);
  assert.equal(sent.length, 4);
  await page.close();
  const { grant, token } = await r.request(
    'v1/ops/grants',
    {
      role: 'operator',
      hours: 1,
      label: 'phone',
      policy: { devices: ['win', 'phone'], templates: ['runtime'] },
    },
    'admin',
    201
  );
  await r.request('v1/ops/approvals', {
    owner: grant.id,
    grantRevision: grant.revision,
    enabled: true,
    revision: 0,
  });
  const mobile = await createPage(390, 844);
  const disallowed = [];
  mobile.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && !path.startsWith('/api/v1/ops')) disallowed.push(path);
  });
  await mobile.goto(r.base + '/ops#key=' + token);
  await mobile.waitForSelector('#direct:visible');
  await mobile.waitForSelector('[data-channel=agy-app]');
  assert.equal(await mobile.locator('[data-channel=command]').count(), 0);
  assert.equal(await mobile.locator('[data-device-id=mac]').count(), 0);
  assert.equal(await mobile.locator('[data-admin]:visible').count(), 0);
  await channel(mobile, 'agy-app');
  await desk(mobile, 'operator');
  await shot(mobile, 'phone');
  await fillAndSend(mobile, '检查三台设备上的文件副本是否一致。');
  await has(mobile, '#phone-result', finished, 15000);
  assert.equal(sent.length, 5);
  assert.equal(sent[4].agent, 'agy-app');
  await has(mobile, '#thread-caption', '继续当前对话');
  await shot(mobile, 'phone-result');
  await fillAndSend(mobile, '再说一遍');
  await has(mobile, '#phone-result', '再说一遍');
  await has(mobile, '#phone-result', finished, 15000);
  assert.equal(sent.length, 6);
  assert.equal(sent[5].sessionId, 'c0010000-aaa1-4000-8000-aaaaaaaaaaaa');
  await channel(mobile, 'agy');
  await mobile.click('#toggle-index');
  await mobile.waitForSelector('#task-list .session-row:visible');
  await mobile.locator('#task-list .session-row').first().click();
  await mobile.getByRole('button', { name: '切至 Windows / AGY App 继续' }).click();
  await has(mobile, '#thread-caption', '继续当前对话');
  assert.equal(await mobile.getAttribute('[data-channel=agy-app]', 'aria-pressed'), 'true');
  await mobile.getByRole('button', { name: '查看完整记录' }).click();
  await mobile.waitForSelector('#detail:visible');
  await screen(mobile, 'direct');
  await mobile.click('#new-thread');
  await has(mobile, '#thread-caption', '新建对话');
  await route(mobile, 'phone');
  await has(mobile, '#app-warning', 'DSH Go 未连接');
  await mobile.fill('#prompt-input', '保留这条消息');
  assert.equal(await mobile.isDisabled('#run-button'), true);
  await shot(mobile, 'dsh-unavailable');
  dshUp = true;
  await mobile.waitForTimeout(1100);
  await mobile.click('#retry-app');
  await mobile.waitForSelector('#run-button:enabled');
  assert.equal(await mobile.inputValue('#prompt-input'), '保留这条消息');
  assert.equal(sent.length, 6);
  assert.deepEqual(disallowed, []);
  await mobile.close();
  assert.deepEqual(errors, []);
  console.log('PASS: unified command desk, isolated device routing, chat, CLI/App and phone roles.');
} finally {
  if (errors.length) console.log(errors);
  await browser?.close();
  await cleanup();
}
