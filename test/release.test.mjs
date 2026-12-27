import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { rig, eventually } from './rig.mjs';

const ref = (content) => ({
  sha256: createHash('sha256').update(content).digest('hex'),
  size: Buffer.byteLength(content),
});
async function setup(t) {
  const r = await rig(t),
    api = r.request;
  const put = async (name, content) =>
    (await api('files', { files: [{ name, dataBase64: Buffer.from(content).toString('base64') }] }, 'admin', 201))
      .files[0].fileId;
  await r.connect('win');
  await r.connect('mac');
  const phone = await r.connect('phone');
  const source = ref('drawing-r4');
  const manifest = {
    version: 1,
    unit: 'mm',
    source,
    artifact: ref('model-r4'),
    preview: ref('preview-r4'),
    previewOf: source.sha256,
  };
  const input = {
    template: 'release',
    targets: ['win', 'mac', 'phone'],
    expectedUnit: 'mm',
    idempotencyKey: 'release-4',
    sourceFileId: await put('drawing.part', 'drawing-r4'),
    fileId: await put('model.step', 'model-r4'),
    previewFileId: await put('view.png', 'preview-r4'),
    manifestFileId: await put('manifest.json', JSON.stringify(manifest)),
  };
  return { r, api, input, manifest, put, inbox: path.join(phone.runtimeDir, 'inbox') };
}
const root = 'v1/ops';
test('three-node delivery verifies source, product and preview, and releases only the approved artifact', async (t) => {
  const { api, input, inbox, manifest } = await setup(t);
  const plan = await api(root + '/plans', input);
  assert.equal(plan.bundle.unit, 'mm');
  const a = await api(root + '/workflows', { ...input, planHash: plan.planHash }, 'admin', 201);
  const url = root + '/workflows/' + a.id;
  const wait = (state) =>
    eventually(async () => {
      const v = await api(url);
      return v.status === state && v;
    });
  const pending = await wait('waiting_human');
  assert.deepEqual(
    pending.steps.filter((s) => s.status === 'succeeded').map((s) => s.target),
    ['win', 'win', 'mac', 'mac']
  );
  assert.equal(fs.existsSync(inbox), false);
  assert.equal(pending.approval.target, 'phone');
  await api(url + '/approve', { approvalId: pending.approval.id });
  const complete = await wait('succeeded');
  const report = complete.steps.at(-1).result;
  assert.equal(report.verified, true);
  assert.equal(report.sha256, manifest.artifact.sha256);
  assert.equal(report.sourceSha256, manifest.source.sha256);
  assert.equal(fs.readdirSync(inbox).length, 1);
  assert.equal(fs.readFileSync(path.join(inbox, fs.readdirSync(inbox)[0]), 'utf8'), 'model-r4');
});
test('corrupt manifests, mismatched units, stale preview and changing source block publication', async (t) => {
  const { r, api, input, inbox, manifest, put } = await setup(t);
  for (const content of [
    '{',
    '{}',
    JSON.stringify({ ...manifest, unit: 'in' }),
    JSON.stringify({ ...manifest, previewOf: ref('previous').sha256 }),
    JSON.stringify({ ...manifest, preview: ref('old') }),
    JSON.stringify({ ...manifest, artifact: ref('old') }),
  ]) {
    const manifestFileId = await put('m.json', content);
    await api(root + '/plans', { ...input, manifestFileId }, 'admin', 409);
  }
  await api(root + '/plans', { ...input, template: 'handoff', targets: ['win', 'mac'] }, 'admin', 400);
  const job = await api(root + '/workflows', input, 'admin', 201);
  const url = root + '/workflows/' + job.id;
  const a = await eventually(async () => (await api(url)).approval);
  fs.writeFileSync(path.join(r.dir, 'uploads', input.sourceFileId, 'blob'), 'drawing-r5');
  await api(url + '/approve', { approvalId: a.id }, 'admin', 409);
  assert.equal(fs.existsSync(inbox), false);
});
