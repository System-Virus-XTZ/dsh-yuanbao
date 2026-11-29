/**
 * 刷屏引擎
 * ========
 * 参照 yuanbao1 的 FloodEngine：把一条文本按某种「变换风格」反复发送，
 * 支持次数 / 间隔 / 每轮条数 / 中途取消。
 *
 * 与 yuanbao1 的差异：
 *   · yuanbao1 的 C++ 版枚举了 15 种模式但只实现了 8 种，其余落到 default
 *     直接返回原文（等于没变换）。这里 15 种全部实现，`random` 每轮随机挑。
 *   · yuanbao1 按字节变换，处理中文/emoji 会拆坏 UTF-8；这里按码点遍历，
 *     中文和 emoji 都能安全变换。
 *
 * 防跑飞：
 *   · 次数上限、最小间隔、并发任务上限都有硬约束，配置改不大
 *   · 连续失败 3 次自动停（连接断了继续刷没有意义）
 *   · 进程退出时 cancelAll，不留下悬挂的定时器
 */

import type { Logger, ReplyTarget, YuanbaoDshConfig } from './types.js';
import type { YuanbaoSender } from './transport/sender.js';

export const FLOOD_MODES = [
  'random',
  'fullwidth',
  'mock',
  'zalgo',
  'repeat',
  'alternate',
  'emoji',
  'ghost',
  'matrix',
  'earthquake',
  'bubble',
  'firework',
  'rainbow',
  'storm',
  'tsunami',
  'quantum',
] as const;

export type FloodMode = (typeof FLOOD_MODES)[number];

/** 除 `random` 外可单独指定的模式。 */
const CONCRETE_MODES = FLOOD_MODES.filter(mode => mode !== 'random') as FloodMode[];

const MAX_CONCURRENT_TASKS = 3;
const MAX_FAILURES = 3;
const IN_BATCH_GAP_MS = 60;

function randInt(maxExclusive: number): number {
  return Math.floor(Math.random() * maxExclusive);
}

function pick<T>(items: readonly T[]): T {
  return items[randInt(items.length)]!;
}

function isAsciiAlpha(char: string): boolean {
  return /^[A-Za-z]$/.test(char);
}

function isAsciiAlnum(char: string): boolean {
  return /^[A-Za-z0-9]$/.test(char);
}

// ---------------------------------------------------------------------------
// 文本变换
// ---------------------------------------------------------------------------

/** 全角：可见 ASCII 平移 0xFEE0，空格变表意空格。 */
function toFullwidth(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x21 && code <= 0x7e) out += String.fromCodePoint(code + 0xfee0);
    else if (char === ' ') out += '\u3000';
    else out += char;
  }
  return out;
}

/** MOCK：随机大小写，视觉上像在嘲讽。 */
function toMock(text: string): string {
  let out = '';
  for (const char of text) {
    out += isAsciiAlpha(char) && Math.random() < 0.5 ? char.toUpperCase() : char.toLowerCase();
  }
  return out;
}

const ZALGO_UP = ['\u030D', '\u030E', '\u0304', '\u0305', '\u0311', '\u0306', '\u0310', '\u0352', '\u0357', '\u0307', '\u0308', '\u030A'];
const ZALGO_DOWN = ['\u0316', '\u0317', '\u0318', '\u0319', '\u031C', '\u031D', '\u031E', '\u031F', '\u0320', '\u0324', '\u0325', '\u0329'];

/** ZALGO：叠加组合用变音符号，字符会「抖」起来。 */
function toZalgo(text: string): string {
  let out = '';
  for (const char of text) {
    out += char;
    for (let i = randInt(12); i > 0; i -= 1) out += pick(ZALGO_UP);
    for (let i = randInt(6); i > 0; i -= 1) out += pick(ZALGO_DOWN);
  }
  return out;
}

/** REPEAT：每个字符重复 2-5 次。 */
function toRepeat(text: string): string {
  let out = '';
  for (const char of text) {
    const times = 2 + randInt(4);
    out += char.repeat(times);
  }
  return out;
}

