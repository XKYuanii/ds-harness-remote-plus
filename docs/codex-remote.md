# Codex Remote 技术说明

本文记录 Codex Remote 的实现边界、配置方式和当前验证状态。用户入口请看根
[README](../README.md)；线协议和安全约束以 [Remote Protocol v1](protocol.md) 为准。

## 定位

Codex Remote 是现有 Remote Plugin 内的实验性可选领域，不是独立插件，也不是 Server runtime。
它复用 Remote 已有的账号授权、Host 选择、端到端加密连接和客户端入口，让用户在远端设备上打开
Host 上的 Codex 项目。

Remote 只做展示和操作转发。Codex 的 Thread、Turn、History、运行状态和审批状态继续由 Codex
App Server 管理；Remote 不导入、不复制，也不另建一套 Codex 数据库。

## 用户界面

连接 Host 后，Remote 工作区选择器可以展示 Codex 工作区。用户选择后继续使用现有 Harness 或
Android 会话界面：

- Desktop 复用 Harness 原生 Workspace、Session、Conversation、Composer、工具卡片和审批控件。
- Android 复用移动端已有 Workspace、Session、Chat、模型、权限、图片、停止和审批控件。
- Desktop Remote 选择器和 Android Workspace 页面都可选择 Host 上的真实目录并新增 Codex 项目。
- 不增加独立 Codex 页面、本地模式入口或第二套 Thread 导航。

虚拟 Workspace 和 Session 只存在于内存展示层。退出 Codex 模式、切换 Host 或断开连接时，对应
展示状态、订阅和审批状态都必须销毁。

## 在 Windows 桌面正在处理的任务中插话

1. 在运行 Codex 的 Windows 主机安装 Remote Plus ai.6。解压 `codex-desktop-windows.zip`，把其中的 `Start-CodexDesktop.ps1` 和 `DshCodexAdapter.cs` 放在同一目录。源码仓库里两者位于 `extras/codex-desktop`。
2. 保存工作并正常退出 Codex。在该目录用普通权限的 Windows PowerShell 运行 `.\Start-CodexDesktop.ps1`。脚本编译本机适配器，并为这次启动指定它。保留官方应用、用户设置和登录状态。已有自定义 CLI 或 WebSocket 时脚本会停止。
3. 在 DSH Remote 设置 → 更多 Coding Agent → CodeX 中开启后端，选择“桌面对话，忙时插话（需 Windows 启动器）”。只在空闲时切换。两边使用同一个 Windows 用户及 Codex 主目录。
4. 在电脑打开已保存的普通主对话。任务运行时，在更新过的手机端选择“插话”补充本轮要求，或选“排队”留到下一轮。旧手机需要已取得运行中的轮次编号并发送 `turn/steer` 才会插话。普通发送依旧排队。安装主机插件不会更新手机界面。
5. 轮次已变时重新查看对话。未收到明确回执时先核对对话，消息可能已提交。明确插话失败不会自动改为排队。
6. 要恢复原启动方式，待任务空闲，切回原连接选项，正常退出 Codex 后用原快捷方式打开。可选组件保存在用户目录的 `.dsh/codex-desktop`。

该功能为实验性。启动器仅在本次启动指定 `CODEX_CLI_PATH`，由原生服务执行任务。适配器通过当前 Windows 用户和会话的本地命名管道查询轮次、提交插话，不开放网络端口。该用户的本机程序也可连接此管道。仅使用可信的启动器和本机程序。旧的独立 daemon 不能直接插入 Windows 桌面私有进程的任务。

已用官方服务和本地模拟模型验证同轮中文插话、拒绝过期轮次、原端工具处理与完成回读。已在 Windows 桌面验证启动器、手机向原对话发消息及任务编号一致性。指定 CLI 可能改变桌面版辅助程序的解析方式，实际浏览器、目标模式及权限行为需在安装后核对。

## 用手机把任务交给已打开的 Windows 桌面对话

1. 在运行 Codex 的电脑上，打开 Remote 设置 → 更多 Coding Agent → CodeX。开启该后端，将“Codex 连接方式”设为“仅桌面已打开的对话（Windows）”。切换会重新连接 Remote 的 Codex 后端，建议在空闲时操作。
2. 用同一 Windows 用户打开 Codex 桌面版，先加载一个已保存、未归档的普通主对话。仅在历史列表里看到标题还不够。两边需使用相同的 Codex 主目录。
3. 在手机上选中该项目和对话，像平常一样发送文字或支持的图片。消息进入原生队列。空闲对话可直接接着处理，正在工作的对话会在后续轮次处理。等待批准或已中断时，可能需要在电脑上确认或继续。

