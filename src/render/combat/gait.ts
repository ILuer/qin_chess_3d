/**
 * gait.ts —— P4-MOTION-01 · 兵/卒步态（距离驱动相位）
 *
 * ══ 为什么相位必须由**位移**驱动，而不是时间 ══
 * 冻结条款 ① 要求「位移＝速度积分 + 步态接地」。若用 `phase = t / duration`：
 *   · 同一段路，慢走与冲刺的步频一样 ⇒ 慢走时脚在地上滑
 *   · 距离一变（R 走两格 / 兵走一格）步数跟着乱
 * 用 `phase = 已行进距离 / 步幅` 时：**走多远迈多少步**，与速度、缓动、帧率全部解耦，
 * 抬脚落脚的节拍天然跟地面锁死。这也是后面所有兵种步态的通用做法。
 *
 * ══ 本文件只做一件事 ══
 * 给定「已行进距离」，把 P 的腿/膝/臂/躯干写到该相位应有的值。不碰 root 位置
 * （R-1 冻结红线：整体恒贴地，垂向重量感只能由部件级关节旋转承担）。
 *
 * ── 步态相位的四个关键点（φ 为单腿相位，另一腿 φ+0.5）──
 *   φ=0.00  脚跟着地（腿在前、膝微屈）
 *   φ=0.25  支撑中期（腿在正下方、膝伸直）
 *   φ=0.50  脚趾离地（腿在后）
 *   φ=0.75  摆动中期（腿回收、**膝最大屈**）  ← 膝盖必须在摆动期弯，不是支撑期
 */

/** P 步态参数（世界单位 / 弧度）。改这里等于改步幅与摆幅。 */
export const PAWN_GAIT = {
  /** 单步跨距（世界单位）。棋盘格 GRID=1.0 ⇒ 0.27 约等于每格 3.7 步 */
  stride: 0.27,
  /**
   * 大腿前后摆幅（rad）：约 26°。
   * ⚠️ 不能贪大：脚底是平板，绕髋转 θ 时后脚的外角必然陷进地面
   *   `(鞋长/2)·sinθ`，实测 θ=0.62（35°）陷 19mm、θ=0.46（26°）陷 7.4mm。
   *   摆幅与「陷地」是硬取舍，0.46 是实测最优点（`check:gait` 的 G-F 卡 ≤8mm）。
   */
  thighAmp: 0.46,
  /** 摆动期最大屈膝（rad）：约 46° */
  kneeAmp: 0.95,
  /** 手臂反向摆幅（rad）：与同侧腿反相 */
  armAmp: 0.26,
  /** 躯干随步伐的微幅扭转（rad） */
  twistAmp: 0.05,
  /**
   * 髋部随步下沉的**等效腿长**（世界单位）。
   *
   * ══ 为什么必须有这一项 ══
   * 腿是绕髋**刚性旋转**（2 骨、无 IK）。绕髋转 θ 时脚底必然抬高 L·(1−cosθ)：
   * 实测 φ=0 时脚底从 0.001 抬到 **0.041**，两条腿同时在极值 ⇒ 整个人像在「踩滑板」。
   * 真实行走靠骨盆在双支撑期下沉把这 4cm 吃回去。所以这里按
   *   `drop = bobL · (1 − cos(thighAngle))`
   * 把 hips 骨往下放同样的量（hips 是全身的父骨，上下身和两腿一起降 ⇒ 脚重新贴地）。
   *
   * ⚠️ `bobL` 不是 0.300（髋→脚底的标称长度），而是**实测等效值 0.100**：
   *    实测扫参（amp 0.42–0.62 × bobL 0.10–0.22，24 相位）显示下沉越多后脚陷得越深，
   *    因为下沉把**两只脚一起**压下去，而前脚本来就抬得更高。
   *    amp=0.46 时 bobL=0.10 给出脚底 [−7.4, +6.6] mm —— 全周期极值 7.4mm，是这组参数的最优。
   *    改步幅/腿长后必须重新扫：跑 `check:gait` 的 G-F（|脚底 y| ≤ 8mm）。
   */
  bobL: 0.20,
  /**
   * 量化步幅的目标周期长度（世界单位）：`quantizeStride` 用 total 除以它、取整，
   * 得到「本次走子恰好走整数个周期」的步幅。0.50 ≈ 1.7 倍腿长，是冲锋的合理跨距。
   */
  strokeTarget: 0.50,
  /** 一次走子最多几个周期（防 2 格首步把步频推到人眼跟不上） */
  maxCycles: 3
};

