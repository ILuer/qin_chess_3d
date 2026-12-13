/**
 * summonAction.ts — K 双侍卫 / B 陨石召唤击杀姿态（#147）
 *
 * 零 three 纯函数（同 advisor/horseRig 契约）：CaptureAction 只写 userData._kingSummon /
 * _elephantSummon = {type,stage,t,...} 状态；main.ts 在 tickIdle **之后**、mixer 之前读状态写姿态，
 * 避免同帧被 _writeBaseline 覆盖（与 B 飞行/night 同族坑）。
 *
 * 🔴 时长口径 60 §6.1：K 三配比 .38/.21/.41、B .38/.21/.41（S0 令 / S1 现 / S2 击）；
 *   N≥17 帧、最小 6/4/7 —— 本文件不写死绝对秒数，只消费归一阶段进度 t。
 * 🔴 禁止：法阵/光柱/符文/战中文本（53 奇幻禁区）；侍卫=甲士自夯土升起，陨石=天时借势测算标记。
 */

export type SummonStage = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'done';

export interface SummonState {
  kind: 'K' | 'B';
  stage: SummonStage;
  t: number;                  // 当前阶段归一进度 0..1
  victimX: number; victimZ: number;   // 目标（世界 xz）
  attackerX: number; attackerZ: number;  // 🔴 #161/93：攻击者世界 xz（击杀段 root 钉此，世界→局部映射基准）
  /** 目标棋子的横向半宽（procParts x 并集 /2）；缺省回退步兵 P 半宽，兼容无 procParts 的桩 state。 */
  victimHalfWidth?: number;
}

/**
 * 侍卫站位 / 朝向常量（真顶点探针标定，见 _alpha_u1/probe_summon_guard.mjs）。
 * 🔴 2026-12-10 L3「侍卫没按目标尺寸站到两侧」根因修复：
 *   旧公式 sideOff = victimHalfWidth + GUARD_GAP 漏算**侍卫自身半宽** ⇒ 侍卫内缘 = hw − 0.13，
 *   深深插进目标棋子（P 时重叠 0.053..0.183wu），观感就是"没站到两侧"。
 *   新公式 sideOff = victimHalfWidth + GUARD_BODY_HALF + GUARD_GAP，侍卫内缘恰贴目标外缘 + 净间隙。
 *   实测（GAP=0.21 等效、MAX=0.68）：P=0.393 / A=0.376 / R=0.68 / K=0.68，
 *   四兵种峰帧剑刃各 ≥18/36 顶点入框、minD=0，朝向自律仍命中（动态 faceYaw 重算）。
 *   GUARD_SIDE_OFFSET 同步为步兵档基准（P 0.183 + 0.17 + 0.04 ≈ 0.393），供 G-X5 校验。
 */
export const GUARD_SIDE_OFFSET = 0.393;
export const GUARD_BODY_HALF = 0.17;   // A 造型侍卫自身横向半宽（procParts x 并集 /2）
export const GUARD_GAP = 0.04;         // 侍卫内缘贴 victim 外缘后的净间隙：既不穿模，也让剑尖够得到
export const SIDE_OFF_MAX = 0.68;      // R/K 过宽时站位上限：实测 0.68 剑尖仍入框（0.75 时 K 卫乙出框）
export const GUARD2_ROLL = 0;          // 腕滚已由转身取代：保留常量便于门禁/回退对照，默认关闭
/**
 * 两卫剑在自身 hips 局部系的方位角 atan2(x,z)——**从真几何派生**，不是手调魔数。
 * 来源：_alpha_u1/probe_summon_guard.mjs（K=b/victim=P@(1,0)，峰帧 t=.60/.75，
 *   取 guardN_spear 上 tag='sword' 的真顶点质心，再用 hips.matrixWorld.invert() 变换到髋局部）：
 *   ① 卫甲剑心相对髋 (-0.207,+0.168) ⇒ atan2 = −0.889rad；
 *   ② 卫乙剑心相对髋 (-0.079,+0.234) ⇒ atan2 = −0.326rad。
 *   不对称的根因：K 的 figureScale=1.26 只乘骨位，而 buildGuards 几何用未缩放 dx=±0.28 push。
 * 卫乙再内收 0.197rad：红黑 victim 的 procParts bbox z 相差约 0.038wu（实测 −0.082..+0.120
 *   vs −0.120..+0.082），仅用 −0.326 时红方只差 0.009wu 出框；扫描 2.36–2.42rad 对红黑双方
 *   均 18/36 入框 ⇒ 取 −0.326−0.197=−0.523（yaw2≈2.36）。三姿态泛化由 G-X6 门禁真顶点锁定。
 */
