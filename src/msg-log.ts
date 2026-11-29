/**
 * 消息日志（JSONL）
 * ================
 * 参照 yuanbao1 的 MSG_LOG：把收发消息按天落盘，便于事后排查
 * 「agent 到底收到了什么 / 它回了什么」，以及做简单的按日统计。
 *
 * 设计取舍：
 *   · 每行一条 JSON，按天一个文件（YYYY-MM-DD.jsonl），方便 grep / jq
 *   · 写入串行化，避免并发 append 交错；失败只 warn，不影响消息收发
 *   · 文本截断到 4000 字符，防止一条超长消息把日志撑爆
 *   · 关闭开关（msgLogEnabled=false）时不产生任何磁盘写入
 */

import { homedir as osHomedir } from 'node:os';
import type { ChatScope, Logger, YuanbaoDshConfig } from './types.js';

/** 一条日志记录 */
export type MsgLogEntry = {
  /** 毫秒时间戳 */
  ts: number;
  /** 入站 / 出站 */
  direction: 'in' | 'out';
  /** 哪个 bot 账号（多 bot 时用于区分消息流） */
  accountId?: string;
  scope: ChatScope;
  /** group:<code> 或 direct:<userId> */
  peer: string;
  groupCode?: string;
  groupName?: string;
  senderId?: string;
  senderName?: string;
  messageId?: string;
  /** 文本 / 媒体 / 表情 / 撤回 / 系统通知 */
  kind: 'text' | 'media' | 'sticker' | 'recall' | 'system';
  text?: string;
  media?: Array<{ kind: string; name?: string; url?: string }>;
  /** 出站消息：是否真的发送成功（入站消息不带此字段） */
  ok?: boolean;
};

const LOG_DIR = '.yuanbao-msglog';
const MAX_TEXT_CHARS = 4000;

function logDir(): string {
  // 顺序：DSH_HOME → $HOME/.dsh → os.homedir()/.dsh。
  // 最后一级不能省：systemd 起的进程经常没有 HOME（本机 dsh.service 就是），
  // 少了它整个持久化会静默失效 —— 文件写不出来，也不会报错。
  const home = process.env.DSH_HOME
    || (process.env.HOME ? `${process.env.HOME}/.dsh` : `${osHomedir()}/.dsh`);
  if (!home) return '';
  return `${home}/${LOG_DIR}`;
}

/** YYYY-MM-DD in local time. */
export function dayKey(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Serialise appends so concurrent messages never interleave inside one line. */
let writeChain: Promise<void> = Promise.resolve();

/**
 * Append one entry to today's log file.
 *
 * Never throws: logging is diagnostics, and a full disk must not stop the bot
 * from answering.
 */
export function recordMessage(
  config: YuanbaoDshConfig,
  entry: Omit<MsgLogEntry, 'ts'>,
  logger?: Pick<Logger, 'warn'>,
): void {
  if (!config.msgLogEnabled) return;
  const dir = logDir();
  if (!dir) return;

  const line: MsgLogEntry = {
    ts: Date.now(),
    ...entry,
    ...(entry.text ? { text: entry.text.slice(0, MAX_TEXT_CHARS) } : {}),
  };

  const file = `${dir}/${dayKey()}.jsonl`;
  const payload = `${JSON.stringify(line)}\n`;
  writeChain = writeChain
    .then(async () => {
      const { mkdir, appendFile } = await import('node:fs/promises');
      await mkdir(dir, { recursive: true });
      await appendFile(file, payload, 'utf8');
    })
    .catch((error: unknown) => {
      logger?.warn(`msg log write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
}

/** Read the most recent `limit` entries, newest last. */
export async function readRecentMessages(
  limit: number,
): Promise<{ entries: MsgLogEntry[]; files: string[] }> {
  const dir = logDir();
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit) || 50));
  if (!dir) return { entries: [], files: [] };

  try {
    const { readdir, readFile } = await import('node:fs/promises');
    const names = (await readdir(dir))
      .filter(name => name.endsWith('.jsonl'))
      .sort()
      .reverse();
    const entries: MsgLogEntry[] = [];
    const used: string[] = [];
    for (const name of names) {
      const raw = await readFile(`${dir}/${name}`, 'utf8').catch(() => '');
      if (!raw) continue;
      used.push(name.replace(/\.jsonl$/, ''));
      const lines = raw.split('\n');
      // Walk backwards so a 1MB file does not need a full parse.
      for (let i = lines.length - 1; i >= 0 && entries.length < safeLimit; i -= 1) {
        const text = lines[i]?.trim();
        if (!text) continue;
        try {
          entries.push(JSON.parse(text) as MsgLogEntry);
        } catch {
          // A torn last line (process killed mid-write) is expected; skip it.
        }
      }
      if (entries.length >= safeLimit) break;
    }
    return { entries: entries.reverse(), files: used };
  } catch {
    // Missing directory simply means nothing has been logged yet.
    return { entries: [], files: [] };
  }
}

/** Per-day entry counts, newest day first. */
export async function messageLogStats(): Promise<Array<{ day: string; entries: number; bytes: number }>> {
  const dir = logDir();
  if (!dir) return [];
  try {
    const { readdir, stat, readFile } = await import('node:fs/promises');
    const names = (await readdir(dir)).filter(name => name.endsWith('.jsonl')).sort().reverse();
    const result: Array<{ day: string; entries: number; bytes: number }> = [];
    for (const name of names) {
      const info = await stat(`${dir}/${name}`).catch(() => undefined);
      if (!info) continue;
      const raw = await readFile(`${dir}/${name}`, 'utf8').catch(() => '');
      const entries = raw ? raw.split('\n').filter(line => line.trim()).length : 0;
      result.push({ day: name.replace(/\.jsonl$/, ''), entries, bytes: info.size });
    }
    return result;
  } catch {
    return [];
  }
}

/** Absolute path of the log directory (for diagnostics in tool output). */
export function messageLogPath(): string {
  return logDir();
}
