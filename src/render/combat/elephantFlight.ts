/**
 * elephantFlight.ts — B 相/象腾空飞行的姿态与高度（88 号规格 + #110 七拍）
 *
 * 🔴 2026-12-02 两次 L3 反馈"动作细节没实施"的根因：
 *   姿态起初写在 MoveAction 的 M2 tween onUpdate 里，但主循环顺序是
 *   updateTweens(1251) → tickIdle(1261)，同帧 tickIdle 的 _writeBaseline/vignette
 *   会覆盖 armL/armR/body/head ⇒ 姿态永远看不到。
 *   正解：MoveAction 只写 userData._elephantFlight = {t} 状态；
 *        main.ts 在 tickIdle **之后**调用本函数写姿态（同 A/N 契约）。
 *
 * 🔴 #110 七拍（用户 L3 原话）：展臂 → 腾空(峰=K 坐席屏顶 1.096) → 负手前倾 →
 *   飞至目标上方 → 展臂 → 直立 → 降落；起跳/落地各一圈沙尘（由 MoveAction 调 spawnContactRing）。
 *   本文件零 three 依赖，便于纯 Node 运行时探针。
 */

export interface FlightState { t: number; }

/**
 * 腾空峰值高度（世界单位）—— #110 实测 K 坐席**屏顶** 1.096wu（非旗杆顶 1.72）。
 * 用户明确要这个高度；若剪影档 G4 报越界须如实报告，不私自缩峰值。
 */
export const ELEPHANT_LIFT_PEAK = 1.096;
/** 供报告/门禁引用：K 屏顶即飞行峰顶的语义名 */
export const K_SCREEN_TOP = 1.096;

/** 单调递增平滑 ramp（u∈[a,b] 从 0→1），用于七拍姿态连续过渡 */
function ramp(u: number, a: number, b: number): number {
  if (b <= a) return u >= b ? 1 : 0;
  const x = Math.max(0, Math.min(1, (u - a) / (b - a)));
  return x * x * (3 - 2 * x);   // smoothstep：拍界速度为 0，无跳变
}

/**
 * 写 B 腾空姿态。t∈[0,1] 为 M2 raw 进度（七拍 u 区间见下）。
 *
 * 七拍：展臂[0,.10) → 腾起[.10,.22) → 负手前倾[.22,.40) → 飞行[.40,.70) →
 *       展臂[.70,.82) → 直立[.82,.93) → 落地[.93,1]
 *
 * 姿态数值（#110 实测）：展臂 armL.z=+0.85 / armR.z=−0.85；
 *   负手 armL.x=armR.x=−1.20（手背身后）、body.x=+0.35（前倾）；
 *   落地展臂回 ±0.85、body 回 0。首尾同姿闭环。
 *
 * ⚠ 保留旧三拍包络变量（rise/fall/flight/spread/landingSpread/behind）——
 *   #70/#88 的袍摆同包络与 check-dust-fog G-DF-15 依赖这些表达式；七拍在其上叠加 x/body 时序。
 */
