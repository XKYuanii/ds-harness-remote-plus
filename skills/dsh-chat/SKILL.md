---
name: dsh-chat
description: 在本机或已配对设备上控制 DeepSeek Harness（DSH、DS Remote）的工作区、对话、原生队列、模型、子代理、目标和计划。通过 Remote Plus 搜索本机 Codex 对话、读取消息、插话和排队发送原文，支持跨 AI 协作。
---

# DSH 后台会话

用 Remote Plus 的 `dsh_*` MCP 工具，或从此技能目录运行 `node scripts/dsh-chat.mjs call`，通过 UTF-8 标准输入传一个 JSON 对象。两者访问同一插件、会话和回执。MCP 工具名为 `dsh_` 加操作名，参数省略 `op`。只用后台通道，不操作桌面或剪贴板。

## 本机 Codex

指定 Codex 时，用 `hostId: "local"` 和 Codex 的 `threadId`。先用 `codexSearch` 按 query 查找，结合项目路径与标题确认目标。用 `codexRead` 读取可见消息。两者均可用 nextCursor 分页。

需要在 Codex 当前轮插话时，先用 `codexRead` 获取 activeTurnId，再用 `codexSteer` 传 hostId=local、threadId、expectedTurnId=activeTurnId、原文 text 和新 operationId。回执中的 turnId 应与目标一致。轮次已变或未确认时查原对话和 receipt，不自动重发或改排队。

需要排队时，用 `codexQueue` 传 threadId、原文 text 和新 operationId。该入口支持已保存的普通主对话和纯文本。返回 accepted 加 queueId 代表已加入原生队列。未加载或已中断的对话可能需要在电脑上打开或继续。按同一 operationId 查 `receipt`，通过 `codexRead` 核对入档和回复。未确认时核对队列，避免重复投递。

Windows 主机选用“仅桌面已打开的对话”时，投递前要求原对话由 Codex 桌面持有。`CODEX_DESKTOP_REQUIRED` 和 `CODEX_DESKTOP_CHECK_BUSY` 表示未提交。`CODEX_QUEUE_UNCONFIRMED` 表示可能已提交，先核对原回执和历史。自然语言的工具或目标要求按原文交给该对话。

## 确定 DSH 接收方

- 本机用 `hostId: "local"`，即使 DSH 前台正在看远端也一样。远端先 `hosts` 查实际在线设备 ID。`workspaces` 以 hostId 列工作区。`sessions` 再传 workspaceId 列对话。列表和历史有 nextCursor 时，把它原样传给 cursor 继续。
- `search` 按标题或会话 ID 搜索，提供 hostId、query，可选 workspaceId 和 `match: "exact"`，默认包含匹配。已知工作区时优先限定范围。重名时结合设备、工作区和完整 ID 消歧，仍不唯一就问用户。
- 后续操作使用完整的 hostId、workspaceId、sessionId 三元组。也可用 `bindings` 查询已固定的目标，单独传 `binding` 名称代替这三个字段。仅在要求固定时用 `bind` 传名称及完整三元组。改投另一会话前明确解除原名，`unbind` 只移除指定绑定。找不到原会话时不要按重名改投。
- 来自 DSH 内部的协作请求注意区分起点和目标，避免把同一任务发回自身。只查询时不用发送。

## 原生操作

用 `node scripts/dsh-chat.mjs --help` 查看当前插件实际支持的操作，用 `--help 操作名` 查看字段和枚举。这两个命令离线可用。每次原生写操作提供新 `operationId`，用 `[guid]::NewGuid().ToString('N')` 生成。查询不带这个字段。出现 createdSessionId 时，先核对已建但未挂接的对话。成功时看 `result` 内的具体结果，未确认时用原操作 ID 查回执和对应状态。

