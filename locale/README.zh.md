# DS Harness Remote Plus

在电脑上连接另一台电脑的 DeepSeek Harness 后，可以直接从对话和工具记录里打开远程文件。Plus 是 [DS Harness Remote](https://github.com/liguobao/ds-harness-remote) 的社区分支，沿用上游的配对、连接、加密和权限检查。无需部署新服务器，也无需另外安装 Remote 补丁。

[安装和回退](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/docs/plus-install.md) · [更新日志](https://github.com/XKYuanii/ds-harness-remote-plus/blob/main/CHANGELOG.md) · [发布页](https://github.com/XKYuanii/ds-harness-remote-plus/releases) · [上游功能说明](https://github.com/liguobao/ds-harness-remote/blob/main/docs/README.zh.md)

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

---

## 上游原版使用说明

# DS Harness Remote

[官方网站](https://dsh.r2049.cn/) · [Web 客户端](https://dsh.r2049.cn/app) · [iOS 内测](https://github.com/liguobao/ds-harness-remote/issues/20) · [Android 下载](https://github.com/liguobao/ds-harness-remote/releases/latest)

通过 **P2P 网络直连**，从另一台电脑、浏览器或手机，继续使用工作电脑上的 DeepSeek Harness。工作区、会话、工具和项目配置仍保留在原来的电脑上。

## 主要功能

- 远程打开 Harness 工作区与会话，发送消息、切换模型、处理中断和审批。
- **[跨设备模型共享](https://github.com/liguobao/ds-harness-remote/blob/main/docs/model-sharing.md)**：通过端到端加密连接，使用远程主机共享的模型，Agent 和对话都在本地。一次共享，处处可用。
- 通过 App Server 连接 Codex，通过 ACP 连接 Cursor、Google Antigravity、Pi、OpenCode、Claude Code、Harness Agent 等工具的原生工作区。
- 浏览工作区文件、预览内容，并使用已启用的远程终端。
- 按需注入 [Remote Tools](https://github.com/liguobao/ds-harness-remote/blob/main/docs/remote-tools.md)，让 Agent 发现主机、管理会话和传输获准文件。
- 多个客户端可同时连接同一台 Harness 主机，RPC 与数据流按连接隔离。
- **P2P 网络直连优先**：设备之间直接传输数据，直连成功后会话数据无需经过中继服务器；主机无需公网 IP 或开放公网端口。
- **全程端到端加密**：直连不可用时自动回退到 TURN 或 Relay 中继，中继服务器无法解密会话内容。

## 开始使用

1. 在工作电脑安装并启用插件，打开侧栏 **Remote**，选择知乎、GitHub、Google、QQ 等方式登录。
2. 在另一台电脑的 Remote、[浏览器](https://dsh.r2049.cn/app)、[iOS 客户端（内测）](https://github.com/liguobao/ds-harness-remote/issues/20)、[Android 客户端](https://github.com/liguobao/ds-harness-remote/releases/latest)或 [DSH Go](https://github.com/ccch1mneyyy/dsh-go) 登录同一账号。
3. 选择在线主机和工作区，继续对话。工作电脑需保持运行并联网。

[DSH Go](https://github.com/ccch1mneyyy/dsh-go) 是第三方 DeepSeek Harness Android 客户端，既可在手机本机运行 DSH，也可通过本插件远程连接电脑上的 DSH。

[完整说明](https://github.com/liguobao/ds-harness-remote/blob/main/docs/README.zh.md) · [自部署指南](https://github.com/liguobao/ds-harness-remote/blob/main/apps/server/README.zh.md) · [反馈问题](https://github.com/liguobao/ds-harness-remote/issues)
