/**
 * standOff.ts — 近战吃子「旁位」纯计算（85 §2，X12-A 之后新增）
 *
 * 零 three 依赖：只接收已经取好的世界坐标数值，便于纯 Node L1 断言。
 * 目标：把「攻方先移到目标格旁（按武器朝向选侧）」从 CaptureAction 的
 *       内联逻辑抽成可测纯函数——handR 世界位置由调用方取值传入，
 *       本模块不 import three / procRig，规避交互式别名与循环依赖。
 *
 * 契约（85 §2.2）：
 *   standOff = E − d·a ± w·b
 *   d = normalize(E − S)；w = ⟂d（两候选 ±）；a = 沿来向退让，b = 横向让位
 *   选侧：把 handR 相对 root 的偏移随 A0 转向 capSpin 旋转后，
 *         比较两候选处「手到 E 的距离」，取小者 —— 零硬编码红黑符号。
 */

export interface Vec2 { x: number; z: number; }

export interface StandOffInput {
  /** 攻方当前格世界中心 S */
  start: Vec2;
  /** 目标（被吃方）格世界中心 E */
  target: Vec2;
  /** handR 相对攻方 root 的 XZ 偏移（调用方由 getWorldPosition − root.position 取得） */
  handOffset: Vec2;
  /** A0 期间攻方根部转向量（rad，已归一到 [−π,π]） */
  yawSpin: number;
  /** 沿来向退让距离 a（世界单位，>0） */
  retreat: number;
  /** 横向让位距离 b（世界单位，>0） */
  lateral: number;
}

export interface StandOffResult {
  /** 旁位世界坐标 */
  pos: Vec2;
  /** 选中的候选（+1 = 沿 ⟂d 正向，−1 = 负向） */
  side: 1 | -1;
  /** 两候选的手到 E 距离（诊断 / L2 探针用） */
  dPlus: number;
  dMinus: number;
}

/** 绕 Y 轴旋转 XZ 向量（与 three rotation.y 同约定：x'=x·cos+z·sin, z'=−x·sin+z·cos） */
export function rotateY(v: Vec2, yaw: number): Vec2 {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return { x: v.x * c + v.z * s, z: -v.x * s + v.z * c };
}

/**
 * 计算旁位（85 §2.2 锚点公式）。
 * 纯函数：同一输入恒得同一输出；不修改任何入参。
 */
export function computeStandOff(inp: StandOffInput): StandOffResult {
  const dx = inp.target.x - inp.start.x;
  const dz = inp.target.z - inp.start.z;
  const len = Math.hypot(dx, dz) || 1;
  const d: Vec2 = { x: dx / len, z: dz / len };
  // w = ⟂d（把 d 绕 Y 转 +90°：w.x = -d.z, w.z = d.x）
  const w: Vec2 = { x: -d.z, z: d.x };

  const base: Vec2 = {
    x: inp.target.x - d.x * inp.retreat,
    z: inp.target.z - d.z * inp.retreat
  };
  const plus: Vec2 = { x: base.x + w.x * inp.lateral, z: base.z + w.z * inp.lateral };
  const minus: Vec2 = { x: base.x - w.x * inp.lateral, z: base.z - w.z * inp.lateral };

  // 「旁位处手到目标」的代理：手偏移随 A0 转向后平移到候选点，再量到 E 的 XZ 距离。
  const handRot = rotateY(inp.handOffset, inp.yawSpin);
  const dPlus = Math.hypot(plus.x + handRot.x - inp.target.x, plus.z + handRot.z - inp.target.z);
  const dMinus = Math.hypot(minus.x + handRot.x - inp.target.x, minus.z + handRot.z - inp.target.z);

  // 取小；相等时取 +（确定性）
  const side: 1 | -1 = dPlus <= dMinus ? 1 : -1;
  return { pos: side === 1 ? plus : minus, side, dPlus, dMinus };
}

/**
 * F-1 速度积分的位置包络：p(u)=3u²−2u³（71 §1.3 / 73 §1.2）。
 * 边界导数为 0（起止速度 0），杜绝 lerp+easeInCubic 的"慢起快停"移动效果。
 * u 必须是 **raw** 线性进度（animator.update 回调第 2 参），不是 eased。
 */
export function smoothstepPos(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return c * c * (3 - 2 * c);
}

/** 从 a 到 b 的 F-1 合规插值（位置 smoothstep） */
export function lerpSmooth(a: number, b: number, u: number): number {
  return a + (b - a) * smoothstepPos(u);
}