const GUARD_SWORD_LOCAL_YAW = [-0.889, -0.523] as const;

// 🔴 #153 §4.1 单一所有者：visibility API 是唯一写召唤骨 scale 的地方，本文件不再内联 scale.setScalar。
import { applyGuardVisibility, applyMeteorVisibility } from '../procRig.ts';
// 🔴 动作链复用：只把 A 的击杀姿态函数作用在侍卫骨上；不改 advisor.ts，不新增 subGroups 别名。
import { applyAdvisorKill } from './advisor.ts';

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (x: number) => { const q = clamp01(x); return q * q * (3 - 2 * q); };
/** 单峰包络：0→1→0，用于"蓄→发→收"的单拍脉冲（峰在 t=peak）。 */
const pulse = (t: number, peak: number) => t <= peak
  ? smooth(t / Math.max(1e-6, peak))
  : 1 - smooth((t - peak) / Math.max(1e-6, 1 - peak));

/**
 * 🔴 2026-12-10 用户「补充 K/B 召唤时的肢体动作：K=愤怒、B=法术（写实军师仪式）」。
 *
 * 语义边界（用户问卷拍板）：
 *   - K 愤怒 = 将帅震怒：攥拳压身 → 起身蓄威 → 怒喝挥令（峰对齐 T_ZERO）→ 阻尼归位。
 *     🔴 只用 K 已注册骨：rArm / forearmR / body / head / banner / capeHem / throne；
 *     sword 腰挂不占手（62 §U-4/X-11），愤怒**不拔剑**（历史红线：已清 K 拔剑）。
 *   - B 法术 = 写实军师测算天时：仰观掐诀 → 引笏向天 → 俯身弹指（峰对齐 T_ZERO）→ 收袖归位。
 *     🔴 53 奇幻禁区：禁法阵/光柱/符文/战中文本——只用 arms/forearmL/forearmR/head/bodyRobe/hem，
 *     不新增任何几何/材质，"法术"完全由既有官服文官的肢体仪式表达。
 *
 * 工程纪律：
 *   ① 全部**绝对值赋值**（= f(t)），不 += ——多帧调用不累积、中断后不残留；
 *   ② S3 末一律回 0（阻尼），供 S4 走 #141 行军/待机不继承残留姿态；
 *   ③ 峰帧统一对齐 S2 的 T_ZERO（侍卫挥击 0.60/0.75、陨石命中在 S2 末），不加新拍长；
 *   ④ 只写 subGroups 已注册骨；无该骨则安全跳过（桩 state 兼容）。
 */
