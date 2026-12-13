/**
 * rng.ts —— 确定性伪随机数（xorshift32）
 *
 * 设计约束（docs/fight/63 §7.7 裁定 ①：seeded RNG）：
 *   - **零外部依赖**：不 import three / DOM / 任何其它模块，可被纯 Node 与 Web Worker 直接加载。
 *   - **零隐藏随机源**：不调用宿主全局随机函数、时间源或加密 API；相同 seed 恒产生相同序列。
 *   - **可派生**：fork(salt) 从当前状态派生独立子流且**不推进父流**，使「同 seed + 同 salt」
 *     与调用顺序无关 —— 这是「TT 开/关不改变根着法」与回放复现的基础。
 *
 * 典型用法：
 *   const base = new Rng(seed);
 *   const noise = base.fork(moveSalt).next();   // 与顺序无关
 *   const r2 = base.fork();                     // 独立子流
 *   const n = base.range(0, 10);
 *
 * 注意：xorshift32 的 0 态是吸收态（永远返回 0），构造/步进时统一归一到
 * 0x9e3779b9（黄金比例常数，非随机源），保证任何 uint32 seed 都可用。
 */

/** 项目默认种子（固定常量，非随机源）；调用方未指定时回退到这里。 */
export const DEFAULT_AI_SEED = 0x6d2b79f5;

/** xorshift32 的零态替身（黄金比例常数，纯常量）。 */
const NONZERO = 0x9e3779b9;

/**
 * 混合若干整数到一个 uint32 种子（FNV-1a + murmur3 finalizer 风格，纯整数运算）。
 * 用于 fork / 局面派生 seed，不引入任何运行时随机源。
 */
export function mixSeed(seed: number, ...parts: number[]): number {
  let h = (seed >>> 0) || NONZERO;
  for (let i = 0; i < parts.length; i++) {
    let x = ((parts[i]! | 0) ^ (h + 0x9e3779b9 + (h << 6) + (h >>> 2))) | 0;
    x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
    h = ((x ^ (x >>> 16)) >>> 0) || NONZERO;
  }
  return h >>> 0;
}

/** 把字符串折进种子（用于按 FEN / 对局标识派生可复现 seed）。 */
export function hashString(seed: number, s: string): number {
  let h = (seed >>> 0) || NONZERO;
  for (let i = 0; i < s.length; i++) h = mixSeed(h, s.charCodeAt(i));
  return h >>> 0;
}

/** 把任意入参归一为 uint32 种子；脏值（NaN/Infinity/undefined）回退默认常量。 */
export function normalizeSeed(value: unknown): number {
  const n = Number(value);
  // 口径（P2-2 · 全项目统一表述）：
  //   非有限值（NaN / Infinity / undefined / 非数值串）→ 回退 DEFAULT_AI_SEED；
  //   有限值 → clamp 到 0..4294967295 后 `>>>0`。
  //   注意负数→0、超 uint32→4294967295 属 clamp，**不是**回退默认种子。
  if (!Number.isFinite(n)) return DEFAULT_AI_SEED;
  return Math.min(4294967295, Math.max(0, Math.round(n))) >>> 0;
}

/** xorshift32 seeded PRNG。 */
export class Rng {
  private s: number;

  constructor(seed: number = DEFAULT_AI_SEED) {
    this.s = (seed >>> 0) || NONZERO;
  }

  /** 下一个 uint32（原始状态值，供 Zobrist 表生成等用途）。 */
  nextUint32(): number {
    let x = this.s;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    this.s = x || NONZERO;
    return this.s;
  }

  /** [0, 1) 浮点。 */
  next(): number { return this.nextUint32() / 4294967296; }

  /** [min, max) 浮点。 */
  range(min: number, max: number): number { return min + (max - min) * this.next(); }

  /** [min, max] 闭区间整数。 */
  int(min: number, max: number): number {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (hi <= lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  /**
   * 派生独立子流。**不推进父流**：结果仅由 (this.state, salt) 决定，
   * 因此同一 (seed, salt) 无论何时、按什么顺序 fork 都得到相同子序列。
   * 这对「TT 改变走法排序但不改变扰动分配」是必需的。
   */
  fork(salt: number = 0): Rng { return new Rng(mixSeed(this.s, salt)); }

  /** 复制当前流（状态相同，互不影响）。 */
  clone(): Rng {
    const r = new Rng(1);
    r.s = this.s;
    return r;
  }

  /** 当前状态（只读，便于持久化 / 调试）。 */
  get state(): number { return this.s; }
}

/** 工厂函数，便于与 createAIEngine 等命名风格一致。 */
export function createRng(seed: number = DEFAULT_AI_SEED): Rng { return new Rng(seed); }

export default Rng;
