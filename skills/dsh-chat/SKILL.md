---
name: dsh-chat
description: 当用户要与本机 Local 或已配对的远端设备的 DeepSeek Harness（DSH、DS Remote）已有对话通信时使用。支持后台搜索、绑定固定会话、原样转发文字图片文件、排队、插话、等待及带回回复，适用于跨 AI 协作和代码审查。
---

# DSH 后台会话

用 Remote Plus 的 `dsh_*` MCP 工具，或从此技能目录运行 `node scripts/dsh-chat.mjs call`，通过 UTF-8 标准输入传一个 JSON 对象。两者访问同一插件、会话和回执。MCP 工具名为 `dsh_` 加操作名，参数省略 `op`。只用后台通道，不操作桌面或剪贴板。

## 确定接收方

- 本机用 `hostId: "local"`，即使 DSH 前台正在看远端也一样。远端先 `hosts` 查实际在线设备 ID。`workspaces` 以 hostId 列工作区。`sessions` 再传 workspaceId 列对话。列表和历史有 nextCursor 时，把它原样传给 cursor 继续。
- `search` 按标题或会话 ID 搜索，提供 hostId、query，可选 workspaceId 和 `match: "exact"`，默认包含匹配。已知工作区时优先限定范围。重名时结合设备、工作区和完整 ID 消歧，仍不唯一就问用户。
- 后续操作使用完整的 hostId、workspaceId、sessionId 三元组。也可用 `bindings` 查询已固定的目标，单独传 `binding` 名称代替这三个字段。仅在要求固定时用 `bind` 传名称及完整三元组。改投另一会话前明确解除原名，`unbind` 只移除指定绑定。找不到原会话时不要按重名改投。
- 来自 DSH 内部的协作请求注意区分起点和目标，避免把同一任务发回自身。只查询时不用发送。

## 原样投递

`status` 查状态，`read` 取可见历史、消息序号与请求 ID。明确用户要求发送的对象和内容。原样传递时保留文字、空白、换行、链接及参数，按原顺序带上所有原图和文件。仅使用用户指定的前缀，不加其他提示词、限制词、署名、说明或回执要求。图文缺项先找回原件，不用占位符、路径或摘要代替附件。

| 用户的发送要求 | 空闲 | 忙碌或仍有队列 |
| --- | --- | --- |
| 未指定 | normal | 先问发起人要插话、排队、等空闲还是取消，未答复不提交 |
| 正常发、等空闲 | normal | wait 等待后再正常发 |
| 排队发 | 正常提交 | queue，进入下一轮 |
| 插队、插话 | 正常提交 | steer，插入当前轮，不取消工作 |

仅按发起人对本次投递的指示选模式。原文里的词句不决定发送模式。needs_user_input 表示会话在等人处理。发送时每条生成新的 32 位小写十六进制 operationId，并记下它和目标。normal 如返回 busy，尚未提交，按表重新选择。已经排队的消息不再创建一份。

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
