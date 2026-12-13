/**
 * horseRig.ts — N 马/馬 动作姿态纯函数（86 号规格 §3-§5，2026-12-02）
 *
 * 🔴 与 advisor.ts / elephantFlight.ts 同一契约：姿态必须写在 main.ts 的 tickIdle **之后**——
 *   tickIdle 每帧 _writeBaseline/vignette 会覆盖 bodyHorse/rider/hips，写在 tween onUpdate 会被同帧清掉。
 *   零 three 依赖，便于纯 Node 运行时探针。
 *
 * 通道规范（modeling-expert #44 暴露，procRig.ts:2045-2059）：
 *   整马 = `bodyHorse`（BONE_INDEX.horse，唯一整马骨，四蹄无分项）；
 *   骑手上身 = `rider`（= chest 骨，与 body 同一对象）—— **N 只写 rider，不写 body，绝不写 horse**。
 *
 * 参数全部来自 motion-researcher 真实 three/蒙皮实测（任务 #45/#48），禁自行调参。
 */

/** 整马 trot 俯仰幅度（rad）与起伏幅度（世界单位）；实测马蹄 min y=−0.0056（阈值 −0.008） */
export const HORSE_TROT = { amp: 0.06, bob: 0.010 };
/** 骑姿出厂外展（无马镫夹腹红线）：legL.z=+0.55 / legR.z=−0.55 */
export const HORSE_LEG_Z = 0.55;
/** 击杀马前扑峰值（≤−0.12 且带 bob≥0.02，避免旧 −0.35 穿地 76mm） */
export const HORSE_LUNGE = { rotX: -0.12, bob: 0.02 };

const TAU = Math.PI * 2;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * 行军 trot：每格 1 周期，φ = dist/stride（raw 位移驱动）。
 * 整马俯仰 = A·sin(2πφ)、起伏 = B·|sin(2πφ)|；骑手反相 body = −A·sin（马起人沉）+ 髋下沉补偿。
 * 实测骑手-鞍座相对位移 19.3mm → 1.6mm（阈值 ≤5mm）。
 */
export function applyHorseGait(sub: any, phi: number, hipsBaseY = 0.700): void {
  if (!sub) return;
  const ph = phi - Math.floor(phi);            // 每格 1 周期
  const s = Math.sin(TAU * ph);
  const pitch = HORSE_TROT.amp * s;
  const lift = HORSE_TROT.bob * Math.abs(s);
  if (sub.bodyHorse) {
    sub.bodyHorse.rotation.x = pitch;
    sub.bodyHorse.position.y = lift;
  }
  // 骑手反相：俯仰取负（马起人沉），髋随整马起伏 **全额** 抬升抵消鞍座相对运动。
  //   真实骨链实测：骑手髋跟随系数 0→sway 0.0095、0.35→0.0060、0.8→0.0015、1.0→0.0005；
  //   取全额 1.0 使骑手−鞍座相对摆幅 ≤0.005（实测 ~0.0005），同相/只补俯仰都会 FAIL。
  if (sub.rider) sub.rider.rotation.x = -pitch;
  if (sub.hips && hipsBaseY != null) sub.hips.position.y = hipsBaseY + lift;
  // 🔴 #72：受控相位滞后——骑手头颈/持戈臂相对马俯仰**滞后 0.15 周期**（90 §1「全同相」缺陷）。
  //   followThrough φ'=φ−0.15；远端峰晚于近端，G-S2 判据 0.05–0.30 周期。
  const LAG = 0.15;
  const sLag = Math.sin(TAU * (ph - LAG));
  if (sub.neck) sub.neck.rotation.y = 0.45 * sLag;
  if (sub.armR) sub.armR.rotation.x = 0.22 * sLag;

  // 🔴 #72：四蹄对角步（90 §3 P0-1，#71 新骨）——FL 与 HR 同相、FR 与 HL 反相 0.5。
  //   单蹄旋转 ±0.38 使蹄端点世界位移 ≥0.03wu；蹄 min y 靠 position.y 补偿保 ≥−0.008。
  //   HOOF_AMP 0.38、HOOF_LIFT 0.024（摆动组抬蹄，支撑组贴地）——真三门禁复算。
  const HOOF_AMP = 0.38, HOOF_LIFT = 0.024;
  // 🔴 对角步：一组摆动（抬起）时另一组支撑（贴地），严格交替——用 |sin| 让两组各自在
  //   自己的半周期抬起相同高度，支撑组 rotation/lift 均为 0，蹄底贴盘。
  const swingA = Math.max(0, Math.sin(TAU * ph));        // FL/HR 前半周期摆动
  const swingB = Math.max(0, -Math.sin(TAU * ph));       // FR/HL 后半周期摆动
  const hoof = (bone: any, swing: number, dir: number) => {
    if (!bone) return;
    bone.rotation.x = HOOF_AMP * swing * dir;             // 摆动组前摆，支撑组 0
    // 🔴 蹄骨 position.y 是**相对父 horse 的枢轴 y**（出厂 0.479），不能清零后写抬升——
    //   否则整条腿下沉 0.479 穿盘。首次调用缓存出厂 y，后续在其上叠加抬蹄量。
    if (bone._hoofBaseY == null) bone._hoofBaseY = bone.position.y;
    bone.position.y = bone._hoofBaseY + HOOF_LIFT * swing;
  };
  // FL 与 HR 同相（一组），FR 与 HL 反相 0.5（另一组）
  const dirA = 1, dirB = -1;
  hoof(sub.horseForeL, swingA, dirA);
  hoof(sub.horseHindR, swingA, dirA);
  hoof(sub.horseForeR, swingB, dirB);
  hoof(sub.horseHindL, swingB, dirB);
}

