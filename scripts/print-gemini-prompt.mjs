import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secrets.json'), 'utf8'));
let config = { port: 18787 };
try { config = { ...config, ...JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, '')) }; } catch {}
const ts = spawnSync('tailscale', ['ip', '-4'], { encoding: 'utf8' });
const tailscaleIp = ts.status === 0 ? ts.stdout.trim().split(/\r?\n/)[0] : '100.91.219.17';
const tailnetUrl = `http://${tailscaleIp}:${config.port}`;
const publicFile = path.join(root, 'runtime', 'public-url.txt');
const serveStatus = spawnSync('tailscale', ['serve', 'status'], { encoding: 'utf8' });
const serveMatch = serveStatus.status === 0 ? serveStatus.stdout.match(/https:\/\/[a-z0-9.-]+\.ts\.net/i) : null;
const publicUrl = serveMatch ? serveMatch[0].replace(/\/$/, '') : (fs.existsSync(publicFile) ? fs.readFileSync(publicFile, 'utf8').trim() : '');
const taskPrompt = `请帮我操作 GLCACS 远程控制台完成我的任务。打开页面：{URL}/#key=${secrets.consoleToken}
页面会自动登录。之后按以下步骤执行：
1. 在左侧“目标设备”选择设备：Windows、Mac，或 Android DSH。
2. 需要让终端智能体干活时选择“智能体任务”，选好智能体（Mac 选 Codex，Windows 选 Codex，安卓配对完成后选 DSH Go），在“任务指令”中写入任务要求，点击“运行任务”。
3. 需要直接运行系统命令时选择“终端命令”，在“终端命令”框输入命令后点击“运行任务”。
4. 右侧会自动显示选中的任务；等“任务状态”变为“已完成”（或失败/超时），读取“执行输出”并向我汇总结果。运行期间不要反复点击“运行任务”造成重复执行。`;
const text = `# GLCACS Gemini 使用链接与提示词\n\n手机 Chrome 已连接 Tailscale 时使用：\n\n${tailnetUrl}/#key=${secrets.consoleToken}\n` +
  (publicUrl ? `\n公网 HTTPS 地址（可供云端浏览器使用）：\n\n${publicUrl}/#key=${secrets.consoleToken}\n` : '\n公网 HTTPS 地址尚未配置（启用 Tailscale Serve/Funnel 后可获得固定的公网入口）。\n') +
  `\n## 复制给 Gemini 的提示词（把 {URL} 换成上面选定的地址）\n\n${taskPrompt}\n`;
const outFile = path.join(root, 'runtime', 'gemini-prompt.md');
fs.writeFileSync(outFile, text, 'utf8');
console.log(`SAVED=${outFile}`);
console.log(`TAILNET_URL=${tailnetUrl}/#key=${secrets.consoleToken}`);
if (publicUrl) console.log(`PUBLIC_URL=${publicUrl}/#key=${secrets.consoleToken}`);