该模式在提交前通过 Windows Restart Manager 检查写入进程和桌面应用归属，不读取锁文件内容，也不解除占用。无法确认桌面持有时拒绝本次投递。原持有进程处理消息时沿用它的模型、权限和工具，手机不传入覆盖值。浏览器扩展仍需在电脑上已连接并可用。DSH 配对不绑定 Codex 账号，桌面必须有可用的登录和相应权限。

手机可直接写“用 Kimi 连接浏览器”或“开启目标模式并完成这项工作”。这是交给原对话的普通文本。客户端的斜杠命令、选择器和快捷键由各自界面处理。当前模式下，直接使用 `/goal` 改目标、新建、分叉、停止或修改权限等操作需在桌面端进行。

保持桌面端运行，直到对话处理完消息。队列没有把消息永久绑定到某个进程的选项。如果提交后桌面退出或由其他客户端接手，下一轮的执行环境可能变化。回执不明确时先检查桌面对话和队列，避免同一任务执行两次。

## 与 Codex 桌面端、CLI 切换同一对话

同一 Thread 同时只有一个写入进程。手机查看历史不会恢复或抢占线程。默认 `auto` 模式下，
当恢复已保存的普通对话明确遇到其他写入进程时，手机随后发出的普通消息进入 Codex 原生队列。
已有写入进程处理消息时使用它自己的模型、工具和权限。手机打开相同对话即可看到新写入的可见文字。
跨进程观察按需每四秒检查最近四轮，最多同时跟踪四个对话。首次加载慢、大量连续消息或网络中断时请刷新历史。

队列回执只确认入队。对话未加载、已中断或等待批准时，可能需要在电脑上打开或继续该对话。
旧手机端可能暂时显示运行中。跨进程队列不代替插话、停止、审批或实时工具流。若已发起执行却未收到回执，
请先核对历史和队列。插件不会自动补发。支持的接口取决于本机 Codex 版本。

手机在独立进程中开始工作时，桌面专有工具可能不可用。任务完成或中断后，即使手机仍停在该页面，
默认模式也会尝试释放写入占用。运行中的任务、活动 Goal、未决审批或未保存草稿会延后释放。

新建后尚未发送消息的 Thread 可能只存在于 App Server 内存中。创建连接仍在线时，切换对话会保留
这类空会话，直到首轮开始、成功归档、创建方明确退订或断开连接。退出虚拟工作区时，客户端会
退订其余空会话。重新打开时仍须通过当前工作区校验。

各客户端的释放时机不同：

| 客户端 | 释放时机与使用建议 |
| --- | --- |
| Remote | 默认模式在一轮结束后归还空闲线程。独立保留模式在最后一个观察者离开后释放。 |
| Codex 桌面端 | 切走不保证释放。桌面端版本 `26.1111.21308` 会缓存最多 10 条符合条件的普通非活动 Thread，通常在非活动 3 小时后退订，超量时优先清理最旧的；活动视图、观察者或任务可继续保留。需要立即交接时，可在其他任务结束后完全退出应用。 |
| 交互式 CLI | `0.167.1` 在成功新建或切换普通会话时主动退订旧 Thread；语音、侧边会话及保留的后台任务等有例外。正常退出本地 CLI 会关闭其内嵌 App Server；仅切换终端标签页不会退出会话。 |
| `codex exec` | `0.167.1` 正常任务结束时退订并关闭内嵌 App Server。 |

