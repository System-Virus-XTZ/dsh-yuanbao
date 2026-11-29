import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger, ReplyTarget, SessionRecord } from './types.js';
import type { YuanbaoSender } from './transport/sender.js';
import { createServiceReader } from './services.js';
import { findSticker, searchStickers, stickerCount } from './stickers.js';
import { messageLogPath, messageLogStats, readRecentMessages } from './msg-log.js';
import { FLOOD_MODES, parseFloodMode, type FloodEngine } from './flood.js';

/**
 * `@deepseek-ai/dsh-tools` ships `.js` type stubs rather than `.d.ts`, so it has
 * no importable type surface. Import it lazily and describe only the shape this
 * plugin uses; the host resolves the real module at runtime.
 */
type DefineToolOptions = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    /** Required: defineTool unconditionally calls output.render. */
    render: (args: unknown, value: unknown) => unknown;
  };
  execute: (args: never, exec: ToolExec) => Promise<unknown>;
};

type DefineTool = (options: DefineToolOptions) => unknown;

let cachedDefineTool: DefineTool | undefined;
let loadAttempted = false;

async function loadDefineTool(): Promise<DefineTool | undefined> {
  if (loadAttempted) return cachedDefineTool;
  loadAttempted = true;
  try {
    const mod = (await import('@deepseek-ai/dsh-tools')) as { defineTool?: DefineTool };
    cachedDefineTool = mod.defineTool;
  } catch {
    cachedDefineTool = undefined;
  }
  return cachedDefineTool;
}

/**
 * Agent-facing tool that sends a local file to the current Yuanbao chat.
 *
 * Without this, media could only ever be sent by echoing an attachment back in
 * a reply; the agent had no way to choose a file on disk and push it out.
 */

const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

/**
 * 一个已连接 bot 账号的运行时句柄。
 *
 * 多 bot 时每个账号各有一份 sender / flood；工具必须按「当前会话属于哪个
 * 账号」来选，否则用 A bot 的身份把消息发到 B bot 的群里。
 */
export type AccountRuntime = {
  accountId: string;
  label?: string;
  sender: YuanbaoSender;
  flood?: FloodEngine;
};

export type SendMediaContext = {
  /** Resolve the account runtime + session record for the executing agent. */
  resolveSession: (sessionId: string | undefined) => { runtime: AccountRuntime; record: SessionRecord } | undefined;
  /** Look up a bot by accountId (or label) — backs the tools' `bot` argument. */
  findRuntime?: (ref: string) => AccountRuntime | undefined;
  /** All connected bots, for listing and for error messages. */
  listRuntimes?: () => AccountRuntime[];
  /** Fallback account when the tool is called outside a bound conversation. */
  defaultRuntime?: AccountRuntime;
  logger: Logger;
  cwd: string;
  /** @全体 时最多 @ 多少人（0 / undefined = 不限制） */
  atAllLimit?: number;
};

/** Pick the runtime that owns the calling agent's conversation. */
function runtimeFor(context: SendMediaContext, sessionId: string | undefined): AccountRuntime | undefined {
  return context.resolveSession(sessionId)?.runtime ?? context.defaultRuntime;
}

/**
 * 选择发送用的 bot。
 *
 * 显式 `bot` 优先（accountId 或 label）；否则用「这个会话最后收到消息的
 * bot」，再退到默认账号。会话与历史是共享的，只有发送身份需要选。
 */
function pickRuntime(
  context: SendMediaContext,
  sessionId: string | undefined,
  botRef?: string,
): { runtime?: AccountRuntime; error?: string } {
  const ref = (botRef ?? '').trim();
  if (ref) {
    const runtime = context.findRuntime?.(ref);
    if (!runtime) {
      const available = (context.listRuntimes?.() ?? [])
        .map(r => (r.label ? `${r.accountId}(${r.label})` : r.accountId))
        .join(', ');
      return { error: `unknown bot "${ref}"; available: ${available || '(none connected)'}` };
    }
    return { runtime };
  }
  const runtime = runtimeFor(context, sessionId);
  return runtime ? { runtime } : { error: 'Yuanbao connection not ready' };
}

