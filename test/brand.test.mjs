import test from 'node:test';
import assert from 'node:assert/strict';
import { rig } from './rig.mjs';

test('the control and operations pages share public branding with an exact asset allowlist', async (t) => {
  const { base } = await rig(t);
  for (const route of ['/', '/ops', '/ops/']) {
    const page = await fetch(base + route);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<img [^>]*src="\/glcacs\.svg"[^>]*alt="GLCACS"/);
    assert.match(html, /rel="icon"[^>]*href="\/glcacs-icon\.svg"/);
    assert.match(html, /rel="apple-touch-icon"[^>]*href="\/apple-touch-icon\.png"/);
  }
  for (const file of ['glcacs.svg', 'glcacs-icon.svg', 'apple-touch-icon.png']) {
    const type = file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
    const res = await fetch(base + '/' + file);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const bytes = Buffer.from(await res.arrayBuffer());
    if (type === 'image/png') {
      assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [180, 180]);
    } else {
      assert.match(bytes.toString(), /<svg [^>]*viewBox=/);
      assert.doesNotMatch(bytes.toString(), /<script|<foreignObject|(?:href|onload)=/i);
    }
  }
  for (const file of ['glcacs.pdf', 'other.svg', 'other.png'])
    assert.equal((await fetch(base + '/' + file)).status, 404);
});