export const CASTER_GESTURE = {
  // 🔴 红线避让（真顶点实测 + 冻结门禁口径）：K 的 armR(=rArm 别名) 与 body 被两条门禁监视——
  //   check-guard-advisor 的 BODY_KEYS=['armR','body','spear'] 保护"侍卫 A 动作不得写回本体"；
  //   check-semantic-motion G-S12 的 meleePeak=sword+armR<10px 保护"K 不亲自挥砍"。
  //   故愤怒**不写 armR/body**，改由 forearmR(攥拳/挥袖)+throne(席位前倾=压身)+head(怒目)
  //   +banner(帅旗猛扬)+capeHem(披风外甩) 表达——真顶点 sword 位移恒 0，红线不破；
  //   且比大臂猛挥更贴合将帅庄重（SOLEMN_MUL×1.40）。
  K: {
    // 攥拳压身：forearmR 攥、throne 席位前压、head 低、帅旗/披风屏息
    S0: { fore: -0.40, throne: 0.05, head: 0.05, banner: 0.05, cape: 0.03 },
    // 起身蓄威：forearmR 抬蓄、throne 后仰蓄、帅旗立
    S1: { fore: -0.55, throne: -0.04, head: -0.03, banner: 0.12, cape: 0.06 },
    // 怒喝挥袖：峰帧前臂猛挥出 + 帅旗猛扬 + 披风外甩（峰 t=0.62，对齐双卫挥击）
    S2: { fore: -0.18, throne: 0.10, head: -0.09, banner: 0.34, cape: 0.22, peak: 0.62 },
    // 收势：全部归零由 S3 阻尼包络承担
  },
  B: {
    // 仰观掐诀：head 仰、arms 抬、forearmL 掐
    S0: { arms: -0.28, foreL: -0.22, foreR: -0.10, head: -0.12, robe: -0.03, hem: 0.02 },
    // 引笏向天：双臂举、forearmR 指天
    S1: { arms: -0.46, foreL: -0.30, foreR: -0.34, head: -0.18, robe: -0.05, hem: 0.05, peak: 0.75 },
    // 俯身弹指：峰帧 arms 猛落、forearmR 弹指、robe 前俯（峰 t=0.70）
    S2: { arms: 0.16, foreL: -0.08, foreR: 0.24, head: 0.10, robe: 0.11, hem: 0.12, peak: 0.70 },
  }
} as const;

/**
 * K 本体"愤怒"肢体。由 applyKingSummon 在每阶段调用；S0 不再 early-return 后就完全不写。
 * 🔴 红线避让：不写 armR(=rArm 别名)/body —— 两条冻结门禁监视该通道（见 CASTER_GESTURE.K 注释）；
 *   震怒由 forearmR/throne/head/banner/capeHem 表达，真顶点 sword 位移恒 0，不破"K 不挥砍"红线。
 * @param sub  K.subGroups（真骨代理）
 * @param st   召唤状态（stage/t）
 */
export function applyKingAngerGesture(sub: any, st: SummonState): void {
  if (!sub) return;
  const t = clamp01(st.t);
  const g = CASTER_GESTURE.K;
  let fore = 0, throne = 0, head = 0, banner = 0, cape = 0;
  switch (st.stage) {
    case 'S0': {
      // 令起：从 0 → 攥拳压身峰值（自身不发兵、只蓄情绪；侍卫 v=0 不变）
      const k = smooth(t);
      fore = g.S0.fore * k; throne = g.S0.throne * k;
      head = g.S0.head * k; banner = g.S0.banner * k; cape = g.S0.cape * k;
      break;
    }
    case 'S1': {
      // 侍卫破土期：攥拳压身 → 起身蓄威（线性过渡，庄重不抢侍卫戏）
      const k = smooth(t);
      fore = g.S0.fore + (g.S1.fore - g.S0.fore) * k;
      throne = g.S0.throne + (g.S1.throne - g.S0.throne) * k;
      head = g.S0.head + (g.S1.head - g.S0.head) * k;
      banner = g.S0.banner + (g.S1.banner - g.S0.banner) * k;
      cape = g.S0.cape + (g.S1.cape - g.S0.cape) * k;
      break;
    }
    case 'S2': {
      // 怒喝挥袖：攥拳蓄势 → 峰(g.S2)前臂猛挥出 → 保持到双卫命中帧末（T_ZERO 对齐）
      const k = t <= g.S2.peak ? smooth(t / g.S2.peak) : 1;
      fore = g.S1.fore + (g.S2.fore - g.S1.fore) * k;
      throne = g.S1.throne + (g.S2.throne - g.S1.throne) * k;
      head = g.S1.head + (g.S2.head - g.S1.head) * k;
      banner = g.S1.banner + (g.S2.banner - g.S1.banner) * k;
      cape = g.S1.cape + (g.S2.cape - g.S1.cape) * k;
      break;
    }
    case 'S3': {
      // 消散：从 S2 峰阻尼回 0（绝对值 = 峰值×(1-t)包络），不残留给 S4 行军
      const damp = 1 - smooth(t);
      fore = g.S2.fore * damp; throne = g.S2.throne * damp;
      head = g.S2.head * damp; banner = g.S2.banner * damp; cape = g.S2.cape * damp;
      break;
    }
    default: break; // S4/done：全 0，交由 S4 行军/待机
  }
  if (sub.forearmR)  sub.forearmR.rotation.x = fore;
  if (sub.throne)    sub.throne.rotation.x = throne;
  if (sub.head)      sub.head.rotation.x = head;
  if (sub.banner)    sub.banner.rotation.z = banner;
  if (sub.capeHem)   sub.capeHem.rotation.z = cape;
}

