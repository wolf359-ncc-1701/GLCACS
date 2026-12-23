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
const taskPrompt = `请帮我通过 GLCACS 控制台操作 Codex App 和 DSH Go 的历史对话。打开页面：{URL}/#key=${secrets.consoleToken}
页面打开后会自动登录。请按以下方式使用：
1. 在左侧选择“目标设备”（Windows、Mac 或 Android DSH）和智能体（Windows/Mac 选 Codex，安卓选 DSH Go）。
2. “历史对话选择器”会自动列出该设备的历史对话，也可在“搜索对话”框输入关键词后点“搜索对话”。例如用户提到“云运动”时，可在搜索框输入“云运动”搜索，再从下拉框选择对应对话，或直接在“或直接输入对话标题”框填写“云运动”。选择对话后右侧会自动显示“对话记录”（含历史消息与工具调用/结果）。
3. 在“模型选择器”下拉框直接选择模型（也可在“自定义模型 ID”框输入精确模型 ID）。Windows Codex 上可选的 DeepSeek 模型示例：ccs-opencode/deepseek-v4.1-flash、ccs-opencode/deepseek-v4.1-flash-fast、ccs-deepseek/deepseek-flash（以“刷新模型”下拉出的候选为准）。安卓 DSH 可选模型以“刷新模型”列表为准。对话正打开在 Codex App 里也可以直接续聊，bridge 会自动走 Codex App 原生通道。
4. “发送方式（排队 / 插队）”可选：排队=等当前轮完成后接着执行；插队=优先引导/打断当前轮并把新指令交给智能体。左侧还有“查看对话历史”“对话状态”“取消当前轮”按钮。
5. 需要给对话发图片、文档或代码文件时，在“发送文件”中多选文件。填写“任务指令 / 会话消息”后点击“发送 / 运行消息”。
6. Codex 消息提交后右侧显示实时输出和工具调用；状态变为“已完成”后界面会自动选中该会话，下一条消息默认继续同一对话。DSH 消息发送后右侧“对话记录”会自动轮询新回复。若出现待回答问题或权限状态，可查看“对话状态”或下方“待回答问题”。`;
const text = `# GLCACS Gemini 使用链接与提示词\n\n手机 Chrome 已连接 Tailscale 时使用：\n\n${tailnetUrl}/#key=${secrets.consoleToken}\n` +
  (publicUrl ? `\n公网 HTTPS 地址（可供云端浏览器使用）：\n\n${publicUrl}/#key=${secrets.consoleToken}\n` : '\n公网 HTTPS 地址尚未配置（启用 Tailscale Serve/Funnel 后可获得固定的公网入口）。\n') +
  `\n## 复制给 Gemini 的提示词（把 {URL} 换成上面选定的地址）\n\n${taskPrompt}\n`;
const outFile = path.join(root, 'runtime', 'gemini-prompt.md');
fs.writeFileSync(outFile, text, 'utf8');
console.log(`SAVED=${outFile}`);
console.log(`TAILNET_URL=${tailnetUrl}/#key=${secrets.consoleToken}`);
if (publicUrl) console.log(`PUBLIC_URL=${publicUrl}/#key=${secrets.consoleToken}`);
