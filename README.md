# dsh-yuanbao

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

中文 | [English](./README_EN.md)

基于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) 的元宝 IM 通道插件，将元宝开放平台 WebSocket 消息接入 dsh agent runtime。

npm: [`@anxi78/dsh-yuanbao`](https://www.npmjs.com/package/@anxi78/dsh-yuanbao)

> **⚠️ 本仓库是定制分支**
>
> 上游：[YuanbaoTeam/dsh-yuanbao](https://github.com/YuanbaoTeam/dsh-yuanbao)
> 本分支： [anxi78/dsh-yuanbao](https://github.com/anxi78/dsh-yuanbao)
>
> 相比上游新增了**媒体消息、表情包、Agent 工具、设置面板**等能力，
> 具体差异见下方「[与上游的差异](#与上游的差异)」。
> 同步上游：`git fetch upstream && git merge upstream/main`


## 与上游的差异

> 对比基准：上游 `9446ebd`（fix: support yuanbao group replies）
> 统计：**23 个文件，+4012 / -115 行**

### 一、新增功能

#### 1. 媒体消息（图片 / 文件）

| 文件 | 作用 |
|---|---|
| `src/media.ts` | 入站媒体：从消息体提取图片/文件、下载到附件存储、转成 agent 可读的 content block |
| `src/outbound-media.ts` | 出站媒体：COS 上传（腾讯云对象存储）、图片尺寸探测、MIME 推断、构造图片消息体 |

- **入站**：元宝发来的图片/文件会被下载并挂到 agent 上下文，agent 能真正"看到"图片，而不是只收到一句占位文本
- **出站**：agent 可以把本地图片/文件发回给用户，走 COS 上传后发送

#### 2. 表情包

| 文件 | 作用 |
|---|---|
| `src/stickers.ts` | 表情搜索、按引用查找、构造表情消息体 |
| `assets/builtin-stickers.json` | 内置表情库（542 行） |

- 支持关键词搜索表情
- agent 可以主动发表情

#### 3. Agent 工具（9 个）

`src/tools.ts` 注册了 9 个可被 agent 调用的工具：

| 工具名 | 用途 | 可指定 bot |
|---|---|---|
| `yuanbao_send_media` | 发送图片或文件到当前会话 | ✅ `bot` |
| `yuanbao_send_sticker` | 发送表情包 | ✅ `bot` |
| `yuanbao_search_stickers` | 搜索可用表情 | — |
| `yuanbao_send_message` | 发送文本，支持 **@成员** / **@全体** | ✅ `bot` |
| `yuanbao_list_members` | 列出群成员 | — |
| `yuanbao_list_bots` | 列出已连接的 bot 账号 | — |
| `yuanbao_group_info` | 查询群名、群主、成员数 | — |
| `yuanbao_message_log` | 查询本地消息日志与按日统计 | — |
| `yuanbao_flood` | 刷屏引擎：start / stop / stopall / list / stats | ✅ `bot` |

`bot` 接受 accountId 或 label（如 `sales` / `客服`），缺省用「本会话最后收到消息的 bot」。
选错时明确报错并列出可用账号，不会静默换人发送。

**意义**：上游只能"被动回复"，现在 agent 可以主动发消息、发图、发表情、@人。

#### 4. 设置面板

`client.js` 注册了一个设置页「元宝」，含**会话路由**、**行为开关**（撤回标注 / 消息日志 / 刷屏引擎 / @全体上限）、**凭据**、**多 Bot**（只读列表）四栏。

会话路由支持两种模式：

| 模式 | 行为 |
|---|---|
| `per-peer`（默认） | 原版行为：每个群聊/私聊各开一个独立会话 |
| `pinned` | 所有消息都路由到指定的那一个会话 |

配置项（`src/config.ts`、`src/types.ts`）：

```yaml
sessionMode: 'per-peer' | 'pinned'   # 会话路由模式
pinnedSessionId: ''                  # pinned 模式下的目标会话 ID
```

**留空自动回退到 per-peer**，不会因为配置错误把消息塞进空会话。

#### 5. 群聊上下文

**@bot 时能看到群里刚才聊了什么**，而不只是当前这一条。

| 项 | 说明 |
|---|---|
| `src/chat-history.ts` | 文本历史（每会话 200 条）+ 媒体历史（50 条）+ 最后一条消息追踪 |
| `src/inbound.ts` | 在 @bot 检查**之前**先记录，没 @bot 的消息也会进历史 |

拼进上下文的格式：

```
[群聊最近消息（按时间顺序，最后一条最旧→最新）]
Alice: 刚才那个方案怎么样
Bob: 我觉得可以
[以上是 @bot 之前的消息，下面是本次 @bot 的内容]
```

回复完成后按 `historyLimit` 清掉已消费的部分，避免下次重复。

配置项：

```yaml
historyLimit: 20    # 默认 20 条，0 = 关闭
```

**持久化**：历史落盘到 `~/.dsh/.yuanbao-history.json`，重启不再失忆。
（只存文本，不存媒体 —— 媒体的 url 带签名时效，过期了也用不了。）

#### 6. 发图后立刻 @bot，自动带上那张图

**场景**：用户先发一张图（这条 @ 不到 bot），紧接着 @bot 问「这张图是什么」。

**触发条件（缺一不可）：**

| 条件 | 说明 |
|---|---|
| **同一个人** | 上一条必须是当前发送者发的 |
| **必须是最后一条** | 中间有任何人的消息都不算，**包括自己发的文字** |
| **只对图片** | 文件不生效，图+文件混合也不生效 |

实现要点：`chatLastMessage` 单独追踪「最后一条消息」——文本历史只记有正文的消息，
纯图片会被跳过，所以需要独立的记录来判断上一条到底是什么。

#### 7. 引用消息（文字 + 媒体）

**引用信息不在 `msg_body`，而在消息级的 `cloud_custom_data`：**

```json
{ "quote": { "desc": "被引用的文字", "type": 2, "id": "msgId" } }
```

`type`：1 文字 / 2 图片 / 3 文件 / 4 视频 / 5 语音。

| 引用类型 | 处理 |
|---|---|
| **文字** | 格式化为 `> [引用消息 from 某人]: 内容` |
| **媒体** | `desc` 为空，按 `id` 回查媒体历史 → 换取真实 COS 地址 → 下载 → 作为附件 |

**关键坑**：入站媒体给的是 `hunyuan.tencent.com/api/resource/download?resourceId=xxx`，
直接 GET 返回 **401**。必须先调 `/api/resource/v1/download` 换取真正的 COS 地址。

#### 8. 设置面板持久化

设置存到 `~/.dsh/.yuanbao-settings.json`，重启不丢。
（为什么不写 `cordis.patch.yml`：那是静态配置，改一次要手写 YAML 再重启。）

#### 9. 出站 @成员 / @全体

参照 `yuanbao1` 的 `/at`、`/multiat`、`/atall` 三种发送能力：

| 能力 | 实现 |
|---|---|
| @指定成员 | `yuanbao_send_message` 传 `at: "张三,@李四"`，昵称或 user id 都行 |
| @全体 | 传 `atAll: true`，拉群成员列表逐个 @（平台没有可靠的 `@all` 标记） |

- @元素用 `TIMCustomElem`，`data` 是 `{"elem_type":1002,"text":"@昵称","user_id":"..."}`，后接 `TIMTextElem`
- 昵称解析支持 user id / 精确昵称 / 唯一子串匹配；重名会明确报 `ambiguous`，交给 agent 用 id 重试
- @全体会排除 bot 自己和其它 bot（`user_type == 3`），超过 20 人自动分批，后续批次只带 `—` 防刷屏
- 人数上限由 `atAllLimit` 控制（默认 20，0 = 不限制）

#### 10. 撤回监控（只标注，不发通知）

参照 `yuanbao1` 的 `RECALL_MONITOR_ENABLED`，但**行为改成了「就地标注」**：

- 识别 `Group.CallbackAfterRecallMsg`（以及带 `recall_msg_seq_list` 的事件）
- 撤回事件只有消息 id / 序号，**原内容要从 `chat-history` 回查**（所以历史记录会存 `msg_seq`）
- **不往群里发任何消息**。撤回不是「群里多了一句话」，而是「刚才那句话作废了」，所以直接给历史里那条消息打 `recalled` 标记（同时记录撤回者）
- 下次 @bot 拼上下文时，那一行渲染成：

  ```
  Alice: 刚才那个方案怎么样（已撤回，操作者 Alice）
  ```

  模型看到的是同一句话 + 一个作废标记，既不会把已撤回内容当成有效信息继续引用，也不会凭空看到一条「撤回通知」
- 历史块末尾会补一句说明（仅当本次上下文里确实有已撤回消息），提示模型：不要引用、也不要装作没看见
- 媒体消息同样处理：被撤回的图片不会再被「发图后立刻 @bot」自动带上，引用它时也只显示「该消息已被撤回」，不会把实体递给模型
- 撤回事件没有 `msg_body`，所以网关解码必须保留原始 `callback_command`，不能硬编码成 `CallbackAfterSendMsg`
- 开关 `recallTrack`（默认开）；关掉后撤回事件完全忽略

#### 11. 入站去重

WebSocket 重连后平台可能重推最近消息，不去重会让同一句话进两次 agent 上下文。
`inbound.ts` 维护一个 2000 条的 msg_id LRU 集合，重复的直接丢弃。
（撤回事件也走同一道去重，避免同一条撤回被标记两遍。）

#### 12. 消息日志（JSONL）

参照 `yuanbao1` 的 `MSG_LOG`：

- 收发消息按天落盘到 `~/.dsh/.yuanbao-msglog/YYYY-MM-DD.jsonl`
- 出站日志在 `sender.sendRaw()` 统一记录（文本 / 图片 / 文件 / 表情 + `ok` 结果），所以工具发的消息也会被记上
- 入站只记文本和媒体**元信息**（类型 + 文件名），**不记带时效签名的 URL**
- 写入串行化 + 失败只 warn，日志故障不影响收发
- 开关 `msgLogEnabled`，查询用 `yuanbao_message_log` 工具（支持 `peer` / `direction` 过滤、`statsOnly` 按日统计）

#### 13. 刷屏引擎

参照 `yuanbao1` 的 `FloodEngine`（`/api/flood/*`），移植为 `yuanbao_flood` 工具：

| 能力 | 说明 |
|---|---|
| `action: start` | 按指定模式反复发送，返回 task id |
| `action: stop` / `stopall` | 随时取消单个 / 全部任务 |
| `action: list` / `stats` | 查看进行中的任务与累计发送数 |

**15 种文本变换**（`mode`，默认 `random` 每轮随机挑一种）：

```
fullwidth  mock    zalgo   repeat  alternate  emoji  ghost  matrix
earthquake bubble  firework rainbow storm    tsunami quantum
```

- 与 yuanbao1 的差异：它的 C++ 枚举了 15 种但只实现 8 种（其余 `default` 直接返回原文），这里 15 种全部实现
- 按**码点**遍历而不是字节，中文和 emoji 不会被拆坏
- 每个任务可配 `count`（次数）、`intervalMs`（批次间隔，最低 200ms）、`batchSize`（每批 1-5 条）
- 防跑飞：单任务人数上限 `floodMaxCount`（硬上限 500）、同时最多 3 个任务、连发失败 3 次自动停、插件卸载时 `cancelAll`
- 总开关 `floodEnabled`，关掉后工具直接拒绝

#### 14. IM 斜杠命令

在元宝聊天里直接敲命令，不经过模型：`/stop` `/status` `/reset` `/model` `/compact` `/help`，支持中文别名与 `/yb-` 旧写法。详见下方「[内置命令](#内置命令)」。

`/stop` 不是凭空造的状态位，而是直接调用 DSH 的 `agent.cancel({ kind: 'user' })`；同时会把刷屏任务一起停掉，避免「人喊停但还在刷」。

#### 15. 多 bot 并行接入

一个插件实例可以同时接多个元宝 bot：

```yaml
appKey: !!js process.env.YUANBAO_APP_KEY ?? ''      # 默认 bot
appSecret: !!js process.env.YUANBAO_APP_SECRET ?? ''
accounts:
  - id: sales
    label: 销售机器人
    appKey: ...
    appSecret: ...
  - id: support
    label: 客服机器人
    appKey: ...
    appSecret: ...
    enabled: false        # 保留配置但不连接
```

账号之间只隔离**连接**，不隔离**会话与历史**：

| 维度 | 是否共享 | 说明 |
|---|---|---|
| WS 连接 | ❌ 独立 | 每个账号一个 `YuanbaoGateway`，一个账号鉴权失败不影响其他账号 |
| 与会话 / 上下文 | ✅ 共享 | **一个** `SessionManager`，会话 key 为 `yuanbao:{scope}:{peerId}`（不带账号） |
| 群聊历史 / 撤回记录 | ✅ 共享 | `chatKey` 为 `group:{code}` / `direct:{user}`；同一群消息被多个 bot 推两次时按 `messageId` 去重 |
| 刷屏任务 | ❌ 独立 | 每账号一个 `FloodEngine`，任务绑定具体 bot |
| 出站 sender | 按 bot | 回复从「这个会话最后收到消息的 bot」发出；该 bot 断线时退回默认账号 |
| 工具发送身份 | 可选 | `bot` 参数显式指定，见 `yuanbao_list_bots` |
| 签票 | ❌ 独立 | token 缓存本来就按 `accountId` 分桶 |
| 日志 | 共享文件 | 条目带 `accountId`，便于排查是哪个 bot 收发的 |

**共享会话的效果**：同一个群里 A、B 两个 bot 收到的消息进同一个 agent 上下文，
agent 看得到全貌；回复从「用户刚对话的那个 bot」发出（`SessionRecord.accountId`
在每次收到消息时更新）。

**去重策略**：多个 bot 会各自收到同一条群消息。去重 key 不带账号，但**只有确认
要处理时才标记**（在 @mention 判定之后）—— 否则 A bot 因为没被 @ 而丢弃并标记，
B bot 真正被 @ 时也会被当成重复跳过。

兼容性：`accounts` 留空时行为与单 bot 完全一致（只连顶层凭据那个）。

### 二、修复的问题

#### 1. 群消息发送失败（`bot_id is required`）

**问题**：`bridge.ts` 里原本会单独构造一个 account 对象，导致 `botId` 为 undefined，群消息发送时被平台拒绝。

**修复**：复用 gateway 已解析的 account 对象（`gateway.account`），保证 `botId` 一致。

```ts
// Reuse the gateway's account: sign-token resolution stored the bot id on
// that exact object. Building a second account here would leave `botId`
// undefined and make every group send fail the `fromAccount` check.
const account = gateway.account ?? gatewayAccountFromConfig(this.config);
```

#### 2. @提及判定失效

**问题**：群聊里判断"有没有 @ 我"时，如果拿不到 botId 就静默判定为"没被提及"，导致**所有群消息都不回复**。

**修复**：优先用配置的 `botId`，否则回退到 sign-token 交换时解析出的 id；并区分「确实没人 @ 我」和「我没有身份可比对」两种情况。

#### 3. 发送结果谎报成功

**问题**：发送失败时仍然返回成功，工具层显示"已发送"但实际什么都没发出去。

**修复**：`sender.ts` 传播真实传输结果，失败会抛错。

```ts
// Propagate the transport outcome: reporting success unconditionally is
// what made the tool claim "sent" while nothing left the device.
```

#### 4. 附件被静默丢弃

**问题**：出站消息只处理纯文本，带图片/文件的消息会被过滤掉，附件消失。

**修复**：`outbound.ts` 把文本和媒体分开收集，任何组合都能正确发送。

#### 5. 媒体消息的文本占位

**问题**：图片/文件消息体本身没有文本，agent 收到的消息是空的。

**修复**：为媒体元素生成占位符，让 agent 知道"这里有个图/文件"。

#### 6. @提及显示为原始 JSON

**问题**：消息里的 @ 元素被原样传给 agent，agent 看到的是 JSON 片段。

**修复**：渲染成人类可读的形式（如 `@用户名`）。

#### 7. 普通图片消息下载 401

**问题**：入站图片的 URL 形如 `hunyuan.tencent.com/api/resource/download?resourceId=xxx`，直接 GET 返回 401，必须先换成 COS 地址。引用消息和「发图后立刻 @bot」两条路径都做了这步转换，**普通消息体却漏了** —— 用户直发的图片永远下载失败。

**修复**：`buildMediaBlocks` 增加 `resolveUrl` 回调，入站媒体统一走 `sender.resolveDownloadUrl()`。

#### 8. 文件附件用了 DSH 不存在的 content block

**问题**：文件附件被构造成 `{ type: 'file', attachment }`。DSH 的 `ContentBlockMap` 里没有 `file`，官方附件文档明确「通用文件的字节从不进入 provider 请求，模型只收到 handle 文本 + 只读路径」。结果是文件对模型完全不可见。

**修复**：文件保存后渲染为文本 handle（`[文件: report.pdf（1234 字节）] 只读路径: ...`），路径来自 `attachments.fileHostPath()`；保存/下载失败也补一行占位，不再静默丢弃。

#### 9. 流式回复可能发两遍

**问题**：`assistant/chunk` 累积到 buffer，停顿超过 1.2s 会先 flush 一段；随后 `assistant/message` 带完整文本到达，旧逻辑又把整段发一次，用户看到重复回复。

**修复**：按 session 记录「本轮是否已流式输出」，`assistant/message` 只补发剩余缓冲与附件，不重发整段；`turn/end` 清理标记。没有 chunk 的 provider 仍走整段兜底。

#### 10. 带附件的回复被整块丢弃

**问题**：`assistant/message` 里若 buffer 还有剩余文本，旧代码 `flush` 后直接 `return` —— 同一条消息里的图片/文件全丢。

**修复**：flush 后继续处理媒体块。

#### 11. 多 bot 的几个串号点

| 问题 | 修复 |
|---|---|
| bot 显示名缓存只用 groupCode 做 key | key 改为 `{accountId}:{groupCode}` |
| 消息日志无法区分账号 | 条目加 `accountId`，`yuanbao_message_log` 默认只看当前账号 |
| 回复可能从错误的 bot 发出 | 出站按 `record.accountId`（最后收到消息的 bot）找回 sender |
| 同一条群消息被多个 bot 各处理一次 | 共享去重，且在 @mention 判定之后才标记，避免误杀 |

#### 12. 工具忽略取消信号

**问题**：官方文档明确工具必须转发/观察 `exec.signal`（注册表没有硬杀）；原实现读文件、COS 上传都不响应取消。

**修复**：`yuanbao_send_media` 入口 `throwIfAborted()`，`readFile` 与 COS 上传的 `fetch` 全程带 signal。

### 三、架构改动

#### 服务读取封装（`src/services.ts`）

Cordis 插件读取未声明的服务会抛错。新增的 `createServiceReader` 把这类读取包起来，读取失败降级为 warn 日志而不是崩溃。

```ts
// Cordis throws `cannot get property "X" without inject` when a plugin reads
// a service it did not declare.
```

#### 会话管理器增强（`src/session/manager.ts`）

- `sessionKey()` 支持 `pinned` 模式：所有消息共用同一个 key
- `deriveSessionId()` 在 pinned 模式下直接返回指定 ID，不再哈希成新 UUID
- 队列串行化，避免同一会话并发处理

### 四、文件清单

**新增（13 个）**

```
assets/builtin-stickers.json   542 行   内置表情库
client.js                      402 行   设置面板（会话路由 / 行为 / 凭据）
src/media.ts                   207 行   入站媒体
src/outbound-media.ts          363 行   出站媒体
src/services.ts                 59 行   服务读取封装
src/stickers.ts                131 行   表情包
src/tools.ts                   816 行   Agent 工具（8 个）
src/chat-history.ts            341 行   文本/媒体历史、持久化、按 msg_id 回查
src/quote.ts                   157 行   引用消息解析
src/recall.ts                  134 行   撤回监控（通知 + 进历史）
src/msg-log.ts                 155 行   JSONL 消息日志 + 统计
src/flood.ts                   478 行   刷屏引擎（15 种变换 + 任务控制）
src/dsh-tools.d.ts              13 行   工具类型声明
```

**修改（13 个）**

```
src/inbound.ts                 主要改动  @提及判定、媒体提取、历史、自动附图
src/transport/sender.ts         +265    发送结果传播、身份校验、COS 地址换取
src/transport/outbound.ts       +116    媒体消息支持
src/session/manager.ts          +104    会话路由
src/bridge.ts                    +71    复用 gateway account、注册工具
src/index.ts                     +91    服务注入、配置、历史恢复
src/gateway/index.ts             +33    account 暴露、httpAuth
src/config.ts                    +10    会话路由、historyLimit
src/types.ts                     +10    类型定义
package.json                     +16    client 入口声明
```

**总计**：`23 files changed, 4012 insertions(+), 115 deletions(-)`

### 五、同步上游

```bash
git fetch upstream
git merge upstream/main
```

本分支的改动集中在新增文件和少数函数的局部修改，**冲突面较小**。


## 架构

```text
元宝用户 → 元宝 WebSocket Gateway → dsh-yuanbao → ctx.agents → dsh agent loop → LLM / Tools
                                      ↑                           │
                                      └── session/event ──────────┘
                                            assistant reply → 元宝发送接口
```

`dsh-yuanbao` 作为 Cordis 插件运行在 deepseek-harness 进程内：

- 入站：元宝 WebSocket push → 元宝消息解码 → `agent.followup()`
- 出站：监听 `session/event` → 聚合 `assistant/chunk` → 发送元宝 C2C / 群消息
- 状态：通过元宝 heartbeat 发送 `RUNNING` / `FINISH`，驱动元宝 loading / 思考气泡

## 安装

### 方式一：从 npm registry 安装（推荐）

```bash
# 安装到 web profile
dsh plugin --profile web add @anxi78/dsh-yuanbao

# 启动
dsh --profile web
```

### 方式二：本地路径安装

```bash
# 构建插件
cd /path/to/dsh-yuanbao
pnpm install
pnpm build

# 安装到 web profile
dsh plugin --profile web add /path/to/dsh-yuanbao

# 启动
dsh --profile web
```

## 环境变量

推荐在 deepseek-harness 启动目录放置 `.env`：

```env
YUANBAO_APP_KEY=你的元宝AppKey
YUANBAO_APP_SECRET=你的元宝AppSecret
# 可选：如果已经有预签名 token，可直接配置
YUANBAO_TOKEN=

# 可选：Agent 工作目录
DSH_YUANBAO_CWD=/path/to/workspace
```

如果使用 DeepSeek 官方模型，还需要：

```env
DEEPSEEK_API_KEY=你的DeepSeek API Key
```

如果使用 Ollama 本地模型，可在 `~/.dsh/settings.yaml` 中配置 `agent-default-model` 指向 Ollama provider。

## 模型配置

`dsh-yuanbao` 默认不直接绑定模型，而是继承 deepseek-harness 的宿主默认模型：

```yaml
agent-default-model:
  provider: <provider-id>
  model: <model-id>
```

模型 provider 通常配置在：

```text
~/.dsh/settings.yaml
```

如果设置了 `DSH_HOME`，则配置文件位于：

```text
$DSH_HOME/settings.yaml
```

### OpenAI 示例

在 deepseek-harness 启动目录的 `.env` 中配置：

```env
OPENAI_API_KEY=你的OpenAI API Key
```

在 `~/.dsh/settings.yaml` 中配置：

```yaml
llm-pi-ai:
  providers:
    openai:
      displayName: OpenAI
      apiKeyEnv: OPENAI_API_KEY
      api: openai-completions
      baseURL: https://api.openai.com/v1
      models:
        - id: gpt-4o-mini
          name: GPT-4o mini
          contextWindow: 128000
          maxTokens: 16384
          input:
            - text

agent-default-model:
  provider: openai
  model: gpt-4o-mini
```

### Claude 示例

在 deepseek-harness 启动目录的 `.env` 中配置：

```env
ANTHROPIC_API_KEY=你的Anthropic API Key
```

在 `~/.dsh/settings.yaml` 中配置：

```yaml
llm-pi-ai:
  providers:
    anthropic:
      displayName: Anthropic
      apiKeyEnv: ANTHROPIC_API_KEY
      api: anthropic-messages
      baseURL: https://api.anthropic.com
      models:
        - id: claude-3-5-sonnet-20241022
          name: Claude 3.5 Sonnet
          contextWindow: 200000
          maxTokens: 8192
          input:
            - text

agent-default-model:
  provider: anthropic
  model: claude-3-5-sonnet-20241022
```

### Ollama 示例

在 deepseek-harness 启动目录的 `.env` 中配置一个占位 key：

```env
OLLAMA_API_KEY=ollama
```

在 `~/.dsh/settings.yaml` 中配置：

```yaml
llm-pi-ai:
  providers:
    ollama:
      displayName: Ollama
      apiKeyEnv: OLLAMA_API_KEY
      api: openai-completions
      baseURL: http://127.0.0.1:11434/v1
      models:
        - id: qwen3.5
          name: Qwen3.5
          contextWindow: 32768
          maxTokens: 4096
          input:
            - text

agent-default-model:
  provider: ollama
  model: qwen3.5
```

也可以在 `cordis.patch.yml` 中给 `dsh-yuanbao` 显式指定模型，覆盖宿主默认模型：

```yaml
- insert:
    - id: dsh-yuanbao
      name: '@anxi78/dsh-yuanbao'
      config:
        provider: openai
        model: gpt-4o-mini
```

## 配置项

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `appKey` | string | `''` | 元宝 AppKey，默认读取 `YUANBAO_APP_KEY` |
| `appSecret` | string | `''` | 元宝 AppSecret，默认读取 `YUANBAO_APP_SECRET` |
| `token` | string | - | 预签名元宝 WebSocket token，默认读取 `YUANBAO_TOKEN` |
| `apiDomain` | string | `bot.yuanbao.tencent.com` | 元宝开放平台 API 域名 |
| `wsGatewayUrl` | string | `wss://bot-wss.yuanbao.tencent.com/wss/connection` | 元宝 WebSocket Gateway 地址 |
| `routeEnv` | string | - | 元宝路由环境 |
| `botId` | string | - | 已知元宝 bot id |
| `provider` | string | - | DSH LLM provider；为空时继承宿主默认模型 |
| `model` | string | - | DSH model；为空时继承宿主默认模型 |
| `preset` | string | - | Agent preset id |
| `cwd` | string | `process.cwd()` | Agent 工作目录 |
| `requireMention` | boolean | `true` | 群聊是否需要 @bot 才触发 |
| `directPrompt` | string | - | 私聊额外 system prompt |
| `groupPrompt` | string | - | 群聊额外 system prompt |
| `textChunkLimit` | number | `3000` | 单条出站消息最大字符数 |
| `sessionIdleTimeout` | number | `1800000` | 会话闲置超时，默认 30 分钟 |
| `sessionMode` | `per-peer` / `pinned` | `per-peer` | **本分支新增**：会话路由模式 |
| `pinnedSessionId` | string | `''` | **本分支新增**：pinned 模式下的目标会话 ID，留空回退 per-peer |
| `historyLimit` | number | `20` | **本分支新增**：群聊上下文条数，@bot 时带上最近 N 条；0 = 关闭 |
| `recallTrack` | boolean | `true` | **本分支新增**：群成员撤回消息时，把群聊历史里那条标记为「已撤回」（不发群通知） |
| `msgLogEnabled` | boolean | `true` | **本分支新增**：是否把收发消息写入 JSONL 日志（`~/.dsh/.yuanbao-msglog/`） |
| `atAllLimit` | number | `20` | **本分支新增**：@全体 最多 @ 多少人（0 = 不限制），超出按每批 20 人发送 |
| `floodEnabled` | boolean | `true` | **本分支新增**：是否允许刷屏引擎（`yuanbao_flood`） |
| `floodMaxCount` | number | `100` | **本分支新增**：单个刷屏任务的最大次数（硬上限 500） |
| `accounts` | array | `[]` | **本分支新增**：额外接入的元宝 bot 列表（`id` / `label` / `appKey` / `appSecret` / `token` / `botId` / `enabled`）；留空则只用顶层凭据 |
| `processingTimeoutMs` | number | `120000` | Agent 处理超时 |
| `maxReconnectAttempts` | number | `100` | WebSocket 最大重连次数 |
| `access.c2cMode` | `open` / `allowlist` / `disabled` | `open` | 私聊访问控制 |
| `access.c2cAllow` | string[] | `[]` | 私聊 allowlist |
| `access.groupMode` | `open` / `allowlist` / `disabled` | `open` | 群聊访问控制 |
| `access.groupAllow` | string[] | `[]` | 群聊 allowlist |
| `debug` | boolean | `false` | 调试模式 |

默认 bundle patch：

```yaml
- insert:
    - id: dsh-yuanbao
      name: '@anxi78/dsh-yuanbao'
      config:
        appKey: !!js process.env.YUANBAO_APP_KEY ?? ''
        appSecret: !!js process.env.YUANBAO_APP_SECRET ?? ''
        token: !!js process.env.YUANBAO_TOKEN ?? ''
        cwd: !!js process.env.DSH_YUANBAO_CWD ?? process.cwd()
        requireMention: true
        textChunkLimit: 3000
        sessionIdleTimeout: 1800000
```

## 内置命令

在元宝聊天窗口里直接敲 `/xxx`，命令由插件在入站层拦截，**不经过模型、不消耗 token、不进会话历史**（与 DSH 官方 `ctx.commands` 的定位一致）。群里发送仍需 @bot。

| 命令 | 别名 | 说明 |
|------|------|------|
| `/stop` | `/停止` `/yb-stop` | 中断当前会话正在跑的回复（`agent.cancel({kind:'user'})`），并顺带停掉当前 bot 的刷屏任务 |
| `/status` | `/状态` `/yb-status` | 会话状态：scope、sessionId、mode、事件数、是否排队、当前模型 |
| `/reset` | `/new` `/重置` `/yb-reset` | 重置会话：清空上下文与排队消息，下一条消息开新会话 |
| `/model` | `/模型` `/yb-model` | 查看当前模型路由（只读） |
| `/compact` | `/压缩` `/yb-compact` | 提示去 DSH Web 端压缩（IM 侧没有可靠的压缩调用入口） |
| `/help` | `/帮助` `/yb-help` | 命令列表 |

未注册的 `/xxx` 会原样交给 agent 处理（比如用户只是在聊文件路径），不会被拦截。

### 与 DSH 官方命令的对照

DSH 内置斜杠命令共 6 个（`/goal` `/plan` `/feedback` `/compact` `/permission` `/export`），它们依赖 Web/CLI 的交互面，IM 里只有 `/compact` 有对应入口（且明确降级为提示）。`/stop` 并非 DSH 官方命令，这里用的是它公开的取消语义：`agent.cancel(cause)`，`AgentCancelCause` 取 `{ kind: 'user' }`（见 `@deepseek-ai/dsh-session`）。

## 核心模块

```text
src/
├── index.ts                    # Cordis 插件入口
├── bridge.ts                   # Gateway / SessionManager / 出入站桥接
├── config.ts                   # 配置 Schema
├── types.ts                    # 全局类型定义
├── env-loader.ts               # 本地 .env 加载
├── logger.ts                   # 统一日志入口
├── inbound.ts                  # 元宝入站消息 → agent.followup()（含去重）
├── commands.ts                 # 内置命令
├── recall.ts                   # 撤回监控：回查原消息、发通知、记历史
├── msg-log.ts                  # JSONL 消息日志（~/.dsh/.yuanbao-msglog/）
├── flood.ts                    # 刷屏引擎：15 种文本变换 + 任务控制
├── gateway/                    # 元宝 Gateway 层
│   ├── index.ts                # WebSocket 生命周期与 push 分发
│   ├── auth.ts                 # appKey / appSecret 签票鉴权
│   ├── env.ts                  # User-Agent / 设备信息
│   └── protocol/               # WebSocket / protobuf 协议编解码
├── session/                    # 会话管理层
│   ├── manager.ts              # 元宝 peer → dsh Agent 映射
│   └── idle-evictor.ts         # 闲置回收
└── transport/                  # 出站传输层
    ├── sender.ts               # C2C / 群消息 / heartbeat 发送
    ├── outbound.ts             # session/event → 元宝消息
    ├── outbound-buffer.ts      # 流式输出缓冲
    ├── heartbeat.ts            # loading / 思考气泡心跳控制
    └── chunker.ts              # 文本切分
```

## 会话路由

元宝私聊或群聊会稳定映射到一个 dsh session：

```text
sessionKey = yuanbao:${accountId}:${scope}:${peerId}
sessionId  = sha256(sessionKey) 派生
```

解析策略：

```text
进程内复用 → 持久化恢复 → 全新创建
```

这样可以保证：

- 同一个元宝私聊用户上下文连续
- 同一个元宝群聊上下文连续
- dsh 重启后可恢复历史 session
- 不直接暴露元宝用户标识

### pinned 模式（本分支新增）

把 `sessionMode` 设为 `pinned` 并填上 `pinnedSessionId` 后，**所有群聊和私聊的消息都会路由到同一个会话**：

```text
sessionKey = yuanbao:${accountId}:pinned:${pinnedSessionId}
sessionId  = pinnedSessionId（直接使用，不再哈希）
```

使用场景：想让所有渠道的消息都汇总到一个"总控"会话里，由同一个 agent 上下文统一处理。

在「设置 → 元宝」里可以直接切换，会话列表从 DSH 实时读取，不用手填 UUID。

**留空 `pinnedSessionId` 会自动回退到 per-peer**，不会把所有消息塞进一个空会话。

## 设计原则

- **纯 Cordis 插件** — 不修改 deepseek-harness agent loop
- **通道适配独立** — 元宝协议转换在插件内完成，Agent runtime 仍由 dsh 管理
- **会话隔离** — 每个私聊 / 群聊独立映射 Agent session
- **模型继承** — 默认继承宿主 `agent-default-model`，也可显式配置 `provider` / `model`
- **流式缓冲** — 聚合 `assistant/chunk`，避免 IM 侧逐 token 刷屏
- **思考气泡** — 用元宝 heartbeat `RUNNING` / `FINISH` 驱动 loading 状态
- **安全默认** — 密钥只从环境变量读取，日志会对 secret / token 等字段脱敏

## 本地开发

```bash
# 安装依赖
pnpm install

# 构建
pnpm build

# watch
pnpm dev

# 本地安装到 web profile
dsh plugin --profile web add /path/to/dsh-yuanbao
dsh --profile web
```

## License

MIT