export interface MoveBeats { M0: number; M1: number; M2: number; M3: number; M4: number; M5: number; }

/**
 * 🔴 2026-12-08 用户裁定 A 方案「所有棋子的动作应根据细节程度统一放慢，都太快了」：
 *   以 tri/骨为权重分级（B 1496/23、P 2780/19、A 2860/19、N 4836/30、
 *   C 6068/58、R 12016/90；K 旧注释写 4956/59 已与实测不符 —— check-procrig 2026-12-27
 *   实测 K tri=9348 超告警线 6528（既存告警、非失败），以门禁输出为准），三档系数只在此处定义：
 *     轻档 ×1.25 = P/A/B；基准档 ×1.30 = N/C/K；重档 ×1.50 = R。
 *   新拍长 = 旧拍长 × 该型系数。旧基准表留作 MOVE_BEATS_BASE，供 check-gait 逐项复算（无独立 check-pacing 脚本），
 *   业务一律读 MOVE_BEATS / PAWN_MOVE_BEATS（导演时长，单一真相源）。
 * ⚠ 位移曲线不变：仍是 F-1 smoothstep(raw) 速度积分，曲线控速由包络承担，不是改 easing；
 *   SPEED_MUL / ANIM_SPEED / AI_SPEED_MUL / distScaleFor 全部不动（张力系统已按 D3=A 删除）。
 *   A3 hitstop 冻结段不缩放（见 CombatConstants.CAPTURE_BEAT.A3）。
 */
export const PACING_TIER: Record<string, 'light' | 'base' | 'heavy'> = {
  P: 'light', A: 'light', B: 'light', N: 'base', C: 'base', K: 'base', R: 'heavy'
};
export const PACING_MUL = { light: 1.25, base: 1.30, heavy: 1.50 } as const;
export function pacingMul(type: string): number {
  return PACING_MUL[PACING_TIER[type] ?? 'base'];
}

/**
 * 🔴 2026-12-10 L3「K 动作表演太紧张、不符合将/帅庄重」+「侍卫动作太快 / K 其他动作也降速」：
 *   主帅身份庄重系数，正交于 A 方案细节量档位 PACING_MUL。作用于 K 的**全部**动作时段：
 *   行军 MOVE_BEATS.K、召唤起势/现身/收势/挥击（CombatConstants.CAPTURE_BEAT.K / SUMMON_S1.K）、
 *   待机与姿态 POSE_TABLE[K]。放慢只拉长表演时间，**不改位移曲线**（F-1 仍是速度积分 smoothstep）、
 *   不改 hitstop(A3) 冻结段、不改其它六型。定义在此（零依赖）与 PACING_MUL 同为单一真相源，
 *   CombatConstants.ts / 门禁从此处 import，避免循环依赖。拍板值 1.40，调一处即全局生效。
 */
export const SOLEMN_MUL = 1.40;

/** 历史基准（2026-12-02 版）拍长，仅用于逐项复算与留痕；勿在业务路径引用。 */
export const MOVE_BEATS_BASE: Record<string, MoveBeats> = {
  P: { M0: 0.10, M1: 0.10, M2: 0.50, M3: 0.14, M4: 0.10, M5: 0.06 },
  A: { M0: 0.10, M1: 0.10, M2: 0.52, M3: 0.14, M4: 0.10, M5: 0.04 },
  B: { M0: 0.12, M1: 0.18, M2: 0.72, M3: 0.16, M4: 0.16, M5: 0.08 },
  N: { M0: 0.10, M1: 0.08, M2: 0.50, M3: 0.12, M4: 0.12, M5: 0.08 },
  C: { M0: 0.12, M1: 0.10, M2: 0.55, M3: 0.14, M4: 0.12, M5: 0.07 },
  R: { M0: 0.12, M1: 0.10, M2: 0.60, M3: 0.14, M4: 0.12, M5: 0.07 },
  K: { M0: 0.10, M1: 0.10, M2: 0.52, M3: 0.14, M4: 0.10, M5: 0.04 }
};

