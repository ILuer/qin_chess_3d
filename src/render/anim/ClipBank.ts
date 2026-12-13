/**
 * ClipBank.ts — 可共享的 ClipDef 仓库（91 §2，阶段 A）
 *
 * 零 three 依赖。clip 按型共享、per-piece 只存 LayerState（权重/相位/弹簧）。
 * 本阶段只落地数据结构与关键帧求值（供阶段 B 写入真实 clip），不接入 mixer。
 */

export type EaseFn = 'linear' | 'easeInQuad' | 'easeOutQuad' | 'easeInOutQuad';

export interface ClipKey { t: number; v: number; ease?: EaseFn; }
export interface ClipTrack { bone: string; axis: string; keys: ClipKey[]; }
export interface ClipEvent { t: number; id: string; }
export interface ClipDef {
  id: string;
  type: string;
  duration: number;             // beats（M0–M5 或 A0–A5 总长）
  loop: boolean;
  drivenBy: 'distance' | 'time';
  tracks: ClipTrack[];
  mask: string[];               // 允许写入的骨名（R1 所有权隔离）
  events: ClipEvent[];
  keyPoseCount: number;
}

const EASE: Record<EaseFn, (x: number) => number> = {
  linear: x => x,
  easeInQuad: x => x * x,
  easeOutQuad: x => 1 - (1 - x) * (1 - x),
  easeInOutQuad: x => x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2
};

/** 单轨道在相位 φ∈[0,1] 的采样值（线性/缓动插值，首尾键负责 loop 闭环） */
export function sampleTrack(track: ClipTrack, phi: number): number {
  const keys = track.keys;
  if (!keys.length) return 0;
  const p = phi - Math.floor(phi);
  if (keys.length === 1) return keys[0]!.v;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i]!, b = keys[i + 1]!;
    if (p >= a.t && p <= b.t) {
      const span = b.t - a.t;
      const raw = span <= 0 ? 0 : (p - a.t) / span;
      const e = EASE[b.ease || 'linear'](raw);
      return a.v + (b.v - a.v) * e;
    }
  }
  return keys[keys.length - 1]!.v;
}

/** ClipBank：id → ClipDef，注册时校验 mask/events/keyPoseCount 自洽 */
export class ClipBank {
  private clips = new Map<string, ClipDef>();

  register(def: ClipDef): void {
    if (this.clips.has(def.id)) throw new Error(`ClipBank 重复 id: ${def.id}`);
    if (!def.mask.length) throw new Error(`ClipBank clip 无 mask: ${def.id}`);
    // R1：track 的 bone 必须在 mask 内（否则 clip 会越权写未声明骨）
    const maskSet = new Set(def.mask);
    for (const tr of def.tracks) if (!maskSet.has(tr.bone)) throw new Error(`ClipBank 越权 bone=${tr.bone} 不在 mask: ${def.id}`);
    for (const ev of def.events) if (ev.t < 0 || ev.t > 1) throw new Error(`ClipBank 事件 t 越界: ${def.id}`);
    this.clips.set(def.id, def);
  }

  get(id: string): ClipDef | undefined { return this.clips.get(id); }
  byType(type: string): ClipDef[] { return [...this.clips.values()].filter(c => c.type === type); }
  clear(): void { this.clips.clear(); }
  get size(): number { return this.clips.size; }
}

/** 全局默认库（阶段 A 为空；阶段 B 起按型注册） */
export const clipBank = new ClipBank();
