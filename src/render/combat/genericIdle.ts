/**
 * genericIdle.ts — 七兵种「非选中 / 选中」待机统一入口（P4-IDLE-P 口径扩展）
 *
 * 为什么集中一层：P 的双态在 pawnIdle.ts、A 在 advisor.ts，N/C/R/K/B 各有步态模块但没有双态；
 * 主循环若按兵种写七份分支，就会重现「只有 P 接了朝向」的漏接线。这里给 main 一个入口，
 * 七型共用「tickIdle 之后写入 / 切态先归零 / 选中才转向」的纪律。
 *
 * 零 three 依赖：P/A 复用纯函数模块，其余五型只写 subGroups 已注册的 rotation/position。
 * 姿态语义出处：86 §2–§3（A 殳 / N 夹腹无镫）、87 §2–§3（C 双兵错相 / R 三员互斥）、
 * 88 §0（B 文官宽袖御风）、62 §0.4（K 待机必须坐）。
 */

import { applyPawnIdle, resetPawnIdle } from './pawnIdle.ts';
import { applyAdvisorIdle, resetAdvisorIdle } from './advisor.ts';
import { HORSE_LEG_Z } from './horseRig.ts';

export interface IdleOpts {
  /** 相位错开（秒）：同型多枚不得同相观望 */
  phase?: number;
  /** 出厂髋高，由 main 从 subGroups 实取，不写死 */
  hipsBaseY?: number;
}

export const IDLE_TYPES = ['P', 'A', 'N', 'C', 'R', 'K', 'B'] as const;

const TAU = Math.PI * 2;
const phaseOf = (opts: IdleOpts): number => opts.phase || 0;
const baseY = (sub: any, opts: IdleOpts): number =>
  opts.hipsBaseY != null ? opts.hipsBaseY : (sub && sub.hipsBaseY != null ? sub.hipsBaseY as number : 0);

/** 周期波：相位错开直接叠在时间上，避免七型共用一张表。 */
function wave(t: number, period: number, phase = 0): number {
  const u = (((t + phase) % period) + period) % period / period;
  return Math.sin(u * TAU);
}

function setRot(b: any, x = 0, y = 0, z = 0): void {
  if (!b) return;
  b.rotation.x = x; b.rotation.y = y; b.rotation.z = z;
}

function setHips(sub: any, y: number): void {
  if (sub && sub.hips) sub.hips.position.y = y;
}

// ---------------------------------------------------------------------------
// N：整马呼吸 + 骑手反相；腿保持夹腹外展，绝不写「踩镫」通道
// ---------------------------------------------------------------------------

function applyHorseIdle(sub: any, t: number, ready: boolean, opts: IdleOpts): void {
  const by = baseY(sub, opts);
  const s = wave(t, 4.8);
  // 无镫 ⇒ 只能夹腹：外展角来自骑姿出厂值，选中时略收紧，不新增踏板姿态。
  const clinch = ready ? 0.03 : 0;
  if (sub.legL) { sub.legL.rotation.z = HORSE_LEG_Z + clinch; }
  if (sub.legR) { sub.legR.rotation.z = -HORSE_LEG_Z - clinch; }
  // 马起人沉：整马与骑手俯仰恒反号（86 §3 的反向补偿语义）。
  setRot(sub.bodyHorse, ready ? -0.03 + 0.006 * s : 0.012 * s);
  setRot(sub.rider, ready ? 0.10 - 0.006 * s : -0.012 * s);
  if (sub.bodyHorse) sub.bodyHorse.position.y = ready ? 0 : 0.002 * Math.abs(s);
  setRot(sub.neck, 0, ready ? 0.04 * wave(t, 6.1) : 0.10 * wave(t, 5.3));
  setRot(sub.armR, ready ? -0.32 + 0.01 * s : 0.03 * s);
  setRot(sub.armL, ready ? -0.12 : -0.02 * s);
  setHips(sub, by);
}

function resetHorseIdle(sub: any, opts: IdleOpts): void {
  setRot(sub.bodyHorse); setRot(sub.rider); setRot(sub.neck);
  setRot(sub.armR); setRot(sub.armL);
  if (sub.bodyHorse && sub.bodyHorse.position.set) sub.bodyHorse.position.set(0, 0, 0);
  else if (sub.bodyHorse && sub.bodyHorse.position) { sub.bodyHorse.position.x = 0; sub.bodyHorse.position.y = 0; sub.bodyHorse.position.z = 0; }
  if (sub.legL) sub.legL.rotation.z = HORSE_LEG_Z;
  if (sub.legR) sub.legR.rotation.z = -HORSE_LEG_Z;
  setHips(sub, baseY(sub, opts));
}

