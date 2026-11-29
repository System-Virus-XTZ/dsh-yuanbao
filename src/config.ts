import Schema from '@deepseek-ai/schemastery';
import type { YuanbaoDshConfig } from './types.js';

// 注：schemastery 新版本把 Schema 的默认值类型改成了 SchemaOutput<T>，
// 与手写的 YuanbaoDshConfig 不再直接兼容（appKey 变成
// string | Volatile<string> | undefined），直接标注会报 TS2322。
// 这里先构建对象，再断言成目标类型 —— 运行期结构是对的。
const schemaObject = Schema.object({
  appKey: Schema.string().default('').description('Yuanbao App Key'),
  appSecret: Schema.string().default('').description('Yuanbao App Secret'),
  token: Schema.string().description('Pre-signed Yuanbao WebSocket token'),
  apiDomain: Schema.string().default('bot.yuanbao.tencent.com').description('Yuanbao API domain'),
  wsGatewayUrl: Schema.string().default('wss://bot-wss.yuanbao.tencent.com/wss/connection').description('Yuanbao WebSocket gateway URL'),
  routeEnv: Schema.string().description('Yuanbao route environment'),
  botId: Schema.string().description('Known Yuanbao bot id'),
  provider: Schema.string().description('DSH LLM provider name'),
  model: Schema.string().description('DSH model name'),
  preset: Schema.string().description('Agent preset id'),
  cwd: Schema.string().default('/').description('Agent working directory'),
  requireMention: Schema.boolean().default(true).description('Require mention in group chats'),
  directPrompt: Schema.string().description('Extra system prompt for direct chats'),
  groupPrompt: Schema.string().description('Extra system prompt for group chats'),
  textChunkLimit: Schema.number().default(3000).description('Maximum chars per outbound message'),
  sessionIdleTimeout: Schema.number().default(30 * 60 * 1000).description('Idle session eviction timeout in ms'),
  sessionMode: Schema.union(['per-peer', 'pinned'])
    .default('per-peer')
    .description('会话路由模式：per-peer = 每个群聊/私聊各开一个会话（原版行为）；pinned = 所有消息都进下面指定的那个会话'),
  pinnedSessionId: Schema.string()
    .default('')
    .description('sessionMode=pinned 时使用的会话 ID（在 DSH 会话列表里能看到，形如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx）。留空则回退到 per-peer'),
  historyLimit: Schema.number()
    .default(20)
    .description('群聊上下文条数：@bot 时把最近 N 条群消息一起带给 agent。设为 0 关闭'),
  recallTrack: Schema.boolean()
    .default(true)
    .description('群成员撤回消息时，把群聊历史上对应的那条消息标记为「已撤回」（不往群里发通知）'),
  msgLogEnabled: Schema.boolean()
    .default(true)
    .description('把收发消息写入 JSONL 消息日志（~/.dsh/.yuanbao-msglog/YYYY-MM-DD.jsonl）'),
  atAllLimit: Schema.number()
    .default(20)
    .description('@全体 时最多 @ 多少人（0 = 不限制），超出按每批 20 人发送'),
  floodEnabled: Schema.boolean()
    .default(true)
    .description('是否允许刷屏引擎（yuanbao_flood 工具）：把一条文本按 15 种风格反复发送'),
  floodMaxCount: Schema.number()
    .default(100)
    .description('单个刷屏任务的最大发送次数（硬上限 500）'),
  accounts: Schema.array(Schema.object({
    id: Schema.string().required().description('稳定标识，用于会话隔离与日志（建议小写字母/数字/短横线）'),
    label: Schema.string().description('显示名（可选）'),
    appKey: Schema.string().default('').description('该账号的 AppKey'),
    appSecret: Schema.string().default('').description('该账号的 AppSecret'),
    token: Schema.string().description('预签名 token（可选）'),
    botId: Schema.string().description('已知 bot id（可选）'),
    enabled: Schema.boolean().default(true).description('false 时该账号不连接'),
  }))
    .default([])
    .description('额外接入的元宝 bot；留空则只用顶层 appKey/appSecret 那一个'),
  processingTimeoutMs: Schema.number().default(120000).description('Agent processing timeout in ms'),
  maxReconnectAttempts: Schema.number().default(100).description('Maximum WebSocket reconnect attempts'),
  access: Schema.object({
    c2cMode: Schema.union(['open', 'allowlist', 'disabled']).default('open'),
    c2cAllow: Schema.array(Schema.string()).default([]),
    groupMode: Schema.union(['open', 'allowlist', 'disabled']).default('open'),
    groupAllow: Schema.array(Schema.string()).default([]),
  }).default({
    c2cMode: 'open',
    c2cAllow: [],
    groupMode: 'open',
    groupAllow: [],
  }).description('Channel-level access control'),
  debug: Schema.boolean().default(false),
});

export const ConfigSchema = schemaObject as unknown as Schema<YuanbaoDshConfig>;
