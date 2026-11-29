import type { YuanbaoWsClient } from '../gateway/protocol/client.js';
import type { WsHeartbeatValue } from '../gateway/protocol/types.js';
import { WS_HEARTBEAT_GROUP_DISSOLVED_CODE } from '../gateway/protocol/types.js';
import type { Logger, ReplyTarget, ResolvedYuanbaoAccount, YuanbaoDshConfig, YuanbaoMsgBodyElement } from '../types.js';
import { buildMediaMessageBody, type HttpAuth } from '../outbound-media.js';
import { buildStickerMsgBody, findSticker } from '../stickers.js';
import { recordMessage } from '../msg-log.js';

/** A resolved @mention target. */
export type MentionTarget = {
  /** Opaque platform user id (not a nickname). */
  userId: string;
  /** Display name rendered as `@名字`; falls back to the id. */
  name?: string;
};

/**
 * Build the `TIMCustomElem` that renders as an @mention.
 *
 * `elem_type: 1002` is the platform's mention marker; the same shape is used by
 * the reference implementations and is what the inbound decoder reads back.
 */
export function buildMentionElement(userId: string, displayName?: string): YuanbaoMsgBodyElement {
  const name = (displayName ?? '').trim() || userId;
  return {
    msg_type: 'TIMCustomElem',
    msg_content: {
      data: JSON.stringify({ elem_type: 1002, text: `@${name}`, user_id: userId }),
    },
  };
}

export class YuanbaoSender {
  constructor(
    private readonly client: YuanbaoWsClient,
    private readonly account: ResolvedYuanbaoAccount,
    private readonly logger: Logger,
    /** Resolves HTTP auth headers; required only for media uploads. */
    private readonly resolveAuth?: (account: ResolvedYuanbaoAccount) => Promise<HttpAuth>,
    /** Channel config; used only to honour msgLogEnabled for the outbound log. */
    private readonly config?: YuanbaoDshConfig,
  ) {}

  async sendText(target: ReplyTarget, text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.logger.info(`sender sendText: target=${target.scope}:${target.targetId}; chars=${trimmed.length}`);
    const result = await this.sendRaw(target, [{ msg_type: 'TIMTextElem', msg_content: { text: trimmed } }]);
    if (!result.ok) {
      // Surface the failure: a silently dropped reply looks like the bot is
      // ignoring the user, which is the hardest kind of bug to diagnose.
      this.logger.error(`send text failed: target=${target.scope}:${target.targetId}; ${result.error ?? 'unknown error'}`);
    }
  }

