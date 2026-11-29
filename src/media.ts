import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { YuanbaoMsgBodyElement } from './types.js';
import type { Logger } from './types.js';

/** Image media types accepted by the DSH attachment store. */
export const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Extension -> media type, used when the payload does not declare one. */
const EXT_TO_MEDIA: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** A media resource referenced by one inbound message element. */
export type InboundMedia = {
  kind: 'image' | 'file';
  url: string;
  name: string;
  /** Text placeholder inserted into the message body, e.g. `[image: a.jpg]`. */
  placeholder: string;
};

/**
 * The slice of DSH's AttachmentStore this plugin needs. Declared structurally
 * so the plugin does not hard-depend on @deepseek-ai/dsh-attachment.
 *
 * `fileHostPath` is the read-only execution-world path of a stored file. The
 * attachment service deliberately keeps file **bytes** out of provider
 * requests: the model receives a handle text naming the file plus this path,
 * not a content block. That is why `buildMediaBlocks` renders files as text.
 */
export type AttachmentStoreLike = {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<unknown>;
  saveFile(input: { data: Uint8Array; name?: string }): Promise<unknown>;
  fileHostPath?(ref: unknown): string | undefined;
};

function extensionOf(nameOrUrl: string): string {
  const clean = nameOrUrl.split('?')[0] ?? '';
  const dot = clean.lastIndexOf('.');
  const slash = clean.lastIndexOf('/');
  if (dot <= slash || dot < 0) return '';
  return clean.slice(dot).toLowerCase();
}

/** Guess an image media type from a filename or URL; undefined when not an image. */
export function guessImageMediaType(nameOrUrl: string): string | undefined {
  const ext = extensionOf(nameOrUrl);
  const media = EXT_TO_MEDIA[ext];
  return media && IMAGE_MEDIA_TYPES.has(media) ? media : undefined;
}

/** Pick a display filename, falling back to a generated one. */
function mediaName(candidate: string | undefined, fallback: string): string {
  const name = typeof candidate === 'string' ? candidate.trim() : '';
  return name && !name.includes('/') && !name.includes('\\') ? name : fallback;
}

/**
 * Extract media resources from a message body.
 *
 * The gateway delivers images as `TIMImageElem` with the actual URLs inside
 * `image_info_array` (never in `msg_content.url`), so reading only the top-level
 * field silently drops every image. Files, video and voice carry a top-level
 * `url`. This mirrors the reference `yuanbao-openclaw-plugin` behaviour of
 * preferring the medium-size image variant for download.
 */
export function extractMedias(body: YuanbaoMsgBodyElement[]): InboundMedia[] {
  const medias: InboundMedia[] = [];
  let imageCount = 0;
  let fileCount = 0;

  for (const elem of body) {
    const content = elem.msg_content ?? {};

    if (elem.msg_type === 'TIMImageElem') {
      const info = Array.isArray(content.image_info_array) ? content.image_info_array : [];
      // Prefer the medium variant (index 1); fall back to the original.
      const chosen = info[1] ?? info[0];
      const url = typeof chosen?.url === 'string' ? chosen.url : '';
      if (!url) continue;
      imageCount += 1;
      const uuid = typeof content.uuid === 'string' ? content.uuid : '';
      const dims = chosen?.width && chosen?.height ? `_${chosen.width}_${chosen.height}` : '';
      const ext = extensionOf(uuid) || extensionOf(url) || '.jpg';
      const stem = uuid ? uuid.replace(/\.[^.]*$/, '') : `image${imageCount}`;
      const name = mediaName(`${stem}${dims}${ext}`, `image${imageCount}${ext}`);
      medias.push({ kind: 'image', url, name, placeholder: `[image:${name}]` });
      continue;
    }

    if (elem.msg_type === 'TIMFileElem' || elem.msg_type === 'TIMVideoFileElem') {
      const url = typeof content.url === 'string' ? content.url : '';
      if (!url) continue;
      fileCount += 1;
      const name = mediaName(
        typeof content.file_name === 'string' ? content.file_name : undefined,
        `file${fileCount}`,
      );
      medias.push({ kind: 'file', url, name, placeholder: `[file:${name}]` });
      continue;
    }

    if (elem.msg_type === 'TIMSoundElem') {
      const url = typeof content.url === 'string' ? content.url : '';
      if (!url) continue;
      fileCount += 1;
      const name = mediaName(
        typeof content.file_name === 'string' ? content.file_name : undefined,
        `voice${fileCount}.silk`,
      );
      medias.push({ kind: 'file', url, name, placeholder: `[file:${name}]` });
    }
  }

  return medias;
}

/** Render media placeholders in body order, so the agent sees where each sits. */
export function mediaPlaceholders(body: YuanbaoMsgBodyElement[]): string[] {
  return extractMedias(body).map(m => m.placeholder);
}

/**
 * Download one media resource with a hard size ceiling.
 * Returns undefined on any failure: a missing attachment must never drop the
 * whole message, since the text is usually still meaningful on its own.
 */
