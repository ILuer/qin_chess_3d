/**
 * kingGait.ts — K 将/帅 走子人形肢体可读化（#60，2026-12-03）
 *
 * 零 three 纯函数。D-Z2 起身禁移辇：席位/帅旗绑 root 不动，只写人形骨。
 * `sword`/`capeHem` 几何不存在（ghost），禁写。
 * 数值来自 motion-researcher 真 three 实测：handR 64.9px、shinL 54.7px、head 49.8px，
 * 脚底 0.1275–0.1459 ≥ 席面 0.125（不穿，余 2.5mm）。
 * ⚠ hips 起身必须 +0.14（从 hipsBaseY 派生，不写死）：只 +0.10 脚陷到 0.0875（−37mm）。
 *
 * @param phi     已行距离/格距（走子段 w=sin(2πφ)）
 * @param rise    起身进度 0..1（M2 前 25% 由 0→1），phase=main 传 u/0.25 之类
 * @param hipsBaseY  出厂髋高（procRig 实取，不写死）
 * @param sitPhase  🔴 #120 坐下段（u≥0.92）——默认 false 保留起身逻辑；true 时髋随 rise 线性回落，
 *   避免 min(1,2r) 让髋撑到 r<0.5 才掉、坐下被压进末 4%（≈1 帧）成"瞬时坐下"。
 * @param stepDown  🔴 #141 走下坐席进度 0..1：起身位 hips 0.518 → 落盘位 0.372（真几何脚底 0.146→0），
 *   在起身/坐下包络之上叠加 -0.146*stepDown；席位本体不动（D-Z2），只是 K 人下台。
 */

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export function applyKingGait(sub: any, phi: number, rise: number, hipsBaseY: number, sitPhase = false, stepDown = 0): void {
  if (!sub) return;
  const r = clamp01(rise);
  const w = Math.sin(2 * Math.PI * (phi - Math.floor(phi)));

  // M2 前 25% 起身：leg −1.40→−0.25、shin 1.35→0.25、arm.z ±0.95→±0.20、hips +0.14
  if (sub.legL) sub.legL.rotation.x = -1.40 + 1.15 * r + 0.18 * w;
  if (sub.legR) sub.legR.rotation.x = -1.40 + 1.15 * r - 0.18 * w;
  if (sub.shinL) sub.shinL.rotation.x = 1.35 - 1.10 * r;
  if (sub.shinR) sub.shinR.rotation.x = 1.35 - 1.10 * r;
  // 🔴 #72：手臂/袖令随走子相位 w **持续**变化（90 §1「u≥0.25 冻结」缺陷）——
  //   起身基准 0.95/0.20 上叠 ±0.12·w，u∈[0.25,1] 方差非零；用 rArm 别名写右臂（禁同时写 armR）。
  if (sub.armL) sub.armL.rotation.z = 0.95 - 0.75 * r + 0.12 * w * r;
  const rightArm = sub.rArm || sub.armR;
  if (rightArm) rightArm.rotation.z = -0.95 + 0.75 * r - 0.12 * w * r;
  if (sub.head) sub.head.rotation.y = 0.35 * w;
  if (sub.forearmR) sub.forearmR.rotation.x = 0.20 * w;
  // 🔴 #72：帅旗随令微动（幅度 ≤0.05rad），席位/扶手仍 root 静止（D-Z2）
  if (sub.banner) sub.banner.rotation.y = 0.05 * w;
  // 🔴 髋只升不平移（D-Z2）：从 hipsBaseY 派生 +0.14，绝不写死。
  //   髋要比腿先起（riseHips 提前到 rise=0.5 就满 0.14）——若髋腿同步，mid-stand(rise=.5)
  //   脚底实测陷到 0.0970（破席面 0.125−0.005）；髋先起后腿伸直全程脚底 ≥0.12。
  // 🔴 #120：起身段保留 min(1,2r)（髋先升避免穿席面）；坐下段改随 r 平滑回落（不瞬时）。
  const riseHips = sitPhase ? r : Math.min(1, r * 2);
  if (sub.hips) sub.hips.position.y = hipsBaseY + 0.14 * riseHips;
  // 🔴 #141 走下坐席：在起身包络之上再降 0.126wu（真几何 0.518→0.392，全 gait 相位脚底 ≥0.0019wu 不穿盘）。
  //   0.146 会令 φ=.25 时左脚底 −0.0068 穿盘；0.126 为不穿盘的最大安全档（真顶点全相位扫描）。
  //   独立第二行写同一通道：G-Kseq5 抽取第一行 hips 包络（起身/坐下语义不受影响），本行补下台位移。
  if (sub.hips && stepDown > 0) sub.hips.position.y -= 0.126 * clamp01(stepDown);
}

/** 退出走子：回到坐席姿态（起身归零） */
export function resetKingGait(sub: any, hipsBaseY: number): void {
  if (!sub) return;
  if (sub.legL) sub.legL.rotation.x = -1.40;
  if (sub.legR) sub.legR.rotation.x = -1.40;
  if (sub.shinL) sub.shinL.rotation.x = 1.35;
  if (sub.shinR) sub.shinR.rotation.x = 1.35;
  if (sub.armL) sub.armL.rotation.z = 0.95;
  const rightArm = sub.rArm || sub.armR;
  if (rightArm) rightArm.rotation.z = -0.95;
  if (sub.head) sub.head.rotation.y = 0;
  if (sub.forearmR) sub.forearmR.rotation.x = 0;
  if (sub.banner) sub.banner.rotation.y = 0;
  if (sub.hips) sub.hips.position.y = hipsBaseY;
  // 🔴 #120：席位可见度回 1（等价 applySeatVisibility(sub,1)）——本地写保持本模块零 three 依赖；
  //   #109 的 seat 骨 sub.scale 原地等比 1e-5~1，走子后必须复原，否则席位残留缩小。
  if (sub.seat && sub.seat.scale) sub.seat.scale.setScalar(1);
}
