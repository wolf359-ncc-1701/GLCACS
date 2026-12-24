import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { assertWebhookTarget, isPrivateAddress, postWebhook, validateWebhookUrl } from '../src/webhook.js';

test('Webhook URL validation blocks private targets unless explicitly allowlisted', () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('10.0.0.8'), true);
  assert.equal(isPrivateAddress('100.64.1.2'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.throws(() => validateWebhookUrl('http://127.0.0.1/callback'), (error) => error.code === 'invalid_webhook');
  assert.throws(() => validateWebhookUrl('http://localhost/callback'), (error) => error.code === 'invalid_webhook');
  assert.throws(() => validateWebhookUrl('ftp://example.com/file'), (error) => error.code === 'invalid_webhook');
  assert.equal(validateWebhookUrl('http://127.0.0.1/callback', { allowedHosts: ['127.0.0.1'] }), 'http://127.0.0.1/callback');
});

test('Webhook delivery posts JSON to an explicitly allowed local receiver and rejects non-2xx', async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ body, event: req.headers['x-glcacs-event'], host: req.headers.host });
      res.writeHead(body.id === 'redirect' ? 302 : 204);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/hook?token=test`;
  const options = { allowedHosts: ['127.0.0.1'], timeoutMs: 1000 };
  assert.equal(await assertWebhookTarget(url, options), url);
  const result = await postWebhook(url, { event: 'run.completed', id: 'run-1', status: 'succeeded' }, options);
  assert.equal(result.status, 204);
  assert.equal(received[0].body.id, 'run-1');
  assert.equal(received[0].event, 'run.completed');
  assert.match(received[0].host, /^127\.0\.0\.1:/);
  await assert.rejects(
    () => postWebhook(url, { event: 'run.completed', id: 'redirect' }, options),
    (error) => error.code === 'webhook_http_error' && error.status === 302
  );
});