  /**
   * Upload a local file and send it as an image or file message.
   * Returns false when the media path is unavailable, so callers can fall back
   * to a text message instead of losing the reply entirely.
   */
  async sendMedia(
    target: ReplyTarget,
    filePath: string,
    data: Uint8Array,
    displayName?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.resolveAuth) {
      this.logger.warn(`send media skipped: HTTP auth resolver unavailable; path=${filePath}`);
      return false;
    }
    try {
      const msgBody = await buildMediaMessageBody({
        deps: {
          account: this.account,
          logger: this.logger,
          resolveAuth: this.resolveAuth,
          ...(signal ? { signal } : {}),
        },
        filePath,
        data,
        ...(displayName ? { displayName } : {}),
      });
      const result = await this.sendRaw(target, msgBody);
      if (!result.ok) {
        this.logger.warn(`send media transport failed: path=${filePath}; ${result.error ?? 'unknown error'}`);
        return false;
      }
      this.logger.info(`sender sendMedia: target=${target.scope}:${target.targetId}; kind=${msgBody[0]?.msg_type ?? 'unknown'}`);
      return true;
    } catch (error) {
      this.logger.warn(`send media failed: path=${filePath}; ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Send a sticker by id or exact name.
   * Returns false when the reference matches nothing, so the caller can reply
   * with text instead of silently sending nothing.
   */
  async sendSticker(target: ReplyTarget, ref: string): Promise<boolean> {
    const sticker = findSticker(ref);
    if (!sticker) {
      this.logger.warn(`send sticker skipped: no sticker matches "${ref}"`);
      return false;
    }
    this.logger.info(`sender sendSticker: target=${target.scope}:${target.targetId}; id=${sticker.stickerId}; name=${sticker.name}`);
    const result = await this.sendRaw(target, buildStickerMsgBody(sticker));
    if (!result.ok) {
      this.logger.warn(`send sticker failed: id=${sticker.stickerId}; ${result.error ?? 'unknown error'}`);
    }
    return result.ok;
  }

  /**
   * Send a group message that @mentions one or more members.
   *
   * The platform encodes a mention as `TIMCustomElem` whose `data` is a JSON
   * string `{"elem_type":1002,"text":"@昵称","user_id":"<id>"}`; the readable
   * text rides in a following `TIMTextElem`. Sending only the custom element
   * makes the message invisible on some clients, so the text element is
   * appended whenever there is anything to say.
   */
  async sendTextWithMentions(
    target: ReplyTarget,
    text: string,
    mentions: MentionTarget[],
  ): Promise<{ ok: boolean; error?: string }> {
    if (target.scope !== 'group') {
      return { ok: false, error: '@mention is only supported in group chats' };
    }
    const body: YuanbaoMsgBodyElement[] = [];
    const seen = new Set<string>();
    for (const mention of mentions) {
      const userId = (mention.userId ?? '').trim();
      if (!userId || seen.has(userId)) continue;
      seen.add(userId);
      body.push(buildMentionElement(userId, mention.name));
    }
    const trimmed = (text ?? '').trim();
    if (trimmed) {
      body.push({ msg_type: 'TIMTextElem', msg_content: { text: trimmed } });
    }
    if (body.length === 0) {
      return { ok: false, error: 'nothing to send: no mention and no text' };
    }
    this.logger.info(`sender sendTextWithMentions: target=${target.scope}:${target.targetId}; mentions=${seen.size}; chars=${trimmed.length}`);
    const result = await this.sendRaw(target, body);
    if (!result.ok) {
      this.logger.warn(`send message with mentions failed: ${result.error ?? 'unknown error'}`);
    }
    return result;
  }

  /**
   * Resolve user references (id or nickname) to mention targets.
   *
   * A group member list lookup is required: nicknames are the only thing a
   * model sees in history, while the protocol addresses people by opaque id.
   * Exact id and exact nickname win; a unique substring match is accepted as a
   * convenience, and ambiguous references are reported instead of guessed.
   */
  async resolveMentions(
    groupCode: string,
    refs: string[],
  ): Promise<{ resolved: MentionTarget[]; missing: string[]; ambiguous: string[] }> {
    const wanted = refs.map(r => (r ?? '').trim()).filter(Boolean);
    if (wanted.length === 0) return { resolved: [], missing: [], ambiguous: [] };

    const members = await this.listGroupMembers(groupCode);
    if (members.length === 0) {
      return { resolved: [], missing: wanted, ambiguous: [] };
    }

    const resolved: MentionTarget[] = [];
    const missing: string[] = [];
    const ambiguous: string[] = [];
    for (const ref of wanted) {
      const lower = ref.toLowerCase().replace(/^@/, '');
      const byId = members.find(m => m.userId.toLowerCase() === lower);
      if (byId) {
        resolved.push({ userId: byId.userId, name: byId.nickName });
        continue;
      }
      const exact = members.filter(m => m.nickName.toLowerCase() === lower);
      if (exact.length === 1) {
        resolved.push({ userId: exact[0]!.userId, name: exact[0]!.nickName });
        continue;
      }
      if (exact.length > 1) {
        ambiguous.push(ref);
        continue;
      }
      const partial = members.filter(m => m.nickName.toLowerCase().includes(lower));
      if (partial.length === 1) {
        resolved.push({ userId: partial[0]!.userId, name: partial[0]!.nickName });
      } else if (partial.length > 1) {
        ambiguous.push(ref);
      } else {
        missing.push(ref);
      }
    }
    return { resolved, missing, ambiguous };
  }

  /**
   * @everyone by enumerating group members.
   *
   * The protocol has no "at all" marker that clients honour, so the reference
   * implementation mentions members one by one. Mentions are chunked (20 per
   * message) because a single message with dozens of custom elements is
   * rejected; only the first chunk carries the text to avoid spamming.
   */
  async sendAtAll(
    target: ReplyTarget,
    text: string,
    limit = 20,
  ): Promise<{ ok: boolean; mentioned: number; batches: number; error?: string }> {
    if (target.scope !== 'group') {
      return { ok: false, mentioned: 0, batches: 0, error: '@everyone is only supported in group chats' };
    }
    const groupCode = target.groupCode ?? target.targetId;
    const members = await this.listGroupMembers(groupCode);
    if (members.length === 0) {
      return { ok: false, mentioned: 0, batches: 0, error: 'group member list unavailable or empty' };
    }

    const selfId = this.account.botId ?? '';
    // user_type 3 is a bot account; mentioning bots is pointless and mentioning
    // ourselves is noise.
    const humans = members.filter(m => m.userId !== selfId && m.userType !== 3);
    const cap = Math.max(0, Math.floor(limit) || 0);
    const picked = cap > 0 ? humans.slice(0, cap) : humans;
    if (picked.length === 0) {
      return { ok: false, mentioned: 0, batches: 0, error: 'no mentionable members in this group' };
    }

    const CHUNK = 20;
    const batches = Math.ceil(picked.length / CHUNK);
    const trimmed = (text ?? '').trim();
    let sent = 0;
    for (let i = 0; i < picked.length; i += CHUNK) {
      const chunk = picked.slice(i, i + CHUNK).map(m => ({ userId: m.userId, name: m.nickName }));
      // Later chunks carry a dash instead of the full text, mirroring the
      // reference implementation's anti-spam behaviour.
      const chunkText = i === 0 ? trimmed : (trimmed ? '—' : '');
      const result = await this.sendTextWithMentions(target, chunkText, chunk);
      if (!result.ok) {
        return { ok: false, mentioned: sent, batches, error: result.error ?? 'send failed' };
      }
      sent += chunk.length;
      if (i + CHUNK < picked.length) {
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
    this.logger.info(`sender sendAtAll: group=${groupCode}; mentioned=${sent}; batches=${batches}`);
    return { ok: true, mentioned: sent, batches };
  }

  /**
   * Send text to an explicit destination, not necessarily the current chat.
   *
   * @param to - `group:<groupCode>` for a group, or a raw user id for a DM.
   *   A `user:` / `direct:` prefix is accepted and stripped, matching the
   *   reference implementation's target grammar.
   */
  async sendTextTo(to: string, text: string): Promise<{ ok: boolean; error?: string }> {
    const target = this.resolveTarget(to);
    if (!target) {
      return { ok: false, error: `unrecognised target "${to}"; use group:<groupCode> or a user id` };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: 'message text is empty' };
    }
    try {
      // Propagate the transport outcome: reporting success unconditionally is
      // what made the tool claim "sent" while nothing left the device.
      return await this.sendRaw(target, [{ msg_type: 'TIMTextElem', msg_content: { text: trimmed } }]);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Parse a target string into a ReplyTarget.
   *
   * Grammar (mirrors the reference plugin): `group:<code>` addresses a group;
   * `user:<id>` / `direct:<id>` or a bare id addresses a direct chat. A leading
   * `yuanbao:` prefix is ignored.
   */
  resolveTarget(to: string): ReplyTarget | undefined {
    const raw = (to ?? '').trim().replace(/^yuanbao:/i, '');
    if (!raw) return undefined;

    const fromAccount = this.account.botId || '';

    if (raw.startsWith('group:')) {
      const groupCode = raw.slice('group:'.length).trim();
      if (!groupCode) return undefined;
      return { scope: 'group', targetId: groupCode, groupCode, fromAccount };
    }

    const userId = raw.replace(/^(user|direct):/i, '').trim();
    if (!userId) return undefined;
    return { scope: 'c2c', targetId: userId, fromAccount };
  }

  /**
   * List the members of a group.
   *
   * Needed to address a direct message: the platform identifies users by an
   * opaque base64 id, so a nickname has to be resolved to an id first.
   */
  async listGroupMembers(groupCode: string): Promise<Array<{ userId: string; nickName: string; userType: number }>> {
    const code = (groupCode ?? '').trim().replace(/^group:/i, '');
    if (!code) return [];
    try {
      const result = await this.client.getGroupMemberList({ group_code: code });
      if (result.code !== 0) {
        this.logger.warn(`get group member list failed: group=${code}; code=${result.code}; message=${result.message}`);
        return [];
      }
      return (result.member_list ?? []).map(m => ({
        userId: m.user_id,
        nickName: m.nick_name,
        userType: m.user_type,
      }));
    } catch (error) {
      this.logger.warn(`get group member list error: group=${code}; ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /**
   * Query a group's metadata (name, owner, member count).
   *
   * Returns undefined when the platform rejects the request, so the caller can
   * report "unavailable" instead of inventing empty fields.
   */
  async getGroupInfo(groupCode: string): Promise<{ name: string; ownerId: string; ownerName: string; size: number } | undefined> {
    const code = (groupCode ?? '').trim().replace(/^group:/i, '');
    if (!code) return undefined;
    try {
      const result = await this.client.queryGroupInfo({ group_code: code });
      if (result.code !== 0 || !result.group_info) {
        this.logger.warn(`query group info failed: group=${code}; code=${result.code}; msg=${result.msg ?? ''}`);
        return undefined;
      }
      const info = result.group_info;
      return {
        name: info.group_name,
        ownerId: info.group_owner_user_id,
        ownerName: info.group_owner_nickname,
        size: info.group_size,
      };
    } catch (error) {
      this.logger.warn(`query group info error: group=${code}; ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * Send one message body and report the outcome.
   *
   * The result is returned rather than merely logged: callers that report
   * success to a tool user must be able to observe a failure, otherwise a
   * skipped or rejected send is indistinguishable from a delivered one.
   */
  async sendRaw(target: ReplyTarget, msgBody: YuanbaoMsgBodyElement[]): Promise<{ ok: boolean; error?: string }> {
    const result = await this.dispatchRaw(target, msgBody);
    this.logOutbound(target, msgBody, result.ok);
    return result;
  }

  /**
   * Append one outbound entry to the message log.
   *
   * A single body can mix mentions, text and media; the log records the text
   * and per-element metadata rather than raw protocol structures.
   */
  private logOutbound(target: ReplyTarget, msgBody: YuanbaoMsgBodyElement[], ok: boolean): void {
    if (!this.config) return;
    const texts: string[] = [];
    const media: Array<{ kind: string; name?: string }> = [];
    let sticker = false;
    for (const elem of msgBody) {
      const content = elem.msg_content ?? {};
      if (elem.msg_type === 'TIMTextElem' && typeof content.text === 'string') {
        texts.push(content.text);
        continue;
      }
      if (elem.msg_type === 'TIMImageElem') {
        media.push({ kind: 'image', ...(typeof content.uuid === 'string' ? { name: content.uuid } : {}) });
        continue;
      }
      if (elem.msg_type === 'TIMFileElem' || elem.msg_type === 'TIMVideoFileElem') {
        media.push({ kind: 'file', ...(typeof content.file_name === 'string' ? { name: content.file_name } : {}) });
        continue;
      }
      if (elem.msg_type === 'TIMFaceElem') {
        sticker = true;
      }
    }

    recordMessage(this.config, {
      direction: 'out',
      accountId: this.account.accountId,
      scope: target.scope,
      peer: target.scope === 'group'
        ? `group:${target.groupCode ?? target.targetId}`
        : `direct:${target.targetId}`,
      ...(target.scope === 'group' ? { groupCode: target.groupCode ?? target.targetId } : {}),
      kind: sticker ? 'sticker' : media.length > 0 ? 'media' : 'text',
      ...(texts.length > 0 ? { text: texts.join('\n') } : {}),
      ...(media.length > 0 ? { media } : {}),
      ok,
    }, this.logger);
  }

  private async dispatchRaw(target: ReplyTarget, msgBody: YuanbaoMsgBodyElement[]): Promise<{ ok: boolean; error?: string }> {
    if (target.scope === 'group') {
      const groupCode = target.groupCode ?? target.targetId;
      const fromAccount = target.fromAccount || this.account.botId || '';
      if (!fromAccount) {
        const error = 'missing fromAccount (bot id not resolved yet)';
        this.logger.warn(`send group message skipped: ${error}; group=${groupCode}`);
        return { ok: false, error };
      }
      this.logger.info(`sender sendGroupMessage: group=${groupCode}; from=${fromAccount}; body=${msgBody.length}`);
      const result = await this.client.sendGroupMessage({
        group_code: groupCode,
        from_account: fromAccount,
        msg_body: msgBody,
        random: String(Math.floor(Math.random() * 4294967295)),
        ...(target.refMsgId ? { ref_msg_id: target.refMsgId, msg_id: target.refMsgId } : {}),
        ...(target.traceId ? { trace_id: target.traceId } : {}),
      });
      if (result.code !== 0) {
        const error = `code=${result.code}, message=${result.message}`;
        this.logger.warn(`send group message failed: ${error}`);
        return { ok: false, error };
      }
      return { ok: true };
    }

    // The platform rejects a C2C send without a sender identity ("参数无效:
    // bot_id is required"), which the encoder maps to `fromAccount`. It must
    // therefore always be supplied from the resolved account.
    const fromAccount = this.account.botId || target.fromAccount || '';
    if (!fromAccount) {
      const error = 'missing fromAccount (bot id not resolved yet)';
      this.logger.warn(`send c2c message skipped: ${error}; to=${target.targetId}`);
      return { ok: false, error };
    }
    this.logger.info(`sender sendC2CMessage: to=${target.targetId}; from=${fromAccount}; body=${msgBody.length}`);
    const result = await this.client.sendC2CMessage({
      to_account: target.targetId,
      from_account: fromAccount,
      msg_body: msgBody,
      msg_random: Math.floor(Math.random() * 4294967295),
      ...(target.groupCode ? { group_code: target.groupCode } : {}),
      ...(target.traceId ? { trace_id: target.traceId } : {}),
    });
    if (result.code !== 0) {
      const error = `code=${result.code}, message=${result.message}`;
      this.logger.warn(`send c2c message failed: ${error}`);
      return { ok: false, error };
    }
    return { ok: true };
  }

  async sendHeartbeat(target: ReplyTarget, heartbeat: WsHeartbeatValue, sendTime: number): Promise<void> {
    const fromAccount = target.fromAccount || this.account.botId || '';
    if (!fromAccount) {
      this.logger.warn(`reply heartbeat skipped: missing fromAccount; target=${target.scope}:${target.targetId}`);
      return;
    }

    if (target.scope === 'group') {
      const groupCode = target.groupCode ?? target.targetId;
      this.logger.debug(`sender sendGroupHeartbeat: group=${groupCode}; heartbeat=${heartbeat}`);
      const result = await this.client.sendGroupHeartbeat({
        from_account: fromAccount,
        to_account: target.refFromAccount || target.targetId,
        group_code: groupCode,
        send_time: sendTime,
        heartbeat,
      });
      if (result.code !== 0) {
        this.logger.warn(`send group heartbeat failed: code=${result.code}, message=${result.msg ?? result.message ?? ''}`);
        if (result.code === WS_HEARTBEAT_GROUP_DISSOLVED_CODE) {
          this.logger.warn(`send group heartbeat stopped: group dissolved; group=${groupCode}`);
        }
      }
      return;
    }

    this.logger.debug(`sender sendPrivateHeartbeat: to=${target.targetId}; heartbeat=${heartbeat}`);
    const result = await this.client.sendPrivateHeartbeat({
      from_account: fromAccount,
      to_account: target.targetId,
      heartbeat,
    });
    if (result.code !== 0) {
      this.logger.warn(`send c2c heartbeat failed: code=${result.code}, message=${result.msg ?? result.message ?? ''}`);
    }
  }

  getAccount(): ResolvedYuanbaoAccount {
    return this.account;
  }

  /**
   * 把元宝的 resourceId 换成真正的下载地址。
   *
   * 入站媒体里的 url 形如：
   *   https://hunyuan.tencent.com/api/resource/download?resourceId=xxx
   * 这个地址直接 GET 会返回 401 —— 它需要 X-ID / X-Token 鉴权头。
   *
   * 正确做法是先调元宝的 resource/v1/download 接口（带鉴权）换出
   * 一个真正的 COS 地址，再下载那个地址。
   *
   * @returns 可直接匿名下载的 URL；解析失败返回 undefined
   */
  async resolveDownloadUrl(rawUrl: string): Promise<string | undefined> {
    const resourceId = extractResourceId(rawUrl);
    if (!resourceId) return undefined;

    if (!this.resolveAuth) {
      this.logger.warn('resolveDownloadUrl: no auth resolver, cannot exchange resourceId');
      return undefined;
    }

    let auth: HttpAuth;
    try {
      auth = await this.resolveAuth(this.account);
    } catch (error) {
      this.logger.warn(`resolveDownloadUrl: auth failed; ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }

    const endpoint = `https://${this.account.apiDomain}/api/resource/v1/download?resourceId=${encodeURIComponent(resourceId)}`;
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-ID': auth.botId || this.account.botId || '',
          'X-Token': auth.token,
          'X-Source': auth.source || 'web',
          'X-Instance-Id': '16',
        },
      });
      if (!response.ok) {
        this.logger.warn(`resolveDownloadUrl: exchange failed; status=${response.status}`);
        return undefined;
      }
      const raw = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        this.logger.warn(`resolveDownloadUrl: non-JSON response; preview=${raw.slice(0, 200)}`);
        return undefined;
      }