/**
 * B 本体"写实军师测算天时"肢体。由 applyElephantSummon 每阶段调用。
 * 🔴 53 禁区：不增任何几何，仅既有官服文官双臂/头/袍的仪式动作。
 */
export function applyElephantRitualGesture(sub: any, st: SummonState): void {
  if (!sub) return;
  const t = clamp01(st.t);
  const g = CASTER_GESTURE.B;
  let arms = 0, foreL = 0, foreR = 0, head = 0, robe = 0, hem = 0;
  switch (st.stage) {
    case 'S0': {
      // 仰观掐诀：从执笏基准(0) → 仰观峰值
      const k = smooth(t);
      arms = g.S0.arms * k; foreL = g.S0.foreL * k; foreR = g.S0.foreR * k;
      head = g.S0.head * k; robe = g.S0.robe * k; hem = g.S0.hem * k;
      break;
    }
    case 'S1': {
      // 引笏向天：掐诀 → 举笏指天（峰 t=0.75，陨石坠落同拍蓄势）
      const k = t <= g.S1.peak ? smooth(t / g.S1.peak) : 1;
      arms = g.S0.arms + (g.S1.arms - g.S0.arms) * k;
      foreL = g.S0.foreL + (g.S1.foreL - g.S0.foreL) * k;
      foreR = g.S0.foreR + (g.S1.foreR - g.S0.foreR) * k;
      head = g.S0.head + (g.S1.head - g.S0.head) * k;
      robe = g.S0.robe + (g.S1.robe - g.S0.robe) * k;
      hem = g.S0.hem + (g.S1.hem - g.S0.hem) * k;
      break;
    }
    case 'S2': {
      // 俯身弹指：举笏 → 猛落弹指（峰 t=0.70，陨石 T_ZERO 命中同帧）
      const k = t <= g.S2.peak ? smooth(t / g.S2.peak) : 1;
      arms = g.S1.arms + (g.S2.arms - g.S1.arms) * k;
      foreL = g.S1.foreL + (g.S2.foreL - g.S1.foreL) * k;
      foreR = g.S1.foreR + (g.S2.foreR - g.S1.foreR) * k;
      head = g.S1.head + (g.S2.head - g.S1.head) * k;
      robe = g.S1.robe + (g.S2.robe - g.S1.robe) * k;
      hem = g.S1.hem + (g.S2.hem - g.S1.hem) * k;
      break;
    }
    case 'S3': {
      // 收袖归位：从 S2 峰阻尼回 0
      const damp = 1 - smooth(t);
      arms = g.S2.arms * damp; foreL = g.S2.foreL * damp; foreR = g.S2.foreR * damp;
      head = g.S2.head * damp; robe = g.S2.robe * damp; hem = g.S2.hem * damp;
      break;
    }
    default: break;
  }
  if (sub.arms)     sub.arms.rotation.x = arms;
  if (sub.forearmL) sub.forearmL.rotation.x = foreL;
  if (sub.forearmR) sub.forearmR.rotation.x = foreR;
  if (sub.head)     sub.head.rotation.x = head;
  if (sub.bodyRobe) sub.bodyRobe.rotation.x = robe;
  if (sub.hem)      sub.hem.rotation.x = hem;
}

