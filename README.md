# GLCACS · HFUT Muse 1.1.0

本分支提供 Muse 独立课堂服务部署包。可以在 Muse 内通过 Tailscale 代理访问本人获授权的课程，在无桌面环境下使用合工大官方 CAS 扫码登录。

| 下载 | 适用环境 |
| --- | --- |
| [Linux x64 版，含 Chromium](https://raw.githubusercontent.com/wolf359-ncc-1701/GLCACS/hfut-muse-v1.1.0/hfut-muse/HFUT-Muse-1.1.0-linux-x64.zip) | Linux x64，浏览器下载受限，约 77 MiB |
| [精简版](https://raw.githubusercontent.com/wolf359-ncc-1701/GLCACS/hfut-muse-v1.1.0/hfut-muse/HFUT-Muse-1.1.0.zip) | 已安装浏览器或其他受支持平台，约 75 KiB |

[安装与使用说明](hfut-muse/README.md) · [文件校验值](hfut-muse/SHA256SUMS)

## 让 Muse 安装

将以下内容交给 Muse。请保留原有的数据目录和模型缓存，使用普通用户安装。

> 请在 Muse 上部署本分支的 HFUT Muse 1.1.0。先确认操作系统和架构。Linux x64 选含 Chromium 的 ZIP，其余选择精简版并指定兼容的系统浏览器。下载同目录 SHA256SUMS 并校验所选文件，再解压到新目录。按照包内 README 执行 npm ci --ignore-scripts --include=optional --no-audit --no-fund、npm test 和 npm run models。Linux x64 无可用浏览器时运行 npm run browser，从随包归档安装。把之前实测可用的 Tailscale HTTP 或 SOCKS5 代理设为 HFUT_PROXY，并让 MCP 服务继承该配置。运行 npm run doctor，若仅直播 1935 不通，继续验证回放。运行 npm run login:qr，接入 http://127.0.0.1:4186/mcp，仅向我私密展示官方临时登录二维码，等我扫码。不要索取或转发密码、验证码和浏览器会话。登录后通过 get_status、list_courses、get_replay 和 study_segment 实测一次回放取帧和 12 秒转写，报告结果。

两个包都需要安装 npm 依赖。已有模型会按校验值复用。Linux x64 版随附的浏览器为 [@sparticuz/chromium 158.0.1](https://www.npmjs.com/package/@sparticuz/chromium/v/158.0.1) 原始归档，许可证包含在归档中。
