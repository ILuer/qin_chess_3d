/**
 * engine.js —— AI 对手对外接口
 *
 * 策略：
 *   1) 首选 module Web Worker（`new Worker(url, { type:'module' })`），彻底不阻塞主线程
 *   2) Worker 创建失败（例如以 file:// 打开页面、浏览器不支持 module worker）
 *      自动降级为**主线程时间切片搜索**（迭代加深 + 时间上限 + 每两个根走法 yield 一次）
 *
 * 对外只暴露 think()，调用方无需关心底层用的是哪种。
 */

import { boardFromFen } from '../core/board.ts';
import { DEFAULT_AI_SEED, normalizeSeed } from '../core/rng.ts';
import { searchBestMoveSliced, DIFFICULTY } from './search.ts';
import type { DifficultyPreset } from './search.ts';

export { DIFFICULTY };

// ---------------------------------------------------------------------------
// 最小 replay 契约（docs/fight/63 §7.5.2 / §7.7.3 ①）
// 项目当前没有既有 replay 头，故只给最小字段、不触碰复盘系统结构。
// ⚠ 三个版本号是本轮首次引入的**占位钉子**，语义如下；正式编号待主理人钉定，
//    任何一项变更都必须同步 bump，否则回放与当前实现会被误判为同一版本。
// ---------------------------------------------------------------------------

/** 评估表 / 难度档（search.ts PST、PIECE_VALUE、DIFFICULTY）版本。 */
export const AI_TUNE_VERSION = 'p3ai01-tune-1';
/** 搜索引擎（negamax + alpha-beta + ID + quiescence + TT/Zobrist）版本。 */
export const AI_ENGINE_VERSION = 'p3ai01-engine-1';
/** 棋规（core/rules.ts 走子生成与胜负判定）版本。 */
export const AI_RULES_VERSION = 'p3ai01-rules-1';

/** 附着在 think() 结果上的最小 replay 头。 */
export interface AIReplayHeader {
  seed: number;
  /**
   * 实际执行搜索的模式。回放必须能区分：
   * sliced 与 worker 同 seed 下着法本就可能不同 —— 这是**既有基线**
   * （`maxQPly` 6 vs 4，`git show HEAD` 可证），不是本轮回归。
   */
  mode: 'worker' | 'sliced';
  /** 静态搜索最大层数：worker 同步路径 6 / sliced 时间切片路径 4（既有基线差异）。 */
  maxQPly: number;
  tuneVersion: string;
  engineVersion: string;
  rulesVersion: string;
}

/** 各执行路径的静态搜索层数上限（与 search.ts 的 ctx.maxQPly 严格对齐）。 */
export const AI_MAX_QPLY_WORKER = 6;
export const AI_MAX_QPLY_SLICED = 4;

export type AIEngineMode = 'worker' | 'sliced' | 'unknown';

export interface AIEngineOpts {
  difficulty?: number;
  onModeChange?: (mode: string, reason?: string) => void;
  /** 本局基准 seed；未给则用 DEFAULT_AI_SEED（固定、可复现）。 */
  seed?: number;
}

export class AIEngine {
  difficulty: number;
  seed: number;
  onModeChange?: (mode: string, reason?: string) => void;
  mode: AIEngineMode;
  worker: Worker | null;
  ready: boolean;
  _seq: number;
  _pending: Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>;
  _thinking: boolean;
  _cancelled: boolean;
  _probeTimer?: ReturnType<typeof setTimeout>;
  _slicedReason?: string;

  /**
   * @param {{difficulty?:number, onModeChange?:Function}} [opts]
   */
  constructor(opts: AIEngineOpts = {}) {
    this.difficulty = opts.difficulty || 2;
    this.seed = normalizeSeed(opts.seed);
    this.onModeChange = opts.onModeChange;
    /** @type {'worker'|'sliced'|'unknown'} */
    this.mode = 'unknown';
    this.worker = null;
    this.ready = false;
    this._seq = 0;
    this._pending = new Map();
    this._thinking = false;
    this._cancelled = false;
    // 按需：构造不创建 Worker；首次启用 AI（toggleAI / requestAI）才 ensureWorker()
  }

  /** 首次真正需要 AI 时才创建 Worker（关闭 AI / 联机全程零 Worker 开销） */
  ensureWorker(): void {
    if (!this.worker && this.mode !== 'sliced') this._initWorker();
  }

  get isThinking(): boolean { return this._thinking; }

  // -------------------------------------------------------------------------

