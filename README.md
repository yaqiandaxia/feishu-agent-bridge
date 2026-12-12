# Agent Feishu Bridge

桥接服务将 Codex 和 Qoder 的任务结果发送到飞书私聊。用户可以在飞书回复通知，让原会话继续执行。原会话的结果会回到同一条飞书消息的详情中。

[日常操作](#日常操作) · [安装桥接](#安装桥接) · [续办条件](#续办条件)

## 日常操作

### 从飞书继续原会话

1. 打开你与桥接机器人的飞书私聊。
2. 找到原会话的结果通知。
3. 引用该通知，发送一条文字回复。

你也可以打开这条通知的消息详情，在详情中发送文字回复。桥接服务根据通知定位原会话。

OK 表情表示桥接服务已接收回复。原会话执行后的结果会回到同一条通知的消息详情。

### 关闭和恢复通知订阅

1. 打开目标会话的通知详情，或引用该通知。
2. 单独发送表中的命令。
3. 在同一条通知的消息详情中查看确认。

| 操作 | 飞书命令 |
| --- | --- |
| 关闭当前会话的结果推送 | `关闭推送` |
| 恢复当前会话的结果推送 | `开启推送` |

订阅开关只对当前会话生效。关闭推送期间，原会话仍可执行。恢复后，桥接服务发送新完成的结果。关闭期间的结果不补发。

如果找不到原通知，请在机器人私聊中发送命令和会话标识。用实际会话 ID 替换尖括号中的内容。

| 会话 | 恢复推送示例 |
| --- | --- |
| Codex | `开启推送 <UUID>` 或 `开启推送 codex://threads/<UUID>` |
| Qoder | `开启推送 qoder:<会话ID>` |

关闭推送时，将示例中的 `开启推送` 换成 `关闭推送`。会话 ID 必须能由本机桥接服务识别。

### 中止当前会话的执行

1. 打开目标会话的通知详情，或引用该通知。
2. 单独发送 `停下`。
3. 查看飞书回执，确认当前轮次是否已停止。

`停下` 用于中止当前会话正在执行的一轮。已完成的修改会保留。`停止` 会按普通回复处理。

| 运行方式 | 中止方法 |
| --- | --- |
| macOS Codex 桌面端 | 给 `Codex Feishu Stop.app` 授权后，在飞书发送 `停下`。 |
| Windows Codex 桌面端 | 将 `codex.appServerUrl` 配置为运行原会话的本机 App Server 后，在飞书发送 `停下`。 |
| macOS 或 Windows Qoder 桌面端 | 在原 Qoder 会话中点「停止」。 |
| macOS 或 Windows Qoder CLI 模式 | 对桥接服务启动的续办，在飞书发送 `停下`。 |

如果 Codex 的远程中止条件未满足，请在原 Codex 会话中点「停止」。

在 macOS 上首次配置 Codex 中止时，请执行以下步骤。

1. 在仓库目录运行 `sh scripts/build-macos-stop.sh`。
2. 在数据目录中找到 `Codex Feishu Stop.app`。
3. 在「系统设置 → 隐私与安全性 → 辅助功能」中授权该助手。

### 停止或启动桥接服务

停止桥接服务会暂停这台电脑上的飞书接收、续办和结果推送。配置文件和会话数据库保留在数据目录中。要中止 Agent 正在执行的任务，请参见[中止当前会话的执行](#中止当前会话的执行)。

#### macOS

1. 使用安装桥接服务的用户账号打开终端。
2. 执行以下命令，设置服务名。

```sh
bridge_domain="gui/$(id -u)"
bridge_label="local.feishu-agent-bridge"
```

如果安装时使用了 `--migrate`，将 `bridge_label` 设为 `com.yangqin.codex-feishu-bridge`。

**停止服务**

```sh
launchctl bootout "$bridge_domain/$bridge_label"
```

**启动服务**

```sh
launchctl bootstrap "$bridge_domain" "$HOME/Library/LaunchAgents/${bridge_label}.plist"
```

#### Windows

使用安装桥接服务的用户账号打开 PowerShell。如果安装时指定了计划任务名，请使用实际名称。

**停止服务**

```powershell
Stop-ScheduledTask -TaskName 'Feishu Agent Bridge'
```

**启动服务**

```powershell
Start-ScheduledTask -TaskName 'Feishu Agent Bridge'
```

重启时，先停止服务，再启动服务。启动后，在数据目录的 `bridge.log` 中查找本次启动对应的 `Feishu listener ready`。

如果桥接服务通过 `npm start` 在终端运行，请按 `Ctrl+C` 停止。

## 安装桥接

### 交给本机 Agent 安装

打开 macOS 或 Windows 上的本机 Agent。向 Agent 发送以下安装要求。

> 获取 `https://github.com/yaqiandaxia/feishu-agent-bridge.git` 的本地副本。按本 README 安装并测试桥接服务。优先使用本机已登录的 Agent 和现有飞书应用。如果需要登录、扫码或授权，请提示我完成。

### 检查电脑

1. 确认电脑运行 macOS 或 Windows。
2. 使用将要运行桥接服务的本机用户账号。
3. 将仓库保存在长期可用的目录。
4. 检查是否已有桥接服务和数据目录。
5. 运行 `node --version`。
6. 运行 `lark-cli --version`。

桥接服务要求 Node.js 22.18 或更新版本。后台任务和 Hook 使用仓库目录中的文件。

| 系统 | 默认数据目录 |
| --- | --- |
| macOS | `~/.feishu-agent-bridge` |
| Windows | `%LOCALAPPDATA%\FeishuAgentBridge` |

如果使用 Codex，请运行 `codex --version`。如果使用 Qoder 桌面端，请登录 Qoder 桌面应用。如果使用 Qoder CLI，请运行 `qodercli --version` 或 `qoder --version`。Windows 默认使用桌面端；要改用 CLI，把 `qoder.replyMode` 设为 `cli`。

安装缺少的工具。[Node.js 下载](https://nodejs.org/en/download) · [Codex 安装](https://github.com/openai/codex#quickstart) · [Qoder Windows 安装](https://docs.qoder.com/qoder/install-windows) · [Qoder CLI 安装](https://docs.qoder.com/zh/cli/installation)

### 配置飞书

1. 如果缺少飞书 CLI，运行 `npx @larksuite/cli@latest install`。
2. 如果已有飞书应用配置，运行 `lark-cli auth status --json --verify`。
3. 如果缺少飞书应用配置，运行 `lark-cli config init`。
4. 如果需要获取本人的飞书身份，使用 `lark-cli auth login --scope <权限>` 完成用户授权。指定本次需要且应用已开通的权限。
5. 运行 `lark-cli auth status --json`，读取 `identities.user.openId`。

`owner` 使用该用户在当前飞书应用中的 `ou_...` ID。飞书 CLI 将凭证保存在本机。[飞书 CLI 安装与认证](https://github.com/larksuite/cli#installation--quick-start)

1. 在飞书应用中启用机器人。
2. 使用长连接订阅 `im.message.receive_v1`。
3. 给机器人开通私聊收发权限。
4. 如果使用 OK 表情、图片或消息详情回复，请核对对应权限。

对应权限包括添加表情回应、上传图片和读取消息详情。[飞书消息接口及权限](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1)

### 配置桥接服务

1. 如果是首次安装，在仓库目录运行 `node src/cli.mjs init --owner <实际飞书open_id>`。
2. 如果已有配置，打开数据目录中的 `config.json`。
3. 在 `agents` 列表中填入 `codex`、`qoder` 或两者。
4. 运行 `npm run doctor`。如果使用下文的旧版迁移，请在生成新配置后运行。
5. 如果命令路径有误，请参见[设置命令路径](#设置命令路径)。

升级时使用原配置和会话数据库。旧版 macOS 迁移会从旧数据生成新配置。

### 安装后台任务和 Hook

#### macOS 首次安装

1. 在仓库目录运行 `node scripts/install-macos.mjs`。如果使用 Qoder，在同一条安装命令中加 `--qoder-hooks`。
2. 如果使用 Codex，运行 `node scripts/install-agent-hooks.mjs codex`。
3. 在 Codex 的「设置 → Hooks」或 `/hooks` 中查看新增的 Hook。
4. 信任新增的 Hook。

如果同时使用 Codex 和 Qoder，可运行 `node scripts/install-agent-hooks.mjs all` 安装两者的 Hook。安装程序会保留已有 Hook，并复用相同的入口。新增 Hook 获得信任之前，Codex 可以从会话记录读取任务结果。[Codex Hook 信任](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks)

#### 迁移旧版 macOS 桥接服务

1. 确认旧桥接服务没有正在执行的飞书续办。
2. 确认新数据目录没有配置文件或会话数据库。
3. 在仓库目录运行 `node scripts/install-macos.mjs --migrate`。
4. 等安装程序生成配置后，运行 `npm run doctor`。

安装程序会复制旧消息映射和会话订阅设置。旧数据会保留。如果旧安装有 Codex 中止助手，安装程序也会复制该助手。

#### Windows 安装

1. 在仓库目录打开 PowerShell。
2. 运行 `.\scripts\install-windows.ps1`。按实际使用的 Agent 添加表中的参数。

| Agent | 安装参数 |
| --- | --- |
| Codex | `-InstallCodexHooks` |
| Qoder | `-InstallQoderHooks` |

安装程序创建当前用户登录时启动的计划任务。

#### 升级已有安装

1. 更新现有服务使用的仓库目录。
2. 如果新增 Agent，请安装对应的 Hook。
3. 如果安装了 Qoder Hook，请重新打开 Qoder 会话。
4. 使用同一个本机用户账号重启桥接服务。参见[停止或启动桥接服务](#停止或启动桥接服务)。
5. 按[验证桥接](#验证桥接)检查结果。

### 验证桥接

1. 确认每个飞书应用只使用一个桥接接收端。
2. 确认 `bridge.log` 出现本次启动对应的 `Feishu listener ready`。
3. 在每个已启用的 Agent 中执行一条只读任务。
4. 确认每条结果均到达飞书。
5. 在飞书引用其中一条结果，发送一条只读测试指令。
6. 确认回复收到 OK 表情。
7. 确认原会话新增一轮。
8. 确认结果回到原通知的消息详情。
9. 在一个测试会话中验证 `关闭推送` 和 `开启推送`。
10. 确认另一会话继续按自己的订阅设置推送。

macOS 的数据目录还包含 `bridge.err`。Windows 的任务计划程序显示后台任务状态。如果使用 `npm start` 排查问题，请先停止同一后台实例。

如果 macOS 和 Windows 同时在线，请给每台电脑配置各自的机器人。飞书会将事件发送给其中一个连接端。每台电脑的 SQLite 数据库只保存本机的会话映射。[飞书长连接分发规则](https://open.feishu.cn/document/server-side-sdk/golang-sdk-guide/handle-callback)

## 设置命令路径

如果标准 npm 安装包含可用的飞书 CLI 原生二进制，桥接服务直接运行该程序。这样可以少运行一个 Node.js 进程。如果原生程序不可用，桥接服务使用 npm 启动器。Windows 更新后有 `.old` 文件时，桥接服务使用启动器完成恢复。

如果需要改变命令路径，请打开数据目录的 `config.json`。设置表中对应的字段。

| 工具 | 配置字段 |
| --- | --- |
| 飞书 CLI | `lark.command` |
| Codex | `codex.command` |
| Qoder CLI | `qoder.command` |

命令数组的第一项是可执行文件。固定参数放在可执行文件后。Windows 的飞书、Codex 和 Qoder CLI 使用 `.exe`，或使用 `node.exe` 加 JavaScript 入口。Qoder CLI 默认查找 `%USERPROFILE%\.local\bin\qodercli.exe`，再查找 PATH 中的 `qodercli.exe` 和 `qoder.exe`。

如果需要改变会话数据目录，请设置 `codex.home` 或 `qoder.home`。如果需要改变桥接数据目录，请设置 `FEISHU_BRIDGE_HOME`，或使用 `--state <目录>`。后台任务和 Hook 必须使用同一个桥接数据目录。

## 续办条件

### Codex

桥接服务使用本机 `codex queue` 将回复投递到原 Codex 桌面会话。测试时，请查看原会话是否实际开始了新一轮。

### macOS Qoder 桌面端

1. 将 `qoder.replyMode` 设为 `desktop`。
2. 在仓库目录运行 `sh scripts/build-macos-qoder-reply.sh`。
3. 在数据目录中找到 `Qoder Feishu Send.app`。
4. 在「系统设置 → 隐私与安全性 → 辅助功能」中授权该助手。
5. 将 `qoder.desktopApp` 设为该助手的绝对路径。
6. 保持 Qoder 桌面应用运行。

助手按会话 ID 定位原会话。助手核对输入框和发送状态后提交回复。原会话的 Hook 将结果发送到飞书。如果原会话已有草稿，请先在 Qoder 处理草稿。

### Windows Qoder 桌面端

1. 使用运行桥接服务的用户账号登录 Windows。
2. 保持 Qoder 桌面应用运行。
3. 保持 Windows 屏幕解锁。

未将 `qoder.replyMode` 设为 `cli` 时，Windows 使用 Qoder 桌面端续办。一个窗口有多个会话时，助手按会话 ID 从侧栏切到原会话。助手确认原会话已显示后才发送。

如果 Qoder 在后台，桥接最多等待 20 秒。桌面连续 15 秒无输入后，桥接尝试自动前置原窗口。常规前置失败时，桥接重新核对前台窗口和空闲状态。两项都匹配时，桥接再尝试一次。无法投递时，飞书会收到原因。

如果只需要确认目标会话是否可定位，请在仓库目录运行下列命令。先把 `<会话UUID>` 替换为原会话的 UUID。

```powershell
.\platform\windows\qoder-reply.ps1 -Action Verify -SessionId <会话UUID>
```

### Qoder CLI 模式

macOS 默认使用 Qoder CLI。Windows 默认使用桌面端。要在 Windows 上改用 CLI，按以下步骤配置。

1. 安装 Qoder CLI 的原生程序。[Qoder CLI 安装](https://docs.qoder.com/zh/cli/installation)
2. 在 Windows 上运行 `where.exe qodercli`，再运行 `qodercli --version`。确认命令来自 `qodercli.exe`。
3. 打开数据目录中的 `config.json`。
4. 在已有配置中设置 `qoder.replyMode`。保留 `owner`、`agents` 和其他字段。如果已有 `qoder` 对象，只加入 `replyMode`。

```json
"qoder": {
  "replyMode": "cli"
}
```

5. 重启桥接服务。参见[停止或启动桥接服务](#停止或启动桥接服务)。
6. 在仓库目录运行 `npm run doctor`。确认输出包含 Qoder CLI 的版本号。

CLI 必须能读取原会话历史，且账号可以使用所选模型。桥接服务执行 `qodercli --resume <会话ID> --print`。结果从 CLI 的标准输出回到飞书。原会话没有 CLI 历史时，飞书会收到原因。

对桥接服务启动的续办，在飞书发送 `停下`。Windows 会结束对应的 `qodercli.exe` 及其子进程。macOS 向该进程发送中断信号。已在原 Qoder 客户端中运行的轮次，仍要在原客户端停止。

## 新增 Agent

1. 在 `src/hook-inbox.mjs` 中注册 Hook 事件转换。
2. 将适配器放入 `src/adapters/`。
3. 在 `src/adapters/index.mjs` 中注册适配器。
4. 为新会话使用 `agent:<会话ID>` 格式。
5. 实现 `onHook(event)` 以处理 Hook 事件。
6. 实现 `onReply` 以继续原会话。
7. 使用稳定的轮次 ID 对结果去重。
8. 使用 `publish` 发布结果。
9. 运行 `npm test`。

公共 Hook 命令是 `node src/hook.mjs <agent> [数据目录]`。命令从标准输入读取 JSON。命令将转换后的事件写入本地队列。测试覆盖路由、去重和会话订阅设置。

## 编写依据

ASD-STE100 定义受控英语。本文将 Issue 9 的程序写作和术语一致性原则用于中文说明。[官方标准](https://www.asd-ste100.org/STE_downloads.html)