// ---------------------------------------------------------------------------
// C：双卒一检修一扶机，两员错半周期；选中转校射，抛臂只做器械待机
// ---------------------------------------------------------------------------

const C_CREW = ['', 'crew2_'];

function applyCannonIdle(sub: any, t: number, ready: boolean, opts: IdleOpts): void {
  const w = wave(t, 6.0);
  const w2 = wave(t, 6.0, 3.0);
  if (ready) {
    setRot(sub.armL, -0.28);
    setRot(sub.armR, -0.34 + 0.02 * w);
    setRot(sub.body, 0.10);
    setRot(sub.head, 0, 0.18);
    setRot(sub.crew2_armL, -0.18);
    setRot(sub.crew2_armR, 0.22);
    setRot(sub.crew2_body, -0.06);
    setRot(sub.crew2_head, 0, -0.10);
    setRot(sub.throwArm, -0.10);
  } else {
    setRot(sub.armL, -0.12 - 0.08 * w);
    setRot(sub.armR, 0.08 + 0.04 * w);
    setRot(sub.body, 0.04 * w);
    setRot(sub.head, 0, 0.12 * w);
    setRot(sub.crew2_armL, -0.06 + 0.06 * w2);
    setRot(sub.crew2_armR, 0.10 + 0.08 * w2);
    setRot(sub.crew2_body, -0.03 * w2);
    setRot(sub.crew2_head, 0, -0.12 * w2);
    setRot(sub.throwArm);
  }
  setRot(sub.cart); setRot(sub.cannonWheelL); setRot(sub.cannonWheelR);
}

function resetCannonIdle(sub: any): void {
  for (const pre of C_CREW) {
    setRot(sub[pre + 'armL']); setRot(sub[pre + 'armR']);
    setRot(sub[pre + 'body'] || sub[pre + 'chest']); setRot(sub[pre + 'head']);
  }
  setRot(sub.throwArm); setRot(sub.cart); setRot(sub.cannonWheelL); setRot(sub.cannonWheelR);
}

// ---------------------------------------------------------------------------
// R：御手执缰（臂链冻结）、车左瞄、车右出戈；三员互斥，禁写 crew1 缰链
// ---------------------------------------------------------------------------

function applyRookIdle(sub: any, t: number, ready: boolean, opts: IdleOpts): void {
  const w = wave(t, 5.4);
  if (ready) {
    // 御手只转头/身，armR/spear/forearmL 一根不碰（缰绳刚体随动）。
    setRot(sub.head, 0.02, 0.03);
    setRot(sub.body, 0.04);
    setRot(sub.crew2_head, 0, -0.25);
    setRot(sub.crew2_body, 0.02);
    setRot(sub.crew3_head, 0, 0.35);
    setRot(sub.crew3_body, 0.05);
    setRot(sub.crew3_armR, -0.30);
    setRot(sub.crew3_spear, 0.18);
  } else {
    setRot(sub.head, 0.05 * w, 0.12 * w);
    setRot(sub.body, 0.02 * w);
    setRot(sub.crew2_head, 0, -0.10 * w);
    setRot(sub.crew2_body);
    setRot(sub.crew3_head, 0, 0.08 * w);
    setRot(sub.crew3_body);
    setRot(sub.crew3_armR);
    setRot(sub.crew3_spear);
  }
  // 车轮/双马待机不空转、不刨地。
  setRot(sub.wheelL); setRot(sub.wheelR);
  for (const k of ['horseForeL', 'horseForeR', 'horseHindL', 'horseHindR',
                   'horse2ForeL', 'horse2ForeR', 'horse2HindL', 'horse2HindR']) setRot(sub[k]);
}

function resetRookIdle(sub: any): void {
  setRot(sub.head); setRot(sub.body);
  setRot(sub.crew2_head); setRot(sub.crew2_body);
  setRot(sub.crew3_head); setRot(sub.crew3_body);
  setRot(sub.crew3_armR); setRot(sub.crew3_spear);
  setRot(sub.wheelL); setRot(sub.wheelR);
  for (const k of ['horseForeL', 'horseForeR', 'horseHindL', 'horseHindR',
                   'horse2ForeL', 'horse2ForeR', 'horse2HindL', 'horse2HindR']) setRot(sub[k]);
}

// ---------------------------------------------------------------------------
// B：文官宽袖御风，不复制 P 的举戈；选中时袖展与身俯同时加深
// ---------------------------------------------------------------------------