export async function downloadMedia(
  media: InboundMedia,
  logger: Logger,
  maxBytes = 20 * 1024 * 1024,
  timeoutMs = 30_000,
  externalSignal?: AbortSignal,
): Promise<{ data: Uint8Array; mediaType?: string } | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(media.url, { signal: controller.signal });
    if (!response.ok) {
      logger.warn(`media download failed: ${media.name}; status=${response.status}`);
      return undefined;
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > maxBytes) {
      logger.warn(`media too large: ${media.name}; bytes=${declared}; limit=${maxBytes}`);
      return undefined;
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      logger.warn(`media too large after download: ${media.name}; bytes=${buffer.byteLength}`);
      return undefined;
    }
    const headerType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim();
    return { data: buffer, mediaType: headerType || undefined };
  } catch (error) {
    logger.warn(`media download error: ${media.name}; ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Persist downloaded media into the DSH attachment store and build the content
 * blocks the agent understands.
 *
 * - Images become `image` blocks (the model can actually see them).
 * - Files become a **text handle**: the attachment service keeps file bytes out
 *   of provider requests and the model reads the stored file through a
 *   read-only path on demand. Emitting a `{type:'file'}` block would be an
 *   unknown content block and the file would silently vanish.
 * - Failures degrade to a text note so the model still knows something was
 *   attached instead of getting a message that looks attachment-free.
 */
export async function buildMediaBlocks(params: {
  body: YuanbaoMsgBodyElement[];
  attachments?: AttachmentStoreLike;
  logger: Logger;
  /** Exchange a resource-id URL for a downloadable COS URL (direct GET is 401). */
  resolveUrl?: (rawUrl: string) => Promise<string | undefined>;
  signal?: AbortSignal;
}): Promise<ContentBlock[]> {
  const { body, attachments, logger, resolveUrl, signal } = params;
  const medias = extractMedias(body);
  if (medias.length === 0) return [];

  if (!attachments) {
    logger.warn(`media skipped: attachment store unavailable; count=${medias.length}`);
    return medias.map(m => textBlock(`[${m.kind}: ${m.name}（附件存储不可用，内容未保存）]`));
  }

  const blocks: ContentBlock[] = [];
  logger.info(`buildMediaBlocks: extracted=${medias.length}; bodyLen=${body.length}`);

  for (const media of medias) {
    if (signal?.aborted) {
      logger.warn(`media processing aborted: ${media.name}`);
      break;
    }
    logger.info(`buildMediaBlocks: media kind=${media.kind}; url=${media.url.slice(0, 120)}; name=${media.name}`);

    // 入站媒体给的是 hunyuan resourceId 地址，直接 GET 返回 401；
    // 必须先换成真正的 COS 地址再下载。
    let effective = media;
    if (resolveUrl && media.url.includes('resourceId=')) {
      const resolved = await resolveUrl(media.url);
      if (resolved) {
        effective = { ...media, url: resolved };
        logger.info(`media url resolved: name=${media.name}`);
      } else {
        logger.warn(`media url unresolved, trying raw: name=${media.name}`);
      }
    }

    const downloaded = await downloadMedia(effective, logger, undefined, undefined, signal);
    if (!downloaded) {
      blocks.push(textBlock(`[${media.kind}: ${media.name}（下载失败）]`));
      continue;
    }

    try {
      const guessed = media.kind === 'image' ? guessImageMediaType(media.name) : undefined;
      const mediaType = guessed ?? downloaded.mediaType;
      if (media.kind === 'image' && mediaType && IMAGE_MEDIA_TYPES.has(mediaType)) {
        const ref = await attachments.saveImage({ data: downloaded.data, mediaType, name: media.name });
        blocks.push({ type: 'image', attachment: ref } as unknown as ContentBlock);
        logger.info(`media attached as image: ${media.name}; bytes=${downloaded.data.byteLength}`);
        continue;
      }

      const ref = await attachments.saveFile({ data: downloaded.data, name: media.name });
      const hostPath = attachments.fileHostPath?.(ref);
      const handle = hostPath
        ? `[文件: ${media.name}（${downloaded.data.byteLength} 字节）] 只读路径: ${hostPath}`
        : `[文件: ${media.name}（${downloaded.data.byteLength} 字节）] 已保存为附件，可用文件读取工具按名称定位`;
      blocks.push(textBlock(handle));
      logger.info(`media attached as file handle: ${media.name}; bytes=${downloaded.data.byteLength}; path=${hostPath ?? '(none)'}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`media persist failed: ${media.name}; ${reason}`);
      blocks.push(textBlock(`[${media.kind}: ${media.name}（保存失败: ${reason}）]`));
    }
  }

  return blocks;
}

/** Small helper so every degradation path produces a text block. */
function textBlock(text: string): ContentBlock {
  return { type: 'text', text } as ContentBlock;
}
