import { getSignToken, clearTokenCache } from './auth.js';
import { decodeInboundMessage } from './protocol/biz-codec.js';
import { YuanbaoWsClient } from './protocol/client.js';
import type { WsAuthBindResult, WsClientState, WsPushEvent } from './protocol/types.js';
import type { Logger, ResolvedYuanbaoAccount, YuanbaoInboundMessage, YuanbaoMsgBodyElement } from '../types.js';
import type { LogSink } from '../logger.js';

export type GatewayDispatch = {
  msg: YuanbaoInboundMessage;
  isGroup: boolean;
  client: YuanbaoWsClient;
  account: ResolvedYuanbaoAccount;
};

export class YuanbaoGateway {
  private client: YuanbaoWsClient | undefined;
  /**
   * The account this gateway is bound to.
   *
   * Sign-token resolution writes `botId` into this object, so every sender that
   * needs the bot identity must share this instance rather than build its own:
   * a separately constructed account keeps `botId` undefined, and group sends
   * are then silently skipped for a missing `fromAccount`.
   */
  private activeAccount: ResolvedYuanbaoAccount | undefined;

  /**
   * @param initialAccount - 该网关绑定的账号。bridge 为每个 bot 各建一个网关，
   *   因此账号由外部构造后传入，而不是在 start() 里从 config 现推。
   */
  constructor(
    initialAccount: ResolvedYuanbaoAccount,
    private readonly logger: Logger,
    private readonly logSink: LogSink,
    private readonly onDispatch: (event: GatewayDispatch) => void,
  ) {
    this.activeAccount = initialAccount;
  }

  /** The resolved account, available after `start()`. */
  get account(): ResolvedYuanbaoAccount | undefined {
    return this.activeAccount;
  }

  async start(): Promise<YuanbaoWsClient | undefined> {
    const account = this.activeAccount;
    if (!account) return undefined;
    this.logger.info(`gateway start [${account.accountId}]; configured=${account.configured}; ws=${account.wsGatewayUrl}`);
    if (!account.enabled || !account.configured) {
      this.logger.warn(`channel inactive [${account.accountId}]: missing YUANBAO_APP_KEY/YUANBAO_APP_SECRET or YUANBAO_TOKEN`);
      return undefined;
    }

    const auth = await this.resolveAuth(account);
    this.logger.info(`Yuanbao WS state: connecting; botId=${auth.uid || 'pending'}`);
    let client: YuanbaoWsClient;
    client = new YuanbaoWsClient({
      connection: {
        gatewayUrl: account.wsGatewayUrl,
        auth,
      },
      config: {
        maxReconnectAttempts: account.wsMaxReconnectAttempts,
      },
      callbacks: {
        onReady: data => this.onReady(account, data),
        onDispatch: pushEvent => this.handlePush(account, client, pushEvent),
        onStateChange: state => this.onStateChange(state),
        onError: error => this.logger.error(`WebSocket error: ${error.message}`),
        onClose: (code, reason) => this.logger.info(`WebSocket closed: code=${code}, reason=${reason}`),
        onKickout: data => this.logger.warn(`Yuanbao gateway kickout: status=${data.status}, reason=${data.reason}`),
        onAuthFailed: async code => {
          this.logger.warn(`Yuanbao auth failed: code=${code}, refreshing token`);
          clearTokenCache(account.accountId);
          const tokenData = await getSignToken(account, this.logger);
          if (tokenData.bot_id) account.botId = tokenData.bot_id;
          return {
            bizId: 'ybBot',
            uid: tokenData.bot_id || account.botId || '',
            source: tokenData.source || 'bot',
            token: tokenData.token,
            routeEnv: account.routeEnv,
          };
        },
      },
      log: this.logSink,
    });

    this.client = client;
    client.connect();
    return client;
  }

  stop(): void {
    this.client?.disconnect();
    this.client = undefined;
  }

  getClient(): YuanbaoWsClient | undefined {
    return this.client;
  }

  private async resolveAuth(account: ResolvedYuanbaoAccount) {
    const tokenData = await getSignToken(account, this.logger);
    if (tokenData.bot_id) account.botId = tokenData.bot_id;
    return {
      bizId: 'ybBot',
      uid: tokenData.bot_id || account.botId || '',
      source: tokenData.source || 'bot',
      token: tokenData.token,
      routeEnv: account.routeEnv,
    };
  }