/** ALTERNATE：大小写交替。 */
function toAlternate(text: string): string {
  let out = '';
  let upper = true;
  for (const char of text) {
    if (isAsciiAlpha(char)) {
      out += upper ? char.toUpperCase() : char.toLowerCase();
      upper = !upper;
    } else {
      out += char;
    }
  }
  return out;
}

const EMOJI_FACE = ['😀', '😂', '🔥', '💯', '✨', '⚡', '🚀', '🎉', '💥', '🌟'];
const EMOJI_MID = ['⭐', '🌙', '🌞', '🌈', '🍀', '🎵', '⚽', '🦋'];

/** EMOJI：首尾加表情，字母数字之间插表情。 */
function toEmoji(text: string): string {
  let out = `${pick(EMOJI_FACE)} `;
  for (const char of text) {
    out += char;
    if (isAsciiAlnum(char) || /[\u4e00-\u9fa5]/.test(char)) out += pick(EMOJI_MID);
  }
  return `${out} ${pick(EMOJI_FACE)}`;
}

const GHOST = ['\u200B', '\u200C', '\u200D', '\u2060', '\u202F', '\u205F'];

/** GHOST：插入零宽字符，原样看起来正常但复制出来全是隐藏字符。 */
function toGhost(text: string): string {
  let out = '';
  for (const char of text) {
    out += char;
    if (isAsciiAlnum(char) || /[\u4e00-\u9fa5]/.test(char)) {
      for (let i = randInt(4); i > 0; i -= 1) out += pick(GHOST);
    }
  }
  return out;
}

/** MATRIX：字符间点缀数字，黑客帝国风。 */
function toMatrix(text: string): string {
  let out = `${randInt(10)}${randInt(10)} `;
  for (const char of text) {
    out += char + String(randInt(10));
  }
  return `${out} ${randInt(10)}`;
}

/** EARTHQUAKE：叠加删除线/抖动符号，视觉上像在震荡。 */
function toEarthquake(text: string): string {
  const jitter = ['\u0336', '\u0330', '\u0332', '\u0334', '\u0335'];
  let out = ' ≋ ';
  for (const char of text) {
    out += char + pick(jitter);
  }
  return `${out} ≋`;
}

/** BUBBLE：字符间距拉开并加气泡符号。 */
function toBubble(text: string): string {
  const dots = ['°', '∘', '○', '◌', '◦'];
  return `°${Array.from(text).join(' ')} ${pick(dots)}`;
}

const FIREWORK = ['✧˖°', '✨', '🎆', '🎇', '💫', '˗ˏˋ', '´ˎ˗'];

/** FIREWORK：随机插入火花符号。 */
function toFirework(text: string): string {
  let out = `${pick(FIREWORK)} `;
  for (const char of text) {
    out += char;
    if (Math.random() < 0.4) out += pick(FIREWORK);
  }
  return `${out} ${pick(FIREWORK)}`;
}

const RAINBOW = ['🔴', '🟠', '🟡', '🟢', '🔵', '🟣'];

/** RAINBOW：字符后按顺序插彩虹色块。 */
function toRainbow(text: string): string {
  let out = '';
  let index = 0;
  for (const char of text) {
    out += char;
    if (isAsciiAlnum(char) || /[\u4e00-\u9fa5]/.test(char)) {
      out += pick(RAINBOW);
      index += 1;
    }
  }
  // 保证至少有一个色块，短文本也能看出来
  return index === 0 ? `${pick(RAINBOW)}${out}${pick(RAINBOW)}` : out;
}

const STORM = ['🌩', '💨', '⚡', '🌪', '☁️', '🌧'];

/** STORM：字符重复叠加风暴符号。 */
function toStorm(text: string): string {
  let out = '';
  for (const char of text) {
    out += char;
    if (Math.random() < 0.5) out += char;
    if (Math.random() < 0.35) out += pick(STORM);
  }
  return `${pick(STORM)} ${out} ${pick(STORM)}`;
}

/** TSUNAMI：波浪线包裹，字符间夹波浪符。 */
function toTsunami(text: string): string {
  const wave = ['～', '≋', '≈', '〜'];
  let out = '🌊';
  for (const char of text) {
    out += char;
    if (isAsciiAlnum(char) || /[\u4e00-\u9fa5]/.test(char)) out += pick(wave);
  }
  return `${out}🌊`;
}

