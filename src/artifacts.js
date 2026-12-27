import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { requireValue } from './ledger.js';

const units = new Set(['mm', 'cm', 'm', 'in', 'unitless']);
const maxFile = 50 * 1024 * 1024;

export function fingerprint(file) {
  const stat = fs.lstatSync(file);
  requireValue(stat.isFile() && stat.size > 0 && stat.size <= maxFile, 'file_changed', 409);
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const digest = createHash('sha256');
  let size = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      size += n;
      requireValue(size <= stat.size, 'file_changed', 409);
      digest.update(buffer.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  requireValue(size === stat.size, 'file_changed', 409);
  return { size, sha256: digest.digest('hex') };
}

export function artifact(files, fileId) {
  const meta = files.get(fileId);
  requireValue(meta && meta.fileId === fileId, 'unknown_file', 404);
  const measured = fingerprint(files.blobPath(fileId));
  requireValue(measured.size === meta.size, 'file_changed', 409);
  return { fileId, name: meta.name, ...measured };
}

export function manifestFor(unit, source, artifact, preview) {
  requireValue(units.has(unit), 'invalid_unit');
  return { version: 1, unit, source, artifact, preview, previewOf: source.sha256 };
}

export function releaseBundle(input, files, file) {
  const { sourceFileId, previewFileId, manifestFileId, expectedUnit } = input;
  requireValue(
    new Set([sourceFileId, previewFileId, manifestFileId, file.fileId]).size === 4,
    'distinct_files_required'
  );
  requireValue(units.has(expectedUnit), 'invalid_unit');
  const source = artifact(files, sourceFileId);
  const preview = artifact(files, previewFileId);
  const manifest = artifact(files, manifestFileId);
  requireValue(manifest.size <= 16384, 'manifest_invalid', 409);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(files.blobPath(manifestFileId), 'utf8').replace(/^\uFEFF/, ''));
  } catch {}
  requireValue(
    data?.version === 1 && data.unit === expectedUnit && data.previewOf === source.sha256,
    'manifest_invalid',
    409
  );
  for (const [name, item] of Object.entries({ source, preview, artifact: file })) {
    requireValue(item.size === data[name]?.size && item.sha256 === data[name]?.sha256, 'manifest_invalid', 409);
  }
  return { source, preview, manifest, unit: expectedUnit };
}