/**
 * 骨名代理（纯对象，不进 skeleton / 不改 subGroups）：`guardN_*` → A 动作函数期待的裸名通道。
 * `body` → `guardN_chest`；`hipsBaseY` 故意不提供 ⇒ A 函数不会改召唤专属的升起高度。
 * 骨对象只从本侍卫的 hips 子树（真 three Bone 层级）或 sub 的 guardN_ 键取——
 * **绝不回落到 K 本体的 armR/spear/body**（否则会把 A 动作写进 K 本体，见 A23/双卫锚点红线）。
 */
function guardAdvisorProxy(sub: any, i: number): any {
  const pre = 'guard' + i + '_';
  const hips = sub && sub[pre + 'hips'];
  const find = (short: string): any => {
    const direct = sub && sub[pre + short];
    if (direct) return direct;
    if (!hips) return undefined;
    const want = pre + short;
    if (typeof hips.getObjectByName === 'function') {
      const found = hips.getObjectByName(want);
      if (found) return found;
    }
    // 桩对象/无 getObjectByName 时按真实骨名递归 children；只在本 hips 子树内找。
    let found: any = undefined;
    const walk = (node: any): void => {
      if (found || !node || !node.children) return;
      for (const c of node.children) {
        if (c && c.name === want) { found = c; return; }
        walk(c);
      }
    };
    walk(hips);
    return found;
  };
  return {
    armL: find('armL'),
    armR: find('armR'),
    forearmL: find('forearmL'),
    forearmR: find('forearmR'),
    head: find('head'),
    body: find('chest'),
    spear: find('spear'),
    hips,
  };
}

/**
 * K 双侍卫击杀姿态。
 * S0 令：K forearmR/body 微动（本体位移 0、sword/rArm 不动）；席位前倾由 #141 K gait 管，本函数只微动 body。
 *   🔴 2026-12-07 口径更正（95 §2-A8）：旧注释「<10px」量的是位移**幅度**，该门禁已失效（90 §1）。
 *   S0 的真实约束是**语义归属**：发令动作只由 K 本体承担，不得让侍卫武器提前动抢读。
 * S1 升起：guard1/2 hips.position.y 自土中 0→站姿；卫乙延迟 0.25 周期（60–120ms 由拍长换算）。
 * S2 击杀：两卫沿 smoothstep 接近目标旁位并挥 spear（峰帧武器头端进 victim bbox，T_ZERO 对齐）。
 * S3 消散：阻尼回摆 + guard visibility →0。
 * S4 由 main 切回 #141 K 六步行进，本函数不再写。
 */