  _initWorker(): void {
    if (typeof Worker === 'undefined') { this._useSliced('浏览器不支持 Web Worker'); return; }
    try {
      // worker 产物由 build.mjs 的【显式第二 entry】产出为 dist/worker.js（与 sw.js
      // PRECACHE_CORE 硬编码的 './dist/worker.js' 对齐）。此处用变量拼接 workerPath，
      // 刻意让 esbuild **不**把 new URL 识别为隐式 worker entry（避免与手动 entry 双路
      // 冲突），运行时仍等价于 new Worker(new URL('./worker.js', import.meta.url))。
      // 🔴 COEP（require-corp）要求 Worker 脚本响应自带 COEP 头；旧缓存/SW 缓存里的无头响应会被拦
      //    （coep-frame-resource-needs-coep-header）。加 ?v= 版本号使缓存键变更、立即回源拿新头；
      //    每次「改了会影响 worker 响应头/内容的部署」时递增该版本号即可绕开所有旧缓存。
      const workerPath = './worker.js?v=2';
      const w = new Worker(new URL(workerPath, import.meta.url), { type: 'module' });
      w.addEventListener('message', ev => this._onWorkerMessage(ev));
      w.addEventListener('error', err => {
        const detail = err && (err.filename || err.lineno || err.message)
          ? `${err.message || ''} @ ${err.filename || '?'}:${err.lineno || '?'}`
          : '（无 message —— 多为 Worker 脚本加载/解析失败，如 MIME 错误或旧 SW 缓存）';
        console.warn('[AI:engine] Worker 运行出错，降级为主线程时间切片', { detail }, err);
        this._teardownWorker();
        this._useSliced('Worker 运行出错');
      });
      this.worker = w;
      this.mode = 'worker';
      // 探活：1.5s 内没收到 ready/pong 就降级
      this._probeTimer = setTimeout(() => {
        if (!this.ready) {
          console.warn('[AI:engine] Worker 无响应（探活超时 1.5s），降级为主线程时间切片');
          this._teardownWorker();
          this._useSliced('Worker 无响应');
        }
      }, 1500);
      w.postMessage({ type: 'ping', id: -1 });
    } catch (err) {
      console.warn('[AI:engine] 无法创建 module Worker，降级为主线程时间切片', { message: (err as Error)?.message }, err);
      this._useSliced('无法创建 Worker');
    }
  }

  _onWorkerMessage(ev: MessageEvent): void {
    try {
      const msg = (ev.data || {}) as Record<string, unknown>;
      if (msg.type === 'ready' || msg.type === 'pong') {
        if (!this.ready) {
          this.ready = true;
          clearTimeout(this._probeTimer);
          if (this.onModeChange) this.onModeChange('worker');
        }
        return;
      }
      const id = msg.id as number;
      const entry = this._pending.get(id);
      if (!entry) return;
      this._pending.delete(id);
      clearTimeout(entry.timer);
      if (msg.type === 'error') entry.reject(new Error(String(msg.message || 'AI worker 错误')));
      else entry.resolve(msg.result || null);
    } catch (err) {
      // 畸形消息（如旧 SW 缓存的旧版 worker 回包）不应让主循环崩溃
      console.warn('[AI:engine] 收到畸形 Worker 消息，忽略本条', { raw: ev.data }, err);
    }
  }

