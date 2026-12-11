# Agent Feishu Bridge

一个本地程序同时接收 Codex 和 Qoder 的事件，通过飞书私聊推送结果。引用结果或在对应消息详情里直接回复，指令会进入原会话。两个 Agent 共用飞书收发、OK 表情、图片和按会话控制推送；续办和中止由各自的适配器处理。

## 交给本地 Agent 安装

在要安装的 Mac 或 Windows 上，向已打开的本地 Agent 发送下面这句话：

> 请克隆 `https://github.com/yaqiandaxia/feishu-agent-bridge.git`，按 README 的「本地 Agent 执行步骤」在这台电脑上安装并联调飞书桥接。优先复用这台电脑已登录的 Agent 和已有飞书应用。需要扫码、应用权限或 Hook 信任时，提示我完成对应授权，然后继续安装。

## 本地 Agent 执行步骤

### 1. 检查系统和已有安装

1. 确认当前系统是原生 macOS 或 Windows，并从当前登录用户下执行。把仓库检出到长期保留的目录，后台任务和 Hook 会引用该目录。
2. 检查现有配置、后台任务和数据目录。默认数据目录是 Mac 的 `~/.feishu-agent-bridge` 或 Windows 的 `%LOCALAPPDATA%\FeishuAgentBridge`。已有新版服务时，优先在它引用的检出目录更新代码，并复用已有配置和 SQLite。已有旧版 Mac 服务时按下文迁移。避免同时启动两个飞书接收进程。
3. 运行 `node --version` 和 `lark-cli --version`。Node.js 要求 22.18 或更新版本。启用 Codex 时检查 `codex --version`。Windows 的 Qoder 续办使用已登录的 Qoder 桌面应用，后台任务使用系统的 Windows PowerShell。macOS 使用 Qoder CLI 模式时检查 `qoder --version` 或 `qodercli --version`。[Node.js 下载](https://nodejs.org/en/download) · [Codex 安装](https://github.com/openai/codex#quickstart) · [Qoder Windows 安装](https://docs.qoder.com/qoder/install-windows)

### 2. 配置飞书和桥接

1. 飞书 CLI 缺失时执行 `npx @larksuite/cli@latest install`。已有机器人配置时先用 `lark-cli auth status --json --verify` 核对身份。缺少应用配置时启动 `lark-cli config init`，让用户在浏览器中确认或绑定应用。需要确认本人身份时，用 `lark-cli auth login` 发起授权，再从 `lark-cli auth status --json` 读取 `identities.user.openId`。只用该应用下真实的 `ou_...` 值作为 `owner`，凭证由飞书 CLI 在本机保存。[飞书 CLI 安装与认证](https://github.com/larksuite/cli#installation--quick-start)
2. 核对应用已启用机器人、使用长连接订阅 `im.message.receive_v1`，并具备私聊收发权限。需要 OK 表情、图片和飞书详情续办时，同时核对表情、图片上传和消息详情读取权限。[飞书消息接口及权限](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1)
3. 首次独立安装时，在仓库根目录执行 `node src/cli.mjs init --owner <实际的飞书open_id>`。配置已存在时直接读取已有 `config.json`，保留 `owner`、会话数据库和已有推送设置。Mac 旧版迁移让迁移脚本从旧数据初始化。
4. 将 `config.json` 中的 `agents` 设置为要启用的列表，值为 `codex`、`qoder` 或两者。有独立版配置时先执行 `npm run doctor`；Mac 旧版迁移生成配置后立即执行。如果发现工具位置有误，按「命令路径」修正再继续。

### 3. 自动安装后台任务和 Hook

| 环境 | Agent 执行 |
| --- | --- |
| Mac 首次安装 | 在仓库根目录执行 `node scripts/install-macos.mjs`。使用 Qoder 时加 `--qoder-hooks`。 |
| Mac 旧版迁移 | 确认旧服务没有运行中的飞书续办后，执行 `node scripts/install-macos.mjs --migrate`。默认目标数据目录应未初始化。脚本会带入旧消息映射和推送设置，并保留旧数据。 |
| Windows | 在 PowerShell 中执行 `.\scripts\install-windows.ps1`。每启用一个 Agent 就附上对应的 `-InstallCodexHooks` 或 `-InstallQoderHooks`。脚本会注册当前用户登录时启动的计划任务。 |
| 已安装后升级 | 复用现有检出路径和数据目录。更新源码后，重启已有后台任务，检查新日志。新启用 Agent 时安装其 Hook。 |

Windows 已安装的机器更新源码后，以同一个登录用户执行下面的命令重启后台任务。若安装时自定义了任务名称，使用实际名称。

```powershell
Stop-ScheduledTask -TaskName 'Feishu Agent Bridge'
Start-ScheduledTask -TaskName 'Feishu Agent Bridge'
```

Mac 安装完成后，为启用的 Agent 安装 Hook。Codex 单独执行 `node scripts/install-agent-hooks.mjs codex`；两个 Agent 都启用时也可执行 `node scripts/install-agent-hooks.mjs all`。脚本保留已有 Hook，重复运行会复用相同入口。Codex 需要用户在桌面「设置 → Hooks」或 CLI 的 `/hooks` 中信任新增 Hook。等待用户授权后继续检查；授权前 Codex 可以从会话记录补收结果。Qoder 重新打开会话后，验证新 Hook 已加载。[Codex Hook 信任](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks) · [Qoder Hooks](https://docs.qoder.com/cli/hooks)

### 4. 验收后交付

1. 确认同一飞书应用只有一个接收端，后台任务正在运行，且**本次启动后**的日志出现 `Feishu listener ready`。Mac 查看数据目录中的 `bridge.log` 和 `bridge.err`，Windows 查看 `bridge.log` 和任务计划程序状态。排查时可以在关闭同一后台实例后，用 `npm start` 前台观察。
2. 在已启用的 Agent 中发起只读测试，回读真实飞书结果。启用了两个 Agent 时各跑一个测试；请用户引用其中一条结果发一句测试回复，核对 OK 回应、原会话新增一轮及结果回到同一详情。若只完成了部分验证，分别报告推送、续办和中止的实际状态。
3. 从飞书发 `关闭推送`、`开启推送` 可调整单个会话。验收这项功能时使用测试会话，并核对另一会话仍按原设置推送。
4. Mac 和 Windows 同时在线时，为每台机器分别配置机器人。同一飞书应用的长连接在多个客户端之间分发消息，各电脑的 SQLite 只保存本机映射。[飞书长连接分发规则](https://open.feishu.cn/document/server-side-sdk/golang-sdk-guide/handle-callback)

## 命令路径

桥接识别到飞书 CLI 的标准 npm 启动器且原生二进制可执行时，直接运行其中的二进制，免去常驻的 Node.js 包装进程。找不到可用二进制时会沿用启动器。Windows 若检测到上次更新留下的 `.old` 文件，也会沿用启动器完成恢复。手动配置的命令优先。

需要覆盖默认查找路径时，在**数据目录**的 `config.json` 中设置 `lark.command` 或 `codex.command`。macOS 的 Qoder CLI 模式也可以设置 `qoder.command`。每个命令是数组，首项是可执行文件，后续是固定参数。Windows 的飞书和 Codex 命令使用 `.exe`，或用 `node.exe` 加 CLI 的 JavaScript 入口。自定义会话目录时，通过 `codex.home` 或 `qoder.home` 指向实际数据目录。通过 `FEISHU_BRIDGE_HOME` 或 `--state <目录>` 指定非默认桥接数据目录时，后台任务和 Hook 使用同一个目录。

## 续办与中止的边界

- Codex 通过本机 `codex queue` 投递。以原桌面对话消费队列为准。
- macOS 的 Qoder 桌面续办使用 `qoder.replyMode: "desktop"`。执行 `sh scripts/build-macos-qoder-reply.sh`，将数据目录中的 `Qoder Feishu Send.app` 加入 macOS「隐私与安全性 → 辅助功能」，再将 `qoder.desktopApp` 设为该 App 的绝对路径。桥接通过 macOS 打开已授权的 App。助手按会话 ID 选中已有的 Qoder 会话，核对输入框中的消息及发送状态后按回车。结果由原会话的 Hook 回到飞书。应用需运行，用户应先处理原会话中的草稿。
- Windows 固定使用 Qoder 桌面续办。保持 Qoder 桌面应用打开、当前 Windows 用户已登录且屏幕解锁。同一窗口有多个任务时，桥接按会话 ID 从侧栏切到原任务，等目标会话显示并核对输入框和发送按钮后提交。当 Windows 拒绝自动取得前台焦点时，在 30 秒内点击桌面确认窗口的「在 Qoder 中继续」。取消或超时会结束本次投递。已存在的草稿会保留，原会话 Hook 会将结果回到飞书。可在仓库根目录执行 `.\platform\windows\qoder-reply.ps1 -Action Verify -SessionId <原会话UUID>` 做只读定位检查。
- Windows 桌面助手遵循本机 PowerShell 执行策略。遇到策略拒绝时，按本机或组织认可的脚本信任方式部署，再重试原会话续办。
- macOS 的 Qoder CLI 模式要求本机 CLI 可读取原会话历史且具备模型权限。桌面助手无法投递时，飞书会收到相应原因。
- Mac 的 Codex `停下` 使用本机停止助手。旧版迁移会复制助手；新装时按需运行 `sh scripts/build-macos-stop.sh`，并请用户在系统设置的「辅助功能」中授权。Windows 的 Codex 中止需要配置 `codex.appServerUrl` 指向实际运行原会话的本机 App Server；未配置时在原桌面端结束。Qoder 在 Mac 上可中止桥接启动的续办，Windows 上请在原客户端结束。只有确认目标轮次已中止，才报告成功。

## 新增 Agent

在 `src/hook-inbox.mjs` 注册 Hook 事件转换。公共入口 `node src/hook.mjs <agent> [数据目录]` 从标准输入读取 JSON，将标准化后的事件写入本地队列。适配器加入 `src/adapters/` 并在 `index.mjs` 注册，新会话使用 `agent:<原会话ID>` 命名空间。实现 `onHook(event)` 消费事件、`onReply` 续办，并用稳定的轮次 ID 去重；调用 `publish` 交给公共飞书发送层。运行 `npm test` 验证多 Agent 路由、去重和静默。
