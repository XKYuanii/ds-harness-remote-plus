# Remote Plus 的 AI 接口

一个插件提供 Local 与已配对的远端 Harness 两条通道。设备由 `hostId` 选择，`local` 始终访问本机。后台连接不依赖当前选中的工作区，消息保留在 DSH 原生历史中。能启动 Node.js 或调用 MCP、HTTP 的 AI 都可接入。普通 DSH 会话可作为目标，子代理从所属主会话进入。Codex、ACP 后端有独立的原生接口。

## 接入

使用同一插件 ID 安装本地包，保留已有配对，接收端可沿用已有的 Remote。保持 Remote Tools 开启，以同一用户和相同权限运行 DSH 和客户端。默认只启动本机管道或 Unix socket，位置记录在 `DSH_HOME/remote-ai` 下。默认 DSH_HOME 为 `~/.dsh`。不共享连接文件。遇到 `BRIDGE_UNAVAILABLE` 先检查宿主是否运行、开关与权限是否一致。

Windows PowerShell 7，Node.js 22 或更高版本。以下代码从已安装插件的清单解析入口，适用于两种打包目录。

```powershell
$homeDir = $env:DSH_HOME ?? "$HOME\.dsh"
$plugin = Join-Path $homeDir 'profiles\desktop\node_modules\ds-harness-remote'
$entry = Join-Path $plugin (Get-Content "$plugin\package.json" -Raw | ConvertFrom-Json).bin.'dsh-ai'
'{"op":"hosts"}' | node $entry call
'{"op":"search","hostId":"local","query":"AI","match":"exact"}' | node $entry call
```

MCP stdio 的 command 为 `node`，args 为入口文件绝对路径和 `mcp`。工具名为 `dsh_` 加操作名，参数省略 `op`。CLI 从标准输入读取 UTF-8 JSON，HTTP 接受相同 JSON。支持 Skill 的客户端也可通过 `dsh-chat/scripts/dsh-chat.mjs` 调用相同入口。

## 控制对话

运行 `node $entry --help` 查看全部操作，`node $entry --help updateQueue` 查看单个操作的输入结构。MCP 工具、CLI 与 HTTP 的操作名、参数一致。设备操作传 hostId，工作区操作加 workspaceId，会话操作再加 sessionId 或用 binding 替代三项。原生写操作传新的 operationId，具体返回在 result 内。原操作 ID 用于查回执，宿主重启会清空回执。断线后先核对原会话，避免重复执行。

```powershell
# 目标是已绑定的“项目审查”。停止保留待处理消息。
@{ op='stop'; binding='项目审查'; operationId=[guid]::NewGuid().ToString('N') } | ConvertTo-Json | node $entry call
@{ op='queue'; binding='项目审查' } | ConvertTo-Json | node $entry call
```

| 功能 | 操作及原生语义 |
| --- | --- |
| 当前轮 | `stop` 请求停止当前轮，独立作业与排队消息分开管理。看 `queue.executing` 核对当前执行状态。仅在失败后可重试时使用 `retry`，无附加文字。 |
| 消息队列 | `queue` 列出待处理项。用 `updateQueue` 传 itemId、action。edit 原样替换为 text，remove 撤下此项，steer 将 next-turn 的条目转为当前轮插话。转插话要求仍有执行中的轮次。 |
| 会话管理 | `catalog` 支持 all、active、archived、pinned。`searchMessages` 搜正文。`create`、`rename`、`fork`、`moveSession`、`pin`、`unpin`、`archive`、`unarchive` 操作原生会话。恢复归档传工作区和 archivedSessionId。 |
| 工作区 | `createWorkspace`、`renameWorkspace`、`moveWorkspace`、`removeWorkspace` 管理工作区登记。 |
| 会话配置 | `sessionSettings` 查看选择和状态。`models`、`presets`、`permissions` 列选项。`selectModel`、`selectPreset`、`selectPermission`、`setTeam` 应用选择。DSH 选择模型时会保存后续会话的默认值。 |
| 子代理 | `subagents`、`readSubagent`、`sendSubagent`、`interruptSubagent`、`selectSubagentModel` 使用主会话与子代理 ID，多层传 ancestors。 |
| 交互 | `interactions` 读取原生问题与审批快照，`answerQuestion`、`decideApproval` 按事件作答。事件流没有快照结束标记，慢连接可能需要重新查询。以 DSH 最终处理结果为准。 |
| 目标 | `goal`、`createGoal`、`editGoal`、`updateGoal`，修改带 goalId、revision。pause 和 resume 控制目标的后续自动轮次，当前轮单独用 stop。 |
| 作业和命令 | `jobs`、`jobOutput`、`stopJob` 使用 DSH 作业 ID。`commands`、`command`、`skills` 列出和调用原生命令或列出技能。 |
| 消息操作 | `image` 按消息 seq、从零开始的 index 读取原图。`feedback`、`putFeedback`、`deleteFeedback` 管理评分。 |
| 会话计划 | `schedules`、`createSchedule`、`editSchedule`、`deleteSchedule`、`runSchedule`、`scheduleHistory` 管理投递到当前会话的计划。远端创建新版计划需要接收端也支持嵌套 timing 参数。 |