  _teardownWorker(): void {
    clearTimeout(this._probeTimer);
    if (this.worker) {
      try { this.worker.terminate(); } catch (e) { /* noop */ }
      this.worker = null;
    }
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('AI worker 已终止'));
    }
    this._pending.clear();
  }

  _useSliced(reason: string): void {
    this.mode = 'sliced';
    this.ready = true;
    this._slicedReason = reason;
    // D10：大师档仅 worker 开放——worker 探活失败降级时自动回到高手档
    if (this.difficulty === 4) this.difficulty = 3;
    if (this.onModeChange) this.onModeChange('sliced', reason);
  }

  // -------------------------------------------------------------------------

  setDifficulty(level: number): number {
    level = DIFFICULTY[level] ? level : 2;
    // D10：大师档（4）仅 worker 模式开放；sliced 模式拒绝，保持当前难度
    if (level === 4 && this.mode === 'sliced') return this.difficulty;
    this.difficulty = level;
    return this.difficulty;
  }

  getDifficultyInfo(): DifficultyPreset { return DIFFICULTY[this.difficulty] || DIFFICULTY[2]!; }

  /** 取消当前思考（悔棋 / 重开时调用） */
  cancel(): void {
    this._cancelled = true;
    // 🔴 只在真有 in-flight 搜索时才 terminate+重建 worker。
    // 悔棋路径（main.ts doUndo）由 aiBusy 守卫，进来时 think() 已结束、_pending 为空，
    // 没有任何搜索需要中断。若此时仍重建 worker，会重开 1.5s 探活窗口；而紧随其后的
    // rebuildPieces() 同步重建全部棋子（数百 ms），一旦与探活窗口在单线程上重叠、
    // 超时回调先于新 worker 的 ready 命中，就会误判「Worker 无响应」降级为 sliced，
    // 之后 AI 在主线程时间切片搜索 —— 表现为「悔棋即卡死 + AI 无响应」。
    const hasInFlight = this._thinking || this._pending.size > 0;
    if (hasInFlight && this.mode === 'worker' && this.worker) {
      // 中断当前搜索最稳妥的办法是重建 worker
      for (const [, entry] of this._pending) { clearTimeout(entry.timer); entry.reject(new Error('AI 思考已取消')); }
      this._pending.clear();
      try { this.worker.terminate(); } catch (e) { /* noop */ }
      this.worker = null;
      this.ready = false;
      this._initWorker();
    }
    this._thinking = false;
  }

  /**
   * 把最小 replay 头附着到结果（浅拷贝，不改复盘系统结构、不破坏 from/to 契约）。
   * @param execMode 本次**实际执行**的路径（不是返回时的 this.mode —— 思考期间可能已降级）
   */
  _attachReplay(result: unknown, seed: number, execMode: 'worker' | 'sliced'): unknown {
    if (!result || typeof result !== 'object') return result;
    const header: AIReplayHeader = {
      seed,
      mode: execMode,
      maxQPly: execMode === 'worker' ? AI_MAX_QPLY_WORKER : AI_MAX_QPLY_SLICED,
      tuneVersion: AI_TUNE_VERSION,
      engineVersion: AI_ENGINE_VERSION,
      rulesVersion: AI_RULES_VERSION
    };
    return Object.assign({}, result, { replay: header });
  }

  /**
   * 让 AI 思考一步
   * @param {string} fen 棋子部分 FEN
   * @param {'r'|'b'} side
   * @param {{depth?:number, timeLimit?:number, minDelay?:number, randomness?:number, seed?:number}} [opts]
   * @returns {Promise<{from:Object, to:Object, score:number, depth:number, nodes:number, elapsed:number, replay?:AIReplayHeader}|null>}
   */
  async think(fen: string, side: string, opts: { depth?: number, timeLimit?: number, minDelay?: number, randomness?: number, seed?: number } = {}): Promise<unknown> {
    const preset = this.getDifficultyInfo();
    const depth = opts.depth != null ? opts.depth : preset.depth;
    const timeLimit = opts.timeLimit != null ? opts.timeLimit : preset.timeLimit;
    const randomness = opts.randomness != null ? opts.randomness : preset.randomness;
    // 单次 seed 覆盖本局基准；缺省时固定常量，保证「同 seed 同局面」可复现。
    const seed = normalizeSeed(opts.seed != null ? opts.seed : this.seed);
    const minDelay = opts.minDelay != null ? opts.minDelay : 260;   // 太快落子反而显得假

    this._thinking = true;
    this._cancelled = false;
    const t0 = Date.now();
    let result: unknown = null;
    let execMode: 'worker' | 'sliced' = 'sliced';
    try {
      if (this.mode === 'worker' && this.worker) {
        execMode = 'worker';
        result = await this._thinkInWorker(fen, side, depth, timeLimit, randomness, seed);
      } else {
        // D10 兜底：任何原因进入 sliced 时，深度封顶 4（大师档深度 6 会卡主线程）
        execMode = 'sliced';
        const board = boardFromFen(fen);
        result = await searchBestMoveSliced(board, side, { depth: Math.min(depth, 4), timeLimit, randomness, seed });
      }
    } catch (err) {
      console.warn('[AI:engine] 搜索失败，降级为主线程时间切片', { message: (err as Error)?.message, fen }, err);
      if (this._cancelled) { this._thinking = false; return null; }
      this._useSliced('搜索异常');
      execMode = 'sliced';
      const board = boardFromFen(fen);
      result = await searchBestMoveSliced(board, side, { depth: Math.min(depth, 3), timeLimit, randomness, seed });
    }

    const spent = Date.now() - t0;
    if (spent < minDelay) await new Promise(r => setTimeout(r, minDelay - spent));
    this._thinking = false;
    if (this._cancelled) return null;
    return this._attachReplay(result, seed, execMode);
  }

  _thinkInWorker(fen: string, side: string, depth: number, timeLimit: number, randomness: number, seed: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this._seq;
      // 硬超时：给 worker 的时间上限再加 3s 缓冲
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error('AI 思考超时'));
      }, timeLimit + 3000);
      this._pending.set(id, { resolve, reject, timer });
      this.worker!.postMessage({ type: 'search', id, fen, side, depth, timeLimit, randomness, difficulty: this.difficulty, seed });
    });
  }

  dispose(): void {
    this._teardownWorker();
    this._thinking = false;
  }
}

export function createAIEngine(opts?: AIEngineOpts): AIEngine { return new AIEngine(opts); }

export default AIEngine;