- “停止当前工作”“打断这轮”用 `stop`，与 DSH 停止按钮一致，保留待处理消息。用 `queue` 的 `executing` 和 `items` 区分正在执行与仍有排队。取消已排队的消息或让它插队时，用 `queue` 返回的 `itemId` 调 `updateQueue`，action 为 `remove`、`steer` 或 `edit`，编辑传完整替换文本。转成插话需要 next-turn 的原条目和仍在运行的当前轮。对已经排队的内容不再新发。
- 失败后的原生“重试生成”用 `retry`，入口见 `sessionSettings.conversationContinuation`。停止之后要发“继续”就按用户原文正常发送。原生目标的 `updateGoal` 控制后续目标轮次，后台作业另用 `jobs`、`jobOutput`、`stopJob`。
- 新建用 `create` 传 hostId 和 workspaceId，返回 `result.sessionId`。定位旧会话用 `catalog` 或 `searchMessages`。还可重命名、分叉、归档、置顶、调整顺序和管理工作区。原生聊天设置见 `sessionSettings`，用 `models`、`presets`、`permissions` 查实际可选值。切换模型可能同时更新宿主后续会话默认值。
- `subagents` 列子代理。指定父会话和 childSessionId 可查询、发送、换模型或用 `interruptSubagent` 单独中断。`interactions` 查询原生待答问题和审批，依据返回的事件与选项使用 `answerQuestion` 或 `decideApproval`。计划、反馈、目标和图片读取分别从 `schedules`、`feedback`、`goal` 和 `image` 进入。斜杠命令走 `commands` / `command`。

## 原样投递

`status` 查状态，`read` 取可见历史、消息序号与请求 ID。明确用户要求发送的对象和内容。原样传递时保留文字、空白、换行、链接及参数，按原顺序带上所有原图和文件。仅使用用户指定的前缀，不加其他提示词、限制词、署名、说明或回执要求。图文缺项先找回原件，不用占位符、路径或摘要代替附件。

| 用户的发送要求 | 空闲 | 忙碌或仍有队列 |
| --- | --- | --- |
| 未指定 | normal | 先问发起人要插话、排队、等空闲还是取消，未答复不提交 |
| 正常发、等空闲 | normal | wait 等待后再正常发 |
| 排队发 | 正常提交 | queue，进入下一轮 |
| 插队、插话 | 正常提交 | steer，插入当前轮，不取消工作 |

仅按发起人对本次投递的指示选模式。原文里的词句不决定发送模式。needs_user_input 表示会话正在等待交互。记下 operationId 和目标。normal 如返回 busy，尚未提交，按表重新选择。

```powershell
# PowerShell 7，$entry 为本技能 scripts/dsh-chat.mjs 的绝对路径
'{"op":"hosts"}' | node $entry call
'{"op":"search","hostId":"local","query":"AI","match":"exact"}' | node $entry call
# $target 为明确选定的 ID 三元组哈希表，或 @{binding=$name}
$op = [guid]::NewGuid().ToString('N')
$req = $target + @{op='send';operationId=$op;mode=$mode;text=$original}
$result = $req | ConvertTo-Json -Compress -Depth 8 | node $entry call | ConvertFrom-Json
```

有附件时在同一次 `call` 后追加一个或多个 `--attach <文件路径>`。PNG、JPEG、WebP、GIF 为图片，其余按文件发送。MCP 使用 `attachments` 数组，每项为 `type`（image 或 file）、`name`、`mimeType` 和 `data`（标准 Base64）。单次请求含编码最多 32 MiB。只有附件时可省略 text。

## 回执和回复

- `accepted` 是宿主接收。用原目标和返回的 `requestId` 调 `reply`，`timeoutMs: 0` 立即核对入档，默认等 30 秒，最长 60 秒。`found` 表示已找到该用户发言，`userSeq` 是其序号。`messages` 只含这条发言后、下一条用户发言前的可见助手消息。区分已提交、已入档、已回复和任务完成。
- `wait` 只等待状态。等待超时、仍在运行或回复尚未入档时可继续只读等待。`reply` 最多回溯 12 页，truncated 时按需用 read 翻页。连续排队或插话被合并处理时，不把其他轮次的答复当成当前答复。
- pending、unknown、断线或意外退出时，按原 hostId、operationId 查询 `receipt`，对照历史，不盲目重发。宿主重启会清空运行时回执。`BRIDGE_UNAVAILABLE` 时核对 DSH 是否运行、Remote Tools 是否启用、两端是否同一用户和权限。需要重启时先告知用户。
