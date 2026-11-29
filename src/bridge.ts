import type { Context } from '@deepseek-ai/cordis';
import type { DshAgentRegistry, Logger, ResolvedYuanbaoAccount, YuanbaoDshConfig } from './types.js';
import { createLog, type LogSink } from './logger.js';
import { YuanbaoGateway } from './gateway/index.js';
import { SessionManager } from './session/manager.js';
import { YuanbaoSender } from './transport/sender.js';
import { createOutboundHandler } from './transport/outbound.js';
import type { MediaStore } from './transport/outbound.js';
import { handleInbound } from './inbound.js';
import type { AttachmentStoreLike } from './media.js';
import { registerSendMediaTool, type AccountRuntime } from './tools.js';
import { createServiceReader, type ServiceReader } from './services.js';
import { FloodEngine } from './flood.js';

/**
 * 多 bot 桥接
 * ==========
 * 每个账号一条独立 WS 连接 + 独立 sender/FloodEngine，但**共用**一个
 * SessionManager：
 *
 *   account A ── gateway A ── sender A ─┐
 *                                       ├── 共享会话/上下文（按群/私聊聚合）
 *   account B ── gateway B ── sender B ─┘
 *
 * 也就是说：同一个群里 A、B 两个 bot 收到的消息进同一个 agent 会话，
 * 历史与撤回记录也共享；账号只决定「这条回复从哪个 bot 发出去」。
 * 需要指定用哪个 bot 发消息时，工具接受 `bot` 参数。
 */
export class YuanbaoDshBridge {
  private readonly gateways = new Map<string, YuanbaoGateway>();
  private readonly runtimes = new Map<string, AccountRuntime>();
  /** 所有账号共享的会话管理器。 */
  private manager: SessionManager | undefined;
  private disposeOutbound: (() => void) | undefined;
  private readonly services: ServiceReader;
  private readonly logger: Logger;

  constructor(
    private readonly ctx: Context,
    private readonly agents: DshAgentRegistry,
    private readonly config: YuanbaoDshConfig,
    private readonly logSink: LogSink,
  ) {
    this.logger = createLog('bridge', logSink);
    this.services = createServiceReader(ctx, m => this.logger.warn(m));
  }