/**
 * 击杀挥戈（继承式，真实骨链实测）：先 windup(1) 建起点，再 strike(t)。
 * windup(1): armR=+0.20, forearmR=0, handR=0, spear.x=−2.20, spear.z=0
 * strike: k=t^0.55; armR=0.20−0.65k, forearmR=−0.20k, handR=−0.05k, spear.x=−2.20+3.40k（命中 +1.20）, spear.z=0
 * 实测六条全过、windup(1)→strike(0) 头端坐标差 0.000000、红黑 orient-local 逐位一致。
 */
export function applyHorseKill(sub: any, stage: 'windup' | 'strike' | 'settle', t: number, hipsBaseY = 0.700): void {
  if (!sub) return;
  const u = clamp01(t);
  const k = Math.pow(u, 0.55);
  const damp = (1 - u) * Math.cos(Math.PI * u / 2);

  // 腿先夹紧（无镫物理必然）：±0.55 → ±0.60，strike 保持，settle 回 ±0.55
  const legClinch = stage === 'settle' ? 0 : 0.05;
  if (sub.legL) sub.legL.rotation.z = HORSE_LEG_Z + legClinch;
  if (sub.legR) sub.legR.rotation.z = -HORSE_LEG_Z - legClinch;

  if (stage === 'windup') {
    if (sub.armR) sub.armR.rotation.x = +0.20 * u;
    if (sub.forearmR) sub.forearmR.rotation.x = 0;
    if (sub.handR) sub.handR.rotation.x = 0;
    if (sub.spear) { sub.spear.rotation.x = -2.20 * u; sub.spear.rotation.z = 0; }
    if (sub.bodyHorse) { sub.bodyHorse.rotation.x = 0; sub.bodyHorse.position.y = 0; }
    if (sub.rider) sub.rider.rotation.x = 0;
    // 🔴 退回单 #2：windup 显式钉死 hips=hipsBaseY —— 消除前一次 gait(φ=.25) 残留的 +0.01，
    //   否则连续吃子时 hips.position.y 从 0.710 起累积。
    if (sub.hips && hipsBaseY != null) sub.hips.position.y = hipsBaseY;
  } else if (stage === 'strike') {
    if (sub.armR) sub.armR.rotation.x = 0.20 - 0.65 * k;
    if (sub.forearmR) sub.forearmR.rotation.x = -0.20 * k;
    if (sub.handR) sub.handR.rotation.x = -0.05 * k;
    if (sub.spear) { sub.spear.rotation.x = -2.20 + 3.40 * k; sub.spear.rotation.z = 0; }
    // 马前扑配合（带 bob，避免穿地）
    if (sub.bodyHorse) {
      sub.bodyHorse.rotation.x = HORSE_LUNGE.rotX * k;
      sub.bodyHorse.position.y = HORSE_LUNGE.bob * k;
    }
    if (sub.rider) sub.rider.rotation.x = -HORSE_LUNGE.rotX * k;   // 骑手反号 +0.12k
  } else {
    // settle：从命中值阻尼一次回摆至 windup 起点（≤90° 一次过冲）
    if (sub.armR) sub.armR.rotation.x *= damp;
    if (sub.forearmR) sub.forearmR.rotation.x *= damp;
    if (sub.handR) sub.handR.rotation.x *= damp;
    if (sub.spear) { sub.spear.rotation.x *= damp; sub.spear.rotation.z *= damp; }
    if (sub.bodyHorse) {
      sub.bodyHorse.rotation.x *= damp;
      sub.bodyHorse.position.y *= damp;
    }
    if (sub.rider) sub.rider.rotation.x *= damp;
    // 🔴 退回单 #2：settle 以 hipsBaseY 为基准收敛（不是拿当前值 *= damp，否则残留不归位）
    if (sub.hips && hipsBaseY != null) sub.hips.position.y = hipsBaseY + (sub.hips.position.y - hipsBaseY) * damp;
  }
}

/**
 * 🔴 #72 武器脱手演示（90 §2/§7⑤）：用 root.userData.detachAnchors.spear（非骨、parent=spear）
 *   作为脱手起点，写 spear 骨自身的 position/rotation，让整件武器从手中落到盘面、不穿地。
 *   pose 仍在 tickIdle 之后由 main 调用；挂点非骨，不新建 skeleton bone / 不改 skinIndex / 不增 tri。
 *
 * @param spear   spear 骨对象（subGroups.spear）
 * @param t       脱手进度 0..1（0=握持、1=落定）
 * @param dropY   落定时 spear 骨的 y 位移（wu），由真几何探针标定使武器最低点落盘不穿
 * @param flatX   落定时 spear 骨的 rotation.x（武器倒地）
 */
