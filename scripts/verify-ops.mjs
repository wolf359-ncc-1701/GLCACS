import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { rig } from '../test/rig.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const out = path.resolve(process.env.GLCACS_SCREENSHOTS || 'runtime/screenshots/v1');
await fs.mkdir(out, { recursive: true });
let cleanup;
const r = await rig(
  {
    after: (fn) => {
      cleanup = fn;
    },
  },
  {
    config: {
      ccSwitchRoute: {
        name: '示例',
        source: 'win',
        destination: 'mac',
        host: 'test@mac',
        identity: 'test',
        routerSha256: 'a'.repeat(64),
      },
      expectedDevices: [
        { id: 'win', label: 'Windows', platform: 'win32' },
        { id: 'mac', label: 'Mac', platform: 'darwin' },
        { id: 'phone', label: 'Android', platform: 'android' },
      ],
    },
  }
);
const errors = [];
let browser;
try {
  for (const id of ['win', 'mac', 'phone'])
    await r.connect(id, { name: id === 'win' ? 'Windows' : id === 'mac' ? 'Mac' : 'Android' });
  browser = await chromium.launch({ channel: process.env.GLCACS_BROWSER || 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
  page.setDefaultTimeout(7000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (req) => {
    if (req.url().startsWith('http') && !req.url().startsWith(r.base + '/')) errors.push('external request');
  });
  const shot = async (name) => {
    assert.equal(
      await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)),
      0
    );
    await page.screenshot({ path: path.join(out, name + '.png'), fullPage: true, animations: 'disabled' });
  };
  const open = async (name) => page.locator('[data-page="' + name + '"]').click();
  const expect = async (selector, text) => page.locator(selector).filter({ hasText: text }).first().waitFor();
  const reply = await page.goto(r.base + '/ops#key=admin');
  assert.equal(reply.status(), 200);
  await expect('#nodes', 'Mac');
  assert.equal(new URL(page.url()).hash, '');
  await shot('desktop');
  await page.fill('#goal', '帮我做一次三端晨检');
  await page.click('#preview');
  await expect('#plan', 'device.health');
  await page.click('#submit-job');
  await expect('#detail', '采集 3 台');
  await shot('result');
  await page.click('[data-verdict="verified"]');
  await expect('#detail', '已人工核验');
  await open('history');
  await expect('#metrics', '人工复核');
  await open('hardware');
  await expect('#meters', '内存占用');
  assert.equal(await page.locator('#meters article').count(), 3);
  await open('memory');
  await page.fill('#note-title', '设计规范');
  await page.fill('#note-text', '以 mm 为单位');
  await page.click('#save-note');
  await expect('#notes', '设计规范');
  await open('home');
  assert.equal(await page.inputValue('#goal'), '');
  await page.selectOption('#template', 'handoff');
  await page.setInputFiles('#attachment', {
    name: 'test-file.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('sample'),
  });
  await page.selectOption('#source', 'win');
  await page.selectOption('#destination', 'mac');
  await page.click('#preview');
  await expect('#plan', 'inbox.accept');
  await page.click('#submit-job');
  await page.waitForSelector('[data-decision="approve"]');
  await shot('approval');
  await page.click('[data-decision="approve"]');
  await expect('#detail', '回执与原始文件一致');
  const file = (name, s) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(s) });
  const ref = (s) => ({ size: Buffer.byteLength(s), sha256: createHash('sha256').update(s).digest('hex') });
  const manifest = {
    version: 1,
    unit: 'mm',
    source: ref('source'),
    artifact: ref('artifact'),
    preview: ref('preview'),
    previewOf: ref('source').sha256,
  };
  await page.selectOption('#template', 'release');
  for (const [id, value] of [
    ['source', 'win'],
    ['destination', 'mac'],
    ['recipient', 'phone'],
  ])
    await page.selectOption('#' + id, value);
  for (const [id, name, s] of [
    ['attachment', 'file.step', 'artifact'],
    ['source-file', 'part.sldprt', 'source'],
    ['preview-file', 'preview.png', 'preview'],
    ['manifest-file', 'manifest.json', JSON.stringify(manifest)],
  ])
    await page.setInputFiles('#' + id, file(name, s));
  await page.click('#preview');
  await expect('#plan', 'preview.png');
  await page.click('#submit-job');
  await page.waitForSelector('[data-decision="approve"]');
  await page.click('[data-decision="approve"]');
  await expect('#detail', '三端交付完成');
  await open('rules');
  await page.locator('#rule-at').fill('07:15');
  await page.click('#save-rule');
  await expect('#rules-list', '07:15');
  await open('access');
  await expect('#bindings', '独立身份');
  page.on('dialog', async (dialog) => dialog.accept());
  await page.click('#toggle-pause');
  await expect('#paused', '暂停');
  await page.click('#toggle-pause');
  await page.waitForSelector('#paused', { state: 'hidden' });
  await page.fill('#grant-label', 'mobile fixture');
  await page.click('#issue-grant');
  const token = await page.locator('#issued-token').inputValue();
  assert.ok(token.length > 32);
  for (const width of [390, 320, 820, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    for (const section of ['home', 'history', 'memory', 'hardware', 'rules', 'access']) {
      await open(section);
      assert.equal(
        await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)),
        0
      );
      if (width === 390 || width === 1280) await shot(section + width);
    }
  }
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  phone.setDefaultTimeout(6500);
  phone.on('pageerror', (error) => errors.push(error.message));
  await phone.goto(r.base + '/ops');
  await phone.click('#start-pair');
  await phone.waitForSelector('#pair-code:visible');
  const code = (await phone.locator('#pair-code').textContent()).replace(/\s/g, '');
  assert.match(code, /^\d{10}$/);
  await page.fill('#pair-input', code);
  await page.click('#approve-pair');
  await phone.locator('#nodes').filter({ hasText: 'Mac' }).waitFor();
  assert.equal(await phone.locator('[data-page="access"]').isVisible(), false);
  await phone.fill('#goal', '三端晨检');
  await phone.click('#preview');
  await phone.click('#submit-job');
  await phone.locator('#detail').filter({ hasText: '采集 3 台' }).waitFor();
  await phone.screenshot({ path: path.join(out, 'paired.png'), fullPage: true });
  assert.equal(await phone.locator('#template option[value=handoff]').isDisabled(), true);
  await phone.locator('#scope-note').filter({ hasText: '访问管理' }).waitFor();
  await page.locator('#grants [data-policy]').first().click();
  for (const k of ['migrate', 'handoff', 'compose'])
    await page.locator('#scope-form input[value="' + k + '"]').check();
  await page.locator('#scope-form input[value=phone]').uncheck();
  await shot('scope-editor');
  await page.click('#save-scope');
  await page.locator('#scope-form').waitFor({ state: 'hidden' });
  await phone.click('#refresh');
  await phone.locator('#template option[value=migrate]:enabled').waitFor({ state: 'attached' });
  assert.equal(await phone.locator('#nodes article').count(), 2);
  assert.equal(await phone.locator('#detail').isVisible(), false);
  assert.ok(!(await phone.locator('#recent').textContent()).includes('三端晨检'));
  await phone.fill('#goal', '把 Windows 的 ccSwitch 示例复制到 Mac');
  await phone.click('#preview');
  await phone.locator('#plan').filter({ hasText: 'ccswitch.apply' }).waitFor();
  assert.ok(!(await phone.locator('#plan').textContent()).includes('test@mac'));
  await phone.screenshot({ path: path.join(out, 'mobile-migration.png'), fullPage: true });
  await phone.fill('#goal', '');
  await phone.selectOption('#template', 'handoff');
  await phone.selectOption('#source', 'win');
  await phone.selectOption('#destination', 'mac');
  await phone.setInputFiles('#attachment', file('from-phone.txt', 'sent via phone'));
  await phone.click('#preview');
  await phone.locator('#plan').filter({ hasText: 'from-phone.txt' }).waitFor();
  await phone.click('#submit-job');
  await phone.locator('#detail').filter({ hasText: '等待人工' }).waitFor();
  assert.equal(await phone.locator('[data-decision="approve"]').count(), 0);
  await open('home');
  await page.click('#refresh');
  await page.locator('#recent [data-job]').first().click();
  await page.waitForSelector('[data-decision="approve"]');
  await page.click('[data-decision="approve"]');
  await expect('#detail', '收件回执与原始文件一致');
  await phone.close();
  await page.goto(r.base + '/');
  await expect('#connection-badge', '3 台在线');
  await page.click('a[href="/ops"]');
  await expect('#nodes', 'Windows');
  assert.ok(await page.locator('#legacy').isVisible());
  await page.goto(r.base + '/');
  await page.goto(r.base + '/ops#key=' + token);
  await expect('#nodes', 'Windows');
  assert.equal(await page.locator('[data-page="access"]').isVisible(), false);
  assert.equal(await page.locator('#legacy').isVisible(), false);
  await page.click('#logout');
  await page.waitForSelector('#login-key:visible');
  assert.deepEqual(errors, []);
  console.log(
    'PASS: operations UI, 3 isolated bridges, typed intent, approval, transfer, phone grant and 4 viewports.'
  );
} finally {
  await browser?.close();
  await cleanup();
}
