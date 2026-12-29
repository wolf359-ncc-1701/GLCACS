import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { compute, hasCompute } from './isolated.mjs';
import { checkNetwork } from './network.mjs';

const exec = promisify(execFile);
const options = { timeout: 6500, maxBuffer: 1024 * 1024, windowsHide: true };
const names = [
  'network.check',
  'data.compute',
  'device.health',
  'git.inspect',
  'artifact.inspect',
  'inbox.accept',
  'inbox.receipt',
];
const known = (s, re) => typeof s === 'string' && re.test(s);
const projectName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
export function offeredCapabilities(config) {
  const projects = Object.keys(config.projects || {}).filter((id) => projectName.test(id));
  const enabled = config.enabledCapabilities;
  const capabilities = names.filter(
    (name) =>
      (!enabled || enabled.includes(name)) &&
      (name !== 'data.compute' || hasCompute()) &&
      (name !== 'git.inspect' || projects.length > 0)
  );
  return { version: '2.1.0', capabilities, projects: capabilities.includes('git.inspect') ? projects : [] };
}

export function cpuCount(
  reported,
  readPresent = () => fs.readFileSync('/sys/devices/system/cpu/present', 'utf8')
) {
  if (Number.isInteger(reported) && reported > 0) return reported;
  // Android may hide /proc/cpuinfo from Termux. The process affinity count
  // can also differ from the number of logical CPUs present on the phone.
  try {
    let previous = -1,
      count = 0;
    for (const group of readPresent().trim().split(',')) {
      if (!/^\d{1,6}(-\d{1,6})?$/.test(group)) return null;
      const [first, last = first] = group.split('-').map(Number);
      if (first <= previous || first > last) return null;
      count += last - first + 1;
      previous = last;
    }
    return count || null;
  } catch {
    return null;
  }
}

async function memoryHeadroom() {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await exec('/usr/bin/memory_pressure', ['-Q'], options);
    const match = stdout.match(/System-wide memory free percentage:\s*(\d{1,3})%/i);
    if (match && Number(match[1]) <= 100) return Number(match[1]);
  } catch {}
  return null;
}

async function battery() {
  try {
    let value;
    if (process.platform === 'win32') {
      const { stdout } = await exec(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-CimInstance Win32_Battery | Select-Object -First 1).EstimatedChargeRemaining',
        ],
        { ...options, timeout: 12000 }
      );
      value = stdout.trim();
    } else if (process.platform === 'darwin') {
      const { stdout } = await exec('/usr/bin/pmset', ['-g', 'batt'], options);
      value = stdout.match(/(\d{1,3})%/)?.[1];
    } else {
      for (const id of ['battery', 'BAT0', 'BAT1']) {
        try {
          value = fs.readFileSync('/sys/class/power_supply/' + id + '/capacity', 'utf8').trim();
          break;
        } catch {}
      }
    }
    if (known(value, /^\d{1,3}$/) && Number(value) <= 100) return Number(value);
  } catch {
    /* No battery or unavailable OS sensor. */
  }
  return null;
}

function only(args, fields) {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some((k) => !fields.includes(k)) ||
    fields.some((k) => !Object.hasOwn(args, k))
  ) {
    throw new Error('Invalid capability parameters');
  }
}

async function inspectGit(config, args) {
  only(args, ['projectId']);
  const { projectId } = args;
  if (!known(projectId, projectName) || !Object.hasOwn(config.projects || {}, projectId)) {
    throw new Error('Project not registered');
  }
  const cwd = config.projects[projectId];
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Invalid project mapping');
  try {
    const { stdout } = await exec(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        'status',
        '--porcelain=v2',
        '--branch',
        '--no-renames',
        '--ignore-submodules=all',
        '--untracked-files=normal',
        '-z',
      ],
      { ...options, cwd }
    );
    const lines = stdout.split('\0').filter(Boolean);
    const oid = lines.find((l) => l.startsWith('# branch.oid '))?.slice(13);
    const branch = lines.find((l) => l.startsWith('# branch.head '))?.slice(14);
    return {
      projectId,
      head: /^[0-9a-f]{40,64}$/.test(oid) ? oid : null,
      branch: branch?.slice(0, 128) || null,
      changes: lines.filter((l) => !l.startsWith('# ')).length,
      sampledAt: new Date().toISOString(),
    };
  } catch {
    throw new Error('Git status unavailable for registered project');
  }
}