桌面端与 CLI 的策略可能随版本变化。CLI 结论来自对应版本源码核对：
[切换退订](https://github.com/openai/codex/blob/rust-v0.167.1/codex-rs/tui/src/app/voice_owner.rs#L123)、
[退出](https://github.com/openai/codex/blob/rust-v0.167.1/codex-rs/tui/src/app/event_dispatch.rs#L3856)、
[exec 收尾](https://github.com/openai/codex/blob/rust-v0.167.1/codex-rs/exec/src/lib.rs#L1390)。
退订后还需等待 Codex App Server 完成原生卸载；退订请求返回并不代表占用已经释放。
Remote 仅给自身 App Server 设置零空闲卸载延迟，不改变桌面端或 CLI 配置，也不能替它们释放。
不要删除 `~/.codex/thread-writer-locks` 中的文件来抢占；真正的锁由进程文件描述符持有。

## Workspace 来源

可见 Workspace 优先来自 Codex App Server 的 `project/list`。当该接口不可用或没有可用根目录时，
Host 可以使用 `thread/list` 已返回的绝对 `cwd` 精确生成只读后备 Workspace。

新增 Workspace 通过固定白名单中的 `project/create` 写入 Codex 项目目录。Host 只接受单个现存绝对
目录，并在调用 App Server 前执行 `realpath` 和目录类型校验；成功后 Client 重新读取 `project/list`，
不会把项目写入 DSH Workspace 存储。后备 Workspace 不支持此创建流程。

新建 Thread 的目录只能来自上述 authority root 内的真实子目录。Host 必须同时执行词法路径校验和
`realpath` 校验，拒绝 `..`、符号链接逃逸和 Client 自报的越界路径，也不得推测共同父目录。

## 实现与内存投影

Host 实现在 `packages/plugin/src/codex/`，Client 经 `CodexRemoteClient` 和每连接 bridge 访问固定 App Server 方法。Desktop 虚拟 carrier 不得将未知方法回落到本机 Harness。

Workspace 使用 `codex-workspace:project:`，Session 使用 `codex:<threadId>`；这些 ID 仅定位，不授予目录或 Thread 权限。Remote 不读取 `~/.codex` 私有 JSONL/SQLite，也不建立第二份数据存储。



Desktop 端会把 Codex Thread 映射成临时 DSH Session，把 History 和实时 frame 映射成原生 Session
事件。Android 端直接消费同一 Codex 领域，并只在移动端内存中生成展示投影。

实时投影覆盖 assistant、reasoning、plan、命令输出、文件输出、文件变更摘要、MCP progress、
Thread 状态和模型切换。Web Search、Subagent、Image、Compaction 和 Review Mode 复用原生工具卡片。
大段实时工具输出只保留有界内存窗口；文件 patch 只传递路径和变更类型，不把原始 diff 写成
Workspace 文件内容。

History 优先使用 Host 分页 `dsh/sessionHistory`，旧 App Server 才回退到 `thread/read(includeTurns:true)`；不能把失败当空历史。Host 按 DSH 消息边界分页后再传输。Client 只在当前可见 Thread 的标题、预览、目录和
标识中做本地搜索。

## 操作与权限

Project create、Thread create、rename、archive、restore、prompt、interrupt 和 approval 操作都必须路由回 Codex App Server
的固定白名单方法。Remote 不能通过反射、任意 method name、process/config 入口或通用文件系统协议
扩权。

Host 仅将 Codex 已确认的当前权限作为 Thread 的生效设置。显式切换需上游确认，并同步给观察者。
普通发送和 fork 不重放缓存的 preset，新 Thread 使用 `workspace-write`。纯查看只读取已授权的历史和
Host 内存快照，不恢复会话。线程卸载后当前权限回到未知，Web 可单独显示上次确认的值。
这项提示由 Host 在内存中按线程保存，最多 256 项，App Server 重置后清空，不能用于执行或文件授权。

文件预览与执行权限分开。Host 对每次读取和下载分块校验连接及 Thread 工作区，允许按绝对路径
读取 Host 用户主目录中的普通文件，例如 Downloads 中的图片。工作区和 POSIX 临时目录沿用原有读取范围。
外部文件拒绝隐藏路径、系统及应用数据目录、常见凭据和密钥文件、受保护存储及符号链接。
外部列目录和变更订阅仍被拒绝，写入和终端授权不变。

Codex 支持文本 Prompt，以及 Desktop 剪贴板粘贴或 Android 系统图片选择器提供的 PNG、JPEG、WebP、
GIF 图片 Prompt。长截图按单张总像素（最多 4000 万）和文件大小校验，图片走受限的加密分块传输。
Desktop 普通文件通过专用工作区上传通道写入当前
Codex 会话的工作目录，发送时将同一会话的上传回执转换为相对路径引用。上传不会覆盖已有文件。
外部图片 URL 和由 Client 指定 Host 上传目录的操作不开放。

权限遵循 Remote 原有 Host 边界：同账号 membership、Host identity 固定、Noise 安全通道、自适应
传输和连接隔离都必须继续成立。虚拟 Workspace/Session 不得写入 DSH SessionStore、Workspace 存储、
Harness 日志或第二份 Codex 数据存储。

## 配置

Codex 默认关闭。可在 Remote 的 Agent 后端设置中开启。保存后热更新该后端，不需要重启整个 DSH。

```yaml
ds-harness-remote:
  codex:
    enabled: true
    binary: codex
    connection: auto
```

| `codex.connection` | 处理方式 |
| --- | --- |
| `auto` | 默认。普通发送优先尝试恢复。桌面已有写入进程时使用原生队列，其余由 Remote 运行。 |
| `desktop-live` | Windows 启动器模式。忙时将旧端的 `turn/steer` 作为本轮插话，普通发送仍排队。 |
| `desktop-active` | 仅 Windows。投递前核对已保存主对话由桌面端持有。普通发送和旧端忙时追加均排队，显式插话需要启动器，无法确认时拒绝提交。 |
| `desktop` | 已保存对话的普通消息直接入队，适合固定使用桌面工具。电脑必须加载目标对话才可执行。新建的空白对话首轮仍由 Remote 创建和处理。 |
| `dedicated` | 保留原先的独立进程和订阅占用规则。遇到其他写入进程时报告忙。 |
| `daemon` | 实验性。只通过官方 `app-server proxy` 连接已运行的本机服务。桌面也必须连接同一服务才共享实时状态。插件不负责启动或切换桌面端的服务。 |

登录与设备配对独立。独立进程只检查本机登录文件的更新和明确的失效错误。收到变化后在空闲时重建自己的
Codex 进程，并核对当前授权。活动任务和未保存草稿不会被强制中断。仅使用系统钥匙串的环境可能在一次
授权失败后才能识别切换。登录过期仍需在主机重新登录。不会传输登录凭据、把账号写进配对或重放失败的消息。

同机其他 AI 可用 [AI 通信接口](../packages/plugin/AI-BRIDGE.zh.md#本机-codex-对话) 搜索、读回、排队或插话发送普通文本。

`binary` 必须指向支持 `codex app-server` 的 Codex CLI。在 macOS 保持默认 `codex` 时，Plugin 会先
尝试当前 ChatGPT App 内置的 Codex，再回退到 `PATH`。Windows 先检查用户目录中的 Codex 构建，再查询当前用户注册的 Microsoft Store 包，最后尝试 `PATH`。显式配置的 binary 始终原样使用。

旧 `dsh-remote` 设置不再自动导入；已有旧配置应通过本机设置界面重新配置。身份与凭据目录迁移属于另一流程，见[接入指南](plugin-integration.md)。

## 当前验证状态

Codex Remote 已完成 Desktop 跨机、Android 真机、Web → Host、多客户端观察、大 History、Prompt、
approval、interrupt 和图片分块的真实设备验证，但仍以实验功能发布。后续恢复策略、跨平台矩阵和
长期稳定性以 [TODO](TODO.md) 为准；不应把 TODO 中的目标能力描述为已完成。

释放实现和关闭确认边界见 [协议说明](protocol.md#codex-app-server-domain)。


## Files、Terminal 与生命周期

`codex-workspace-bridge.ts` 将 Thread cwd 解析为独立工具 scope，不把 CodeX ID 当作 Harness agent，也不扩大 App Server allowlist。只读文件和终端使用固定 workspaceFiles / terminal 语义；路径、realpath、符号链接、尺寸、设备归属与连接输入权仍在 Host 校验。

CodeX / ACP 共用 Host `RemoteTerminalController`。有 subprocess 支持时使用 PTY；pipe fallback 不支持 resize 或 job control。屏幕恢复使用有界 xterm 快照，不回放原始输出；断线释放输入权而保留已提交进程，后端重配或关闭则等待清理。只有无持有者/follower 且持续明确 idle 两小时才回收，unknown/busy 不回收。具体字段及限额统一见[协议](protocol.md#codex-session-workspace-and-terminal-scope)。

切换 Host/领域、注销、断线或关闭后端清理对应内存载体、stream、pending waiter 和审批。热更新只影响变化的后端；迟到结果不能更新新实例，也不重放不确定 mutation。