  /**
   * Sign-token credentials shaped for HTTP callers (media upload).
   * Shares the token cache with the WebSocket auth path so a refresh is not
   * performed twice for the same account.
   */
  async httpAuth(account: ResolvedYuanbaoAccount): Promise<{ botId: string; token: string; source: string }> {
    const auth = await this.resolveAuth(account);
    return { botId: auth.uid, token: auth.token, source: auth.source };
  }

  private onReady(account: ResolvedYuanbaoAccount, data: WsAuthBindResult): void {
    this.logger.info(`Yuanbao WS ready: connectId=${data.connectId}`);
    this.logger.info(`[${account.accountId}] Yuanbao WS ready: connectId=${data.connectId}`);
  }

  private onStateChange(state: WsClientState): void {
    this.logger.info(`Yuanbao WS state: ${state}`);
    this.logger.info(`Yuanbao WS state: ${state}`);
  }

  private handlePush(account: ResolvedYuanbaoAccount, client: YuanbaoWsClient, pushEvent: WsPushEvent): void {
    this.logger.info(`gateway dispatch received: cmd=${pushEvent.cmd ?? ''}; module=${pushEvent.module ?? ''}; type=${pushEvent.type ?? ''}; msgId=${pushEvent.msgId ?? ''}; raw=${pushEvent.rawData?.length ?? 0}; conn=${pushEvent.connData?.length ?? 0}; content=${typeof pushEvent.content === 'string' ? pushEvent.content.length : 0}`);
    const converted = wsPushToInboundMessage(pushEvent, this.logger);
    if (!converted) {
      this.logger.warn('gateway dispatch dropped: decode failed');
      return;
    }
    this.logger.info(`gateway dispatch decoded: chat=${converted.chatType}; from=${converted.msg.from_account ?? ''}; to=${converted.msg.to_account ?? ''}; group=${converted.msg.group_code ?? ''}; body=${converted.msg.msg_body?.length ?? 0}; callback=${converted.msg.callback_command ?? ''}`);
    // Isolate the downstream handler: a throw here would propagate back into the
    // WebSocket frame loop and kill every subsequent inbound message.
    try {
      this.onDispatch({ msg: converted.msg, isGroup: converted.chatType === 'group', client, account });
    } catch (error) {
      this.logger.error(`gateway dispatch handler failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
  }
}

type InboundResult = { msg: YuanbaoInboundMessage; chatType: 'c2c' | 'group' };

function parsePushContentToMsgBody(content: unknown): YuanbaoMsgBodyElement[] | undefined {
  if (typeof content !== 'string' || !content.trim()) return undefined;
  try {
    const parsed = JSON.parse(content) as { msg_body?: YuanbaoMsgBodyElement[]; text?: string };
    if (Array.isArray(parsed.msg_body)) return parsed.msg_body;
    if (parsed.text) return [{ msg_type: 'TIMTextElem', msg_content: { text: parsed.text } }];
  } catch {
    return [{ msg_type: 'TIMTextElem', msg_content: { text: content } }];
  }
  return undefined;
}

function inferChatType(msg: Record<string, unknown>): 'c2c' | 'group' {
  if (msg.group_code) return 'group';
  const cmd = msg.callback_command as string | undefined;
  if (cmd?.startsWith('Group.')) return 'group';
  return 'c2c';
}

function hasValidMsgFields(msg: Record<string, unknown>): boolean {
  return Boolean(msg.callback_command || msg.from_account || msg.msg_body);
}

function decodeFromProtobuf(rawData: Uint8Array, pushType: string, logger?: Logger): InboundResult | null {
  const decoded = decodeInboundMessage(rawData) as Record<string, unknown> | null;
  if (!decoded || !hasValidMsgFields(decoded)) return null;
  logger?.debug(`WS push decoded from protobuf: type=${pushType}`);
  return { msg: decoded as YuanbaoInboundMessage, chatType: inferChatType(decoded) };
}

function decodeFromRawDataJson(rawData: Uint8Array, pushType: string, logger?: Logger): InboundResult | null {
  try {
    const rawJson = JSON.parse(new TextDecoder().decode(rawData)) as Record<string, unknown>;
    if (!rawJson || !hasValidMsgFields(rawJson)) return null;
    if (!rawJson.trace_id) rawJson.trace_id = (rawJson.log_ext as { trace_id?: string } | undefined)?.trace_id;
    logger?.debug(`WS push decoded from json: type=${pushType}`);
    return { msg: rawJson as YuanbaoInboundMessage, chatType: inferChatType(rawJson) };
  } catch {
    return null;
  }
}

function decodeFromContent(pushEvent: WsPushEvent): InboundResult | null {
  let parsedContent: Record<string, unknown> = {};
  try {
    parsedContent = JSON.parse(pushEvent.content as string) as Record<string, unknown>;
  } catch {
    parsedContent = {};
  }

  const msgBody = parsePushContentToMsgBody(pushEvent.content);
  // 撤回事件没有 msg_body（只有 recall_msg_seq_list），不能因为解析不到
  // 正文就把它丢掉，否则撤回监控永远收不到事件。
  const isRecall = /recall/i.test(String(parsedContent.callback_command ?? ''));
  if (!msgBody && !isRecall) return null;

  const recallList = (parsedContent.recall_msg_seq_list ?? parsedContent.MsgSeqList) as
    | Array<{ msg_seq?: number; msg_id?: string; msgId?: string }>
    | undefined;

  const chatType = (parsedContent.group_code ?? parsedContent.GroupId) ? 'group' : 'c2c';
  const logExt = parsedContent.log_ext as { trace_id?: string } | undefined;
  return {
    msg: {
      // 保留平台给的原始 callback_command：网关下游要靠它区分普通消息、
      // 撤回事件等，硬编码成 CallbackAfterSendMsg 会让撤回事件看起来像普通消息。
      callback_command: (parsedContent.callback_command as string | undefined)
        ?? (chatType === 'group' ? 'Group.CallbackAfterSendMsg' : 'C2C.CallbackAfterSendMsg'),
      from_account: parsedContent.from_account as string | undefined,
      to_account: parsedContent.to_account as string | undefined,
      group_code: (parsedContent.group_code ?? parsedContent.GroupId) as string | undefined,
      group_name: parsedContent.group_name as string | undefined,
      sender_nickname: (parsedContent.sender_nickname ?? parsedContent.Operator_Account) as string | undefined,
      msg_body: msgBody ?? [],
      msg_key: parsedContent.msg_key as string | undefined,
      msg_id: parsedContent.msg_id as string | undefined,
      msg_seq: parsedContent.msg_seq as number | undefined,
      msg_time: parsedContent.msg_time as number | undefined,
      trace_id: logExt?.trace_id ?? (parsedContent.trace_id as string | undefined),
      seq_id: parsedContent.seq_id as string | undefined,
      ...(Array.isArray(recallList) ? { recall_msg_seq_list: recallList } : {}),
    },
    chatType,
  };
}

export function wsPushToInboundMessage(pushEvent: WsPushEvent, logger?: Logger): InboundResult | null {
  logger?.info(`decode push: cmd=${pushEvent.cmd ?? ''}; module=${pushEvent.module ?? ''}; type=${pushEvent.type ?? ''}; raw=${pushEvent.rawData?.length ?? 0}; conn=${pushEvent.connData?.length ?? 0}; content=${typeof pushEvent.content === 'string' ? pushEvent.content.length : 0}`);
  if (pushEvent.connData && pushEvent.connData.length > 0) {
    const result = decodeFromProtobuf(pushEvent.connData, String(pushEvent.type ?? 'connData'), logger);
    if (result) return result;
  }

  if (pushEvent.rawData && pushEvent.rawData.length > 0) {
    const pushType = String(pushEvent.type ?? 'rawData');
    const result = decodeFromProtobuf(pushEvent.rawData, pushType, logger)
      ?? decodeFromRawDataJson(pushEvent.rawData, pushType, logger);
    if (result) return result;
    logger?.warn(`WS push decode failed: type=${pushType}`);
  }

  if (pushEvent.content) return decodeFromContent(pushEvent);
  return null;
}