function applyElephantIdle(sub: any, t: number, ready: boolean, opts: IdleOpts): void {
  const s = wave(t, 5.7);
  const spread = ready ? 0.72 : 0.32;
  const reach = ready ? 0.22 : 0.10;
  setRot(sub.armL, -reach, 0, spread);
  setRot(sub.armR, -reach, 0, -spread);
  setRot(sub.body, ready ? 0.16 + 0.006 * s : 0.004 * s);
  setRot(sub.head, ready ? -0.08 : 0, ready ? 0 : 0.12 * s);
  setRot(sub.hem, 0, 0, ready ? 0.30 + 0.02 * s : 0.10 + 0.02 * s);
  setRot(sub.handL); setRot(sub.handR);
  setHips(sub, baseY(sub, opts));
}

function resetElephantIdle(sub: any, opts: IdleOpts): void {
  for (const k of ['armL', 'armR', 'body', 'head', 'hem', 'handL', 'handR']) setRot(sub[k]);
  setHips(sub, baseY(sub, opts));
}

// ---------------------------------------------------------------------------
// K：被擒前仍在坐席的中军威仪；选中不许站起来（62 §0.4）
// ---------------------------------------------------------------------------

function applyKingIdle(sub: any, t: number, ready: boolean, opts: IdleOpts): void {
  const by = baseY(sub, opts);
  const s = wave(t, 6.4);
  const armZ = ready ? 0.82 : 0.95;
  if (sub.legL) sub.legL.rotation.x = -1.40;
  if (sub.legR) sub.legR.rotation.x = -1.40;
  if (sub.shinL) sub.shinL.rotation.x = 1.35;
  if (sub.shinR) sub.shinR.rotation.x = 1.35;
  setRot(sub.armL, 0, 0, armZ);
  setRot(sub.rArm || sub.armR, 0, 0, -armZ);
  setRot(sub.forearmR, ready ? 0.03 * s : 0);
  setRot(sub.body, ready ? -0.02 : 0.02 * s);
  setRot(sub.head, 0, ready ? 0.04 * s : 0.10 * s);
  setRot(sub.banner, 0, ready ? 0 : 0.02 * s);
  setHips(sub, by);
}

function resetKingIdle(sub: any, opts: IdleOpts): void {
  if (sub.legL) sub.legL.rotation.x = -1.40;
  if (sub.legR) sub.legR.rotation.x = -1.40;
  if (sub.shinL) sub.shinL.rotation.x = 1.35;
  if (sub.shinR) sub.shinR.rotation.x = 1.35;
  setRot(sub.armL, 0, 0, 0.95);
  setRot(sub.rArm || sub.armR, 0, 0, -0.95);
  for (const k of ['forearmR', 'body', 'head', 'banner']) setRot(sub[k]);
  setHips(sub, baseY(sub, opts));
}

// ---------------------------------------------------------------------------
// 统一入口：main 只接这两个函数，杜绝「某型忘了接」的漏分支
// ---------------------------------------------------------------------------

export function applyIdleForPiece(type: string, sub: any, t: number, ready: boolean, opts: IdleOpts = {}): void {
  if (!sub) return;
  switch (type) {
    case 'P': applyPawnIdle(sub, t, ready, { phase: phaseOf(opts) }); return;
    case 'A': applyAdvisorIdle(sub, t, ready, { phase: phaseOf(opts) }); return;
    case 'N': applyHorseIdle(sub, t + phaseOf(opts), ready, opts); return;
    case 'C': applyCannonIdle(sub, t + phaseOf(opts), ready, opts); return;
    case 'R': applyRookIdle(sub, t + phaseOf(opts), ready, opts); return;
    case 'K': applyKingIdle(sub, t + phaseOf(opts), ready, opts); return;
    case 'B': applyElephantIdle(sub, t + phaseOf(opts), ready, opts); return;
    default: return;
  }
}

export function resetIdleForPiece(type: string, sub: any, opts: IdleOpts = {}): void {
  if (!sub) return;
  switch (type) {
    case 'P': resetPawnIdle(sub); return;
    case 'A': resetAdvisorIdle(sub); return;
    case 'N': resetHorseIdle(sub, opts); return;
    case 'C': resetCannonIdle(sub); return;
    case 'R': resetRookIdle(sub); return;
    case 'K': resetKingIdle(sub, opts); return;
    case 'B': resetElephantIdle(sub, opts); return;
    default: return;
  }
}
