import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const PRIVATE_ADDRESSES = new BlockList();
PRIVATE_ADDRESSES.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('240.0.0.0', 4, 'ipv4');
PRIVATE_ADDRESSES.addSubnet('::', 128, 'ipv6');
PRIVATE_ADDRESSES.addSubnet('::1', 128, 'ipv6');
PRIVATE_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_ADDRESSES.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_ADDRESSES.addSubnet('ff00::', 8, 'ipv6');

function webhookError(message) {
  return Object.assign(new Error(message), {
    statusCode: 400,
    code: 'invalid_webhook',
    suggestion: 'Use a public http(s) webhook URL, or explicitly add its host to webhookAllowedHosts.'
  });
}

function unbracket(hostname) {
  const value = String(hostname || '').trim().toLowerCase();
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

export function isPrivateAddress(address) {
  const value = unbracket(address);
  const version = isIP(value);
  if (version === 4) return PRIVATE_ADDRESSES.check(value, 'ipv4');
  if (version === 6) {
    const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped && isIP(mapped[1]) === 4) return PRIVATE_ADDRESSES.check(mapped[1], 'ipv4');
    return PRIVATE_ADDRESSES.check(value, 'ipv6');
  }
  return false;
}

function hostAllowed(hostname, allowedHosts = []) {
  const host = unbracket(hostname);
  return (Array.isArray(allowedHosts) ? allowedHosts : [])
    .map((item) => String(item || '').trim().toLowerCase())
    .filter(Boolean)
    .some((item) => item === host || (item.startsWith('.') && host.endsWith(item)) || (item.startsWith('*.') && host.endsWith(item.slice(1))));
}

export function validateWebhookUrl(raw, { allowedHosts = [] } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return '';
  if (typeof raw !== 'string') throw webhookError('webhookUrl must be a string');
  const text = raw.trim();
  if (text.length > 2000) throw webhookError('webhookUrl is too long');
  let url;
  try { url = new URL(text); } catch { throw webhookError('webhookUrl is not a valid URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw webhookError('webhookUrl must use http or https');
  if (url.username || url.password) throw webhookError('webhookUrl must not contain credentials');
  const host = unbracket(url.hostname);
  if (!hostAllowed(host, allowedHosts)) {
    if (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) && isPrivateAddress(host))) {
      throw webhookError('webhookUrl points to a local or private address');
    }
  }
  return url.href;
}

async function resolveTarget(url, options) {
  const host = unbracket(url.hostname);
  const allowed = hostAllowed(host, options.allowedHosts);
  const literalVersion = isIP(host);
  if (literalVersion) {
    if (!allowed && isPrivateAddress(host)) throw webhookError('webhookUrl points to a local or private address');
    return { address: host, family: literalVersion };
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error('webhook hostname could not be resolved'), {
      statusCode: 400,
      code: 'invalid_webhook',
      suggestion: 'Check the webhook hostname and DNS configuration.'
    });
  }
  if (!records.length) throw webhookError('webhook hostname returned no addresses');
  if (!allowed && records.some((record) => isPrivateAddress(record.address))) {
    throw webhookError('webhook hostname resolves to a local or private address');
  }
  return records[0];
}

export async function assertWebhookTarget(raw, options = {}) {
  const normalized = validateWebhookUrl(raw, options);
  if (!normalized) return '';
  await resolveTarget(new URL(normalized), options);
  return normalized;
}

export async function postWebhook(raw, payload, options = {}) {
  const normalized = validateWebhookUrl(raw, options);
  if (!normalized) return null;
  const url = new URL(normalized);
  const target = await resolveTarget(url, options);
  const timeoutMs = Math.max(100, Number(options.timeoutMs || 5000));
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const requestOptions = {
    hostname: target.address,
    family: target.family,
    port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method: 'POST',
    headers: {
      Host: url.host,
      'Content-Type': 'application/json',
      'Content-Length': body.length,
      'User-Agent': 'GLCACS-Webhook/1.0',
      'X-GLCACS-Event': String(payload?.event || 'run.completed')
    }
  };
  if (url.protocol === 'https:') {
    requestOptions.servername = unbracket(url.hostname);
    requestOptions.rejectUnauthorized = true;
  }
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(requestOptions, (response) => {
      response.resume();
      response.on('end', () => {
        const status = Number(response.statusCode || 0);
        if (status >= 200 && status < 300) resolve({ status });
        else reject(Object.assign(new Error(`Webhook returned HTTP ${status}`), { code: 'webhook_http_error', status }));
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('Webhook timed out'), { code: 'webhook_timeout' })));
    request.on('error', reject);
    request.end(body);
  });
}