export function applyKingSummon(sub: any, st: SummonState): void {
  if (!sub || !st) return;
  const t = clamp01(st.t);
  // 🔴 #153 C2：逐帧可见度先写，写在 S0 return 之前（§4.4-1）——S0 两卫 v=0，不能因早 return 漏隐藏。
  const vis1 = st.stage === 'S0' ? 0 : st.stage === 'S1' ? smooth(t)
    : st.stage === 'S3' ? 1 - smooth(t) : 1;
  const vis2 = st.stage === 'S0' ? 0 : st.stage === 'S1' ? (t < 0.25 ? 0 : smooth((t - 0.25) / 0.75))
    : st.stage === 'S3' ? 1 - smooth((t - 0.10) / 0.90) : 1;
  applyGuardVisibility(sub, 1, vis1);
  applyGuardVisibility(sub, 2, vis2);
  // 🔴 2026-12-10 补充：K 本体"愤怒"肢体（S0 起每拍都写，sword 腰挂仍不占手/不拔剑）。
  //   §6.5 旧口径"S0 本体完全不写"已升级——S0 令的语义归属仍由 K 承担，只是现在用本体姿态+铜圈共同表达。
  applyKingAngerGesture(sub, st);
  if (st.stage === 'S0') return;   // S0 侍卫 v=0，不写侍卫骨链；本体姿态已在上方写
  // S1/S2/S3：两卫独立骨链（姿态，不含 scale）
  const rise1 = st.stage === 'S1' ? smooth(t) : 1;
  // 卫乙延迟 0.25 周期：t<.25 不动，之后 smoothstep
  const rise2 = st.stage === 'S1' ? smooth((t - 0.25) / 0.75) : 1;
  // 🔴 #161/93 §3.1 + #169：世界 victim → 骨父局部（击杀段 root 钉 attacker），旁位 ±sideOff。
  //   必须用骨父的**实际世界矩阵**（含 root 偏航 + 红方 orient 镜像），不是写死符号；
  //   local.x = e[0]·wx + e[2]·wz；local.z = e[8]·wx + e[10]·wz（three 列主序旋转部分）。
  const hips0 = sub['guard1_hips'] || sub['guard2_hips'];
  const parent0 = hips0 && hips0.parent;
  if (parent0 && parent0.updateWorldMatrix) parent0.updateWorldMatrix(true, false);
  const e = parent0 && parent0.matrixWorld ? parent0.matrixWorld.elements : null;
  const wx = (st.victimX || 0) - (st.attackerX || 0);
  const wz = (st.victimZ || 0) - (st.attackerZ || 0);
  const dxW = e ? e[0] * wx + e[2] * wz : wx;
  const dzW = e ? e[8] * wx + e[10] * wz : wz;
  const h = Math.hypot(dxW, dzW) || 1;
  const sideX = -dzW / h, sideZ = dxW / h;
  // 按 victim 横向尺寸旁位：站位 = 目标半宽 + 侍卫自身半宽 + 净间隙 ⇒ 侍卫真正站在目标两侧外面。
  //   宽棋（R/K）外扩但不越过 SIDE_OFF_MAX（实测 0.68 剑尖仍入框）。
  //   缺省 0.183=P 半宽 ⇒ 0.393=步兵档基准 GUARD_SIDE_OFFSET，旧判据与桩 state 都兼容。
  const sideOff = Math.min(SIDE_OFF_MAX,
    Math.max(GUARD_BODY_HALF * 2 + GUARD_GAP, (st.victimHalfWidth ?? 0.183) + GUARD_BODY_HALF + GUARD_GAP));
  // 挥剑错相：峰帧 guard1 t=.60 / guard2 t=.75（差 .15 归一 ≈45ms @ S2 .30s）
  const GUARD_STRIKE_GAP = 0.15;   // 🔴 #161/93 §3.3：两卫峰帧差 .15 归一（≈45ms @ S2 .30s）
  const peak = (i: number) => i === 1 ? 0.60 : 0.60 + GUARD_STRIKE_GAP;   // 0.60 / 0.75
  for (const [i, rise] of [[1, rise1], [2, rise2]] as const) {
    const hips = sub['guard' + i + '_hips'];
    // 升起：从土中 y 0 → 站姿（hips 骨 y 由 procRig 出厂值决定，这里只叠一个可见性驱动的位移）
    if (hips) hips.position.y = (hips.userData && hips.userData._summonBaseY != null)
      ? hips.userData._summonBaseY : (hips.userData._summonBaseY = hips.position.y, hips.position.y);
    if (st.stage === 'S1' && hips) hips.position.y += 0.22 * (rise - 1);   // 升起插值占位（rest 为站姿）
    const posSgn = i === 1 ? -1 : 1;
    // S3 保持 S2 的击杀步幅做朝向阻尼基准；S1 尚未前压（step=0）。S0 已在上方 return，不写朝向。
    const step = st.stage === 'S1' ? 0 : 0.06;
    const ln = h || 1;
    // 从侍卫髋点指回 victim 中心的**骨父局部**向量；atan2 给出「面朝 victim」的偏航，
    // 再减去该卫剑的本底方位角 ⇒ 两剑在峰帧都收敛到 victim 中心（真顶点标定，见常量注释）。
    const faceYaw = Math.atan2(
      -sideX * sideOff * posSgn - (dxW / ln) * step,
      -sideZ * sideOff * posSgn - (dzW / ln) * step
    ) - ((GUARD_SWORD_LOCAL_YAW as readonly number[])[i - 1] ?? 0);
    // 旁位（只在 S1/S2 生效）：站到 victim 左右各 sideOff（K 局部 = 世界差，root 无缩放）
    if (hips && (st.stage === 'S1' || st.stage === 'S2')) {
      hips.position.x = dxW + sideX * sideOff * posSgn + (dxW / ln) * step;
      hips.position.z = dzW + sideZ * sideOff * posSgn + (dzW / ln) * step;
    }
    // 朝向：S1/S2 锁定目标；S3 用同一阻尼收敛回 0，消散后不残留朝向。
    if (hips) {
      if (st.stage === 'S1' || st.stage === 'S2') hips.rotation.y = faceYaw;
      else if (st.stage === 'S3') hips.rotation.y = faceYaw * (1 - t) * Math.cos(Math.PI * t / 2);
    }
    // 🔴 动作链复用：S2 前段 windup → 命中帧 strike（A 双手合握竖击三段式），
    //    S3 直接调 settle 阻尼；峰帧 .60/.75 与错相不变。主挥击角全部来自 A 函数。
    //    proxy 只指向本侍卫骨；K 本体 sub.armR/sub.spear/sub.body 从不被 advisor 写。
    if (st.stage === 'S2' || st.stage === 'S3') {
      const proxy = guardAdvisorProxy(sub, i);
      if (st.stage === 'S2') {
        // 每卫局部进度 q：t=peak(i) 时 q=1 ⇒ strike 末帧 spear.x=+2.70（A 口径）正好落命中帧；
        // 之后保持末帧直到 S2 结束（T_ZERO 同帧不动）。WINDUP_FRAC 只分配段内时长，不改 A 公式。
        const WINDUP_FRAC = 0.55;
        const q = clamp01(t / peak(i));
        const ku = q <= WINDUP_FRAC ? clamp01(q / WINDUP_FRAC)
          : Math.pow(clamp01((q - WINDUP_FRAC) / (1 - WINDUP_FRAC)), 0.55);
        if (q <= WINDUP_FRAC) applyAdvisorKill(proxy, 'windup', ku);
        else applyAdvisorKill(proxy, 'strike', ku);
        // 🔴 转身取代腕滚：hips.rotation.y 已让剑指向 victim，armR.z 再滚反而把剑掰偏。
        //    GUARD2_ROLL=0 保留回退开关（不改 A 的 spear.x=+2.70）；绝对值赋值防逐帧累加。
        if (proxy.armR) proxy.armR.rotation.z = i === 2
          ? GUARD2_ROLL * (q <= WINDUP_FRAC ? clamp01(q / WINDUP_FRAC) : 1) : 0;
      } else {
        applyAdvisorKill(proxy, 'settle', t);
        // settle 不写 armR.z ⇒ 若启用回退腕滚须用同一阻尼收敛，否则消散后残留侧滚（绝对值，防累积）。
        if (proxy.armR) {
          const damp = (1 - t) * Math.cos(Math.PI * t / 2);
          proxy.armR.rotation.z = i === 2 ? GUARD2_ROLL * damp : 0;
        }
      }
    }
  }
}