/**
 * 兵/卒 移动动作的拍长（秒）—— **导演时长，单一真相源**。
 * 旧和 1.00s（L3）；A 方案 ×1.25 后和 1.25s（check-gait 从系数派生阈值，不写死）。
 *
 * 放在 gait.ts 而不是 MoveAction.ts 的原因：check-gait 要算步频
 * （`步频 = 周期数 / M2`），而 MoveAction 依赖 three、纯 Node 判据载不进来。
 * 写两处就会漂 —— 这类「判据与实机同源」的要求本项目已栽过两次。
 */
export const PAWN_MOVE_BEATS: MoveBeats = { M0: 0.125, M1: 0.125, M2: 0.625, M3: 0.175, M4: 0.125, M5: 0.075 };

/**
 * 七型导演表：逐拍 = 旧基准 × 本型系数（M2 位移拍全部 ≥0.625s，步态可读）。
 * 兵种差异仍体现在配比（稳重 A/K 蓄势长、器械 C/R 收势长），不再靠 speedMul 压缩。
 */
export const MOVE_BEATS: Record<string, MoveBeats> = {
  P: PAWN_MOVE_BEATS,
  A: { M0: 0.125, M1: 0.125, M2: 0.65, M3: 0.175, M4: 0.125, M5: 0.05 },      // 轻档 ×1.25，稳重：大步
  // 🔴 #161/93 §4.2 高度平台三段保留（起升/巡航/悬停/降落/落定），本轮只乘轻档系数
  B: { M0: 0.15, M1: 0.225, M2: 0.9, M3: 0.2, M4: 0.2, M5: 0.1 },             // 轻档 ×1.25，御风
  N: { M0: 0.13, M1: 0.104, M2: 0.65, M3: 0.156, M4: 0.156, M5: 0.104 },      // 基准档 ×1.30，骑兵
  C: { M0: 0.156, M1: 0.13, M2: 0.715, M3: 0.182, M4: 0.156, M5: 0.091 },     // 基准档 ×1.30，器械
  R: { M0: 0.18, M1: 0.15, M2: 0.9, M3: 0.21, M4: 0.18, M5: 0.105 },          // 重档 ×1.50，战车（细节最多）
  // 🔴 2026-12-10 L3 庄重：K = 基准档 ×1.30 × SOLEMN_MUL 1.40 = ×1.82（逐拍复算，M2 位移拍不变形）
  K: { M0: +(0.10 * 1.30 * SOLEMN_MUL).toFixed(4), M1: +(0.10 * 1.30 * SOLEMN_MUL).toFixed(4),
    M2: +(0.52 * 1.30 * SOLEMN_MUL).toFixed(4), M3: +(0.14 * 1.30 * SOLEMN_MUL).toFixed(4),
    M4: +(0.10 * 1.30 * SOLEMN_MUL).toFixed(4), M5: +(0.04 * 1.30 * SOLEMN_MUL).toFixed(4) }
};

/**
 * 把「本次走子总距离」量化为**整数个摆腿周期**，返回每个周期的距离。
 *
 * 为什么必须取整：
 *   ① 走子结束时 `base = total / stride` 恰好是整数 ⇒ 相位回到「着地」，
 *      收势时腿不会停在「一脚前一脚后」的怪异相位；
 *   ② 步频 = 周期数 / M2 时长，可预测 ⇒ 能被 G-H 的混叠判据卡住。
 */
export function quantizeStride(total: number, target = PAWN_GAIT.strokeTarget, maxCycles = PAWN_GAIT.maxCycles): number {
  if (!(total > 1e-6)) return PAWN_GAIT.stride;
  const cycles = Math.max(1, Math.min(maxCycles, Math.round(total / target)));
  return total / cycles;
}

const TAU = Math.PI * 2;

/**
 * 持戈冲锋的上身姿态（与步态同时生效，不参与循环）。
 * 🔴 「迈腿」和「冲锋」的区别全在这里：只动腿 = 走路；腿动 + 戈端平前指 + 身体前压 = 冲锋。
 *   · spear.rotation.x = 1.75：戈轴从竖直转向前下方约 10°，戈头朝前——这才是「持戈」。
 *     （0.270 的戈头在握点上方，绕 X 转 1.75 后落到前下方）
 *   · armR 略后收：让戈柄贴在腰侧，读作「夹枪」而不是「举着」
 *   · armL 前压：持盾臂自然前伸配平
 *   · head 微抬：冲锋时视线朝前，不是看地
 */
