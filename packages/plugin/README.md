# DS Harness Remote Plus

在电脑上连接另一台电脑的 DeepSeek Harness 后，可以直接从对话和工具记录里打开远程文件。Plus 是 [DS Harness Remote](https://github.com/liguobao/ds-harness-remote) 的社区分支，沿用上游的配对、连接、加密和权限检查。无需部署新服务器，也无需另外安装 Remote 补丁。

[安装和回退](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/docs/plus-install.md) · [更新日志](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/CHANGELOG.md) · [发布页](https://github.com/XKYuanii/ds-harness-remote-plus/releases) · [上游功能说明](https://github.com/liguobao/ds-harness-remote/blob/main/docs/README.zh.md)

## 让 AI 在后台与 DSH 对话

可以请另一个 AI 在本机或已配对电脑上找到指定的 DSH 会话，发送文字、图片和文件，再把那一轮回复带回来。消息保留在原对话里，整个过程不占用鼠标。经常协作的会话可以固定到一个名称，忙碌时可选择排队或插话。

从[发布页](https://github.com/XKYuanii/ds-harness-remote-plus/releases/latest)下载插件安装包和可选的 `dsh-chat.zip`。已支持 MCP 的客户端也能直接调用插件。接收方需要是已有的普通 Harness 主会话。[安装 Skill](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/docs/plus-install.md#ai-客户端) · [查看 13 个接口和用例](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/packages/plugin/AI-BRIDGE.zh.md)

## 装在哪台电脑

**只在发起连接的电脑上装 Plus。** 被控电脑可以保留原版 Remote。安装包沿用 `ds-harness-remote` 这个 ID，和原版共用安装位置、配置与身份。二选一，不能并装。请先结束正在进行的任务，保留当前安装来源和配置，再切换版本。

在 DSH「插件」中选择手动安装，填入发布页下载的 `ds-harness-remote-plus-*.tgz` 的完整路径，不用解压。核对版本带有 `-plus.`。如果发布页暂时没有安装包，可以按[源码构建说明](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/docs/plus-install.md#从源码构建)生成。直接从 npm 安装 `ds-harness-remote` 会得到上游原版。

## 怎么用

| 你在做什么 | 操作和结果 |
| --- | --- |
| 查看 Agent 工作过程 | 点击「读取图片」「写入文件」、对话里的文件链接或文件卡片。使用 DSH 原生侧栏预览。只有一段命令输出时，在对话中选中单条文件路径后右键。 |
| 查看其他工作区的文件 | 优先用原会话。绝对路径明确超出根目录时，查询同一台远程电脑上可见的工作区，用匹配目录里的有效会话重新请求。无法确认归属或没有权限时停止。 |
| 阅读文档 | 文本和代码沿用原生分页，Markdown 图片按文档所在目录解析。PDF 使用原生阅读器，Office 取决于被控端的转换能力。 |
| 查看图片和音视频 | 对话和 Markdown 内嵌图片超过 10 MiB 时，手动加载原图。音视频先显示大小，播放后按需请求字节范围。格式或编码不受支持时可下载原件。 |
| 复制、定位和保存 | 右键复制远程路径、打开远程文件详情或下载原件。当前会话目录内可在远程文件树定位，跨目录可复制远程文件夹路径。另存为写到当前电脑。 |
| 语音输入 | `dshEars` 请求留在控制端，沿用本机已配置的听写服务。Plus 集成了分流逻辑，语音识别仍由本机的 `dsh-ears` 或 [dsh-ears-plus](https://github.com/XKYuanii/dsh-ears-plus) 提供。 |

## 兼容范围

新增文件功能面向 DSH Desktop 的远程 Harness 会话。Codex、Antigravity 等后端保留原有会话和文件机制。已有消息附件仍通过 Remote 的附件通道访问。临时文件已删除、目标工作区没有可用会话、路径受保护或设备已断开时，不能从本机同名路径恢复。

本分支基于上游 0.6.12。Plus 关闭了原版 npm 更新提示，更新时手动安装新版 Plus。原作者的 [MIT 许可](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/LICENSE)、[HostC 许可](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/packages/plugin/LICENSE-hostc) 与[语音及预览补丁许可](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/packages/plugin/LICENSE-ears) 随仓库和安装包保留。

<details>
<summary>上游原版说明（其中的安装、更新和下载链接指向原版）</summary>

# DS Harness Remote

[Website](https://dsh.r2049.cn/) · [Web client](https://dsh.r2049.cn/app) · [iOS beta](https://github.com/liguobao/ds-harness-remote/issues/20) · [Android download](https://github.com/liguobao/ds-harness-remote/releases/latest)

Use **direct P2P connections** to continue using DeepSeek Harness on your work computer from another computer, browser, or phone. Your workspaces, sessions, tools, and project settings stay on the original computer.

## Features

- Open Harness workspaces and sessions remotely, send messages, switch models, interrupt tasks, and handle approvals.
- **[Cross-device model sharing](https://github.com/liguobao/ds-harness-remote/blob/main/docs/model-sharing.md)** — Use models shared by a remote host over an end-to-end encrypted connection. Your Agent runs locally, and your conversation stays on your device. Share once, use everywhere.
- Open Codex workspaces via App Server and connect to Cursor, Google Antigravity, Pi, OpenCode, Claude Code, Harness Agent, and other tools via ACP.
- Browse workspace files, preview content, and use the remote terminal when enabled.
- Harness loads [Remote Tools](https://github.com/liguobao/ds-harness-remote/blob/main/docs/remote-tools.md) on demand so your Agent can discover hosts, manage sessions, and transfer authorized files.
- Multiple clients can use the same host at once. Each connection has its own RPC calls and data streams.
- **Direct P2P connections first**: devices exchange data directly, with no relay server carrying session data once connected; no public IP or inbound port required on the host.
- **End-to-end encryption throughout**: automatically fall back to TURN or Relay when a direct connection is unavailable. Relay servers cannot decrypt session content.

## Get started

1. Install and enable the plugin on your work computer, then open **Remote** in the sidebar and sign in with Zhihu, GitHub, Google, QQ, or another available provider.
2. Sign in to the same account through Remote on another computer, the [browser client](https://dsh.r2049.cn/app), the [iOS app (beta)](https://github.com/liguobao/ds-harness-remote/issues/20), the [Android app](https://github.com/liguobao/ds-harness-remote/releases/latest), or [DSH Go](https://github.com/ccch1mneyyy/dsh-go).
3. Select an online host and workspace to continue. Keep your work computer running and connected to the internet.

[DSH Go](https://github.com/ccch1mneyyy/dsh-go) is a third-party DeepSeek Harness Android client. It can run DSH locally on your phone or connect to DSH on your computer through this plugin.

[Full guide](https://github.com/liguobao/ds-harness-remote/blob/main/README.md) · [Self-hosting](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.md) · [Report an issue](https://github.com/liguobao/ds-harness-remote/issues)

## Install from npm

In DeepSeek Harness Desktop, open **Extensions → Plugin management**, choose **Install from npm**, and enter `ds-harness-remote`. Restart Desktop, then open **Remote** in the sidebar.

To install from the command line, choose the profile you use and restart Harness afterward.

**Desktop** (use the `dsh` launcher bundled with Desktop)

```sh
dsh plugin --profile desktop add -w ds-harness-remote
```

**Web**

```sh
dsh plugin --profile web add -w ds-harness-remote
```

For dsh-TUI, install the matching [standalone TUI bundle](https://github.com/liguobao/ds-harness-remote/tree/main/packages/tui#readme).

## Host permissions

The host checks both account membership and the device identity it trusts locally. The remote terminal is enabled by default and runs as the host user independently of Agent approvals. You can disable it in **Remote** settings on the host.

[中文说明](https://github.com/liguobao/ds-harness-remote/blob/main/docs/README.zh.md) · [Installation](https://github.com/liguobao/ds-harness-remote/blob/main/docs/installation.md) · [Compatibility](https://github.com/liguobao/ds-harness-remote/blob/main/docs/compatibility.md) · [Remote Agent tools](https://github.com/liguobao/ds-harness-remote/blob/main/docs/remote-tools.md) · [Changelog](https://github.com/liguobao/ds-harness-remote/blob/main/docs/CHANGELOG.md)

This independent community project is not an official DeepSeek product. Licensed under the [MIT License](https://github.com/liguobao/ds-harness-remote/blob/main/LICENSE).

</details>
