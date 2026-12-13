/**
 * LayerState.ts — 每层每枚棋子的权重/相位/弹簧状态（91 §2，阶段 A）
 *
 * 零 three 依赖。clip 本身跨 32 枚共享；这里只存 per-instance 状态。
 */

import type { LayerId } from './ownership.ts';

export interface SpringState { value: number; velocity: number; stiffness: number; damping: number; rest: number; }

export class LayerState {
  constructor(
    public id: LayerId,
    public clipId: string | null = null,
    public weight = 1,
    public targetWeight = 1,
    public phase = 0,
    public additive = false,
    public mask: string[] = [],
    public crossfadeT = 0
  ) {}

  /** crossfade 斜坡：每帧按 dt/crossfadeT 推进 weight → targetWeight（R3 用 lerp 非绝对覆盖） */
  advance(dt: number): void {
    if (this.crossfadeT <= 0) { this.weight = this.targetWeight; return; }
    const step = Math.min(1, dt / this.crossfadeT);
    this.weight += (this.targetWeight - this.weight) * step;
    if (Math.abs(this.weight - this.targetWeight) < 1e-6) this.weight = this.targetWeight;
  }

  /** 切换 clip：保留当前相位连续（跨 clip 不重置相位），启动 crossfade */
  switchTo(clipId: string, crossfadeT = 0.12): void {
    if (this.clipId === clipId) return;
    this.clipId = clipId;
    this.crossfadeT = crossfadeT;
    this.targetWeight = 1;
    // weight 保持现值 ⇒ 从当前权重斜坡上升，避免瞬时跳变
  }

  /** 退出层：targetWeight→0，clipId 保留到淡出完成（由调用方在 weight≈0 时清空） */
  fadeOut(crossfadeT = 0.12): void {
    this.targetWeight = 0;
    this.crossfadeT = crossfadeT;
  }
}

/** 每枚棋子的完整层集（L0/L1/L2/L2.5/L3/L4） */
export class RigState {
  layers: Record<LayerId, LayerState>;
  springs = new Map<string, SpringState>();
  anchors = new Map<string, { bone: string; offset: [number, number, number] }>();

  constructor(public pieceKey: string) {
    const ids: LayerId[] = ['L0', 'L1', 'L2', 'L2.5', 'L3', 'L4'];
    this.layers = {} as Record<LayerId, LayerState>;
    for (const id of ids) this.layers[id] = new LayerState(id);
  }

  advance(dt: number): void {
    for (const id of Object.keys(this.layers) as LayerId[]) this.layers[id].advance(dt);
  }
}

/** 32 枚棋子的 RigState 注册表（clip 共享、状态独立） */
export class RigStateRegistry {
  private states = new Map<string, RigState>();
  get(pieceKey: string): RigState {
    let s = this.states.get(pieceKey);
    if (!s) { s = new RigState(pieceKey); this.states.set(pieceKey, s); }
    return s;
  }
  remove(pieceKey: string): void { this.states.delete(pieceKey); }
  get size(): number { return this.states.size; }
}
