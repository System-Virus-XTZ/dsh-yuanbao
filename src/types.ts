import type { Context } from '@deepseek-ai/cordis';
import type { ReplyHeartbeatController } from './transport/heartbeat.js';

export type ChatScope = 'c2c' | 'group';

export type Logger = {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
};

export type AccessMode = 'open' | 'allowlist' | 'disabled';

export type AccessControlConfig = {
  c2cMode: AccessMode;
  c2cAllow: string[];
  groupMode: AccessMode;
  groupAllow: string[];
};

/**
 * 一个额外接入的元宝 bot。
 *
 * 顶层 appKey/appSecret 描述「默认 bot」；`accounts` 里的每一项再开一条
 * 独立的 WebSocket 连接、独立会话空间。id 用于日志、工具和会话隔离，
 * 必须在整个 accounts 列表里唯一。
 */
export type YuanbaoAccountInput = {
  /** 稳定标识（小写字母/数字/短横线），用于会话 key 与日志 */
  id: string;
  /** 人类可读名称，缺省用 id */
  label?: string;
  appKey?: string;
  appSecret?: string;
  token?: string;
  botId?: string;
  /** false 时该账号不连接（配置保留） */
  enabled?: boolean;
};

export type YuanbaoDshConfig = {
  appKey: string;
  appSecret: string;
  token?: string;
  apiDomain: string;
  wsGatewayUrl: string;
  routeEnv?: string;
  botId?: string;
  provider?: string;
  model?: string;
  preset?: string;
  cwd: string;
  requireMention: boolean;
  directPrompt?: string;
  groupPrompt?: string;
  textChunkLimit: number;
  sessionIdleTimeout: number;
  /**
   * 会话路由模式：
   *   'per-peer'  按原版 —— 每个群聊/私聊各开一个独立会话
   *   'pinned'    所有消息都进 pinnedSessionId 指定的那个会话
   */
  sessionMode?: 'per-peer' | 'pinned';
  /** sessionMode='pinned' 时使用的会话 ID（形如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx） */
  pinnedSessionId?: string;
  /** 群聊上下文条数：@bot 时把最近 N 条群消息一起带给 agent。0 = 关闭 */
  historyLimit?: number;
  /** 群成员撤回消息时，是否把群聊历史里那条消息标记为「已撤回」（不发通知） */
  recallTrack?: boolean;
  /** 是否把收发消息写入 JSONL 消息日志（~/.dsh/.yuanbao-msglog/） */
  msgLogEnabled?: boolean;
  /** @全体 时最多 @ 多少人（0 = 不限制）；超出会分批发送 */
  atAllLimit?: number;
  /** 是否允许刷屏引擎（yuanbao_flood 工具） */
  floodEnabled?: boolean;
  /** 单个刷屏任务的最大发送次数 */
  floodMaxCount?: number;
  /**
   * 额外接入的元宝 bot 列表。
   *
   * 留空 = 只用顶层 appKey/appSecret 那一个 bot（原行为）。
   * 填了之后，每个账号各开一条连接，会话、队列、刷屏任务都按账号隔离。
   */
  accounts?: YuanbaoAccountInput[];
  processingTimeoutMs: number;
  maxReconnectAttempts: number;
  access: AccessControlConfig;
  debug: boolean;
};

export type YuanbaoLogInfoExt = {
  trace_id?: string;
};

export type ImMsgSeq = {
  msg_seq?: number;
  msg_id?: string;
  msgId?: string;
};

export enum EnumCLawMsgType {
  CLAW_MSG_UNKNOWN = 0,
  CLAW_MSG_GROUP = 1,
  CLAW_MSG_PRIVATE = 2,
}

export type YuanbaoMsgBodyElement = {
  msg_type: string;
  msg_content: {
    text?: string;
    uuid?: string;
    image_format?: number;
    data?: string;
    desc?: string;
    ext?: string;
    sound?: string;
    image_info_array?: Array<{ type?: number; size?: number; width?: number; height?: number; url?: string }>;
    index?: number;
    url?: string;
    file_size?: number;
    file_name?: string;
    ext_map?: Record<string, string>;
    [key: string]: unknown;
  };
};

export type YuanbaoInboundMessage = {
  callback_command?: string;
  from_account?: string;
  to_account?: string;
  sender_nickname?: string;
  group_id?: string;
  group_code?: string;
  group_name?: string;
  msg_seq?: number;
  msg_random?: number;
  msg_time?: number;
  msg_key?: string;
  msg_id?: string;
  msg_body?: YuanbaoMsgBodyElement[];
  cloud_custom_data?: string;
  event_time?: number;
  bot_owner_id?: string;
  recall_msg_seq_list?: ImMsgSeq[];
  claw_msg_type?: EnumCLawMsgType;
  private_from_group_code?: string;
  trace_id?: string;
  seq_id?: string;
};

export type ResolvedYuanbaoAccount = {
  accountId: string;
  /** 显示名（来自 accounts[].label），工具可用它选 bot */
  label?: string;
  enabled: boolean;
  configured: boolean;
  appKey?: string;
  appSecret?: string;
  apiDomain: string;
  wsGatewayUrl: string;
  token?: string;
  botId?: string;
  botOwnerId?: string;
  routeEnv?: string;
  wsMaxReconnectAttempts: number;
  config: YuanbaoDshConfig;
};

export type ReplyTarget = {
  scope: ChatScope;
  targetId: string;
  groupCode?: string;
  fromAccount?: string;
  refMsgId?: string;
  refFromAccount?: string;
  traceId?: string;
};

export type AgentSetup = (agentCtx: Context) => Promise<void> | void;

export type SessionEventLike = {
  type: string;
  seq?: number;
  data?: Record<string, unknown>;
  message?: {
    content?: Array<{ type: string; text?: string }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type DshAgent = {
  readonly id: string;
  readonly ctx: Context;
  /** Lifecycle state mirrored from `agent/status`: `idle` / `running`. */
  readonly status?: string;
  readonly session: {
    readonly id: string;
    readonly events?: readonly SessionEventLike[];
  };
  cancel(cause: { kind: string }): void;
  followup(message: unknown): void;
  whenIdle(): Promise<void>;
};

export type DshAgentHandle = {
  agent: DshAgent;
  dispose(): Promise<void>;
};

export type DshAgentRegistry = {
  get(sessionId: string): DshAgent | undefined;
  resume(options: {
    resumeSessionId: string;
    agentOptions?: { provider?: string; model?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
  create(options: {
    sessionId: string;
    meta?: { cwd?: string; parentSession?: string; seedLength?: number; agentPreset?: string };
    seed?: readonly unknown[];
    agentOptions?: { provider?: string; model?: string };
    setup?: AgentSetup;
  }): Promise<DshAgentHandle>;
};

export type AgentDefaultModelLike = {
  currentSelection(): { provider?: string; model?: string; reasoningEffort?: string };
};

export type AgentPresetsLike = {
  readonly defaultId: string;
  resolve(id?: string): Promise<{ id: string }>;
  mount(agentCtx: Context, id?: string): Promise<unknown>;
};

export type SessionRecord = {
  /** 这条会话属于哪个 bot 账号（多 bot 时用于找回对应的 sender） */
  accountId: string;
  sessionKey: string;
  sessionId: string;
  agent: DshAgent;
  handle: DshAgentHandle;
  replyTarget: ReplyTarget;
  scope: ChatScope;
  peerId: string;
  senderId: string;
  lastActivity: number;
  agentPreset?: string;
  replyHeartbeat?: ReplyHeartbeatController;
};