      // 诊断：把完整返回结构打出来。不同版本的接口字段名不一样，
      // 之前假设是 data.url / data.realUrl，但实测 data 是空的。
      this.logger.info(`resolveDownloadUrl: raw response=${raw.slice(0, 500)}`);

      const pick = (obj: unknown): string | undefined => {
        if (!obj || typeof obj !== 'object') return undefined;
        const rec = obj as Record<string, unknown>;
        for (const key of ['url', 'realUrl', 'real_url', 'downloadUrl', 'download_url', 'cosUrl', 'cos_url']) {
          const v = rec[key];
          if (typeof v === 'string' && v) return v;
        }
        return undefined;
      };

      const root = body as Record<string, unknown>;
      const url = pick(root) ?? pick(root?.data) ?? pick(root?.result);
      if (!url) {
        this.logger.warn(`resolveDownloadUrl: no url in response; rootKeys=${Object.keys(root ?? {}).join(',')}; dataKeys=${Object.keys((root?.data as object) ?? {}).join(',')}`);
        return undefined;
      }
      return url;
    } catch (error) {
      this.logger.warn(`resolveDownloadUrl: request error; ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}

/** 从 hunyuan 的下载地址里抠出 resourceId */
function extractResourceId(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const id = parsed.searchParams.get('resourceId');
    return id || undefined;
  } catch {
    return undefined;
  }
}
