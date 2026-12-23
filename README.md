# GLCACS
**General Library Computer Access/Automation and Control System** — 让手机上的智能体通过浏览器或 HTTP API 调度多台终端上的 Codex、DSH、agy 和 shell。

当前 `agent` 分支提供可直接运行的 Node.js 实现（Node >= 22），包含中心控制服务、网页控制台、反向 WebSocket bridge，以及 DSH Web RPC 适配器。

## 架构

```text
Gemini App（Chrome 网页） / HTTP Agent
                |
       HTTPS 网页控制台 + REST API
       （Tailscale 内网直连，或 Tailscale Serve/Funnel 公网入口）
                |
     GLCACS Control Server (端口 18787)
                |
        WebSocket /ws/bridge（反向连接）
       +--------+----------------+
       |        |                |
    Windows    Mac            Android
  Codex / agy  Codex       DSH Go / Termux
```

Bridge 主动向控制服务器发起连接，Mac 和安卓不需要暴露 WebSocket 端口。所有任务接口都要求 Bearer Token；控制台密钥通过 URL hash `#key=...` 交给页面并写入 `sessionStorage`，不会进入 HTTP 请求或代理日志。

## 本机预置的三台终端

| 目标 ID | 可用别名 | Bridge | 智能体 profile |
| --- | --- | --- | --- |
| `desktop-pl0iie1` | `windows`, `win`, `desktoppl0iie1` | Windows 本机 bridge | `codex`（`agy` 按可执行文件自动探测） |
| `mac` | `macbook` | `/Users/verity_a/.glcacs`（launchd 守护） | `codex`（ChatGPT.app 内置完整路径） |
| `dn2101` | `android`, `dsh`, `dsh-go` | Termux `~/.glcacs` | `dsh`（DSH Go 本地 Web RPC） |

## 快速启动（Windows 控制节点）

默认端口为 `18787`（避开本机已被其他服务占用的 8787）。将 `config.json` 的 `host` 设为 `0.0.0.0` 即可同时支持本机回环与 Tailscale 内网直连（API 仍有密钥保护）。

```powershell
cd E:\agent\GPT\GLCACS\app
npm install
npm test
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

Tailnet 内网直连地址示例：`http://100.91.219.17:18787`。远程 bridge 默认通过 `ws://100.91.219.17:18787/ws/bridge` 连接。

如果希望使用 Tailscale Serve/Funnel 固定 HTTPS 域名（首次需浏览器批准 Tailscale Serve 权限）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -TailscaleServe -EnableFunnel
```

脚本会注册当前用户登录时自启动的计划任务 `GLCACS-Server` 和 `GLCACS-Bridge`。运行时配置位于 `runtime/`，密钥首次启动时生成到 `data/secrets.json`（`bridgeToken` 给 bridge，`consoleToken` 给网页/API）。

带密钥的控制台链接格式：`<服务地址>/#key=<consoleToken>`。

## 手机 / 公网入口说明

- 如果 Gemini 所在手机已连接同一个 Tailscale（Chrome 流量走 Tailscale），可以直接访问内网地址 `http://100.91.219.17:18787`，Tailscale 已提供端到端加密。
- 如果 Gemini App 的智能体使用**云端浏览器**，必须给它一个公网 HTTPS 地址。首选方式是在浏览器打开 `tailscale serve` 输出的官方 `https://login.tailscale.com/f/serve?...` 链接启用 Serve，然后执行带 `-TailscaleServe -EnableFunnel` 的安装脚本。
- 也可以尝试 `node scripts\start-quick-tunnel.mjs` 启动 Cloudflare Quick Tunnel；匿名快速隧道若遇到出口 IP 限流会返回 `429`，这时请改用 Tailscale Serve/Funnel。

运行 `node scripts\print-gemini-prompt.mjs` 会在 `runtime/gemini-prompt.md` 生成当前控制台链接和可直接复制给 Gemini 的中文提示词。

## 部署 Mac 与安卓 Bridge

在 Windows 项目目录执行：

```powershell
node scripts\deploy-remote.mjs
```

默认私钥为 `~/.ssh/glcacs_ed25519`（可用 `GLCACS_SSH_KEY` 覆盖），通过 `scp` 上传 bridge 到 Mac 和安卓：

- Mac：安装到 `/Users/verity_a/.glcacs`，加载 `~/Library/LaunchAgents/com.glcacs.bridge.plist`。
- 安卓 Termux：安装到 `/data/data/com.termux/files/home/.glcacs`，写入 `~/.termux/boot/start-glcacs-bridge.sh` 并立即启动。

远程 bridge 默认连接已验证可用的公网 Funnel WebSocket `wss://desktop-pl0iie1.tail59f5f7.ts.net/ws/bridge`（对校园网里不稳定的 Tailscale DERP 中继不敏感），可用环境变量 `GLCACS_REMOTE_WS_URL` 覆盖为内网直连或其他地址。

如果校园网锐捷设备出现 TLS/DERP 拦截导致手机 Tailscale 掉线（`tailscale status` 看到 DERP 证书为 `ruijie.com.cn` 自签名），开启 Tailscale Funnel 后让手机 bridge 走上述 `wss://` 公网地址即可，不再需要手机 Tailscale 保持在线。

## 将安卓 Bridge 接入 DSH Go