export const PAWN_CHARGE = {
  spearX: 1.55,
  armRX: -0.35,
  armLX: -0.15,
  /** 左臂绕 Y 内收：把盾面从「朝外侧」转到「朝前」，冲锋时挡住躯干 */
  armLY: 1.10,
  headX: -0.12,
  /**
   * 躯干前压（chest 绕 X）。胸骨朝上 ⇒ 正值前倾（与腿相反：腿朝下，负值前摆）。
   * 冲锋与走路的差别主要在**上身**：腿再怎么迈，躯干不压就是不冲。
   */
  bodyX: 0.16
};

/**
 * 把 P 的一条腿写到相位 φ。
 * @param leg   thigh 骨（subGroups.legL / legR）
 * @param shin  shin 骨
 * @param phase 单腿相位（0..1，可超出，内部取模）
 * @param side  +1 右 / −1 左（左右轴镜像用）
 */
function writeLeg(leg: any, shin: any, foot: any, phase: number, side: number): void {
  const ph = ((phase % 1) + 1) % 1;
  const c = Math.cos(ph * TAU);
  const s = Math.sin(ph * TAU);

  /**
   * 🔴 P4-MOTION-04：大腿角必须用 **cos**，不是 sin。
   *   头部注释写的相位约定是「φ=0 脚跟着地（腿在前）」，那么大腿角应当是
   *     φ=0 → 前极值、φ=0.25 → 竖直、φ=0.5 → 后极值、φ=0.75 → 竖直
   *   这是一条**余弦**。原来写成 `−amp·sin`，整条曲线被平移了 1/4 周期：
   *     φ=0.25 前极值、φ=0.75 后极值。
   *   而膝盖屈曲用 `max(0, −sin)`（在 φ∈(0.5,1) 摆动期取正、φ=0.75 达峰）本来是对的 ——
   *   两者一凑就变成「**腿在后极值 + 膝盖屈到最大**」＝脚朝后上方踢起，
   *   同时另一条腿伸直前伸 ⇒ L3 看到的就是「只迈了一条腿」。
   *   改 cos 后：φ=0 前伸直腿着地 → 0.25 支腿竖直 → 0.5 后蹬离地 →
   *   0.75 竖直且膝屈最大（脚收在身体正下方抬起）⇒ 才是真正的交替步态。
   */
  const thigh = -PAWN_GAIT.thighAmp * c;
  if (leg) leg.rotation.x = thigh;

  // 膝：只在**摆动期**屈。支撑期（φ 0→0.5）膝盖几乎伸直，否则会「踩棉花」。
  //   swing = max(0, −sin(2πφ)) 在 φ∈(0.5,1) 为 1 的钟形，正好覆盖摆动期
  const swing = Math.max(0, -s);
  const knee = PAWN_GAIT.kneeAmp * swing;
  if (shin) shin.rotation.x = knee;

  /**
   * 🔴 P4-MOTION-07：**踝反向补偿** —— 让鞋底恒与地面平行。
   *   足绑在小腿上，世界俯仰 = 大腿 + 小腿 + 踝。鞋底是平板，只要这个和不为 0，
   *   后脚外角就会扎进地面（实测 thighAmp 0.62 时 **19mm**、0.46 时 7.4mm）。
   *   取 `踝 = −(大腿 + 小腿)` ⇒ 鞋底恒平，扎地/翘掌同时消失。
   */
  if (foot) foot.rotation.x = -(thigh + knee);

  // 左右不额外镜像：legL/legR 的骨轴已是各自侧，相位差由调用方给 0.5
  void side;
}

/**
 * 应用 P 的步态。
 *
 * @param sub    棋子 userData.subGroups
 * @param dist   本次走子**已行进的距离**（世界单位）
 * @param opts.k 整体幅度系数（0..1，用于起步/收步时淡入淡出）
 * @param opts.stride 本次走子的**整周期步幅**（见 `quantizeStride`）。不给则用 PAWN_GAIT.stride。
 */
