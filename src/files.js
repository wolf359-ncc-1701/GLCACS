import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
export function safeFileName(name) {
  const leaf = String(name || 'file').split(/[\\/]/).pop().replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  return (leaf || 'file').slice(-120);
}
export class FileStore {
  constructor(dataDir, maxBytes = 50 * 1024 * 1024) {
    this.root = path.join(dataDir, 'uploads');
    this.maxBytes = maxBytes;
    this.items = new Map();
    fs.mkdirSync(this.root, { recursive: true });
    try {
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(this.root, entry.name, 'meta.json'), 'utf8'));
          this.items.set(meta.fileId, meta);
        } catch {}
      }
    } catch {}
  }
  saveBuffer(name, mimeType, buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (!buf.length) throw Object.assign(new Error('Uploaded file is empty'), { statusCode: 400 });
    if (buf.length > this.maxBytes) throw Object.assign(new Error('Uploaded file exceeds size limit'), { statusCode: 413 });
    const fileId = crypto.randomBytes(8).toString('hex');
    const dir = path.join(this.root, fileId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'blob'), buf);
    const meta = {
      fileId,
      name: safeFileName(name),
      mimeType: mimeType || 'application/octet-stream',
      size: buf.length,
      createdAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    this.items.set(fileId, meta);
    return meta;
  }
  get(fileId) {
    if (!/^[a-f0-9]{16}$/.test(String(fileId || ''))) return null;
    return this.items.get(String(fileId)) || null;
  }
  blobPath(fileId) {
    const meta = this.get(fileId);
    return meta ? path.join(this.root, meta.fileId, 'blob') : null;
  }
  list(limit = 100) {
    return [...this.items.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
  normalizeRefs(list = []) {
    const result = [];
    for (const item of list || []) {
      if (typeof item === 'string') {
        const meta = this.get(item);
        if (!meta) throw Object.assign(new Error(`Unknown fileId: ${item}`), { statusCode: 404 });
        result.push(meta);
      } else if (item && item.fileId) {
        const meta = this.get(item.fileId);
        if (!meta) throw Object.assign(new Error(`Unknown fileId: ${item.fileId}`), { statusCode: 404 });
        result.push(meta);
      } else if (item && item.dataBase64) {
        result.push(this.saveBuffer(item.name || 'file', item.mimeType || item.mediaType, Buffer.from(item.dataBase64, 'base64')));
      }
    }
    return result;
  }
}
export async function parseUploadRequest(req) {
  const type = String(req.headers['content-type'] || '');
  const chunks = [];
  let size = 0;
  const maxTotal = 60 * 1024 * 1024;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxTotal) throw Object.assign(new Error('Upload body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (type.toLowerCase().startsWith('multipart/form-data')) {
    const match = type.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!match) throw Object.assign(new Error('Missing multipart boundary'), { statusCode: 400 });
    const boundary = Buffer.from('--' + (match[1] || match[2]).trim());
    const files = [];
    let pos = body.indexOf(boundary);
    while (pos !== -1) {
      const next = body.indexOf(boundary, pos + boundary.length);
      if (next === -1) break;
      let part = body.subarray(pos + boundary.length, next);
      pos = next;
      if (part.subarray(0, 2).toString() === '--') break;
      if (part.subarray(0, 2).toString() === '\r\n') part = part.subarray(2);
      if (part.subarray(-2).toString() === '\r\n') part = part.subarray(0, part.length - 2);
      const sep = part.indexOf(Buffer.from('\r\n\r\n'));
      if (sep === -1) continue;
      const headers = part.subarray(0, sep).toString('utf8');
      const data = part.subarray(sep + 4);
      const dispo = headers.split(/\r\n/).find((h) => /^content-disposition:/i.test(h)) || '';
      const fn = dispo.match(/filename="([^"]*)"/i);
      if (fn && fn[1] !== '') {
        const ct = headers.split(/\r\n/).find((h) => /^content-type:/i.test(h));
        files.push({ name: fn[1], mimeType: ct ? ct.split(':').slice(1).join(':').trim() : 'application/octet-stream', data });
      }
    }
    return { files };
  }
  const json = body.length ? JSON.parse(body.toString('utf8')) : {};
  const list = Array.isArray(json.files) ? json.files : [json];
  return { files: list.map((item) => ({ name: item.name || 'file', mimeType: item.mimeType || item.mediaType || 'application/octet-stream', data: Buffer.from(item.dataBase64 || item.data || '', 'base64') })) };
}