## 本机 Codex 对话

启用本机 Codex 后端后，AI 可沿用相同的 CLI、MCP 或已启用的本地 HTTP 入口。用 `hostId: "local"` 与 Codex 的 `threadId` 指定目标。无需切换桌面工作区，也无需在调用里传账号或凭据。

| 操作 | 参数 | 结果 |
| --- | --- | --- |
| `codexSearch` | hostId，可选 query、cursor | 按最近更新排序的会话，包含 threadId、标题、项目、工作目录与状态 |
| `codexRead` | hostId、threadId，可选 cursor | 用户与助手的可见文字、附件类型和状态。当前轮次可见时返回 activeTurnId。用 nextCursor 继续向前翻页，部分页面可能只有工具或推理记录，返回空消息 |
| `codexQueue` | hostId、threadId、text、operationId | 将原文放入本机 Codex 已保存的普通主对话队列，保留桌面端的模型和工具选择 |
| `codexSteer` | hostId、threadId、expectedTurnId、text、operationId | 向指定的正在执行的轮次插话。只发原文，不自动改成排队或新开轮次 |

```powershell
@{op='codexSearch';hostId='local';query='Test'} | ConvertTo-Json | node $entry call
$threadId = '<从搜索结果取目标 threadId>'
@{op='codexRead';hostId='local';threadId=$threadId} | ConvertTo-Json | node $entry call
$opId = [guid]::NewGuid().ToString('N')
@{op='codexQueue';hostId='local';threadId=$threadId;operationId=$opId;text='继续上一步'} | ConvertTo-Json | node $entry call
@{op='receipt';hostId='local';operationId=$opId} | ConvertTo-Json | node $entry call
```

Windows 私有桌面对话的实时插话需要用配套启动器打开 Codex，并在 Remote 选择 `desktop-live`。详见 codex-remote.md。

回执为 `accepted` 并带 `queueId` 时，表示 Codex 已接收排队消息。对话加载并可继续时由 Codex 消费，已中断的任务可能需要在桌面端继续。处理结果用 `codexRead` 核对。同一宿主进程内相同操作 ID 只提交一次。遇到 `unknown` 或重启后回执丢失，请先核对 Codex 会话和队列。MCP 工具名为 `dsh_codexSearch`、`dsh_codexRead`、`dsh_codexQueue` 和 `dsh_codexSteer`。

### 插话到正在执行的轮次

先读取最新一页，使用原样返回的 `activeTurnId`。即使能读到轮次，当前连接也可能无法插话。只有收到 `accepted` 且 `turnId` 与目标一致，才能确认本轮接收了插话。

```powershell
$current = @{op='codexRead';hostId='local';threadId=$threadId} | ConvertTo-Json | node $entry call | ConvertFrom-Json
if ($current.activeTurnId) {
  $opId = [guid]::NewGuid().ToString('N')
  @{op='codexSteer';hostId='local';threadId=$threadId;expectedTurnId=$current.activeTurnId;operationId=$opId;text='先处理第二项'} | ConvertTo-Json | node $entry call
}
```

`CODEX_STEER_UNAVAILABLE`（当前连接无法插话）和 `CODEX_TURN_CHANGED`（目标轮次已变化）表示本次未提交。`CODEX_STEER_UNCONFIRMED` 表示可能已经送达，回执为 `unknown`。用原操作 ID 查 `receipt` 并核对历史，不自动重发或改投下一轮。

如需沿用 Windows 桌面的工具，在主机 Remote 设置 → 更多 Coding Agent → CodeX 选择“仅桌面已打开的对话（Windows）”。此时 `codexQueue` 与手机发送使用同一项提交前检查。电脑需已打开并持有该对话，原进程执行时使用原模型和工具。入队后仍需保持桌面运行。