const SUP = ['⁰', '¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'];
const SUB = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉'];

/** QUANTUM：上标/下标数字随机夹在字符之间，量子态风格。 */
function toQuantum(text: string): string {
  let out = '';
  for (const char of text) {
    out += char;
    out += Math.random() < 0.5 ? pick(SUP) : pick(SUB);
  }
  return `⚛ ${out} ⚛`;
}

/** 应用一种变换；`random` 每轮随机挑一种。 */
export function transformText(text: string, mode: FloodMode): string {
  const effective = mode === 'random' ? pick(CONCRETE_MODES) : mode;
  switch (effective) {
    case 'fullwidth': return toFullwidth(text);
    case 'mock': return toMock(text);
    case 'zalgo': return toZalgo(text);
    case 'repeat': return toRepeat(text);
    case 'alternate': return toAlternate(text);
    case 'emoji': return toEmoji(text);
    case 'ghost': return toGhost(text);
    case 'matrix': return toMatrix(text);
    case 'earthquake': return toEarthquake(text);
    case 'bubble': return toBubble(text);
    case 'firework': return toFirework(text);
    case 'rainbow': return toRainbow(text);
    case 'storm': return toStorm(text);
    case 'tsunami': return toTsunami(text);
    case 'quantum': return toQuantum(text);
    default: return text;
  }
}

/** 把用户/模型给的字符串规整成合法模式；无法识别返回 undefined。 */
export function parseFloodMode(value: string | undefined): FloodMode | undefined {
  const raw = (value ?? '').trim().toLowerCase();
  if (!raw) return 'random';
  return (FLOOD_MODES as readonly string[]).includes(raw) ? (raw as FloodMode) : undefined;
}

// ---------------------------------------------------------------------------
// 引擎
// ---------------------------------------------------------------------------

export type FloodTaskSnapshot = {
  id: string;
  to: string;
  mode: FloodMode;
  count: number;
  sent: number;
  batchSize: number;
  intervalMs: number;
  running: boolean;
  cancelled: boolean;
  failures: number;
  createdAt: number;
  lastError?: string;
};

type InternalTask = FloodTaskSnapshot & {
  text: string;
  target: ReplyTarget;
  timer?: ReturnType<typeof setTimeout>;
};

export type FloodStartInput = {
  to: string;
  message: string;
  mode?: FloodMode;
  count?: number;
  intervalMs?: number;
  batchSize?: number;
};

export class FloodEngine {
  private readonly tasks = new Map<string, InternalTask>();
  private seq = 0;
  private totalTasks = 0;
  private totalSent = 0;

  constructor(
    private readonly sender: YuanbaoSender,
    private readonly config: YuanbaoDshConfig,
    private readonly logger: Logger,
  ) {}

  get enabled(): boolean {
    return this.config.floodEnabled !== false;
  }

  start(input: FloodStartInput): { ok: boolean; task?: FloodTaskSnapshot; error?: string } {
    if (!this.enabled) {
      return { ok: false, error: 'flood engine is disabled (floodEnabled = false)' };
    }
    const active = [...this.tasks.values()].filter(task => task.running).length;
    if (active >= MAX_CONCURRENT_TASKS) {
      return { ok: false, error: `too many running flood tasks (limit ${MAX_CONCURRENT_TASKS}); cancel one first` };
    }

    const text = (input.message ?? '').trim();
    if (!text) return { ok: false, error: 'message is empty' };

    const target = this.sender.resolveTarget(input.to ?? '');
    if (!target) {
      return { ok: false, error: `unrecognised target "${input.to}"; use group:<groupCode> or a user id` };
    }

    // 硬上限 500：配置写再大也不允许，避免一次手误把群刷爆
    const maxCount = clamp(Math.floor(this.config.floodMaxCount ?? 100), 1, 500);
    const count = clamp(Math.floor(input.count ?? 10), 1, maxCount);
    const intervalMs = clamp(Math.floor(input.intervalMs ?? 800), 200, 60_000);
    const batchSize = clamp(Math.floor(input.batchSize ?? 1), 1, 5);

    this.seq += 1;
    const task: InternalTask = {
      id: `flood-${Date.now().toString(36)}-${this.seq}`,
      to: `${target.scope}:${target.groupCode ?? target.targetId}`,
      mode: input.mode ?? 'random',
      text,
      target,
      count,
      sent: 0,
      batchSize,
      intervalMs,
      running: true,
      cancelled: false,
      failures: 0,
      createdAt: Date.now(),
    };
    this.tasks.set(task.id, task);
    this.totalTasks += 1;
    this.logger.info(`flood start: id=${task.id}; target=${task.to}; mode=${task.mode}; count=${count}; interval=${intervalMs}ms; batch=${batchSize}`);

    void this.run(task);
    return { ok: true, task: snapshot(task) };
  }

