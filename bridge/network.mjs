import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { BlockList, isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import path from 'node:path';

const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
])
  blocked.addSubnet(ip, bits);
export const publicName = (host) =>
  typeof host === 'string' &&
  host.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host) &&
  !/\.(local|lan|home|internal|localhost|invalid|test|arpa|onion)$/i.test(host);
const resolveOne = async (host) => (await lookup(host + '.', { family: 4 })).address;
let nextAt = 0;
async function echo(address) {
  const win = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const cmd = win
    ? path.join(process.env.SystemRoot, 'System32', 'PING.EXE')
    : mac
      ? '/sbin/ping'
      : process.platform === 'android'
        ? '/system/bin/ping'
        : '/usr/bin/ping';
  const args = win
    ? ['-n', '3', '-w', '1500', address]
    : ['-n', '-c', '3', '-W', mac ? '1500' : '2', address];
  try {
    return (
      await promisify(execFile)(cmd, args, {
        windowsHide: true,
        timeout: 9500,
        maxBuffer: 16384,
        env: { ...process.env, LC_ALL: 'C' },
      })
    ).stdout;
  } catch (e) {
    if ((e.code === 1 || e.code === 2) && e.stdout && !e.killed) return e.stdout;
    throw Error('Network check unavailable');
  }
}
export async function checkNetwork(host, resolve = resolveOne, ping = echo) {
  if (!publicName(host)) throw Error('A public service name is required');
  if (ping === echo) {
    if (Date.now() < nextAt) throw Error('Network check rate limited');
    nextAt = Date.now() + 4000;
  }
  let timer;
  try {
    const address = await Promise.race([
      resolve(host),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Name lookup timeout')), 5000);
      }),
    ]);
    if (!isIPv4(address) || blocked.check(address)) throw Error('Address not eligible');
    // Only the validated numeric address enters the fixed argument vector.
    const output = await ping(address);
    const times = [];
    for (const line of output.split(/\r?\n/)) {
      const duration = line.match(/[=<]\s*(\d+(?:[.,]\d+)?)\s*ms\b/i);
      if (/\bttl=\d+/i.test(line) && duration) times.push(Number(duration[1].replace(',', '.')));
    }
    const received = times.length;
    if (received > 3 || (!received && !/\b100(?:\.0+)?%\s*/.test(output)))
      throw Error('Cannot interpret network check');
    return {
      host,
      method: 'icmp4',
      sent: 3,
      received,
      reachable: received > 0,
      lossPercent: Math.round(((3 - received) * 1000) / 3) / 10,
      averageMs: received ? Math.round((times.reduce((a, b) => a + b, 0) * 100) / received) / 100 : null,
    };
  } finally {
    clearTimeout(timer);
  }
}
