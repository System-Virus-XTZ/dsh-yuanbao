import type { Logger, SessionRecord, SessionEventLike, YuanbaoDshConfig } from '../types.js';
import { OutboundBuffer } from './outbound-buffer.js';
import type { YuanbaoSender } from './sender.js';
import { chunkText } from './chunker.js';

export type SessionLike = { header?: { id?: string }; id?: string };

/**
 * @param resolveRecord - 跨账号按 sessionId 找会话记录（多 bot 时每个账号
 *   一个 SessionManager，不能只查其中一个）
 * @param resolveSender - 会话记录 → 所属账号的 sender，保证回复从收到消息
 *   的那个 bot 发出，而不是串到别的 bot 上
 */
export function createOutboundHandler(
  resolveRecord: (sessionId: string) => SessionRecord | undefined,
  resolveSender: (record: SessionRecord) => YuanbaoSender | undefined,
  config: YuanbaoDshConfig,
  logger: Logger,
  mediaStore?: MediaStore,
): (session: SessionLike, event: SessionEventLike) => void {
  const buffers = new Map<string, OutboundBuffer>();
  /**
   * 本轮是否已经用 assistant/chunk 流式发过文本。
   *
   * 不加这个标记会重复发：流式输出中途停顿超过 buffer 的 idle 窗口时，
   * 前半段已经被 flush 出去；随后 assistant/message 到达，旧代码会把
   * 「完整文本」再发一遍，用户看到两遍同样的回复。
   */
  const streamed = new Set<string>();

  return (session, event) => {
    const sessionId = session.header?.id ?? session.id;
    if (!sessionId) {
      logger.warn(`outbound event dropped: missing sessionId; type=${event.type}`);
      return;
    }
    const record = resolveRecord(sessionId);
    if (!record) return;
    const sender = resolveSender(record);
    if (!sender) {
      logger.warn(`outbound event dropped: no sender for account=${record.accountId}; session=${sessionId}`);
      return;
    }
    if (event.type === 'assistant/message' || event.type === 'turn/end') {
      logger.info(`outbound event: type=${event.type}; session=${sessionId}; target=${record.replyTarget.scope}:${record.replyTarget.targetId}`);
    }

    switch (event.type) {
      case 'assistant/chunk':
        handleChunk(sessionId, record, event, buffers, sender, config, logger, streamed);
        break;
      case 'assistant/message':
        handleMessage(sessionId, record, event, buffers, sender, config, logger, streamed, mediaStore);
        break;
      case 'turn/end':
        handleTurnEnd(sessionId, record, event, buffers, sender, logger, streamed);
        break;
      default:
        break;
    }
  };
}

function handleChunk(
  sessionId: string,
  record: SessionRecord,
  event: SessionEventLike,
  buffers: Map<string, OutboundBuffer>,
  sender: YuanbaoSender,
  config: YuanbaoDshConfig,
  logger: Logger,
  streamed: Set<string>,
): void {
  const data = event.data ?? event;
  const chunk = data.chunk as { type?: string; text?: string } | undefined;
  if (!chunk || chunk.type !== 'text-delta' || !chunk.text) {
    return;
  }
  logger.info(`outbound text delta: session=${sessionId}; chars=${chunk.text.length}`);
  streamed.add(sessionId);

  let buffer = buffers.get(sessionId);
  if (!buffer) {
    buffer = new OutboundBuffer(record, sender, config.textChunkLimit, logger);
    buffers.set(sessionId, buffer);
  }
  buffer.append(chunk.text);
}