  cancel(id: string): boolean {
    const task = this.tasks.get(id.trim());
    if (!task) return false;
    task.cancelled = true;
    task.running = false;
    if (task.timer) clearTimeout(task.timer);
    this.tasks.delete(task.id);
    this.logger.info(`flood cancelled: id=${task.id}; sent=${task.sent}/${task.count}`);
    return true;
  }

  cancelAll(): number {
    let cancelled = 0;
    for (const id of [...this.tasks.keys()]) {
      if (this.cancel(id)) cancelled += 1;
    }
    return cancelled;
  }

  list(): FloodTaskSnapshot[] {
    return [...this.tasks.values()].map(snapshot);
  }

  stats(): { active: number; totalTasks: number; totalSent: number; limit: number } {
    return {
      active: [...this.tasks.values()].filter(task => task.running).length,
      totalTasks: this.totalTasks,
      totalSent: this.totalSent,
      limit: MAX_CONCURRENT_TASKS,
    };
  }

  private async run(task: InternalTask): Promise<void> {
    const tick = async (): Promise<void> => {
      if (task.cancelled) return;
      for (let i = 0; i < task.batchSize && task.sent < task.count; i += 1) {
        if (task.cancelled) return;
        const output = transformText(task.text, task.mode);
        const result = await this.sender.sendRaw(task.target, [
          { msg_type: 'TIMTextElem', msg_content: { text: output } },
        ]);
        task.sent += 1;
        this.totalSent += 1;
        if (!result.ok) {
          task.failures += 1;
          task.lastError = result.error ?? 'send failed';
          this.logger.warn(`flood send failed: id=${task.id}; failures=${task.failures}; ${task.lastError}`);
          // 连接断了继续刷既无意义又会堆积失败
          if (task.failures >= MAX_FAILURES) {
            this.logger.warn(`flood stopped after ${task.failures} consecutive failures: id=${task.id}`);
            this.finish(task);
            return;
          }
        } else {
          task.failures = 0;
          task.lastError = undefined;
        }
        if (i + 1 < task.batchSize && task.sent < task.count) {
          await new Promise(resolve => setTimeout(resolve, IN_BATCH_GAP_MS));
        }
      }

      if (task.cancelled) return;
      if (task.sent >= task.count) {
        this.finish(task);
        return;
      }
      task.timer = setTimeout(() => { void tick(); }, task.intervalMs);
      task.timer.unref?.();
    };

    await tick();
  }

  private finish(task: InternalTask): void {
    task.running = false;
    if (task.timer) clearTimeout(task.timer);
    task.timer = undefined;
    this.tasks.delete(task.id);
    this.logger.info(`flood finished: id=${task.id}; sent=${task.sent}/${task.count}; failures=${task.failures}`);
  }
}

function snapshot(task: InternalTask): FloodTaskSnapshot {
  return {
    id: task.id,
    to: task.to,
    mode: task.mode,
    count: task.count,
    sent: task.sent,
    batchSize: task.batchSize,
    intervalMs: task.intervalMs,
    running: task.running,
    cancelled: task.cancelled,
    failures: task.failures,
    createdAt: task.createdAt,
    ...(task.lastError ? { lastError: task.lastError } : {}),
  };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
