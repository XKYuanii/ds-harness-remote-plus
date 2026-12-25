# Remote Plus 的 AI 接口

一个插件提供 Local 与已配对的远端 Harness 两条通道。设备由 `hostId` 选择，`local` 始终访问本机。背景连接不依赖当前选中的工作区。双方使用同一个原生会话，消息保留在 DSH 可见历史中。发起方可以是能启动 Node.js 或调用 MCP、HTTP 的任意 AI。收件方支持已有的普通 DSH 主会话，不包括 Codex、ACP 或子代理。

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

## 操作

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