  async start(): Promise<void> {
    const sessionLogger = createLog('session', this.logSink);
    const inboundLogger = createLog('inbound', this.logSink);
    const senderLogger = createLog('sender', this.logSink);
    const outboundLogger = createLog('outbound', this.logSink);
    const gatewayLogger = createLog('gateway', this.logSink);

    const accounts = this.resolveAccounts();
    this.logger.info(
      `bridge start; accounts=${accounts.length} [${accounts
        .map(a => `${a.accountId}:${a.enabled ? (a.configured ? 'configured' : 'no-credentials') : 'disabled'}`)
        .join(', ')}]`,
    );

    // 所有账号共享一个会话管理器：会话 key 里不带账号
    const manager = new SessionManager(this.ctx, this.agents, this.config, sessionLogger);
    this.manager = manager;

    for (const account of accounts) {
      const accountId = account.accountId;
      if (!account.enabled) {
        this.logger.info(`account skipped (disabled): ${accountId}`);
        continue;
      }

      let gateway: YuanbaoGateway | undefined;
      gateway = new YuanbaoGateway(account, gatewayLogger, this.logSink, ({ msg, isGroup, account: dispatchAccount }) => {
        // 运行时按账号查：回调是在连接建立之后触发的，此时表已填好
        const runtime = this.runtimes.get(dispatchAccount.accountId);
        if (!runtime) {
          this.logger.warn(`inbound dropped: account runtime not ready; account=${dispatchAccount.accountId}`);
          return;
        }
        void handleInbound({
          msg,
          isGroup,
          manager,
          sender: runtime.sender,
          config: this.config,
          logger: inboundLogger,
          attachments: this.attachmentStore(),
          flood: runtime.flood,
          accountId: dispatchAccount.accountId,
        }).catch(error => {
          this.logger.error(`handle inbound failed: account=${dispatchAccount.accountId}; ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        });
      });
      this.gateways.set(accountId, gateway);

      let client;
      try {
        client = await gateway.start();
      } catch (error) {
        // 一个账号鉴权失败不能拖垮其他账号
        this.logger.error(`account failed to start: ${accountId}; ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!client) {
        this.logger.warn(`account not connected (missing credentials): ${accountId}`);
        continue;
      }

      // 复用 gateway 解析出的 account：签票时会往这个对象上写 botId
      const resolved = gateway.account ?? account;
      const sender = new YuanbaoSender(client, resolved, senderLogger, a => gateway!.httpAuth(a), this.config);
      const flood = new FloodEngine(sender, this.config, senderLogger);
      this.runtimes.set(accountId, { accountId, ...(resolved.label ? { label: resolved.label } : {}), sender, flood });
      this.logger.info(`account connected: ${accountId}; botId=${resolved.botId ?? '(pending)'}`);
    }

    const defaultRuntime = this.runtimes.values().next().value as AccountRuntime | undefined;
    if (!defaultRuntime) {
      this.logger.warn('no Yuanbao account connected; agent tools not registered');
      return;
    }

    // 工具只注册一次；默认用「最后收到消息的那个 bot」，也支持显式指定 bot
    void registerSendMediaTool(this.ctx, () => ({
      resolveSession: sessionId => this.resolveSession(sessionId),
      findRuntime: ref => this.findRuntime(ref),
      listRuntimes: () => [...this.runtimes.values()],
      defaultRuntime,
      logger: senderLogger,
      cwd: this.config.cwd || process.cwd(),
      atAllLimit: this.config.atAllLimit ?? 20,
    })).catch(error => {
      this.logger.warn(`send media tool registration failed: ${error instanceof Error ? error.message : String(error)}`);
    });

    // 出站：session/event 只带 sessionId；sender 按会话最后活跃的 bot 选，
    // 该 bot 恰好断线时退回默认账号，避免把回复丢掉。
    const outboundHandler = createOutboundHandler(
      sessionId => this.resolveRecord(sessionId),
      record => this.runtimes.get(record.accountId)?.sender ?? defaultRuntime.sender,
      this.config,
      outboundLogger,
      this.attachmentStore() as MediaStore | undefined,
    );
    const dispose = (this.ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void): void | (() => void) })
      .on('session/event', outboundHandler as (...args: unknown[]) => void);
    this.disposeOutbound = typeof dispose === 'function' ? dispose : undefined;
  }

  async stop(): Promise<void> {
    this.disposeOutbound?.();
    this.disposeOutbound = undefined;

    // 先停刷屏任务：插件卸载后它们的定时器仍会尝试发送
    for (const runtime of this.runtimes.values()) {
      runtime.flood?.cancelAll();
    }
    this.runtimes.clear();

    for (const gateway of this.gateways.values()) {
      gateway.stop();
    }
    this.gateways.clear();

    await this.manager?.disposeAll();
    this.manager = undefined;
  }

  /**
   * 解析要连接的账号列表。
   *
   * 规则：
   *   · `accounts` 为空 → 只有顶层 appKey/appSecret 那个默认账号（原行为）
   *   · `accounts` 非空 → 额外的每个都接入；顶层凭据也配了的话，default 账号一并接入
   *   · id 必须唯一，重复的直接跳过并告警（stderr 比静默覆盖好排查）
   */
  private resolveAccounts(): ResolvedYuanbaoAccount[] {
    return resolveAccountList(this.config, this.logger);
  }

  /** 按 sessionId 找会话记录（会话是共享的，只查一个 manager）。 */
  private resolveRecord(sessionId: string | undefined): ReturnType<SessionManager['findBySessionId']> {
    if (!sessionId || !this.manager) return undefined;
    return this.manager.findBySessionId(sessionId);
  }

  /**
   * 会话记录 + 该会话最后活跃账号的运行时。
   *
   * `record.accountId` 会在每次收到消息时更新为「投递这条消息的 bot」，
   * 所以回复默认从用户刚对话的那个 bot 发出去。
   */
  private resolveSession(
    sessionId: string | undefined,
  ): { runtime: AccountRuntime; record: NonNullable<ReturnType<SessionManager['findBySessionId']>> } | undefined {
    const record = this.resolveRecord(sessionId);
    if (!record) return undefined;
    const runtime = this.runtimes.get(record.accountId) ?? this.defaultRuntime();
    if (!runtime) return undefined;
    return { runtime, record };
  }

  /** 按 accountId 或 label 找账号；用于工具的 `bot` 参数。 */
  private findRuntime(ref: string): AccountRuntime | undefined {
    const key = (ref ?? '').trim().toLowerCase();
    if (!key) return undefined;
    const exact = this.runtimes.get(key);
    if (exact) return exact;
    for (const runtime of this.runtimes.values()) {
      if ((runtime.label ?? '').trim().toLowerCase() === key) return runtime;
    }
    return undefined;
  }

  private defaultRuntime(): AccountRuntime | undefined {
    return this.runtimes.values().next().value as AccountRuntime | undefined;
  }

  /**
   * Resolve the DSH attachment store for persisting inbound media.
   *
   * `attachments` is deliberately not declared in `inject`: that would make it a
   * hard dependency and the whole plugin would fail to load wherever the store
   * is absent. Media support is optional, so it must degrade instead.
   *
   * Resolved lazily on every inbound message: some services are provided only
   * after plugin load, and a snapshot taken in apply() would stay undefined.
   */
  private attachmentStore(): AttachmentStoreLike | undefined {
    const store = this.services.get('attachments') as AttachmentStoreLike | undefined;

    // 诊断：附件服务到底能不能取到。
    // 取不到时媒体功能整体降级（只发文字），所以要能一眼看出原因。
    if (!store) {
      this.logger.warn('attachment store missing: service "attachments" not resolvable');
      return undefined;
    }
    const hasSaveImage = typeof (store as { saveImage?: unknown }).saveImage === 'function';
    const hasSaveFile = typeof (store as { saveFile?: unknown }).saveFile === 'function';
    if (!hasSaveImage || !hasSaveFile) {
      this.logger.warn(`attachment store incomplete: saveImage=${hasSaveImage}; saveFile=${hasSaveFile}; keys=${Object.keys(store as object).join(',')}`);
      return undefined;
    }
    return store;
  }
}

/**
 * 把配置展开成「要连接的账号清单」。
 *
 * 规则：
 *   · `accounts` 为空 → 只有顶层 appKey/appSecret 那个默认账号（原行为）
 *   · `accounts` 非空 → 每个都接入；顶层凭据也配了的话，default 一并接入
 *   · id 必须唯一；重复/空 id 跳过并告警（静默覆盖会让排查变成猜谜）
 *
 * 导出是为了能单测：bridge.start() 会真的去连 WebSocket。
 */
export function resolveAccountList(
  config: YuanbaoDshConfig,
  logger: Pick<Logger, 'warn'>,
): ResolvedYuanbaoAccount[] {
  const shared = {
    apiDomain: config.apiDomain,
    wsGatewayUrl: config.wsGatewayUrl,
    routeEnv: config.routeEnv,
    wsMaxReconnectAttempts: config.maxReconnectAttempts,
    config,
  };

  const inputs = config.accounts ?? [];
  const accounts: ResolvedYuanbaoAccount[] = [];
  const seen = new Set<string>();

  const defaultToken = config.token?.trim();
  const defaultConfigured = Boolean(defaultToken || (config.appKey && config.appSecret));
  // 没配 accounts 时保持原行为：即使没凭据也建默认账号，让 gateway 打出
  // “channel inactive” 的明确警告。
  if (defaultConfigured || inputs.length === 0) {
    accounts.push({
      accountId: 'default',
      enabled: true,
      configured: defaultConfigured,
      appKey: config.appKey || undefined,
      appSecret: config.appSecret || undefined,
      token: defaultToken || undefined,
      botId: config.botId || undefined,
      ...shared,
    });
    seen.add('default');
  }

  for (const input of inputs) {
    const id = (input.id ?? '').trim();
    if (!id) {
      logger.warn('account skipped: missing id');
      continue;
    }
    if (seen.has(id)) {
      logger.warn(`account skipped: duplicate id "${id}"`);
      continue;
    }
    seen.add(id);
    const token = input.token?.trim();
    accounts.push({
      accountId: id,
      ...(input.label ? { label: input.label } : {}),
      enabled: input.enabled !== false,
      configured: Boolean(token || (input.appKey && input.appSecret)),
      appKey: input.appKey || undefined,
      appSecret: input.appSecret || undefined,
      token: token || undefined,
      botId: input.botId || undefined,
      ...shared,
    });
  }

  return accounts;
}
