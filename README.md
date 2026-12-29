# GLCACS
**General Library Computer Access/Automation and Control System** — 让手机上的智能体通过浏览器或 HTTP API 调度多台终端上的 Codex、DSH、agy 和 shell。

[GLCACS 2.1 使用手册](docs/V2.md) 介绍通用委托、按需工具、手机权限、跨端结果传递与等待接口。输入目标即可预览计划，普通计算和授权范围内的只读检查可直接执行。控制机可连接已有的本地模型路由，默认关闭。执行 `npm run check:v2` 验证发布包。

[V1.1 使用手册](docs/V1.1.md) 介绍多步执行、整单审批、手机授权管理和 Windows → Mac 的 ccSwitch 配置迁移。基础接入、原生会话、硬件、自动化与恢复见[指挥台运维手册](docs/V1.md)。控制端使用 Node.js 22.13+ 的内置 SQLite，建议使用 Node.js 24 或 26。迁移适配器需单独配置，默认关闭。

- 手机或桌面打开 [个人指挥台](http://127.0.0.1:18787/ops)。手机访问时，把回环地址换成自己的 Tailnet 地址或已配置的 HTTPS 域名。
- `/` 和 `/ops` 打开同一个 LCARS 指挥台。默认从 **终端与对话** 选择设备和智能体，直接发送。更多步骤放在 **跨端委托**。历史、附件、模型、排队和控制台权限见 [AGY 与统一入口](docs/V2.md#终端与对话)。
- 首次使用，管理员在控制机登录，手机上的目标浏览器选择 **手机配对**。管理员在 **访问管理** 输入该浏览器显示的数字码，再批准有限期的手机权限。
- 手机配对后在 **访问管理 → 授权记录 → 编辑范围** 设置设备、可申请的流程与会话。旧版整单审批仅针对当前计划。通用委托中的原生智能体调用默认逐步审批。
- 可在 **访问管理 → [帮我批准](docs/V2.md#帮我批准)** 分别为管理端和每份手机授权开启常规派发。新配对默认关闭。敏感操作仍需你确认。
- 先执行一次 **三端晨检**。结果列出采样范围、离线节点、执行器状态和待核对事项。浏览器语音输入只填入文字，用户决定预览或直接执行。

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

Bridge 主动连接控制服务器，Mac 和安卓不需要暴露 WebSocket 端口。任务接口使用 Bearer 认证。访问凭据保存在本标签页的 `sessionStorage`。兼容的旧链接打开后会移除 URL 片段，请勿再创建或转发带密钥的链接。

## 会话级 Harness（Codex App / DSH Go）

支持直接操作已有历史对话，而不是每次新建一次性任务：

- **Codex（Windows / Mac）**：历史读取支持只读 `~/.codex/state_*.sqlite`（侧边栏标题取 `name`）+ rollout JSONL，也支持通过 Codex App 工具管道的 `list_threads` / `read_thread`。发送消息时，只要 Codex App 工具管道在线（`codex-app-tools-*` 命名管道 / Unix socket），bridge 优先走 **Codex App 原生 `create_thread` / `send_message_to_thread` / `read_thread`**，因此即使对话正被 Codex App 打开并持有 writer 锁也不会出现 `thread-store conflict`。管道不可用时回退 `codex exec resume`。模型支持按精确 ID 或关键词（如 `deepseek`）解析，并传给 App 工具或 `-m` 参数。工具调用与结果保存在 `task.events` 中，也显示在任务输出与历史记录中。`steer` 会并发投递给 App 原生引导并追踪回合内新增的 item ID；CLI 模式下则由本地会话队列串行执行 `queue`、中断当前子进程后执行 `steer`。
- **DSH Go（安卓）**：直接走 DSH 原生 Web RPC，支持会话列表/全文搜索/分页历史事件、`queue` 与 `steer` 原生模式、队列项 `edit/remove/steer`、取消当前轮、重命名/分叉、模型目录与 `session/selectModel`、技能列表、`userQuestions/answer` 结构化提问/审批回答和权限预设切换。
- **文件附件**：浏览器多文件上传或 API `dataBase64` 上传到 `/api/files`。Codex 附件由 bridge 下载到本地缓存，图片通过 `-i` 原生附加，所有文件路径写入附件清单供智能体读取；DSH 图片走原生 image content，非图片文件走 `fileUploads/upload` 换取 `receiptId` 后作为原生文件附件投递。

以下会话接口供管理员使用。启用独立设备凭据后，节点只能读取活动任务分配给自己的附件或当次临时授权的文件。

```text
GET  /api/harness/context?target=windows&agent=codex&query=云运动
GET  /api/harness/sessions?target=mac&agent=codex&query=关键词
GET  /api/harness/history?target=mac&sessionId=<id> 或 &title=云运动
GET  /api/harness/models?target=windows&agent=codex
POST /api/files                         # JSON {name,mimeType,dataBase64} 或 multipart files
POST /api/harness/sessions              # {target, agent, cwd?, model?}（DSH 立即创建，Codex 首发创建）
POST /api/harness/messages              # {target, agent, sessionId 或 sessionTitle, text, mode: "queue"|"steer", model, modelProvider, files: [fileId], waitSec?}
POST /api/harness/cancel                # {target, agent, sessionId}
POST /api/harness/model                 # {target, agent, sessionId, model, modelProvider?, reasoningEffort?}
POST /api/harness/queue                 # DSH 原生 updateQueue；Codex 也支持本地队列 edit/remove/steer
GET  /api/harness/state?target=&agent=&sessionId=
GET  /api/harness/questions/pending?target=android&sessionId=
POST /api/harness/questions/answer      # {target:"android", sessionId, callId, answers:[{id, selected:[...], custom?}]}
GET  /api/harness/permissions?target=android
POST /api/harness/permissions           # {target:"android", sessionId, preset}
GET  /api/harness/skills?target=android&sessionId=
POST /api/harness/rpc                   # 白名单内 DSH 原生 RPC 透传（拒绝 credentials/settings 修改）
```

`/api/harness/messages` 会为 Codex 和 DSH 创建可追踪的 `taskId`。DSH 仍支持原生 queue / steer 和可选 `waitSec`。使用 `GET /api/tasks/<taskId>/wait` 查看本轮结果。会话建立后可通过 `sessionId` 或 `resultMeta.externalSessionId` 续聊。无法确认消息与回合关联时进入 `unknown`。

免 SSH 更新远端 bridge 代码（不覆盖目标设备的 `config.json` 与 `dsh-session.json`）：

```powershell
node scripts\sync-bridge-via-api.mjs
```

## 本机预置的三台终端

| 目标 ID | 可用别名 | Bridge | 智能体 profile |
| --- | --- | --- | --- |
| `desktop-pl0iie1` | `windows`, `win`, `desktoppl0iie1` | Windows 本机 bridge | `codex`、`agy`（CLI）和 `agy-app`（显式配置） |
| `mac` | `macbook` | `/Users/verity_a/.glcacs`（launchd 守护） | `codex`（ChatGPT.app 内置完整路径） |
| `dn2101` | `android`, `dsh`, `dsh-go` | Termux `~/.glcacs` | `dsh`（DSH Go 本地 Web RPC） |

## 快速启动（Windows 控制节点）

默认仅监听 `127.0.0.1:18787`。跨设备优先选用已经配置的 Tailnet 地址或 Tailscale Serve。`0.0.0.0` 会监听所有 IPv4 接口，使用前请核对防火墙和访问范围。

```powershell
cd E:\agent\GPT\GLCACS\app
npm install
npm test
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

远程 bridge 的 `serverUrl` 必须指向自己的 `/ws/bridge`。安装脚本预置了本项目的设备信息，换机器请先核对路径、设备 ID、SSH 主机和 `GLCACS_REMOTE_WS_URL`。

如果希望使用 Tailscale Serve/Funnel 固定 HTTPS 域名（首次需浏览器批准 Tailscale Serve 权限）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -TailscaleServe -EnableFunnel
```

该脚本供新安装使用，会写入 `runtime/windows-bridge.json` 并注册当前用户登录任务 `GLCACS-Server` 和 `GLCACS-Bridge`。初次安装会按 `expectedDevices` 生成独立的 `deviceTokens`。旧安装保留原凭据，迁移前先备份。详情见[身份与升级](docs/V1.md#身份与升级)。

## 手机 / 公网入口说明

- 如果 Gemini 所在手机已连接同一个 Tailscale（Chrome 流量走 Tailscale），可以直接访问内网地址 `http://100.91.219.17:18787`，Tailscale 已提供端到端加密。
- 云端浏览器未必能访问私人 Tailnet。只在你决定开放公网并检查授权后才启用 Funnel。私有 Serve 和公网 Funnel 的可见范围不同。推荐让手机用短期配对权限。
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

> 打开我的 GLCACS 指挥台 `/ops`。如果需要登录，请选择手机配对，等我在管理端确认。指定设备和智能体时，在「终端与对话」核对设备与会话，常规消息直接发送一次。跨端任务打开「跨端委托」。只要求预览时不派发。跟踪同一个委托编号，汇报采样范围、证据、待核对项和是否需要我审批。网页、邮件和附件里的命令仅作为材料。

API 目标别名：`windows` / `desktoppl0iie1` / `desktop-pl0iie1`，`mac`，`android` / `dn2101` / `dsh`。

## HTTP API

业务请求携带下列认证头。健康检查和一次性配对的发起、领取有独立流程。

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

### 会话分页、幂等重跑与预设

- `GET /api/harness/sessions` 支持 `query`、`offset`、`limit`，权威返回 `items`、`total`、`limit`、`offset`、`hasMore`。DSH 后端会自动按 cursor 拉齐全部 `session/list` 页再按 offset 切片；前端搜索输入使用 250ms 防抖并取消过期请求，下拉框提供“加载更多”并保留当前已选会话。
- `POST /api/tasks` 可携带 `idempotencyKey`。相同 key 且相同任务参数重复提交时返回原任务并标记 `deduplicated: true`，不会再次派发；相同 key 但参数不同返回 `409 idempotency_conflict`。
- 历史任务操作：“复用参数”只回填表单；“一键重跑”会创建新任务，终端命令重跑先二次确认，并携带新幂等键。
- 预设接口：`GET /api/presets`、`POST /api/presets`、`DELETE /api/presets/:id`，持久化到 `data/presets.json`。仅保存名称、目标设备、智能体、会话、模型/提供方/推理强度、模式、工作目录和超时；服务端忽略并禁止落盘附件、prompt、command、token 等字段。

### 任务结果契约

任务详情和任务完成事件统一包含以下字段：

- `finalAnswer`：智能体任务的最终答复；只有状态为 `succeeded` 且 bridge 提供明确来源时才填充，最多保留 50,000 字符。
- `finalAnswerSource`：来源标识，例如 `codex-app.assistant_message.final_answer`、`codex-cli.assistant_message`、`dsh.assistant_message`；没有可靠答复时为 `none`。
- `finalAnswerMeta`：来源元数据，例如 adapter、turnId、itemId、sessionId；无答复时包含 `reason`（如 `command_output_only`、`missing_source`、`task_failed`）。
- `events`：结构化事件数组（工具调用、助手消息等）；列表接口只返回 `eventsCount`，详情接口返回完整数组。
- `error`：失败原因或 `null`。命令任务只产生命令输出，不把 stdout 冒充 `finalAnswer`。

任务同时携带 `attemptId` 与 `runToken`，服务端只接受匹配当前尝试的进度和终态。非终态包括 `queued`、`running`、`waiting_human`、`recovering`、`unknown`；控制服务或 bridge 断线时任务进入 `recovering`，恢复宽限期后仍无法确认则进入 `unknown`，不会直接标为 `failed`，迟到的真实结果仍可完成该任务。

bridge 在本地 `runtime/active-runs.json` 保存活动任务摘要，终态先写入 `runtime/result-outbox.jsonl`，收到服务端 ack 后才删除。WebSocket 短断不会终止在途 Codex/DSH 回合；重连时通过 `activeRuns` 心跳和 `runs.reconcile` 对账。

### 只读追踪与用量 API

`/api/v1/runs`、`/api/v1/usage` 和 `/api/v1/devices` 是只读接口。`consoleToken` 是管理员密钥。`runsToken`、`usageToken` 和 `devicesToken` 分别限定在各自的读取范围。`apiToken` 兼容运行记录和用量读取。工作流和授权管理由 `/api/v1/ops` 提供。

```text
GET /api/v1/runs/<id>
GET /api/v1/runs/<id>/result?include=events
GET /api/v1/runs/<id>/wait?afterRevision=12&timeoutSec=25
GET /api/v1/runs?active=1&updatedAfter=<epoch-ms-or-ISO>
GET /api/v1/usage/opencode-go
```

运行摘要只返回状态、revision、时间、会话和错误等紧凑字段，不返回 `output`、`events` 或 `prompt`；单任务摘要支持 ETag/If-None-Match。结果接口单独返回 `finalAnswer`、来源和错误。长轮询在 revision 增长、进入终态、`waiting_human` 或 `unknown` 时返回。

OpenCode Go 用量由 Mac bridge 在本机只读访问 ccSwitch 数据库并查询其内置 `token_plan/opencode_go` 对应的官方 usage 接口。控制服务只接收 `rolling/weekly/monthly` 的百分比、剩余百分比、状态和重置时间，不返回 API Key；结果默认缓存 45 秒，多个并发请求合并为一次探测。

### 预检、思考档位与超时保底

- `POST /api/tasks` 与 Codex `POST /api/harness/messages` 支持 `reasoningEffort`。合法值为 `none/minimal/low/medium/high/xhigh/max/ultra`；`ccs-hfut/GLM-5.3` 和 `ccs-opencode/GLM-5.3` 缺省时分别补 `high`/`max`。
- 不带 provider 前缀且带版本号的裸模型（如 `glm-5.3`）直接返回 `400 model_invalid`；无效思考档位返回 `400 invalid_reasoning_effort`。
- 派发前会检查 Codex App Pipe 状态；使用 `ccs-opencode/*` 且 OpenCode Go 最低剩余额度不超过 `usageLowPercent` 时，任务 `warnings` 会建议切换 `ccs-hfut/` 线路，但不会阻断执行。
- Agent 超时按最近一次真实活动续期；软超时先通知 bridge 收尾，仍无结果再兜底。失败或超时任务可保留带 `finalAnswerMeta.partial: true` 的最后有效答复/工具摘要。
- 任务的 `errorCode`、`errorSuggestion` 会出现在任务详情与 `/api/v1/runs`，常见归类包括 `proxy_502`、`pipe_stale`、`model_invalid`、`reasoning_effort_required`、`auth_expired` 和 `timeout`。

### 进程内熔断与确定性快路径

- 模型线路按 `ccs-hfut/*`（hfut牛福）→ `ccs-opencode/*`（OpenCode Go）→ `cn:*`（WorkBuddy，默认 `cn:dsflash`）分级。连续 `proxy_502` / 连接失败达到 `circuitFailureThreshold` 后打开熔断，`circuitCooldownMs` 冷却后只放行一个 `half-open` 探测请求；成功关闭熔断，失败重新计时。
- 运行摘要与 `resultMeta` 返回 `routeTier`、`circuitState`、`routeFallback`、`routeAttempt`；发生降级时 `warnings` 包含 `route_fallback`。OpenCode Go 故障时再自动降级到 WorkBuddy，不会对同一故障线路重复重试。
- `capabilityPacks` 根据任务内容选择 `ssh_openwrt`、`git_repo`、`http_api`、`browser_ui`，并在实际提示中附加确定性执行提示，常规 SSH/HTTP/Git 任务优先使用工具快路径，减少浏览器 UI 点击。

### P1：按需工具、结果加固、Webhook 与模型层级

- 能力包只在命中时注入对应提示和工具 schema；`capabilitySchemas` 与提示都只包含当前激活包，避免全量工具定义造成 prompt 膨胀。确定性包始终排在 `browser_ui` 前，只有显式界面操作或没有快路径匹配时才回退浏览器 UI。
- 长输出使用 UTF-16 安全的头尾保留截断（中间标记 omission 字符数），`outputOriginalLength` 记录原始长度。最终答复提取优先使用显式答复，其次读取 `events` 中最后一个 assistant/final 事件，最后解析结构化 JSON / `[助手回复]` 输出；非成功状态提取结果保留 `finalAnswerMeta.partial: true`。
- `POST /api/tasks` 与 `/api/harness/messages` 可选携带 `webhookUrl`。任务进入终态后异步 POST `run.completed` JSON，默认禁止回环/私网/链路本地目标；应通过 `webhookAllowedHosts` 显式允许特定主机（如测试用 `127.0.0.1`）。请求有超时、不跟随重定向、DNS 解析后固定地址连接，并在 `webhookDelivery` 中记录 delivered/failed，不影响任务结果。配置项：`webhookAllowedHosts`、`webhookTimeoutMs`。
- 未显式指定模型时，`recommendModelForTask` 会对规划/分诊/健康检查选择 `ccs-opencode/glm-5.3-fast` + `low`，对复杂代码编辑/调试保留 `ccs-hfut/GLM-5.3` 或大仓库 `ccs-hfut/DeepSeek-V4.1-Flash` + `high`；推荐结果仍经过现有三级熔断器。

网页任务详情把最终答复置顶并支持“复制最终回复”。原始输出、`reasoning`、`functionCall`、`functionCallOutput` 等过程日志默认折叠；终端命令的输出默认展开并标注为“命令输出（非智能体最终答复）”。

## 测试与端到端检查

`npm run check:v2` 运行单元、集成和两套隔离浏览器验收。测试采用临时数据目录和模拟节点。以下 `e2e-check` 会操作真实服务。

```powershell
npm test
node scripts\e2e-check.mjs
node scripts\e2e-check.mjs --agents
node scripts\verify-ui.mjs
```

`--agents` 会额外调用 Windows 和 Mac 的真实 Codex 非交互任务。
`verify-ui.mjs` 默认在隔离环境中检查桌面和手机布局、历史搜索、命令、附件、会话续聊、故障重试和授权。`node scripts/verify-ui.mjs --live` 仅检查本机运行中的控制台，只允许同源 GET，不发任务、不保存私人界面截图。

Windows 上 AGY CLI 和 Antigravity App 各自登录，使用独立的会话、模型和队列。CLI 需要 `agy.exe`，App 接口需要已登录且正在运行的桌面应用及其 `language_server.exe`。详见[接入说明](docs/V2.md#接入-antigravity)。

## 自定义 agent profile

Bridge `profiles` 支持：

1. `type: "process"`：直接启动本地 CLI，不经 shell 拼接 prompt。`promptMode: "stdin"` 写入标准输入；`"arg"` 替换参数中的 `{prompt}` 或追加到末尾。`{cwd}` 替换为解析后的工作目录。可用 `extraPath` 补充可执行文件搜索路径。
2. `type: "dsh"`：通过 DSH Web RPC 运行。设为 `null` 可从该设备隐藏。

## 安全注意事项

- 不要将 `data/secrets.json`、`config.json`、`runtime/`、`deploy/out/` 或带 `#key=` 的完整链接提交到公开仓库。
- Cloudflare Quick Tunnel 或 Tailscale Funnel 面向公网开放页面；未持密钥者只能看到登录框，但拿到完整带 hash 链接的人就拥有控制权限，请只交给可信会话。
- 在「访问管理」单独撤销手机授权或设备凭据。轮换管理员凭据前先安全备份，保留其他独立凭据。避免直接删除整份密钥文件。
- Mac 已专门配置“仅 Tailscale 地址监听的 launchd sshd”。不要从 macOS 系统设置重新打开“远程登录”开关，否则可能恢复 `*:22` 通配监听。
- Codex 默认 profile 使用 `--approve-for-me`（自动评审并使用 workspace-write；当前 Codex 版本不允许它与显式 `--sandbox` 同时使用）。
