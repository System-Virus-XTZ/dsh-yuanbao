/**
 * 撤回监控
 * ========
 * 参照 yuanbao1 的 RECALL_MONITOR：群成员撤回消息时，平台会推一条
 * `Group.CallbackAfterRecallMsg`，里面只有 `recall_msg_seq_list`（消息 id /
 * 序号），没有原内容 —— 原内容必须从我们自己维护的历史里回查。
 *
 * 设计取向：**只做标注，不发通知**。
 *
 *   撤回不是「群里多了一句话」，而是「刚才那句话作废了」。所以这里不往
 *   群里发任何东西，而是给历史里对应的那条消息打上 `recalled` 标记；
 *   下次 @bot 拼上下文时，那一行会渲染成
 *
 *     Alice: 刚才那个方案怎么样（已撤回，操作者 Alice）
 *
 *   模型看到的还是原来的句子，但知道它已经作废 —— 既不会把已撤回的内容
 *   当成有效信息继续引用，也不会突然看到一条没头没尾的「撤回通知」。
 *
 *   顺带一个好处：群成员不会因为撤回而被打扰（原实现每撤回一条就发一条
 *   通知，在热闹的群里等于刷屏），而 agent 的认知仍然准确。
 *
 * 为什么不做成「把撤回转给 agent」：
 *   那会让 agent 每条撤回都开一次轮次，既浪费 token 又容易在群里
 *   多嘴评论「你怎么撤回了」。
 */

import type { Logger, YuanbaoDshConfig, YuanbaoInboundMessage } from './types.js';
import {
  deriveChatKey,
  markMediaRecalled,
  markTextRecalled,
  schedulePersist,
} from './chat-history.js';
import { recordMessage } from './msg-log.js';

/** 撤回事件的 callback_command 形态（不同版本大小写/后缀不一致） */
const RECALL_COMMANDS = new Set([
  'Group.CallbackAfterRecallMsg',
  'Group.CallbackAfterRecallMsgEx',
  'Group.CallbackRecallMsg',
]);

/** 判断这条推送是不是撤回事件。 */
export function isRecallEvent(msg: YuanbaoInboundMessage): boolean {
  const command = (msg.callback_command ?? '').trim();
  if (command && (RECALL_COMMANDS.has(command) || /recall/i.test(command))) return true;
  return Array.isArray(msg.recall_msg_seq_list) && msg.recall_msg_seq_list.length > 0;
}

/** 单条撤回的标注结果，只用于日志与消息日志，不发群。 */
type RecallMark = {
  messageId: string;
  /** 命中的历史条目（没有命中说明这条消息不在上下文里） */
  matched: boolean;
  /** 被撤回的原文（命中时才有） */
  body?: string;
  sender?: string;
  /** 被撤回的是一条媒体消息 */
  media: boolean;
};

/**
 * 处理一条撤回事件：把历史里的原消息标记为已撤回。
 *
 * 群号缺失时直接放弃：撤回事件不带会话信息，无法定位历史。
 */
export async function handleRecall(params: {
  msg: YuanbaoInboundMessage;
  config: YuanbaoDshConfig;
  logger: Logger;
  /** 事件来自哪个 bot 账号（消息日志按账号分桶） */
  accountId: string;
}): Promise<void> {
  const { msg, config, logger, accountId } = params;

  if (config.recallTrack === false) {
    logger.info(`recall event ignored: recallTrack=false; id=${msg.msg_id ?? ''}`);
    return;
  }

  const groupCode = (msg.group_code ?? '').trim();
  if (!groupCode) {
    logger.warn(`recall event dropped: missing group_code; callback=${msg.callback_command ?? ''}; id=${msg.msg_id ?? ''}`);
    return;
  }

  const list = Array.isArray(msg.recall_msg_seq_list) ? msg.recall_msg_seq_list : [];
  if (list.length === 0) {
    logger.warn(`recall event dropped: empty recall_msg_seq_list; group=${groupCode}`);
    return;
  }

  // 历史与群共享（不区分 bot）：同一个群里 A bot 看到的撤回，
  // B bot 的会话上下文也应该知道。
  const chatKey = deriveChatKey(true, groupCode, msg.from_account);
  const operator = (msg.sender_nickname ?? '').trim()
    || (msg.from_account ?? '').trim()
    || 'unknown';

  logger.info(`recall event: group=${groupCode}; operator=${operator}; count=${list.length}; callback=${msg.callback_command ?? ''}`);

  const marks: RecallMark[] = [];

  for (const item of list) {
    const recalledId = (item.msg_id ?? item.msgId ?? '').trim();
    // 平台不同版本给的是数字或字符串，统一转成 number 再比对
    const recalledSeq = Number(item.msg_seq ?? 0) || 0;
    if (!recalledId && recalledSeq <= 0) continue;

    const ref = {
      ...(recalledId ? { messageId: recalledId } : {}),
      ...(recalledSeq > 0 ? { messageSeq: recalledSeq } : {}),
    };

    // 1) 文本历史：打标记（不删正文）
    const text = markTextRecalled(chatKey, ref, operator);
    // 2) 媒体历史：一并标记，避免之后「引用这条已撤回的图」又把实体递给模型
    const media = recalledId ? markMediaRecalled(chatKey, { messageId: recalledId }, operator) : undefined;

    marks.push({
      messageId: recalledId || `seq:${recalledSeq}`,
      matched: Boolean(text),
      ...(text ? { body: text.body.slice(0, 200), sender: text.sender } : {}),
      media: Boolean(media),
    });

    if (text) {
      logger.info(`recall marked in history: group=${groupCode}; id=${recalledId || `seq:${recalledSeq}`}; sender=${text.sender}; by=${operator}; chars=${text.body.length}`);
    } else {
      // 没命中很常见：这条消息早于 historyLimit、没有正文、或者进程刚启动
      logger.info(`recall not in history (nothing to mark): group=${groupCode}; id=${recalledId || `seq:${recalledSeq}`}; by=${operator}`);
    }
  }

  if (marks.length === 0) return;

  // 标记改了内存历史，落盘一次（防抖）
  schedulePersist(logger);

  // 消息日志：记一条 recall 事件，方便事后回查「谁撤了什么」。
  // 这是本地诊断日志，不进群、不进模型上下文。
  recordMessage(config, {
    direction: 'in',
    accountId,
    scope: 'group',
    peer: `group:${groupCode}`,
    groupCode,
    senderId: msg.from_account,
    senderName: operator,
    messageId: msg.msg_id,
    kind: 'recall',
    text: marks
      .map((m) => (m.matched
        ? `撤回 ${m.messageId}（${m.sender ?? 'unknown'}: ${m.body ?? ''}）`
        : `撤回 ${m.messageId}（不在上下文中）`))
      .join('; '),
  }, logger);
}