/**
 * B 陨石击杀姿态。
 * S0 召令：B 观天仰 4°（head.rotation.x = −0.07），铜圈落点标记走 vfx 事件。
 * S1 陨石自 victim 的 attacker 来向侧、45° 俯角斜插按 easeIn 砸到 victim 落点（入射感由 vfx 拖尾表达，本体不写 rotation 大翻滚）。
 * S2 T_ZERO 命中（CaptureAction 同帧触发），陨石停在 victim 落点。
 * S3 尘散/陨石收起（visibility→0）。
 * S4 B 走 #141 七拍，本函数不再写。B 本体不做挥劈（armL/armR/body 不动）。
 */
// 🔴 用户 L3：召唤位置=目标棋子；93 §1.1 的 attacker 头顶起点作废，仅保留高度与尾焰语义。
//   起点 xz 在 victim 的 attacker 来向侧、终点 xz=victim（root 局部差），高度曲线/easeIn 不动。
export const METEOR_H_B = 0.74;
export const METEOR_Y_START = 2.22;   // = 3 × H_B(0.74)；字面量便于门禁逐帧求值
export const METEOR_Y_IMPACT = 0.05;
// 🔴 用户 L3 追加（45° 斜插）：旧 0.28wu 入射距配 2.17wu 落差 ⇒ 俯角约 83°（近乎垂直），读不出"斜着砸"。
//   保持高度 2.22/0.05 与落点=victim 不变，只把水平入射距由两高度之差派生：
//   水平距 = 垂直落差 ⇒ tan(俯角)=1 ⇒ 俯角精确 45°。落点同帧击杀语义完全不动。
export const METEOR_SPAWN_INCOMING = METEOR_Y_START - METEOR_Y_IMPACT; // ≈2.17wu