DSH Go 的 `dsh` 跑在 App 自己的 Ubuntu proot 里，Termux 不能直接调用 proot 内的 `/usr/local/bin/dsh`；但 DSH Go 在安卓回环地址 `127.0.0.1:3080` 提供 DSH Web RPC。GLCACS 使用 DSH 官方设备配对取得独立会话 Cookie，再调用 `session/create`、`session/prompt`、`session/wait`、`session/cancel`。

部署脚本已把 `dsh-pair.mjs` 上传到安卓 `~/.glcacs`。在 Windows 上发起配对：

```powershell
$key = "$env:USERPROFILE\.ssh\glcacs_ed25519"
ssh -i $key -p 8022 u0_a476@100.116.187.91 'cd ~/.glcacs && node dsh-pair.mjs --config config.json'
```

命令输出 8 位配对码（`XXXX XXXX`）。在手机上打开 **DSH Go → 设置 → 远程连接（Settings → Remote connection）**，核对并批准。Cookie 保存到 `~/.glcacs/dsh-session.json`（权限 600），bridge 自动加载，无需重启。

如果 SSH 因手机 Tailscale 掉线或 Termux sshd 未运行而超时，只要手机 bridge 在线，就不必用 SSH：直接在 GLCACS 控制台选择 `Android DSH` → `终端命令`，执行同样的 `cd ~/.glcacs && node dsh-pair.mjs --config config.json`，配对码会直接出现在右侧“执行输出”里。通过 HTTP API 下发命令任务也同样可以。

## 给 Gemini App Agent 的指令模板

> 打开这个网页：`https://.../#key=...`。在左侧选择目标设备（Windows、Mac 或 Android DSH），选择“智能体任务”及对应智能体，在“任务指令”中输入任务，点击“运行任务”。在右侧等待状态变为“已完成”，读取“执行输出”。执行系统命令时把执行方式切换为“终端命令”。

API 目标别名：`windows` / `desktoppl0iie1` / `desktop-pl0iie1`，`mac`，`android` / `dn2101` / `dsh`。

## HTTP API

除 `/api/health` 外都要求：

```http
Authorization: Bearer <consoleToken>
Content-Type: application/json
```

创建任务：`POST /api/tasks`

```json
{
  "target": "mac",
  "kind": "agent",
  "agent": "codex",
  "prompt": "检查当前目录的 git 状态并汇总改动",
  "timeoutSec": 900
}
```

执行 shell 命令时设 `kind: "command"` 并提供 `command`。可选字段：

- `cwd`：工作目录；bridge 配置了 `allowedCwdRoots` 时会强制限制目录。
- `queueOffline`：默认 `false`，离线立即返回 `409 target_offline`。
- `sessionId`：DSH 可传上次结果的 `resultMeta.externalSessionId` 继续同一会话。

其他接口：

```text
GET  /api/status
GET  /api/tasks?limit=50&status=running
GET  /api/tasks/<id>
GET  /api/tasks/<id>/wait?timeoutSec=120
POST /api/tasks/<id>/cancel
```

`POST /api/dispatch` 是 `POST /api/tasks` 的别名。审计日志写入 `data/audit.jsonl`。

## 测试与端到端检查

```powershell
npm test
node scripts\e2e-check.mjs
node scripts\e2e-check.mjs --agents
node scripts\verify-ui.mjs
```

`--agents` 会额外调用 Windows 和 Mac 的真实 Codex 非交互任务。
`verify-ui.mjs` 使用本机 Edge/Chrome 驱动网页，验证桌面和手机尺寸布局，并通过表单真实提交一个任务。

Windows 上的 Antigravity 桌面版（`Antigravity.exe`）目前在本机没有暴露 `agy` 非交互 CLI（只找到 `agy-node.cmd` 和桌面 helper），因此 `agy` profile 在自动检测不到 CLI 时显示“未就绪”；如之后安装了对应的 `agy` CLI，把命令路径写进 bridge 配置即可启用。

## 自定义 agent profile

Bridge `profiles` 支持：

1. `type: "process"`：直接启动本地 CLI，不经 shell 拼接 prompt。`promptMode: "stdin"` 写入标准输入；`"arg"` 替换参数中的 `{prompt}` 或追加到末尾。`{cwd}` 替换为解析后的工作目录。可用 `extraPath` 补充可执行文件搜索路径。
2. `type: "dsh"`：通过 DSH Web RPC 运行。设为 `null` 可从该设备隐藏。

## 安全注意事项

- 不要将 `data/secrets.json`、`config.json`、`runtime/`、`deploy/out/` 或带 `#key=` 的完整链接提交到公开仓库。
- Cloudflare Quick Tunnel 或 Tailscale Funnel 面向公网开放页面；未持密钥者只能看到登录框，但拿到完整带 hash 链接的人就拥有控制权限，请只交给可信会话。
- 撤销密钥：停止服务后删除 `data/secrets.json` 并重启服务，再重新部署 bridge 配置。
- Mac 已专门配置“仅 Tailscale 地址监听的 launchd sshd”。不要从 macOS 系统设置重新打开“远程登录”开关，否则可能恢复 `*:22` 通配监听。
- Codex 默认 profile 使用 `--approve-for-me`（自动评审并使用 workspace-write；当前 Codex 版本不允许它与显式 `--sandbox` 同时使用）。
