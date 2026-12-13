/**
 * blend.ts — 四层融合公式（91 §2.1 R1–R4，阶段 A）
 *
 * 零 three 依赖。输入是骨通道名 + 各层值，输出最终值。阶段 A 只实现纯函数与门禁，
 * mixer 接线在下层 mixerBridge.ts（three 依赖）单独做。
 */

import { canWriteWholeLean, L25_CONTACT_LIMIT, type LayerId } from './ownership.ts';

export interface BlendInput {
  bone: string;
  axis: string;
  v0: number;                    // L0 基线
  l1?: { v: number; w: number };
  l2?: { v: number; w: number };
  l25?: number;                  // idleGroup.rotation.x（整枚前压）
  l3Additive?: number;
  type: string;
}

export interface BlendResult { value: number; clamped: boolean; }

const lerp = (a: number, b: number, w: number) => a + (b - a) * Math.max(0, Math.min(1, w));

/**
 * 融合：v0 → L1(lerp) → L2(lerp) → L2.5(接地钳制) → L3(additive)。
 * R4：N 的 L2.5 恒 0；其余型受 L25_CONTACT_LIMIT 钳制（阶段 A 保守=0）。
 */
export function blendChannel(input: BlendInput): BlendResult {
  let v = input.v0;
  if (input.l1) v = lerp(v, input.l1.v, input.l1.w);
  if (input.l2) v = lerp(v, input.l2.v, input.l2.w);
  let clamped = false;
  const isLean = input.bone === 'idleGroup' && input.axis === 'x';
  if (isLean) {
    const raw = input.l25 || 0;
    const allowed = canWriteWholeLean(input.type) ? raw : 0;
    const limit = L25_CONTACT_LIMIT;   // 阶段 A = 0（保守钳制为 0，等效禁写）
    clamped = allowed !== 0;
    // 按幅度钳制到 limit（前压是负值，不能用 Math.min 否则负值穿透）
    v = Math.sign(allowed) * Math.min(Math.abs(allowed), Math.abs(limit));
  }
  if (input.l3Additive) v += input.l3Additive;
  return { value: v, clamped };
}

/**
 * crossFadeTo 的跳变上限判据（原型实证：crossFade 最大单帧 0.0467rad，手写 lerp 0.1083、瞬时 0.65）。
 * 给定 prev/target 与帧 dt、crossfadeT，返回本帧值；单帧跳变 = |next-prev|。
 */
export function crossFadeStep(prev: number, target: number, dt: number, crossfadeT: number): number {
  if (crossfadeT <= 0) return target;
  const w = Math.min(1, dt / crossfadeT);
  return lerp(prev, target, w);
}

/** 层优先级（R2 固定融合顺序） */
export const LAYER_ORDER: LayerId[] = ['L0', 'L1', 'L2', 'L2.5', 'L3', 'L4'];
