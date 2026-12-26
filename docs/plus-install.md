# 安装 DS Harness Remote Plus

Plus 在控制电脑上替换原版 Remote。被控电脑继续使用原版即可，建议两端使用相近的 Remote 版本。首版基于 [上游 0.6.12](https://github.com/liguobao/ds-harness-remote/commit/d17ccbee828e2c5c97f302f1fbe71e55d71778f8)。要使用 Codex 排队功能，请在运行 Codex 的主机安装新版。手机显示排队状态的更新需另行升级客户端。

## 桌面端

1. 打开 [GitHub Releases](https://github.com/XKYuanii/ds-harness-remote-plus/releases)，下载 `ds-harness-remote-plus-0.6.12-plus.1.ai.6.tgz` 和 `SHA256SUMS.txt`。需要 Skill 时再下载 `dsh-chat.zip`。GitHub 自动生成的 Source code 压缩包需要自行构建。
2. 保留原版的安装来源、配置和正在使用的版本。等远程任务结束后再换包。请把安装包保存在固定位置，某些 DSH 版本会记录本地文件路径。
3. 在控制端 DSH 的「插件」中选择手动安装，填入下载包的完整路径。核对标识为 `ds-harness-remote`、版本为 `0.6.12-plus.1.ai.6`，按提示替换。Plus 和原版使用同一个插件 ID，不能并装。如果界面不允许替换，请使用下方命令行方式。
4. 按 DSH 提示重新载入，打开 Remote，检查原有账号、设备和连接方式。原来用过 0.6.11 语音或图片补丁的用户直接换包即可，切勿在 Plus 上重跑旧补丁或用旧补丁备份覆盖它。
5. 在远程 Harness 会话里点击工具记录中的图片或代码路径。可在右键菜单查看远程路径和文件大小，再决定是否下载。

可在安装包所在目录用 PowerShell 核对摘要。

```powershell
Get-FileHash -Algorithm SHA256 .\ds-harness-remote-plus-0.6.12-plus.1.ai.6.tgz
Get-Content .\SHA256SUMS.txt
```

### 让手机沿用电脑上的 Codex 工具

在运行 Codex 的 Windows 电脑上安装本版。打开 Remote 设置 → 更多 Coding Agent → CodeX，启用后将“Codex 连接方式”改为“仅桌面已打开的对话（Windows）”。升级会保留原配置，未设置时仍为自动。切换模式会重连该后端。

需要在当前轮插话时，先按 [Windows 启动步骤](codex-remote.md) 使用同目录下的可选启动器与 C# 源文件，再选择 `desktop-live`。下文说明默认的桌面排队方式。

先在电脑上打开已保存的普通 Codex 主对话，再从手机选中它发送消息。忙时会排队。请保持电脑上的对话可用，直到任务结束。旧手机端也可提交普通消息，但排队提示和草稿处理取决于手机端版本。详见 [Codex 桌面对话说明](codex-remote.md)。

### 命令行替换和回退

如果安装了与桌面版匹配的 DSH CLI，且已经初始化过桌面配置，在桌面端**完全退出后**从安装包所在目录执行下面的命令。请使用对应的 profile，`web` 和 `desktop` 的插件相互独立。

```sh
dsh plugin --profile desktop add ./ds-harness-remote-plus-0.6.12-plus.1.ai.6.tgz
```

要更新 Plus，改用新版本的文件名。要回退，使用先前保存的原版安装来源。以下示例恢复 npm 原版 0.6.12。

```sh
dsh plugin --profile desktop add ds-harness-remote@0.6.12
```

换包无需清除身份文件或删除整个配置目录。Plus 不使用上游 npm 版本作为自己的更新来源。DSH 插件管理器若另行提示安装 npm 原版，请先确认是否要切回原版。

## AI 客户端

1. 安装 Node.js 22 或更新版本。打开 DSH Desktop 并启用 Remote Tools。用同一系统用户和同一权限级别启动 AI 客户端。只访问本机时，无需配对其他设备。
2. 将 `dsh-chat.zip` 解压到客户端的技能目录，例如 Codex 的 `~/.codex/skills/`。确认文件位于 `skills/dsh-chat/SKILL.md`，避免多套一层目录。重新加载技能。也可直接复制仓库里的 [skills/dsh-chat](../skills/dsh-chat) 文件夹。
3. 可以先让 AI “列出本机 DSH 的工作区，只查看”。要发消息时，指定设备、工作区和对话。可用标题搜索，重名时按会话 ID 选定目标。

只支持 MCP 的客户端可用 `node` 启动，两个参数依次为解压后的 `dsh-chat/scripts/dsh-chat.mjs` 绝对路径和 `mcp`。也可直接使用[插件入口和 JSON 调用示例](../packages/plugin/AI-BRIDGE.zh.md)。只向可信客户端开放接口，它能读取历史并向已连接的会话发消息。默认不开 HTTP 服务。

## 文件怎样打开

- **有文件链接**。点击对话、文件卡片、执行轨迹或工具记录里的文件。图片可从对话放大，代码和文档在 DSH 原生预览器中打开。图片和文件菜单支持原件下载，文件详情中可复制远程目录。系统选择器可用时才显示本机另存为。
- **只有一行路径**。在会话的命令输出里选中一条带扩展名的文件路径，再点右键。请精确选中文件名，排除命令、引号之外的内容和行号。不会自动扫描、执行或传输整段输出。
- **跨工作区**。例如会话在 `D:\Projects\A`，产物在 `D:\Projects\B\out.png`。原会话明确返回路径超出工作区后，Plus 才从同一远程连接查询可见工作区。B 必须已登记，并有能访问文件的有效会话。所有读取都由被控端复核。工作区不明确、没有可用会话、文件被删除或路径受保护时，返回错误。相对路径只在原上下文解析。
- **大文件**。音视频手动播放，服务器响应单个 HTTP Range，按 256 KiB 分段读取，终止播放或切换连接后停止继续读取。连续播放到末尾仍会传输整个媒体。对话和 Markdown 中大于 10 MiB 的内嵌图片需要手动加载。常见文本、代码和 PDF 取决于 DSH 原生分页与阅读器，Office 转换依赖被控端能力，一些格式需要完整读取或转换。下载仍受被控端和连接限制。
- **语音**。控制端已有 `dsh-ears` 或 `dsh-ears-plus` 时，使用本机麦克风和识别服务配置。音频是否离开本机取决于选择的识别服务。本功能不会安装识别模型或把 API 密钥复制到被控电脑。
- **边界**。电脑浏览器、手机端、Codex 和 ACP 后端继续使用各自原有文件机制。桌面端不为远程路径启动本机同名文件，也不会遥控被控电脑的资源管理器。媒体编码由系统解码器决定。纯文本选区菜单要求 DSH 提供会话标识。带查询参数的本地 Markdown 图片引用可能无法被 DSH 识别。

## 从源码构建

使用 Node.js 24 与仓库指定版本的 pnpm，在源码根目录执行。首次构建需要安装工作区依赖。

```sh
corepack pnpm --filter './packages/**' --filter . install --frozen-lockfile --ignore-scripts
corepack pnpm --filter './packages/**' -r --workspace-concurrency=1 build
node scripts/verify-dsh-plugin.mjs
node scripts/pack-plus.mjs
```

输出目录为 `artifacts/plus/`。打包脚本只收录明列的运行文件、说明和许可。它不读取用户的 DSH 配置，也不执行发布。

## 跟进上游

从 `liguobao/ds-harness-remote` 合并上游更新，保持原有包名、协议和 Host 权限检查。版本号同时更新根目录和 `packages/plugin/` 的两个 manifest 及 `packages/plugin/src/version.ts`，保留 `-plus.N` 后缀。重建插件后提交仓库跟踪的两个 bundle。

排查兼容性时，优先核对 `workspace/follow`、`workspaceFiles`、DSH Markdown 委托、侧栏文档插槽和媒体预览注册接口。用以下命令检查控制端改动。

```sh
corepack pnpm --filter './packages/plugin' check
corepack pnpm --dir packages/plugin exec vitest run tests/workspace-preview-route.test.ts tests/workspace-preview-bridge.test.ts tests/desktop-workspace-preview.test.ts tests/remote-file-actions.test.ts tests/remote-images.test.ts tests/typert-gateway-switch.test.ts
node scripts/check-repository-contracts.mjs
```