function digest(bytes) {
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}
const maxFile = 50 * 1024 * 1024;
function existing(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxFile) throw new Error('Invalid receipt');
    return digest(fs.readFileSync(file));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Cannot verify existing receipt');
  }
}

export async function runCapability(agent, { name, args = {} }) {
  if (!offeredCapabilities(agent.config).capabilities.includes(name))
    throw new Error('Capability unavailable');
  if (name === 'network.check') {
    only(args, ['host']);
    return checkNetwork(args.host);
  }
  if (name === 'data.compute') {
    only(args, args.file ? ['code', 'prior', 'file'] : ['code', 'prior']);
    let text = null;
    if (args.file) {
      const { fileId, sha256, size } = args.file;
      only(args.file, ['fileId', 'sha256', 'size']);
      if (
        !known(fileId, /^[a-f0-9]{16}$/) ||
        !known(sha256, /^[a-f0-9]{64}$/) ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > 98304
      )
        throw Error('Invalid input file');
      const buf = await agent.fetchTaskFileBuffer({ fileId }, { cache: false });
      if (buf.length !== size || digest(buf).sha256 !== sha256) throw Error('Input digest mismatch');
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    }
    return compute(args.code, { prior: args.prior, text });
  }
  if (name === 'device.health') {
    only(args, []);
    const [batteryPercent, systemFreePercent] = await Promise.all([battery(), memoryHeadroom()]);
    return {
      totalBytes: os.totalmem(),
      freeBytes: os.freemem(),
      systemFreePercent,
      logicalCpus: cpuCount(os.cpus().length),
      uptimeSec: Math.round(os.uptime()),
      batteryPercent,
      sampledAt: new Date().toISOString(),
    };
  }
  if (name === 'git.inspect') return inspectGit(agent.config, args);
  const { operationId, sha256, size, fileId } = args;
  const fields = ['fileId', 'size', 'sha256'];
  const accept = name === 'inbox.accept';
  const query = name === 'inbox.receipt';
  only(args, query ? ['operationId'] : accept ? [...fields, 'operationId'] : fields);
  if (
    !query &&
    (!known(fileId, /^[0-9a-f]{16}$/) ||
      !known(sha256, /^[0-9a-f]{64}$/) ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > maxFile)
  )
    throw new Error('Invalid file reference');
  let dest;
  if (query || accept) {
    if (!known(operationId, /^[0-9a-f]{32}$/)) throw new Error('Invalid operation ID');
    const dir = path.join(agent.runtimeDir, 'inbox');
    if (accept) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid inbox');
    dest = path.join(dir, operationId + '.blob');
    const previous = existing(dest);
    if (query) return { operationId, found: !!previous, ...previous };
    if (previous) {
      if (previous.sha256 !== sha256 || previous.size !== size) throw new Error('Receipt conflict');
      return { operationId, created: false, ...previous };
    }
  }
  const bytes = await agent.fetchTaskFileBuffer({ fileId }, { cache: false });
  if (bytes.length !== size || digest(bytes).sha256 !== sha256) throw new Error('Artifact digest mismatch');
  if (!accept) return { fileId, sha256, size };
  // An exclusive hard link publishes the fully written file without replacing a prior receipt.
  const tmp = dest + '.' + randomUUID();
  let created = true;
  fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
  try {
    fs.linkSync(tmp, dest);
  } catch (error) {
    if (error.code !== 'EEXIST') throw new Error('Inbox publication unavailable');
    created = false;
  } finally {
    fs.unlinkSync(tmp);
  }
  if (existing(dest)?.sha256 !== sha256) throw new Error('Receipt conflict');
  return { operationId, created, sha256, size };
}
