/**
 * mixerBridge.ts — three AnimationMixer 接线层（阶段 A，91 §2）
 *
 * 🔴 这是唯一允许 import three 的 anim/ 模块；核心（ClipBank/LayerState/blend/ownership）零 three。
 * 原型实证（team-lead 转述）：
 *   1. `new AnimationMixer(mesh)` 可直接驱动 procRig 的 SkinnedMesh/skeleton；
 *   2. track 名 **必须带前导点** `.bones[armL].rotation[x]`，不带会 BindingError 静默无效；
 *   3. `crossFadeTo` 单帧跳变 0.0467rad ≪ 手写 lerp 0.1083 / 瞬时 0.65；
 *   4. 调用顺序铁律：tickIdle 先、mixer.update 后（否则被 _writeBaseline 同帧覆盖）。
 * 本阶段只建接线与守卫，不注册真实 clip（阶段 B/C 才写）。
 */

import * as THREE from 'three';
import type { ClipDef } from './ClipBank.ts';

/** 正确的骨骼 track 名（前导点）；导出供门禁静态断言 */
export function boneTrackName(bone: string, axis: string): string {
  return `.bones[${bone}].rotation[${axis}]`;
}

/** 由 ClipDef 生成 three AnimationClip（只生成 NumberKeyframeTrack；event 不进 track） */
export function toAnimationClip(def: ClipDef): THREE.AnimationClip {
  const timesFor = (keys: { t: number }[], duration: number) =>
    keys.map(k => k.t * duration);
  const tracks = def.tracks.map(tr => new THREE.NumberKeyframeTrack(
    boneTrackName(tr.bone, tr.axis),
    timesFor(tr.keys, def.duration),
    tr.keys.map(k => k.v)
  ));
  return new THREE.AnimationClip(def.id, def.duration, tracks);
}

/** 每枚棋子的 mixer + 当前 action（跨 32 枚 mixer 独立、clip 共享） */
export class PieceMixer {
  readonly mixer: THREE.AnimationMixer;
  private action: THREE.AnimationAction | null = null;
  private prevT = 0;
  private curT = 0;

  constructor(mesh: THREE.Object3D) { this.mixer = new THREE.AnimationMixer(mesh); }

  /** 切换 clip：用 crossFadeTo 保留相位连续（不是瞬时替换） */
  crossFadeTo(clip: THREE.AnimationClip, duration = 0.25): void {
    const next = this.mixer.clipAction(clip);
    if (this.action === next) return;
    next.reset().play();
    if (this.action) this.action.crossFadeTo(next, duration, false);
    this.action = next;
  }

  /** 相位推进（给事件跨越检测用）；真实时间由调用方传（X12 dt 双通道下 charDt 冻结时停推进） */
  advance(t: number): void { this.prevT = this.curT; this.curT = t; }

  /** 事件跨越检测：prevT<ev.t<=curT（或 loop 回绕）→ 回调 id；原型 8/8 正确 */
  fireCrossedEvents(def: ClipDef, onEvent: (id: string) => void): void {
    for (const ev of def.events) {
      if (this.prevT < ev.t && this.curT >= ev.t) onEvent(ev.id);
    }
    // loop 回绕：curT<prevT 表明跨过 1→0，触发 t∈(prevT,1]∪[0,curT]
    if (this.curT < this.prevT) {
      for (const ev of def.events) if (ev.t > this.prevT || ev.t <= this.curT) onEvent(ev.id);
    }
  }

  update(dt: number): void { this.mixer.update(dt); }
  stop(): void { if (this.action) this.action.stop(); this.action = null; }
  dispose(): void { this.stop(); this.mixer.uncacheRoot(this.mixer.getRoot()); }
}

/** 32 枚 mixer 注册表 */
export class PieceMixerRegistry {
  private mixers = new Map<string, PieceMixer>();
  get(mesh: THREE.Object3D, key: string): PieceMixer {
    let m = this.mixers.get(key);
    if (!m) { m = new PieceMixer(mesh); this.mixers.set(key, m); }
    return m;
  }
  remove(key: string): void { const m = this.mixers.get(key); if (m) m.dispose(); this.mixers.delete(key); }
  /** 阶段 A：clip 尚未注册，只更新已存在的 mixer（不无谓创建 32 个） */
  updateIfPresent(key: string, dt: number): void { const m = this.mixers.get(key); if (m) m.update(dt); }
  get size(): number { return this.mixers.size; }
}