export function applyElephantFlight(sub: any, t: number): void {
  if (!sub) return;
  const rise = Math.max(0, Math.min(1, t / 0.25));
  const fall = Math.max(0, Math.min(1, (t - 0.75) / 0.25));
  const flight = Math.max(0, Math.min(1, (t - 0.25) / 0.5)) * (1 - fall);
  const spread = rise * (1 - flight);
  const landingSpread = fall;
  const behind = flight;   // 探针修正：旧 flight*(1-rise) 恒 0，背手从未生效

  // ── 七拍时序包络 ──────────────────────────────────────────────
  // 负手前倾权重：在 [.22,.40) 升到 1、[.70,.82) 退回 0（覆盖"负手+飞行"两拍）
  const handBehind = ramp(t, 0.22, 0.40) * (1 - ramp(t, 0.70, 0.82));
  // 展臂权重：起跳 [0,.22) 和落地前 [.70,1] 为 1，中段为 0

  // 臂侧展（z）：#141 用户 L3——双臂横展 180°（真三实测 ±1.57rad 才读成水平，旧 0.85≈49° 不够）。
  //   展臂 [0,.10) 与 [.70,1] 为 1.57；腾起 [.10,.22) 渐收；负手/飞行 [.22,.70) 为 0。首尾闭环。
  const SPREAD_180 = 1.57;   // ≈90°/臂 = 双臂 180° 水平横展（真三探针实证，非手调缩值）
  const spread7 = (1 - ramp(t, 0.10, 0.22)) * (1 - ramp(t, 0.22, 0.40)) + ramp(t, 0.70, 0.82);
  const spreadZ = SPREAD_180 * Math.min(1, spread7);
  if (sub.armL) {
    sub.armL.rotation.z = spreadZ;
    sub.armL.rotation.x = -1.20 * handBehind;   // #110 负手（手背身后）−1.20
  }
  if (sub.armR) {
    sub.armR.rotation.z = -spreadZ;
    sub.armR.rotation.x = -1.20 * handBehind;
  }
  // 上身前倾：#141 用户 L3——30°（真三实测 0.524rad，旧 0.35≈20° 不够），负手/飞行拍生效，落地回 0
  if (sub.body) sub.body.rotation.x = 0.524 * handBehind;
  if (sub.head) sub.head.rotation.x = -0.15 * behind;

  // 🔴 袍面同包络（#72 退回 + #110 七拍适配）：七拍后 arm 主摆从 z 转为 **x=−1.20·handBehind**，
  //   袍摆必须跟同包络 hem.x=0.30·handBehind ⇒ 全顶点 corr 0.906（真三探针）。
  //   同时保留 hem.z=0.16·(spread+land)：t=.25 时 spread=1 ⇒ 0.16（G-M8a 钉死值）；两轴共存不冲突。
  // 🔴 #122-P2 首尾闭环：旧 robeSwing=spread+land 在 t=0 为 0、t=1 为 2 ⇒ hem.z 0.50→0.82
  //   （0.32rad ⇒ hemReal 真顶点差 0.0442wu，超 0.002 容差）。收势段 [.93,1] 把整包络 taper 回 0，
  //   使 t=1 hem.z 回到 0.50 == t=0；G-M8a t=.25（taper=1, spread=1）仍钉 0.16 不变。
  const robeTaper = 1 - ramp(t, 0.93, 1);
  const robeSwing = (spread + landingSpread) * robeTaper;
  if (sub.hem) {
    // z：旧包络（G-M8a t=.25 钉 0.16）+ 七拍展臂包络（与 arm.z 同形，corr 0.916）
    sub.hem.rotation.z = 0.16 * robeSwing + 1.2 * Math.min(1, spread7);
    sub.hem.rotation.x = 1.2 * handBehind;  // 七拍负手包络（与 arm.x 同形）
  }
  // 袖口重量回摆（未单独量测像素，报告标未验证）
  if (sub.handL) sub.handL.rotation.x = 0.20 * behind;
  if (sub.handR) sub.handR.rotation.x = 0.20 * behind;
}

/**
 * 🔴 #161/93 §2.1：root.y 高度**三段平台**（不是被否决的行军巡航速度模型——那只否匀速水平位移，
 *   本三段是垂直起降+巡航水平，F-1 speed-integration 仍成立）。
 *   起升 H_MAX·smooth(uLift) / 巡航恒 H_MAX / 降落 H_MAX·(1−smooth(uLand))；
 *   uA=M0+M1、uB=M0+M1+M2+M3（按 MOVE_BEATS.B 归一到整步），保持峰 1.096wu 不改剪影档。
 */
import { MOVE_BEATS } from './gait.ts';

const smoothSeg = (x: number) => { const q = Math.max(0, Math.min(1, x)); return q * q * (3 - 2 * q); };

/** B 巡航窗口（整步归一）：[uA,uB] 只做水平位移；起升/降落段 xz 不动 */
export function elephantWindow(): { uA: number; uB: number; uLiftDen: number; uLandStart: number; uLandDen: number } {
  const B = MOVE_BEATS.B || { M0: 0.12, M1: 0.18, M2: 0.72, M3: 0.16, M4: 0.16, M5: 0.08 };
  const total = B.M0 + B.M1 + B.M2 + B.M3 + B.M4 + B.M5;
  const uA = (B.M0 + B.M1) / total;         // 起升结束
  const uB = (B.M0 + B.M1 + B.M2 + B.M3) / total;  // 降落开始
  return { uA, uB, uLiftDen: B.M1 / total, uLandStart: uB, uLandDen: B.M4 / total };
}

export function elephantLiftY(u: number): number {
  const w = elephantWindow();
  if (u < w.uA) return ELEPHANT_LIFT_PEAK * smoothSeg((u - (w.uA - w.uLiftDen)) / w.uLiftDen);
  if (u < w.uB) return ELEPHANT_LIFT_PEAK;
  return ELEPHANT_LIFT_PEAK * (1 - smoothSeg((u - w.uLandStart) / w.uLandDen));
}

/** 水平位移归一进度（只在巡航段变化，smoothstep 速度积分=F-1） */
export function elephantMoveU(u: number): number {
  const w = elephantWindow();
  if (u <= w.uA) return 0;
  if (u >= w.uB) return 1;
  return smoothSeg((u - w.uA) / (w.uB - w.uA));
}
