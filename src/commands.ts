/**
 * IM 侧斜杠命令
 * ============
 * 元宝聊天窗口里直接敲 `/xxx`，不经过模型、不消耗 token —— 与 DSH 官方
 * 斜杠命令（`ctx.commands.register`）的定位一致，只是这里的「交互面」是
 * 元宝 IM 而不是 Web 输入框。
 *
 * 官方内置命令里，只有「人能主动触发、且不需要 UI 能力」的那部分在 IM 里
 * 有意义。对照如下：
 *
 *   DSH 官方      本插件           说明
 *   ─────────────────────────────────────────────────────────
 *   (无 /stop)    /stop            中断当前会话正在跑的 turn
 *   (无)          /status          查看当前会话状态
 *   (无)          /reset, /new    重置当前会话
 *   (无)          /model           查看当前模型路由（只读）
 *   /compact      /compact         IM 侧无法可靠触发压缩，给出指引
 *   /plan /goal /permission /feedback /export —— 依赖 Web/CLI 的交互面，
 *   IM 里不提供，/help 会提示去 Web 端使用。
 *
 * `/stop` 用的就是 DSH 官方的取消语义：`agent.cancel({ kind: 'user' })`
 * （见 @deepseek-ai/dsh-session 的 AgentCancelCause），不是自造的假停止。
 */

import type { ChatScope, Logger, ReplyTarget, YuanbaoDshConfig } from './types.js';
import type { SessionManager } from './session/manager.js';
import type { YuanbaoSender } from './transport/sender.js';
import type { FloodEngine } from './flood.js';

export type BuiltinCommandParams = {
  text: string;
  scope: ChatScope;
  peerId: string;
  replyTarget: ReplyTarget;
  manager: SessionManager;
  sender: YuanbaoSender;
  logger: Logger;
  config?: YuanbaoDshConfig;
  /** 当前 bot 的刷屏引擎：/stop 时一并刹车，避免「人喊停但还在刷」 */
  flood?: FloodEngine;
};

/** 规范命令名 → 别名。别名同时接受 `/yb-` 前缀，兼容旧版。 */
const ALIASES = new Map<string, CanonicalCommand>([
  ['/help', 'help'],
  ['/帮助', 'help'],
  ['/yb-help', 'help'],
  ['/yuanbao-help', 'help'],

  ['/stop', 'stop'],
  ['/停止', 'stop'],
  ['/yb-stop', 'stop'],
  ['/yuanbao-stop', 'stop'],

  ['/status', 'status'],
  ['/状态', 'status'],
  ['/yb-status', 'status'],
  ['/yuanbao-status', 'status'],

  ['/reset', 'reset'],
  ['/new', 'reset'],
  ['/重置', 'reset'],
  ['/yb-reset', 'reset'],
  ['/yuanbao-reset', 'reset'],

  ['/model', 'model'],
  ['/模型', 'model'],
  ['/yb-model', 'model'],

  ['/compact', 'compact'],
  ['/压缩', 'compact'],
  ['/yb-compact', 'compact'],
]);

type CanonicalCommand = 'help' | 'stop' | 'status' | 'reset' | 'model' | 'compact';

const HELP_TEXT = [
  '元宝 DSH 命令（命令不经过模型，不消耗 token；群里发送仍需 @bot）：',
  '',
  '/stop      中断当前会话正在跑的回复',
  '/status    查看当前会话状态',
  '/reset     重置当前会话（/new 同义）',
  '/model     查看当前模型路由',
  '/compact   上下文压缩（需在 DSH Web 端操作）',
  '/help      显示本列表',
  '',
  '兼容旧写法：/yb-stop、/yb-status、/yb-reset、/yb-help',
  '',
  'DSH 官方命令 /plan、/goal、/permission、/feedback、/export 依赖 Web/CLI 交互面，请在 DSH Web 端使用。',
].join('\n');

export async function handleBuiltinCommand(params: BuiltinCommandParams): Promise<boolean> {
  const raw = params.text.trim();
  if (!raw.startsWith('/')) return false;

  // 命令只取第一行：后面可以跟参数，也可以是多行文本
  const firstLine = raw.split('\n', 1)[0]?.trim() ?? '';
  const spaceIndex = firstLine.search(/\s/);
  const name = (spaceIndex === -1 ? firstLine : firstLine.slice(0, spaceIndex)).toLowerCase();
  const arg = spaceIndex === -1 ? '' : firstLine.slice(spaceIndex).trim();

  const command = ALIASES.get(name);
  if (!command) {
    // 未注册的斜杠命令交给 agent 处理：用户可能只是在聊 "/path/to/file"
    params.logger.debug(`unknown command ignored: ${name}`);
    return false;
  }

  params.logger.info(`builtin command: ${command}; arg=${arg ? arg.slice(0, 80) : '(none)'}`);

  switch (command) {
    case 'help':
      await params.sender.sendText(params.replyTarget, HELP_TEXT);
      return true;

    case 'stop': {
      const result = await params.manager.cancel(params.scope, params.peerId);
      // 刷屏任务是独立于 agent 轮次的后台循环，刹车时要一起停 ——
      // 用户敲 /stop 的意思通常是「现在就停」，不是「停一半」。
      let floodCancelled = 0;
      try {
        floodCancelled = params.flood?.cancelAll() ?? 0;
      } catch (error) {
        params.logger.warn(`flood cancelAll failed: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (!result.found) {
        const floodNote = floodCancelled > 0 ? `\n已停止 ${floodCancelled} 个刷屏任务。` : '';
        await params.sender.sendText(params.replyTarget, `当前没有活跃会话，无需停止。${floodNote}`.trim());
        return true;
      }

      const lines = [
        '已发送停止指令（agent.cancel kind=user）。',
        `会话：${result.sessionId}`,
      ];
      if (floodCancelled > 0) lines.push(`同时停止当前 bot 的 ${floodCancelled} 个刷屏任务。`);
      lines.push('正在生成的回复会立即中断，已发出去的内容不会撤回。');
      await params.sender.sendText(params.replyTarget, lines.join('\n'));
      return true;
    }

    case 'status': {
      const status = params.manager.getStatus(params.scope, params.peerId);
      const model = params.manager.getModelRoute();
      const route = model ? `${model.provider} / ${model.model}` : '继承宿主 agent-default-model';
      await params.sender.sendText(params.replyTarget, [status, `model: ${route}`].join('\n'));
      return true;
    }

    case 'reset': {
      await params.manager.remove(params.scope, params.peerId);
      await params.sender.sendText(
        params.replyTarget,
        '当前元宝会话已重置：agent 上下文与排队中的消息都清空了，下一条消息会开一个新会话。',
      );
      return true;
    }

    case 'model': {
      const model = params.manager.getModelRoute();
      const text = model
        ? `当前模型：${model.provider} / ${model.model}\n（由插件 config 或宿主 agent-default-model 决定，IM 侧只读）`
        : '当前继承宿主的 agent-default-model，插件没有显式指定 provider/model。';
      await params.sender.sendText(params.replyTarget, text);
      return true;
    }

    case 'compact': {
      // DSH 的压缩由 compaction 插件在会话/轮次层面执行，没有面向第三方插件的
      // 稳定调用入口；在 IM 里假装压缩成功比不压缩更糟。
      await params.sender.sendText(
        params.replyTarget,
        '上下文压缩请在 DSH Web 端使用 /compact。\n'
        + 'IM 侧暂时无法可靠触发压缩；如果你只是想让对话轻一点，可以发 /reset 重开一个会话（上下文会清空）。',
      );
      return true;
    }

    default:
      return false;
  }
}