`CODEX_DESKTOP_REQUIRED` 或 `CODEX_DESKTOP_CHECK_BUSY` 表示未提交。`CODEX_QUEUE_UNCONFIRMED` 表示可能已入队，先用原操作 ID 查回执并核对历史，勿自动补发。目标要求可作为自然语言原文投递，手机的 `/goal` 操作需在电脑上执行。

## 基础操作

下表的“目标”指完整的 `hostId`、`workspaceId`、`sessionId` 三元组，或单独的 `binding`。不混用两种指定方式。

| op | 参数 | 用途 |
| --- | --- | --- |
| hosts | 无 | 列出 Local 及在线远端，离线远端不影响本机 |
| workspaces | hostId | 查询工作区 ID、名称和路径 |
| sessions | hostId、workspaceId | 列出会话、标题、状态 |
| search | hostId、query，可选 workspaceId、match | 按标题或会话 ID 搜索。大小写不敏感，默认 contains，exact 为精确匹配 |
| bind | binding 和完整三元组 | 验证会话归属再固定名称 |
| bindings | 无 | 列出绑定 |
| unbind | binding | 只移除名称，保留会话 |
| status | 目标 | 查询会话状态 |
| read | 目标 | 查询可见消息、附件类型、序号和请求 ID |
| send | 目标、operationId，及 text 或 attachments，可选 mode | 提交一次原生消息，返回 requestId 和状态 |
| wait | 目标，可选 timeoutMs | 等待会话停止运行或需要人处理 |
| reply | 目标、requestId，可选 timeoutMs | 等待并返回指定用户消息到下一位用户发言前的可见助手消息 |
| receipt | hostId、operationId | 查询当前宿主保存的提交结果 |

workspaces、sessions、search、read 将上次的 nextCursor 原样用作 cursor，直至为空。read 从最近一页向前读。绑定仅保存在调用方的 `DSH_HOME/remote-ai/bindings`，只含名称和三元组。多个客户端共享。重命名对话不影响绑定，重绑另一会话前先解除旧名称。每次收发由宿主复核工作区成员关系，不按相似名称改投。

```json
{"op":"bind","binding":"项目审查","hostId":"local","workspaceId":"<workspaceId>","sessionId":"<sessionId>"}
```

```json
{"op":"send","binding":"项目审查","operationId":"<32位小写十六进制>","mode":"normal","text":"<原消息>"}
```

```json
{"op":"reply","binding":"项目审查","requestId":"<上次 send 的 requestId>","timeoutMs":30000}
```

- 每次新投递生成一个 operationId，例如 `[guid]::NewGuid().ToString('N')`。normal 在忙时返回 busy，未提交。queue 排到下一轮，steer 在忙时插话，空闲时正常发送。宿主没有原子空闲投递，检查后若另一条消息抢先到达，本条仍可能进入原生队列。
- accepted 表示宿主已接收。pending 正在提交，rejected 未接受，unknown 表示结果不确定。断线后按原 operationId 查 receipt 和历史，避免重复投递。去重与回执只在本次宿主运行期间有效。
- wait 和 reply 默认等待 30 秒，最多 60 秒，0 只查现状。reply 按原生 requestId 查找最近 12 页，found 表示已定位原发言，messages 可能为空或仍在生成。多条排队消息合并到同一轮时，结果按可见发言边界划分。truncated 表示已达读取上限，必要时改用 read 翻页。
- 仅原样发送 text 和明确提供的附件。CLI 支持 `Get-Content -Raw -Encoding utf8 .\request.json | node $entry call --attach .\screen.png --attach .\note.pdf`。按输入顺序附加文件，PNG、JPEG、WebP、GIF 作为图片，其余走 DSH 文件上传。内联 attachments 每项包含 type（image 或 file）、name、mimeType 和标准 Base64 的 data。MCP 与 HTTP 只接受内联数据。请求上限 32 MiB，含 Base64 开销。

## 可选本机 HTTP

`node $entry http <端口>` 只监听 127.0.0.1。环境变量 DSH_AI_HTTP_TOKEN 应为 32 个随机字节的无填充 Base64URL 或十六进制编码。向 `POST http://127.0.0.1:<端口>/ds-harness-remote/ai` 发送 JSON，带 `Authorization: Bearer <令牌>` 和 `Content-Type: application/json`。令牌允许访问相同会话和绑定。默认关闭，退出该进程即可停止服务。