/** Shape of the execution context DSH passes to a tool's execute(). */
type ToolExec = {
  agent?: { session?: { header?: { id?: string; cwd?: string } } };
  signal?: AbortSignal;
};

export async function registerSendMediaTool(ctx: Context, getContext: () => SendMediaContext): Promise<void> {
  const context = getContext();
  const tools = createServiceReader(ctx, m => context.logger.warn(m)).require('tools') as
    | { register(tool: unknown): void }
    | undefined;
  if (!tools || typeof tools.register !== 'function') {
    context.logger.warn('send media tool not registered: ctx.tools unavailable');
    return;
  }
  const defineTool = await loadDefineTool();
  if (!defineTool) {
    context.logger.warn('send media tool not registered: defineTool unavailable');
    return;
  }

  tools.register(
    defineTool({
      name: 'yuanbao_send_media',
      description:
        'Send a local image or file to the current Yuanbao chat. Use this when the user asks to see a picture, '
        + 'or when a file (report, log, archive) is better delivered as an attachment than pasted as text.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'Path to the file to send. Relative paths resolve against the session workspace directory.',
        },
        caption: {
          type: 'string',
          description: 'Optional text message sent before the attachment.',
        },
        bot: {
          type: 'string',
          description:
            'Optional bot account to send as (accountId or label, see yuanbao_list_bots). '
            + 'Defaults to the bot that last received a message in this conversation.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sent: { type: 'boolean', required: true, description: 'Whether the attachment was delivered.' },
            name: { type: 'string', description: 'Display name of the sent file.' },
            bytes: { type: 'number', description: 'Size of the sent file in bytes.' },
            bot: { type: 'string', description: 'Account id that actually sent it.' },
            reason: { type: 'string', description: 'Why the send failed, when sent is false.' },
          },
        },
        // `defineTool` always wraps output.render and calls it, so it is required
        // even for a plain JSON result: omitting it fails at call time with
        // "output.render failed: userRender is not a function".
        render: (_args: unknown, value: unknown) => [
          { type: 'text', text: JSON.stringify(value) },
        ],
      },
      async execute(args: { path: string; caption?: string; bot?: string }, exec: ToolExec) {
        const context = getContext();
        // 工具取消契约：exec.signal 被中止时必须尽快收手，注册表不会硬杀。
        exec?.signal?.throwIfAborted();
        // Identify the originating chat by the executing agent's session id, so
        // the file goes back to the conversation that asked for it.
        const sessionId = exec?.agent?.session?.header?.id;
        const current = context.resolveSession(sessionId);
        if (!current) {
          return { sent: false, reason: `no Yuanbao session bound to this agent${sessionId ? ` (${sessionId})` : ''}` };
        }
        // 会话是共享的；只有「用哪个 bot 发」需要选
        const picked = pickRuntime(context, sessionId, args.bot);
        if (!picked.runtime) {
          return { sent: false, reason: picked.error ?? 'no bot available' };
        }
        const { record } = current;
        const sender = picked.runtime.sender;
        const target: ReplyTarget = record.replyTarget;

        const baseDir = exec?.agent?.session?.header?.cwd ?? context.cwd;
        const resolved = isAbsolute(args.path) ? args.path : resolve(baseDir, args.path);
        let data: Uint8Array;
        try {
          const buffer = await readFile(resolved, exec?.signal ? { signal: exec.signal } : undefined);
          data = new Uint8Array(buffer);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          context.logger.warn(`send media tool: cannot read ${resolved}; ${reason}`);
          return { sent: false, reason: `cannot read file: ${reason}` };
        }

        if (data.byteLength === 0) {
          return { sent: false, reason: 'file is empty' };
        }
        if (data.byteLength > MAX_MEDIA_BYTES) {
          return {
            sent: false,
            reason: `file too large: ${data.byteLength} bytes (limit ${MAX_MEDIA_BYTES})`,
          };
        }

        if (args.caption?.trim()) {
          await sender.sendText(target, args.caption);
        }

        const name = basename(resolved);
        // 上传走 COS 直传，大文件耗时可观；把取消信号继续往下传。
        const ok = await sender.sendMedia(target, resolved, data, name, exec?.signal);
        if (!ok) {
          return { sent: false, name, bytes: data.byteLength, bot: picked.runtime.accountId, reason: 'upload or send failed' };
        }
        return { sent: true, name, bytes: data.byteLength, bot: picked.runtime.accountId };
      },
    }),
  );

  // Sticker search: lets the agent discover what is available before sending.
  tools.register(
    defineTool({
      name: 'yuanbao_search_stickers',
      description:
        'Search the available Yuanbao stickers (表情) by keyword. Use this to find a sticker id or name '
        + 'before calling yuanbao_send_sticker. Returns up to `limit` matches.',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'Keyword to match against sticker names and their synonyms, e.g. "开心", "点赞", "吃瓜".',
        },
        limit: {
          type: 'number',
          description: 'Maximum results to return. Defaults to 10.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'number', required: true, description: 'Number of matches returned.' },
            total: { type: 'number', required: true, description: 'Total stickers available.' },
            stickers: {
              type: 'array',
              required: true,
              description: 'Matching stickers.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  description: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: { query: string; limit?: number }) {
        const matches = searchStickers(args.query ?? '', args.limit ?? 10);
        return {
          count: matches.length,
          total: stickerCount(),
          stickers: matches.map(s => ({ id: s.stickerId, name: s.name, description: s.description })),
        };
      },
    }),
  );

  // Sticker send: a TIMFaceElem needs no upload, so this is a single message.
  tools.register(
    defineTool({
      name: 'yuanbao_send_sticker',
      description:
        'Send a sticker (表情) to the current Yuanbao chat. Pass a sticker id from yuanbao_search_stickers, '
        + 'or an exact sticker name such as "点赞". Use stickers to react naturally instead of describing one in text.',
      parameters: {
        sticker: {
          type: 'string',
          required: true,
          description: 'Sticker id (e.g. "278") or exact name (e.g. "六六六").',
        },
        text: {
          type: 'string',
          description: 'Optional text message sent before the sticker.',
        },
        bot: {
          type: 'string',
          description: 'Optional bot account to send as (accountId or label). Defaults to this conversation\'s bot.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sent: { type: 'boolean', required: true, description: 'Whether the sticker was delivered.' },
            id: { type: 'string', description: 'Sticker id that was sent.' },
            name: { type: 'string', description: 'Sticker name that was sent.' },
            bot: { type: 'string', description: 'Account id that actually sent it.' },
            reason: { type: 'string', description: 'Why the send failed, when sent is false.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: { sticker: string; text?: string; bot?: string }, exec: ToolExec) {
        const context = getContext();
        const sessionId = exec?.agent?.session?.header?.id;
        const current = context.resolveSession(sessionId);
        if (!current) {
          return { sent: false, reason: `no Yuanbao session bound to this agent${sessionId ? ` (${sessionId})` : ''}` };
        }
        const picked = pickRuntime(context, sessionId, args.bot);
        if (!picked.runtime) {
          return { sent: false, reason: picked.error ?? 'no bot available' };
        }
        const { record } = current;
        const sender = picked.runtime.sender;

        const sticker = findSticker(args.sticker ?? '');
        if (!sticker) {
          return { sent: false, reason: `no sticker matches "${args.sticker}"; use yuanbao_search_stickers first` };
        }

        if (args.text?.trim()) {
          await sender.sendText(record.replyTarget, args.text);
        }
        const ok = await sender.sendSticker(record.replyTarget, sticker.stickerId);
        if (!ok) {
          return { sent: false, id: sticker.stickerId, name: sticker.name, bot: picked.runtime.accountId, reason: 'send failed' };
        }
        return { sent: true, id: sticker.stickerId, name: sticker.name, bot: picked.runtime.accountId };
      },
    }),
  );

  // Send text to an explicit destination, which may differ from the chat the
  // agent is replying in (e.g. a direct message requested from within a group).
  // Also the only place that can @mention members or @everyone.
  tools.register(
    defineTool({
      name: 'yuanbao_send_message',
      description:
        'Send a text message to a specific Yuanbao group or direct chat, optionally @mentioning members or everyone. '
        + 'Use this only when the destination differs from the current conversation or when a mention is required — '
        + 'ordinary replies do not need this tool. @mention/@everyone only work in group chats.',
      parameters: {
        to: {
          type: 'string',
          required: true,
          description:
            'Destination. `group:<groupCode>` for a group, or a user id for a direct chat '
            + '(`user:<id>` and `direct:<id>` are also accepted). Use yuanbao_list_members to resolve a nickname to a user id.',
        },
        message: {
          type: 'string',
          required: true,
          description: 'Text to send.',
        },
        at: {
          type: 'string',
          description:
            'Comma-separated members to @mention, each a user id or a nickname from the group member list '
            + '(e.g. "张三,@李四"). Group chats only.',
        },
        atAll: {
          type: 'boolean',
          description:
            'Mention every human member of the group. Only use when the user explicitly asks to notify the whole group; '
            + 'it pings a lot of people. Group chats only.',
        },
        bot: {
          type: 'string',
          description:
            'Which bot account to send as (accountId or label, see yuanbao_list_bots). '
            + 'Defaults to the bot that last received a message in this conversation.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sent: { type: 'boolean', required: true, description: 'Whether the message was delivered.' },
            to: { type: 'string', description: 'Resolved destination scope and id.' },
            bot: { type: 'string', description: 'Account id that actually sent it.' },
            mentioned: { type: 'number', description: 'How many members were @mentioned.' },
            batches: { type: 'number', description: 'How many messages were sent for a large @everyone.' },
            warnings: { type: 'array', items: { type: 'string' }, description: 'Unresolved or ambiguous mention references.' },
            reason: { type: 'string', description: 'Why the send failed, when sent is false.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: { to: string; message: string; at?: string; atAll?: boolean; bot?: string }, exec: ToolExec) {
        const context = getContext();
        // 会话共享，发送身份可选：显式 bot > 本会话最后活跃的 bot > 默认账号
        const picked = pickRuntime(context, exec?.agent?.session?.header?.id, args.bot);
        if (!picked.runtime) {
          return { sent: false, reason: picked.error ?? 'Yuanbao connection not ready' };
        }
        const runtime = picked.runtime;
        const sender = runtime.sender;
        const target = sender.resolveTarget(args.to ?? '');
        if (!target) {
          return { sent: false, reason: `unrecognised target "${args.to}"; use group:<groupCode> or a user id` };
        }
        const groupCode = target.groupCode ?? target.targetId;
        const text = args.message ?? '';

        if (args.atAll) {
          if (target.scope !== 'group') {
            return { sent: false, reason: '@everyone is only supported in group chats' };
          }
          const result = await sender.sendAtAll(target, text, context.atAllLimit ?? 20);
          if (!result.ok) {
            return { sent: false, mentioned: result.mentioned, batches: result.batches, reason: result.error ?? 'send failed' };
          }
          return {
            sent: true,
            to: `group:${groupCode}`,
            bot: runtime.accountId,
            mentioned: result.mentioned,
            batches: result.batches,
          };
        }

        const refs = (args.at ?? '')
          .split(',')
          .map(part => part.trim())
          .filter(Boolean);
        if (refs.length > 0) {
          if (target.scope !== 'group') {
            return { sent: false, reason: '@mention is only supported in group chats' };
          }
          const resolved = await sender.resolveMentions(groupCode, refs);
          const warnings = [
            ...resolved.missing.map(r => `no member matched "${r}"`),
            ...resolved.ambiguous.map(r => `ambiguous reference "${r}", use the user id`),
          ];
          if (resolved.resolved.length === 0) {
            return {
              sent: false,
              mentioned: 0,
              ...(warnings.length > 0 ? { warnings } : {}),
              reason: 'no mention reference could be resolved; call yuanbao_list_members to see nicknames and ids',
            };
          }
          const result = await sender.sendTextWithMentions(target, text, resolved.resolved);
          if (!result.ok) {
            return { sent: false, mentioned: 0, reason: result.error ?? 'send failed' };
          }
          return {
            sent: true,
            to: `group:${groupCode}`,
            bot: runtime.accountId,
            mentioned: resolved.resolved.length,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }

        const result = await sender.sendTextTo(args.to, text);
        if (!result.ok) {
          return { sent: false, reason: result.error ?? 'send failed' };
        }
        return { sent: true, to: `${target.scope}:${target.targetId}`, bot: runtime.accountId };
      },
    }),
  );

  // Resolve a nickname to the opaque user id required to address a DM.
  tools.register(
    defineTool({
      name: 'yuanbao_list_members',
      description:
        'List the members of a Yuanbao group, returning each member\'s nickname and user id. '
        + 'Use this to obtain the user id needed by yuanbao_send_message for a direct message.',
      parameters: {
        group: {
          type: 'string',
          description:
            'Group code to inspect. Defaults to the group of the current conversation when omitted.',
        },
        query: {
          type: 'string',
          description: 'Optional nickname filter; matches case-insensitively as a substring.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            group: { type: 'string', description: 'Group code that was inspected.' },
            count: { type: 'number', required: true, description: 'Number of members returned.' },
            members: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  type: { type: 'number' },
                },
              },
            },
            reason: { type: 'string', description: 'Why the lookup failed, when count is 0.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: { group?: string; query?: string }, exec: ToolExec) {
        const context = getContext();
        const runtime = runtimeFor(context, exec?.agent?.session?.header?.id);
        if (!runtime) {
          return { group: '', count: 0, members: [], reason: 'Yuanbao connection not ready' };
        }
        const sender = runtime.sender;

        // Fall back to the group of the current conversation.
        let group = (args.group ?? '').trim().replace(/^group:/i, '');
        if (!group) {
          const sessionId = exec?.agent?.session?.header?.id;
          const current = context.resolveSession(sessionId);
          const record = current?.record;
          if (record?.scope === 'group') {
            group = record.replyTarget.groupCode ?? record.replyTarget.targetId;
          }
        }
        if (!group) {
          return { group: '', count: 0, members: [], reason: 'no group specified and the current chat is not a group' };
        }

        const all = await sender.listGroupMembers(group);
        if (all.length === 0) {
          return { group, count: 0, members: [], reason: 'group member list unavailable or empty' };
        }

        const q = (args.query ?? '').trim().toLowerCase();
        const filtered = q ? all.filter(m => m.nickName.toLowerCase().includes(q)) : all;
        return {
          group,
          count: filtered.length,
          members: filtered.map(m => ({ id: m.userId, name: m.nickName, type: m.userType })),
        };
      },
    }),
  );

  // Multi-bot: let the agent discover which accounts it can send as.
  tools.register(
    defineTool({
      name: 'yuanbao_list_bots',
      description:
        'List the connected Yuanbao bot accounts. Session history is shared across bots; only the sending '
        + 'identity differs, so pass one of these ids (or labels) as the `bot` argument of '
        + 'yuanbao_send_message / yuanbao_send_media / yuanbao_send_sticker / yuanbao_flood.',
      parameters: {
        verbose: {
          type: 'boolean',
          description: 'Include the platform bot id of each account.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'number', required: true, description: 'Number of connected bots.' },
            current: { type: 'string', description: 'Account id of the current conversation.' },
            bots: {
              type: 'array',
              required: true,
              description: 'Connected bot accounts.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  label: { type: 'string' },
                  botId: { type: 'string' },
                  current: { type: 'boolean', required: true },
                },
              },
            },
            reason: { type: 'string', description: 'Why the list is empty.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: { verbose?: boolean }, exec: ToolExec) {
        const context = getContext();
        const runtimes = context.listRuntimes?.() ?? [];
        if (runtimes.length === 0) {
          return { count: 0, bots: [], reason: 'no Yuanbao bot is connected' };
        }
        const current = runtimeFor(context, exec?.agent?.session?.header?.id)?.accountId ?? '';
        return {
          count: runtimes.length,
          ...(current ? { current } : {}),
          bots: runtimes.map(runtime => ({
            id: runtime.accountId,
            ...(runtime.label ? { label: runtime.label } : {}),
            ...(args.verbose && runtime.sender.getAccount().botId
              ? { botId: runtime.sender.getAccount().botId }
              : {}),
            current: runtime.accountId === current,
          })),
        };
      },
    }),
  );

  // Group metadata: name, owner, size. Useful before addressing a group by code
  // when the agent only knows a display name from history.
  tools.register(
    defineTool({
      name: 'yuanbao_group_info',
      description:
        'Look up a Yuanbao group\'s metadata: display name, owner, member count and the group code. '
        + 'Use this to confirm which group a code refers to, or to find a group by name.',
      parameters: {
        group: {
          type: 'string',
          description:
            'Group code (or `group:<code>`). Defaults to the group of the current conversation.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            group: { type: 'string', required: true, description: 'Group code that was inspected.' },
            name: { type: 'string', description: 'Group display name.' },
            ownerId: { type: 'string', description: 'Owner user id.' },
            ownerName: { type: 'string', description: 'Owner nickname.' },
            size: { type: 'number', description: 'Member count reported by the platform.' },
            reason: { type: 'string', description: 'Why the lookup failed.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: { group?: string }, exec: ToolExec) {
        const context = getContext();
        const runtime = runtimeFor(context, exec?.agent?.session?.header?.id);
        if (!runtime) {
          return { group: '', reason: 'Yuanbao connection not ready' };
        }
        let group = (args.group ?? '').trim().replace(/^group:/i, '');
        if (!group) {
          const sessionId = exec?.agent?.session?.header?.id;
          const record = context.resolveSession(sessionId)?.record;
          if (record?.scope === 'group') {
            group = record.replyTarget.groupCode ?? record.replyTarget.targetId;
          }
        }
        if (!group) {
          return { group: '', reason: 'no group specified and the current chat is not a group' };
        }
        const info = await runtime.sender.getGroupInfo(group);
        if (!info) {
          return { group, reason: 'group info unavailable (the bot may not be a member, or the platform rejected the query)' };
        }
        return {
          group,
          name: info.name,
          ownerId: info.ownerId,
          ownerName: info.ownerName,
          size: info.size,
        };
      },
    }),
  );

  // Message log: the plugin already records every inbound/outbound message to
  // JSONL for diagnostics; exposing it gives the agent a way to answer
  // "what was said here earlier" without re-reading the whole chat history.
  tools.register(
    defineTool({
      name: 'yuanbao_message_log',
      description:
        'Read the local Yuanbao message log (JSONL, one file per day) or its per-day statistics. '
        + 'Use this to recall what was sent or received in a chat, or to check how much traffic a bot handles. '
        + 'Entries contain only text and media metadata (names), never signed URLs.',
      parameters: {
        limit: {
          type: 'number',
          description: 'How many recent entries to return. Defaults to 50, max 500.',
        },
        statsOnly: {
          type: 'boolean',
          description: 'Return only per-day counts instead of message entries.',
        },
        peer: {
          type: 'string',
          description: 'Optional filter, e.g. `group:<groupCode>` or `direct:<userId>`.',
        },
        direction: {
          type: 'string',
          description: 'Optional filter: `in` for inbound messages, `out` for outbound.',
        },
        accountId: {
          type: 'string',
          description:
            'Optional filter by bot account id (multi-bot). Defaults to the account of the current conversation.',
        },
        allAccounts: {
          type: 'boolean',
          description: 'Read entries from every bot account instead of only the current one.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dir: { type: 'string', required: true, description: 'Absolute log directory.' },
            days: {
              type: 'array',
              description: 'Per-day statistics (when statsOnly is true).',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  day: { type: 'string', required: true },
                  entries: { type: 'number', required: true },
                  bytes: { type: 'number', required: true },
                },
              },
            },
            count: { type: 'number', description: 'Number of entries returned.' },
            entries: {
              type: 'array',
              description: 'Recent log entries, oldest first.',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  ts: { type: 'number', required: true },
                  direction: { type: 'string', required: true },
                  scope: { type: 'string', required: true },
                  peer: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  accountId: { type: 'string' },
                  text: { type: 'string' },
                },
              },
            },
            reason: { type: 'string', description: 'Why the log is unavailable.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: {
        limit?: number;
        statsOnly?: boolean;
        peer?: string;
        direction?: string;
        accountId?: string;
        allAccounts?: boolean;
      }, exec: ToolExec) {
        const dir = messageLogPath();
        if (!dir) {
          return { dir: '', reason: 'DSH_HOME / HOME not set, cannot locate the message log' };
        }

        if (args.statsOnly) {
          const days = await messageLogStats();
          return { dir, days, count: days.length };
        }

        const context = getContext();
        const { entries } = await readRecentMessages(args.limit ?? 50);
        const peer = (args.peer ?? '').trim();
        const direction = (args.direction ?? '').trim();
        // 多 bot 时默认只看当前会话所属账号，避免把别的 bot 的聊天混进来；
        // 需要跨账号排查时显式传 allAccounts。
        const explicitAccount = (args.accountId ?? '').trim();
        const currentAccount = runtimeFor(context, exec?.agent?.session?.header?.id)?.accountId ?? '';
        const accountId = args.allAccounts ? '' : (explicitAccount || currentAccount);

        const filtered = entries.filter(entry => {
          if (accountId && entry.accountId !== accountId) return false;
          if (peer && entry.peer !== peer) return false;
          if (direction && entry.direction !== direction) return false;
          return true;
        });
        if (filtered.length === 0) {
          return { dir, count: 0, entries: [], reason: 'no matching entries (the log may be empty or msgLogEnabled is off)' };
        }
        return { dir, count: filtered.length, entries: filtered };
      },
    }),
  );

  // Flood engine: repeat one message with a text transform. Useful for
  // 「刷屏」-style effects in a chat the bot owns; explicitly rate-limited and
  // cancellable so a mistake cannot turn into an unbounded message storm.
  tools.register(
    defineTool({
      name: 'yuanbao_flood',
      description:
        'Repeatedly send a message with a text transform (the "刷屏" engine). Actions: '
        + '`start` begins a task, `stop` cancels one by id, `stopall` cancels everything, '
        + '`list` shows running tasks, `stats` shows counters. '
        + 'Only use this when the user explicitly asks to spam/repeat a message — it sends real messages to real people. '
        + `Modes: ${FLOOD_MODES.join(', ')}.`,
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: 'One of: start, stop, stopall, list, stats.',
        },
        to: {
          type: 'string',
          description:
            'Destination for `start`: `group:<groupCode>` or a user id. Defaults to the current conversation.',
        },
        message: {
          type: 'string',
          description: 'Text to repeat for `start`. The transform is applied to each copy.',
        },
        mode: {
          type: 'string',
          description: `Transform mode for \`start\` (default random). One of: ${FLOOD_MODES.join(', ')}.`,
        },
        count: {
          type: 'number',
          description: 'How many total messages to send for `start`. Default 10, capped by floodMaxCount.',
        },
        intervalMs: {
          type: 'number',
          description: 'Delay between batches in milliseconds (minimum 200, default 800).',
        },
        batchSize: {
          type: 'number',
          description: 'How many messages per interval tick (1-5, default 1).',
        },
        id: {
          type: 'string',
          description: 'Task id to cancel for `stop`.',
        },
        bot: {
          type: 'string',
          description:
            'Which bot account to spam as (accountId or label, see yuanbao_list_bots). '
            + 'Defaults to the bot that last received a message in this conversation.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true, description: 'Whether the action succeeded.' },
            id: { type: 'string', description: 'Task id (start) or cancelled id (stop).' },
            bot: { type: 'string', description: 'Account id the task sends as.' },
            to: { type: 'string', description: 'Resolved destination of the task.' },
            mode: { type: 'string', description: 'Transform mode of the task.' },
            count: { type: 'number', description: 'Planned message count.' },
            sent: { type: 'number', description: 'Messages sent so far.' },
            cancelled: { type: 'number', description: 'How many tasks were cancelled (stopall).' },
            active: { type: 'number', description: 'Currently running tasks.' },
            totalSent: { type: 'number', description: 'Messages sent by the engine since start.' },
            modes: { type: 'array', items: { type: 'string' }, description: 'Available transforms.' },
            tasks: {
              type: 'array',
              description: 'Running tasks (list).',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  to: { type: 'string', required: true },
                  mode: { type: 'string', required: true },
                  count: { type: 'number', required: true },
                  sent: { type: 'number', required: true },
                  intervalMs: { type: 'number', required: true },
                },
              },
            },
            error: { type: 'string', description: 'Why the action failed.' },
          },
        },
        render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args: {
        action: string;
        to?: string;
        message?: string;
        mode?: string;
        count?: number;
        intervalMs?: number;
        batchSize?: number;
        id?: string;
        bot?: string;
      }, exec: ToolExec) {
        const context = getContext();
        // 刷屏任务绑定具体 bot：显式 bot > 本会话最后活跃的 bot > 默认账号
        const picked = pickRuntime(context, exec?.agent?.session?.header?.id, args.bot);
        if (!picked.runtime) {
          return { ok: false, error: picked.error ?? 'no bot available' };
        }
        const engine = picked.runtime.flood;
        if (!engine) {
          return { ok: false, error: 'flood engine unavailable (plugin not started)' };
        }
        const action = (args.action ?? '').trim().toLowerCase();

        if (action === 'stats') {
          const stats = engine.stats();
          return { ok: true, ...stats, modes: [...FLOOD_MODES] };
        }

        if (action === 'list') {
          const tasks = engine.list().map(task => ({
            id: task.id,
            to: task.to,
            mode: task.mode,
            count: task.count,
            sent: task.sent,
            intervalMs: task.intervalMs,
          }));
          return { ok: true, active: tasks.length, tasks };
        }

        if (action === 'stop') {
          const id = (args.id ?? '').trim();
          if (!id) return { ok: false, error: 'id is required for stop' };
          const cancelled = engine.cancel(id);
          return cancelled ? { ok: true, id } : { ok: false, id, error: `no running task with id "${id}"` };
        }

        if (action === 'stopall') {
          const cancelled = engine.cancelAll();
          return { ok: true, cancelled };
        }

        if (action !== 'start') {
          return { ok: false, error: `unknown action "${args.action}"; use start, stop, stopall, list or stats` };
        }

        if (!engine.enabled) {
          return { ok: false, error: 'flood engine is disabled (floodEnabled = false)' };
        }

        const mode = parseFloodMode(args.mode);
        if (!mode) {
          return { ok: false, error: `unknown mode "${args.mode}"; available: ${FLOOD_MODES.join(', ')}`, modes: [...FLOOD_MODES] };
        }

        // Default to the chat the agent is replying in.
        let to = (args.to ?? '').trim();
        if (!to) {
          const sessionId = exec?.agent?.session?.header?.id;
          const record = context.resolveSession(sessionId)?.record;
          if (record) {
            to = record.scope === 'group'
              ? `group:${record.replyTarget.groupCode ?? record.replyTarget.targetId}`
              : record.replyTarget.targetId;
          }
        }
        if (!to) {
          return { ok: false, error: 'no destination: pass `to`, or call this from a bound conversation' };
        }

        const result = engine.start({
          to,
          message: args.message ?? '',
          mode,
          ...(args.count !== undefined ? { count: args.count } : {}),
          ...(args.intervalMs !== undefined ? { intervalMs: args.intervalMs } : {}),
          ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
        });
        if (!result.ok || !result.task) {
          return { ok: false, error: result.error ?? 'failed to start flood task' };
        }
        const task = result.task;
        return {
          ok: true,
          id: task.id,
          bot: picked.runtime.accountId,
          to: task.to,
          mode: task.mode,
          count: task.count,
          sent: task.sent,
          modes: [...FLOOD_MODES],
        };
      },
    }),
  );
}