/** 纯函数：陨石出现位置（世界 xz）= victim 沿 attacker→victim 来向反退一段水平距；签名/来向语义不变。 */
export function meteorSpawnXZ(st: SummonState, fromX = st.attackerX || 0, fromZ = st.attackerZ || 0): { x: number; z: number } {
  const vx = st.victimX || 0, vz = st.victimZ || 0;
  let dx = vx - fromX, dz = vz - fromZ;
  const h = Math.hypot(dx, dz) || 1;
  dx /= h; dz /= h;
  return { x: vx - dx * METEOR_SPAWN_INCOMING, z: vz - dz * METEOR_SPAWN_INCOMING };
}

export function applyElephantSummon(sub: any, st: SummonState): void {
  if (!sub || !st) return;
  const t = clamp01(st.t);
  // 🔴 #153 C2：S0 也要写 v=0（写在 return 前）；hitstop 冻结期 t 不变 ⇒ 同帧 v 保持，不写 0 闪断。
  const vis = st.stage === 'S0' ? 0 : st.stage === 'S1' ? 1
    : st.stage === 'S3' ? 1 - smooth(t) : 1;
  applyMeteorVisibility(sub, vis);
  // 🔴 2026-12-10 补充：B 本体"写实军师测算天时"仪式（S0 起每拍都写，53 禁区零新增几何）。
  //   旧 S0 的"观天仰 4°"已并入仪式首拍（head 仰 −0.12 峰值），语义承接、幅度升级。
  applyElephantRitualGesture(sub, st);
  if (st.stage === 'S0') return;   // S0 陨石 v=0，不写陨石位；本体仪式已在上方写
  const meteor = sub.meteor;
  if (!meteor) return;
  // 出现点在 victim 的 attacker 来向侧 45° 斜上方（非 attacker 头顶）；落点仍是 victim，水平/垂直同步 t² 保住加速坠落。
  // 🔴 用户 L3：世界 victim → 骨父局部要含红方 orient 镜像，否则红方陨石落在目标镜像格。
  const mParent = meteor.parent;
  if (mParent && mParent.updateWorldMatrix) mParent.updateWorldMatrix(true, false);
  const me = mParent && mParent.matrixWorld ? mParent.matrixWorld.elements : null;
  const toLocal = (wx: number, wz: number) => me
    ? { x: me[0] * wx + me[2] * wz, z: me[8] * wx + me[10] * wz }
    : { x: wx, z: wz };
  const endLocal = toLocal((st.victimX || 0) - (st.attackerX || 0), (st.victimZ || 0) - (st.attackerZ || 0));
  const spawn = meteorSpawnXZ(st);
  const spawnLocal = toLocal(spawn.x - (st.attackerX || 0), spawn.z - (st.attackerZ || 0));
  const localEndX = endLocal.x, localEndZ = endLocal.z;
  if (st.stage === 'S1') {
    meteor.position.set(spawnLocal.x + (localEndX - spawnLocal.x) * (t * t),
      METEOR_Y_START + (METEOR_Y_IMPACT - METEOR_Y_START) * (t * t),
      spawnLocal.z + (localEndZ - spawnLocal.z) * (t * t));   // easeIn（F-1：t² 速度积分，非匀速）
  } else if (st.stage === 'S2') {
    meteor.position.set(localEndX, METEOR_Y_IMPACT, localEndZ);
  } else if (st.stage === 'S3') {
    meteor.position.set(localEndX, METEOR_Y_IMPACT, localEndZ);
  }
  // B 本体不做挥劈：armL/armR/body 一律不写（留给 #141 七拍）
}