function handleMessage(
  sessionId: string,
  record: SessionRecord,
  event: SessionEventLike,
  buffers: Map<string, OutboundBuffer>,
  sender: YuanbaoSender,
  config: YuanbaoDshConfig,
  logger: Logger,
  streamed: Set<string>,
  mediaStore?: MediaStore,
): void {
  const data = event.data ?? event;
  const message = (data.message ?? event.message) as { content?: OutboundBlock[] } | undefined;
  const blocks = message?.content;
  if (!Array.isArray(blocks)) {
    logger.warn(`outbound assistant/message ignored: missing content blocks; session=${sessionId}`);
    return;
  }

  const text = blocks
    .filter(block => block.type === 'text' && block.text)
    .map(block => block.text)
    .join('\n')
    .trim();

  // A reply may carry text, images, files, or any mix. Filtering to text only
  // would silently drop every attachment, so collect media separately.
  const mediaBlocks = blocks.filter(block => block.type === 'image' || block.type === 'file');

  if (!text && mediaBlocks.length === 0) {
    logger.warn(`outbound assistant/message ignored: empty text; session=${sessionId}; blocks=${blocks.length}`);
    return;
  }

  const buffer = buffers.get(sessionId);
  const alreadyStreamed = streamed.has(sessionId);
  // 有剩余缓冲说明流式输出只发了一部分；先把尾巴补完。
  // 注意不能像旧代码那样「flush 完就 return」—— 那会把同一条消息里的
  // 图片/文件整块丢掉。
  const pendingTail = Boolean(buffer && buffer.text.trim());

  logger.info(
    `outbound assistant/message: session=${sessionId}; chars=${text.length}; blocks=${blocks.length}; `
    + `media=${mediaBlocks.length}; streamed=${alreadyStreamed}; pendingTail=${pendingTail}`,
  );

  void (async () => {
    if (pendingTail && buffer) {
      await buffer.flush();
    }
    buffers.delete(sessionId);

    // 流式发过就不再整段重发；只有完全没有 chunk 的 provider 才走这条兜底
    if (text && !alreadyStreamed) {
      for (const chunk of chunkText(text, config.textChunkLimit)) {
        await sender.sendText(record.replyTarget, chunk);
      }
    }
    for (const block of mediaBlocks) {
      await sendMediaBlock(block, record, sender, mediaStore, logger);
    }
    streamed.delete(sessionId);
  })().catch(error => {
    logger.error(`send assistant message failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** A content block as delivered in an assistant message. */
type OutboundBlock = {
  type: string;
  text?: string;
  attachment?: { attachmentId?: string; name?: string; mediaType?: string };
};

/**
 * The slice of the DSH attachment store needed to read outbound media bytes.
 * Declared structurally so the plugin does not hard-depend on the store package.
 */
export type MediaStore = {
  readImage(ref: { attachmentId?: string; mediaType?: string }): Promise<{ data: Uint8Array } | undefined>;
  readFileStream(ref: { attachmentId?: string }): AsyncIterable<Uint8Array>;
  imageHostPath?(ref: { attachmentId?: string }): string;
  fileHostPath?(ref: { attachmentId?: string }): string;
};

/** Concatenate an async byte stream into one buffer. */
async function collectStream(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Resolve one media block to bytes and send it through the Yuanbao upload path.
 *
 * Failures are logged and swallowed: one unreadable attachment must not abort
 * the rest of the reply. A failed media send degrades to a text note so the
 * user still learns something was attached.
 */
async function sendMediaBlock(
  block: OutboundBlock,
  record: SessionRecord,
  sender: YuanbaoSender,
  mediaStore: MediaStore | undefined,
  logger: Logger,
): Promise<void> {
  const ref = block.attachment;
  if (!ref?.attachmentId) {
    logger.warn(`outbound media skipped: block without attachmentId; type=${block.type}`);
    return;
  }
  if (!mediaStore) {
    logger.warn(`outbound media skipped: attachment store unavailable; id=${ref.attachmentId}`);
    return;
  }

  // Prefer the stored display name; fall back to the host path's leaf name so
  // MIME detection still sees a real extension.
  let name = ref.name ?? '';
  if (!name) {
    const hostPath = block.type === 'image'
      ? mediaStore.imageHostPath?.({ attachmentId: ref.attachmentId })
      : mediaStore.fileHostPath?.({ attachmentId: ref.attachmentId });
    if (hostPath) name = hostPath.split('/').pop() ?? '';
  }
  if (!name) name = `${block.type}-${ref.attachmentId}`;

  try {
    let data: Uint8Array | undefined;
    if (block.type === 'image') {
      const stored = await mediaStore.readImage({ attachmentId: ref.attachmentId, mediaType: ref.mediaType });
      data = stored?.data;
    } else {
      data = await collectStream(mediaStore.readFileStream({ attachmentId: ref.attachmentId }));
    }
    if (!data || data.byteLength === 0) {
      logger.warn(`outbound media skipped: empty bytes; id=${ref.attachmentId}; name=${name}`);
      // 静默跳过会让用户以为「回复发完了」，其实附件凭空消失；至少说一声。
      await sender.sendText(record.replyTarget, `[附件为空，未发送] ${name}`).catch(() => undefined);
      return;
    }
    const ok = await sender.sendMedia(record.replyTarget, name, data, name);
    if (!ok) {
      logger.warn(`outbound media send failed, notifying by text: ${name}`);
      await sender.sendText(record.replyTarget, `[附件发送失败] ${name}`);
    }
  } catch (error) {
    logger.warn(`outbound media error: id=${ref.attachmentId}; ${error instanceof Error ? error.message : String(error)}`);
  }
}

function handleTurnEnd(
  sessionId: string,
  record: SessionRecord,
  event: SessionEventLike,
  buffers: Map<string, OutboundBuffer>,
  sender: YuanbaoSender,
  logger: Logger,
  streamed: Set<string>,
): void {
  const data = event.data ?? event;
  const reason = data.reason as { kind?: string; error?: { message?: string; code?: string }; reason?: { kind?: string } } | undefined;
  logger.info(`turn end reason: session=${sessionId}; reason=${safeJson(reason)}`);

  const buffer = buffers.get(sessionId);
  if (buffer) {
    void buffer.flush();
    buffers.delete(sessionId);
  }
  // 每轮结束都清掉：否则下一轮的 assistant/message 会因为上一轮的标记
  // 而误判「已经流式发过」，整段文本被吞掉。
  streamed.delete(sessionId);

  record.replyHeartbeat?.finishIfNeeded();
  record.replyHeartbeat = undefined;

  if (reason?.kind === 'error') {
    const message = reason.error?.message ?? 'Unknown agent error';
    void sender.sendText(record.replyTarget, `Agent error: ${message}`).catch(error => {
      logger.error(`send turn error failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
