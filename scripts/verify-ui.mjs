// Keep the old entry point. By default, exercise real UI behavior only in a disposable rig.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

if (!process.argv.includes('--live')) {
  await import('./verify-console.mjs');
} else {
  // Live checks use only the local control service. No screenshots, commands or model calls.
  const origin = new URL(process.env.GLCACS_BASE_URL || 'http://127.0.0.1:18787');
  assert.ok(
    ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) &&
      ['http:', 'https:'].includes(origin.protocol)
  );
  const { consoleToken } = JSON.parse(
    fs.readFileSync(new URL('../data/secrets.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '')
  );
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_BROWSER_PATH
      ? { executablePath: process.env.PLAYWRIGHT_BROWSER_PATH }
      : { channel: process.env.GLCACS_BROWSER || 'msedge' }),
  });
  try {
    const errors = [],
      blocked = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(20000);
    page.on('pageerror', () => errors.push('pageerror'));
    await page.route('**/*', (route) => {
      const req = route.request();
      if (new URL(req.url()).origin !== origin.origin || req.method() !== 'GET') {
        blocked.push(req.method());
        return route.abort();
      }
      return route.continue();
    });
    await page.addInitScript(
      ({ base, value }) => {
        if (location.origin === base && top === self) sessionStorage.setItem('glcacs.consoleToken', value);
      },
      { base: origin.origin, value: consoleToken }
    );
    for (const entry of ['/', '/ops']) {
      await page.goto(origin.origin + entry);
      await page.waitForSelector('#direct:visible .device-card');
      await page.waitForSelector('#channels button');
      assert.equal(await page.locator('#task-form').count(), 1);
      assert.equal(await page.locator('[id=task-list]').count(), 1);
      assert.equal(await page.evaluate(() => location.hash.length), 0);
    }
    const rows = [];
    const devices = page.locator('[data-device-id]');
    for (let i = 0; i < (await devices.count()); i++) {
      const device = devices.nth(i);
      if (!(await device.locator('.diode.online').count())) continue;
      await device.click();
      const channels = page.locator('[data-channel]:not([data-channel=command]):enabled');
      for (let j = 0; j < (await channels.count()); j++) {
        const button = channels.nth(j);
        const agent = await button.getAttribute('data-channel');
        await button.click();
        await page.waitForFunction(
          () =>
            document.querySelector('#session-count-label').textContent.startsWith('已显示') ||
            (!document.querySelector('#app-readiness').hidden && !document.querySelector('#retry-app').hidden)
        );
        const count = await page.locator('#session-list .session-row').count();
        const unavailable = await page.isVisible('#app-readiness');
        if (unavailable) {
          assert.equal(await page.isDisabled('#run-button'), true);
          process.exitCode = 2;
        }
        rows.push({ device: i + 1, agent, loaded: count, available: !unavailable });
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.ok(await page.isVisible('#run-button'));
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, []);
    console.log(
      process.exitCode
        ? 'DEGRADED: one or more native apps offline'
        : 'PASS: read-only local console on / and /ops',
      rows
    );
  } finally {
    await browser.close();
  }
}
