# AgentLoop V2

简体中文 · [English](README.en.md)

在 ChatGPT 或 Claude 里规划任务，把执行交给本机的 Codex 或 Claude Code。你可以从聊天直接打开 Codex 桌面会话，也可以用后台队列和多轮工作流程推进项目，并在本机仪表盘查看进度。

![AgentLoop 仪表盘显示执行与审查流程](docs/dashboard.png)

[查看 V2 发布说明](https://github.com/haoyang-feng/AgentLoop/releases/tag/v2.0.0) · [快速开始](#快速开始) · [看演示](https://youtu.be/4zRdMMzh3C8) · [体验仪表盘回放](https://agentloop-replay.vercel.app)

## V2 更新

- **Codex 桌面前台拉起。** 从聊天发送一次性 Codex 任务时，AgentLoop 默认在指定的 Windows Codex 桌面项目中打开新会话，并返回会话链接。明确指定后台执行、或指定 Claude Code 时，任务进入后台队列。
- **ChatGPT 附件原文件直传。** 在 ChatGPT 上传文件后，AgentLoop 可以把原始字节保存到本机收件箱，再把本地路径交给 Codex。每次传一个文件，上限为 32 MiB。同名文件分别保存在独立目录。
- **HTTP 和安全隧道都支持收件。** AgentLoop 的 HTTP 桥接器和 Secure MCP Tunnel 的 stdio 适配器都公布收件工具。升级后，如果聊天里缺少收件工具，可刷新现有连接的工具清单。

本版通过 88 项自动化测试。实际从 ChatGPT 上传的 Markdown 文件落盘后，也已与原文件逐字节比对。

## 功能总览

| 功能 | 用法 |
| --- | --- |
| Codex 桌面前台派单 | 按保存的项目名、绝对路径或项目 ID 打开新会话，并把任务交给 Codex。 |
| 后台一次性任务 | 把任务交给 Codex CLI 或 Claude Code，查看队列、日志和结果。 |
| 多轮执行与审查 | 按 `PLAN.md` 逐项执行，每轮使用新的执行者和审查者。通过 `STATE.md` 记录进度，通过 `GUIDELINES.md` 约定验收标准。 |
| 重试、阻塞和打磨 | 审查失败时把具体修正意见带入下一轮。耗尽重试次数的项目会标为阻塞。开启打磨模式后，通过审查的项目可以继续改进。 |
| 本地 Git 检查点 | 在完成任务、标记阻塞和最终通过时保存本地提交，便于对比改动和定位进度。 |
| 本机仪表盘 | 启动或取消后台任务，查看排队状态、逐轮结果、日志、问题和完成摘要。 |
| MCP 聊天集成 | 从 ChatGPT 或 Claude 查询状态、派单、启动多轮任务或给仪表盘发送消息。 |
| 文件收发 | 将 ChatGPT 附件保存到本机。通过 HTTP 桥接器还可以为本机发件箱中的成果生成有效期为 15 分钟的下载链接。 |

## 快速开始

需要 Node.js 18 或更新版本、Git，以及至少一个已安装并登录的执行引擎。AgentLoop 可通过 `PATH` 找到 Codex CLI（`codex`）或 Claude Code（`claude`），也支持在 `config.json` 中配置 `enginePaths`。Claude Code 需要 2.1.169 或更新版本，以支持项目使用的 `--safe-mode` 参数。首次使用 Windows 桌面派单，还需要登录 Codex Desktop。

```powershell
git clone https://github.com/haoyang-feng/AgentLoop.git
cd AgentLoop
node src/daemon.js
```

打开 [本机仪表盘](http://127.0.0.1:5757)，选择 **+ New loop**，指定包含 `PLAN.md` 的项目，选择引擎，再点 **Start loop**。可以用仓库里的 [examples/starter](examples/starter) 试跑。AgentLoop 没有需要额外安装的 npm 运行时依赖。

Windows、macOS 和 Linux 可以使用同一条启动命令。Codex 桌面前台派单目前支持 Windows。其他系统可以从仪表盘启动后台任务，或者在聊天里明确要求后台执行。

## 连接 ChatGPT 或 Claude

1. 在仪表盘打开 **Connector**，点击 **Start**。
2. 将监听在本机 `127.0.0.1:5758` 的 HTTP 桥接器通过隧道提供给聊天客户端。例如，已安装 Cloudflare Tunnel 客户端时，可运行 `cloudflared tunnel --url http://127.0.0.1:5758`。
3. 从 **Connector** 面板复制带令牌的连接地址，把本机地址换成隧道域名并保留 `/mcp?key=...`。请保管好完整连接地址，其中包含访问令牌。
4. 在 ChatGPT 或 Claude 添加该地址作为自定义 MCP 连接，然后在聊天里让 AgentLoop 查询状态。

如果已经使用 [OpenAI Secure MCP Tunnel](https://github.com/openai/tunnel-client/blob/v0.0.21/docs/connectors.md)，请让隧道的主通道运行本仓库的 `node tools/status-mcp.cjs`，也可以使用脚本的绝对路径。升级后如需同步工具清单，可在 [ChatGPT 中刷新原连接](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata)，并确认工具列表中有 `receive_attachment`。

部署到独立目录时，可用 `AGENTLOOP_CONFIG_PATH` 指向现有配置文件，并用 `AGENTLOOP_WORKSPACE_PATH` 指向现有工作目录，使隧道适配器继续使用同一份配置与收件箱。

### 打开 Codex 桌面前台会话

在已连接 AgentLoop 的聊天中，给出保存的项目名和要执行的任务。例如「用 AgentLoop 在 Codex 的 Calculator 项目里新开前台会话，检查百分号按钮的行为。」AgentLoop 会在本机打开会话并返回可用链接。

需要后台执行时，可以在同一句里明确说「放到后台队列」，或在调用 `dispatch_task` 时传入 `mode: "background"`。要执行多轮任务，使用 `start_loop`，也可以从本机仪表盘启动。

### 把 ChatGPT 附件传给 Codex

1. 在已连接 AgentLoop 的 ChatGPT 网页聊天里上传文件。
2. 发送请求，例如「用 AgentLoop 把这份原文件传到本机，在 Calculator 项目里开一个 Codex 桌面会话，让它读取文件并列出修改计划。」
3. ChatGPT 先调用 `receive_attachment`。文件会保存到 `workspace/inbox`，工具会返回本地绝对路径和文件大小。随后派单时，ChatGPT 把这个路径放进交给 Codex 的任务里。

如果只需要收件，描述要传的文件即可。要把结果发回聊天，可以通过 HTTP 桥接器调用 `share_output_file`，为直接放在 `workspace/outbox` 中的文件生成 15 分钟下载链接。单个文件上限为 32 MiB。

## 多轮任务如何运行

AgentLoop 每轮启动一个新的执行会话，再启动一个新的审查会话。执行者按 `PLAN.md` 处理一个任务，更新 `STATE.md`。审查者依据项目文件和 `GUIDELINES.md` 检查实际结果。项目文件承接上下文，下一轮可以直接从当前状态继续。缺少 `STATE.md` 或 `GUIDELINES.md` 时，AgentLoop 会创建初始文件。

- `PLAN.md` 顶层的编号或项目符号会成为任务，缩进内容视为上一级任务的说明。最多识别 100 项。
- 审查通过可结束流程，或按审查结果完成一项后继续下一项。失败会将具体修正意见交给下一轮。单项耗尽重试次数会被标记为阻塞，后续轮次继续处理其他任务。
- `maxCycles` 默认 3，范围 1 至 50。`taskRetries` 默认 3，范围 1 至 10。开启打磨模式后，首次通过后可以继续验证和改进，直到审查确认交付或用完轮次。
- Git 项目的自动检查点默认开启，并要求启动时工作区干净。检查点提交保存在本机。
- 仪表盘区分全部通过、部分通过、轮次用完时仍有计划项，以及轮次用完且未获通过等结果。队列允许独立任务并发，同一个多轮任务按轮次顺序执行。

[试跑示例项目](examples/starter) · [查看可复现的查询解析器评估（英文）](docs/evaluation.md)

## 配置

本机运行参数保存在 `config.json`，常用项如下。

| 参数 | 默认值 | 用途 |
| --- | --- | --- |
| `dashboardPort` | `5757` | 本机仪表盘端口 |
| `mcpBridge.port` | `5758` | 本机 MCP 桥接端口 |
| `maxConcurrent` | `2` | 后台并发任务或循环数量 |
| `taskTimeoutMin` | `45` | 单次执行或审查会话的超时时间（分钟） |
| `defaultEngine` | `codex` | 未明确指定时使用的执行引擎 |
| `models` | 见 `config.json` | 每个引擎的默认模型，可被任务参数覆盖 |
| `enginePaths` | 由系统查找 | 可选的引擎可执行文件绝对路径 |

## 项目来源与许可

AgentLoop V2 基于 [Edward Yi 的 AgentLoop](https://github.com/aiedwardyi/AgentLoop)，沿用 [MIT 许可证](LICENSE)。本仓库发布的 V2 增加了 Windows Codex 桌面派单和 ChatGPT 附件直传。