// 🔴 退回修复：dropY 从 −0.35 改 −0.46 —— 真三探针 spear 骨 240 顶点：
//   −0.35→min y 0.1132（悬空 11.3cm，验证者复现）；−0.46→min y≈0.0032（落盘 ∈[−0.008,+0.010]）。
export function applySpearDetach(spear: any, t: number, dropY = -0.46, flatX = -1.30): void {
  if (!spear) return;
  const u = Math.max(0, Math.min(1, t));
  const ease = u * u * (3 - 2 * u);          // smoothstep：起止速度为 0（F-1 合规）
  // 脱手抛物线：先小抬（u<0.3）再落地；落地 y 不低于 dropY
  const arc = 4 * u * (1 - u) * 0.06;
  spear.position.y = dropY * ease + arc;
  spear.rotation.x = flatX * ease;
  spear.rotation.z = 0;
}

/**
 * 销毁部件级崩解（86 §3.4 / 59 §4.3）：D0 骑手脱手 → D1 马先跑 → D2 骑手落地。
 * 返回本帧应写的整马 z 退让（调用方若需要 root 级一致，可用它做 orient-local 判定）。
 */
export function applyHorseDissolve(sub: any, t: number, hipsBaseY = 0.700): number {
  if (!sub) return 0;
  const u = clamp01(t);
  const seg = (a: number, b: number) => clamp01((u - a) / (b - a));
  const d0 = seg(0, 0.30), d1 = seg(0.30, 0.65), d2 = seg(0.65, 1.0);
  // D0 骑手脱手（N 无缰绳几何，是脱戈）：handR 翻、臂扬、腿外展解除
  if (sub.handR) sub.handR.rotation.x = -0.9 * d0;
  if (sub.armR) sub.armR.rotation.x = -0.5 * d0;
  if (sub.armL) sub.armL.rotation.x = -0.5 * d0;
  if (sub.legL) sub.legL.rotation.z = HORSE_LEG_Z * (1 - d0);
  if (sub.legR) sub.legR.rotation.z = -HORSE_LEG_Z * (1 - d0);
  // D1 马先跑：整马相对骑手滑出（bodyHorse.position.z），带 bob 防穿地
  const slideZ = 0.35 * d1;
  if (sub.bodyHorse) {
    sub.bodyHorse.position.z = slideZ;
    sub.bodyHorse.rotation.x = HORSE_LUNGE.rotX * d1;
    sub.bodyHorse.position.y = HORSE_LUNGE.bob * d1;
  }
  // D2 骑手落地：髋下沉、上身前伏
  if (sub.hips && hipsBaseY != null) sub.hips.position.y = hipsBaseY - 0.04 * d2;
  if (sub.rider) sub.rider.rotation.x = 0.35 * d2;
  return slideZ;
}

/**
 * 退出 N 姿态：恢复出厂值，不碰 P/A 使用的通道（body/legL.x/legR.x 等）。
 * @param keepVignette true=保留 tickIdle 刚写的 vignette 待机旋转（bodyHorse.rotation.x/y、rider.rotation.x），
 *        只清 horseRig 自己写过的 hips/leg.z/武器/整马 position.y —— 用于 idle 分支，避免把待机表演清零。
 */
export function resetHorsePose(sub: any, hipsBaseY = 0.700, keepVignette = false): void {
  if (!sub) return;
  if (sub.bodyHorse) {
    if (!keepVignette) {
      sub.bodyHorse.rotation.x = 0;
      sub.bodyHorse.rotation.y = 0;
      sub.bodyHorse.rotation.z = 0;
    }
    sub.bodyHorse.position.set(0, 0, 0);   // position 是 horseRig 独占（vignette 写不了）
  }
  if (sub.rider && !keepVignette) sub.rider.rotation.x = 0;
  if (sub.neck) sub.neck.rotation.y = 0;   // #60 走子转头通道复位
  if (sub.hips && hipsBaseY != null) sub.hips.position.y = hipsBaseY;
  // #72 四蹄复位：rotation.x 归零；position.y 回到枢轴基线（不清零，否则腿下沉 0.479 穿盘）
  for (const h of ['horseForeL','horseForeR','horseHindL','horseHindR']) {
    const b = (sub as any)[h]; if (b) {
      b.rotation.x = 0;
      if (b._hoofBaseY != null) b.position.y = b._hoofBaseY;
    }
  }
  if (sub.legL) sub.legL.rotation.z = HORSE_LEG_Z;
  if (sub.legR) sub.legR.rotation.z = -HORSE_LEG_Z;
  // kill 写过的武器通道归零（N 专用；P/A 各有自己兵种判定，不互覆盖）
  if (sub.armR) sub.armR.rotation.x = 0;
  if (sub.forearmR) sub.forearmR.rotation.x = 0;
  if (sub.handR) sub.handR.rotation.x = 0;
  if (sub.spear) { sub.spear.rotation.x = 0; sub.spear.rotation.z = 0; }
  if (sub.armL) sub.armL.rotation.x = 0;
}