export function applyPawnGait(sub: any, dist: number, opts: { k?: number; stride?: number } = {}): void {
  if (!sub) return;
  const k = opts.k == null ? 1 : Math.max(0, Math.min(1, opts.k));
  const stride = (opts.stride && opts.stride > 1e-6) ? opts.stride : PAWN_GAIT.stride;
  const base = dist / stride;   // 已迈过的「周期数」（1 周期 = 左一步 + 右一步）

  writeLeg(sub.legL, sub.shinL, sub.footL, base, -1);
  writeLeg(sub.legR, sub.shinR, sub.footR, base + 0.5, 1);

  /**
   * 髋部随步下沉：把「绕髋刚性旋转」抬起来的脚底重新压回地面。
   * 两腿的 |θ| 恒相等（相位差 0.5 ⇒ cos 反号、绝对值相同），所以一次算一条即可。
   */
  if (sub.hips && sub.hipsBaseY != null) {
    const th = Math.abs(PAWN_GAIT.thighAmp * Math.cos(base * TAU));
    const drop = PAWN_GAIT.bobL * (1 - Math.cos(th));
    sub.hips.position.y = (sub.hipsBaseY as number) - drop * k;
  }

  // 手臂反相摆（同侧腿前摆时手臂后摆）
  const sA = Math.sin(base * TAU) * PAWN_GAIT.armAmp;
  if (sub.armL) sub.armL.rotation.x = sA;
  if (sub.armR) sub.armR.rotation.x = -sA;

  // 🔴 持戈冲锋：上身是**定姿**（不随步伐循环），腿才是循环的。
  //    只有腿在动 = 走路；腿 + 戈端平 + 身体前压 = 冲锋。
  const C = PAWN_CHARGE;
  if (sub.spear) sub.spear.rotation.x = C.spearX;
  if (sub.armR) sub.armR.rotation.x = C.armRX;      // 覆盖步态的反相摆：持戈臂不能跟着摆
  if (sub.armL) { sub.armL.rotation.x = C.armLX; sub.armL.rotation.y = C.armLY; }
  if (sub.head) sub.head.rotation.x = C.headX;
  // 躯干前压：冲锋的「势」在上身，只有腿在动读成散步
  if (sub.body) { sub.body.rotation.x = C.bodyX; sub.body.rotation.y = -PAWN_GAIT.twistAmp * Math.sin(base * TAU); }

  // k=0 时整体归零（起步/收步用），避免动作突然起跳
  if (k < 1) scaleAll(sub, k);
}

/** 把步态涉及的通道按 k 缩放（k=0 ⇒ 回到中立位） */
function scaleAll(sub: any, k: number): void {
  // ⚠️ spear / head / body 也必须缩 —— 上一版漏了它们，
  //    起步瞬间戈已经端平、躯干已经前压，而腿还在中立位（半个冲锋姿势弹一下）。
  for (const n of ['legL', 'legR', 'shinL', 'shinR', 'footL', 'footR', 'armL', 'armR', 'forearmL', 'forearmR', 'spear', 'head']) {
    const b = sub[n];
    if (b) b.rotation.x *= k;
  }
  if (sub.armL) sub.armL.rotation.y *= k;
  if (sub.body) { sub.body.rotation.y *= k; sub.body.rotation.x *= k; }
}

/** 步态归零（停车/收势时调用，保证脚回中立位而不是停在某相位） */
export function resetPawnGait(sub: any): void {
  if (!sub) return;
  for (const n of ['legL', 'legR', 'shinL', 'shinR', 'footL', 'footR', 'armL', 'armR', 'forearmL', 'forearmR', 'spear', 'head']) {
    const b = sub[n];
    if (b) b.rotation.x = 0;
  }
  if (sub.armL) sub.armL.rotation.y = 0;
  if (sub.body) { sub.body.rotation.y = 0; sub.body.rotation.x = 0; }
  if (sub.hips && sub.hipsBaseY != null) sub.hips.position.y = sub.hipsBaseY as number;
}

/**
 * 诊断：给定距离，返回到达该距离时的相位与关键角（供 Node 判据/调试用）。
 * 纯函数、无副作用。
 */
export function pawnGaitSample(dist: number): { steps: number; thighL: number; shinL: number; thighR: number; shinR: number } {
  const base = dist / PAWN_GAIT.stride;
  const one = (ph: number) => {
    const p = ((ph % 1) + 1) % 1;
    const s = Math.sin(p * TAU);
    // 大腿用 cos（与 writeLeg 同一口径，改一处必须改两处，否则探针与实机不同源）
    return { t: -PAWN_GAIT.thighAmp * Math.cos(p * TAU), k: PAWN_GAIT.kneeAmp * Math.max(0, -s) };
  };
  const L = one(base), R = one(base + 0.5);
  return { steps: base, thighL: L.t, shinL: L.k, thighR: R.t, shinR: R.k };
}
