/**
 * pawnIdle.ts —— P（兵/卒）的两套待机姿态（L3 定义，P4-IDLE-P）
 *
 * L3 原话（2026-11-20）：
 *   · 非选中待机：左手抬起放在头前左右观望，做瞭望动作。**不检测棋子朝向。**
 *   · 被选中待机：前弓步、右臂将兵戈向前举起，弯曲手臂将兵戈夹在腋下，左臂举盾。
 *     检测棋子朝向（优先级见 `facing.ts`）。
 *
 * ══ 为什么单独一个模块，不写进 VIGNETTE ══
 * VIGNETTE 是「分步 vignette 序列」，一拍一拍推进、每拍换姿态；而这里要的是**两个稳定姿态**：
 * 一个循环观望、一个定姿戒备（只叠呼吸）。写进 vignette 表会被 `deriveZeroChannels` 当成
 * 待机专属通道、在 `_busy` 时逐帧归零，与战斗通道互相踩。
 *
 * ══ 通道纪律 ══
 * 只写 subGroups 里已注册的 rotation（hips 额外写 position.y，用于下沉）。
 * 与 `gait.ts` 同一套骨、同一套符号约定：
 *   · 向下的肢体（腿/臂）rotation.x **负值 = 向前**
 *   · 向上的肢体（胸/头）rotation.x **正值 = 前倾**
 *   · 侧向角绕 Z，左侧为 +X（整件镜像后的约定，见 procRig.ts P4-MOTION-03）
 */

/** 姿态参数表（改这里 = 改姿态；所有数值都经 probe 实测过几何后果） */
export const PAWN_IDLE_WATCH = {
  /**
   * 左臂前抬角（负 = 向前上）：把左手送到额前。
   *
   * ⚠️ 这两条是**碰撞约束下**反解出来的，不是拍的。
   *   ① 臂长只有 0.162（肩 0.448 → 手 0.286），而**头顶在肩上 0.209**
   *      ⟹ 手永远够不到额头顶，最多到眉弓/太阳穴高度；折肘只会让它更低（折肘=缩短可达距离）。
   *   ② 早期（单骨手臂）取 armLZ=−0.30 时整段手臂**穿过头部**（手 x 0.062 < 头半宽 0.078）。
   *   ③ P4-MOTION-06/08 补了真肘（`forearmL`）后重解：肩 −2.40/0.60 + 肘 +0.40 + 前臂自旋 −2.00
   *      ⇒ 臂-头间隙 24.7mm、**盾缘距头表面 5.2mm**（无肘骨时代是 25.1mm，近 5 倍）。
   */
  armLX: -2.40,
  /** 左臂摆向（绕 Z）：正值把肘往外送，给「折小臂」留出空间 */
  armLZ: 0.60,
  /**
   * 🔴 P4-MOTION-08：**肘（forearmL）**。D-S2 骨骼约束废除后补了真肘，
   *   「小臂弯曲把盾牌折到贴头」才第一次成为可能。
   *
   *   实测（16 点盾缘采样到「头=球」表面的最近距离，同一口径对比）：
   *     无肘骨、只能掰肩角 (−2.00,−0.05)：盾离头 **25.1mm**
   *     真折肘 (肩 −2.40/0.50 + 肘 +0.40 + 前臂自旋 −2.09)：盾离头 **4.3mm**（近 6 倍）
   *   同时臂-头间隙 23.2mm、肘-头间隙 30.5mm（都不穿模），肘位 (0.15,0.50,0.05)
   *   ⇒ 上臂上抬前伸、前臂向头侧回折，剪影是真正的「手搭凉棚」。
   *
   * ⚠️ 前臂自旋（foreLY）不是装饰：盾盘相对前臂轴线有 +0.026 的**外侧**偏移，
   *    不自旋的话盾永远比手更远离头，折多少肘都贴不上。
   */
  foreLX: 0.40,
  foreLY: -2.00,
  foreLZ: 0.00,
  /**
   * 瞭望的**微动**：手臂不是焊死的 —— 手搭凉棚时会随头轻移，
   * 否则一个抬起的手臂完全静止，7 格视距下会读成"卡住的模型"。
   */
  armWobble: 0.035,
  /** 观望的头部偏航幅度（rad）与周期（秒） */
  headYawAmp: 0.62,
  headYawPeriod: 4.6,
  /** 头部微低（手搭凉棚时视线略压） */
  headX: 0.10,
  /** 躯干随头微转的比例（0 = 只有头转；1 = 整个人一起转） */
  bodyFollow: 0.35,
  /** 右臂持戈的自然垂放（戈仍竖直，枪尖朝天） */
  armRX: 0.0
};

export const PAWN_IDLE_READY = {
  /**
   * 前弓步（右腿在前）。
   * 前腿屈膝、后腿蹬直 —— 只绕 X，且**小腿反向抵消**大腿，否则脚会飞到身后。
   */
  legFrontX: -0.62,   // 右腿前摆（负 = 前）
  shinFrontX: 0.30,   // 前腿膝微屈（正值 = 小腿回折）⇒ 前脚落在身前
  legBackX: 0.44,     // 左腿后蹬（正 = 后）
  shinBackX: 0.10,
  /** 弓步的髋下沉（世界单位）：前腿屈膝 + 后腿蹬直会把骨盆压低。实测脚底 ±8mm 的取值 */
  hipsDrop: 0.028,

  /** 右臂：向前抬起把戈送到胸前（负 = 前）；z 微收把肘带向体侧 */
  armRX: -1.24,
  armRZ: 0.16,
  /**
   * 戈绕手心的瞄准。⚠️ 戈骨是 armR 的**子骨**，世界俯仰 = armR.x + spear.x：
   *   实测 armR.x=−1.24 + spear.x=1.58 只得到 0.34 rad（杆仍近竖直，像个立旗），
   *   要「端平前指」必须补到 net ≈ 1.62 ⇒ spear.x = 1.62 + 1.24 = 2.86。
   */
  spearX: 2.86,
  /** 戈的侧偏（绕 Y）：让杆贴着腋下而不是横在胸前 */
  spearY: 0.0,

  /**
   * 左臂举盾。⚠️ 几何约束比直觉强得多，三件事必须同时看：
   *   ① 盾盘轴（局部 X）⟂ 手臂长轴（局部 −Y）⇒ **纯抬臂（rotation.x）只会让盾面朝上**，
   *      永远举不出「盾面朝敌」；要转盘轴必须绕**手臂自身轴滚转 90°**（rotation.y = −π/2）。
   *   ② 纯滚转（x=0,z=0）时盘面最正（z 厚度 0.034 = 盘厚），但盘心只有 z ≈ 0.02，
   *      整个盾埋在腰腹里 —— 因为盘心相对肩只有 0.038 的侧向偏移。
   *      数学上可证：只要盘轴严格指向 Z，盘心 z 恒 = 0.038（与任何旋转无关）。
   *   ③ 于是「盾面正前」与「盾在身前」是**互斥**的，只能折中：
   *      实测扫参（ax × az 网格）取 x=−0.95 / z=−0.40 ⇒
   *      盘面偏离正前 ~26°、盘心 (≈0.05, 0.32, 0.10)，盾抬到胸口下缘且明显在体前。
   */
  armLX: -0.95,
  armLY: -1.5708,
  armLZ: -0.40,

  /** 躯干前压 + 抬头看敌（胸正值前倾；头负值抬颌） */
  bodyX: 0.14,
  headX: -0.16,

  /** 呼吸幅度（避免定姿成为雕像） */
  breathAmp: 0.016,
  breathPeriod: 3.2
};

const TAU = Math.PI * 2;

/** 有停顿的左右扫视：sin 的「削平顶」版本，转到两端会停一下再回 */
function sweep(u: number, amp: number): number {
  const s = Math.sin(u * TAU);
  return amp * Math.sign(s) * Math.min(1, Math.abs(s) * 2.6);
}

/**
 * 施加 P 的待机姿态。每帧在 `tickIdle` **之后**调用（否则被 vignette 覆盖）。
 *
 * @param sub    棋子 userData.subGroups
 * @param t      秒（主循环帧时钟）
 * @param ready  true = 被选中（前弓步戒备）；false = 非选中（瞭望）
 * @param opts.phase 相位错开（秒）。棋盘上 5 枚兵若同相观望，会读成"广播体操"；
 *                   按格子坐标派生一个固定偏移，各看各的。
 */
export function applyPawnIdle(sub: any, t: number, ready: boolean, opts: { phase?: number } = {}): void {
  if (!sub) return;
  const tt = t + (opts.phase || 0);

  if (!ready) {
    const W = PAWN_IDLE_WATCH;
    const u = ((tt % W.headYawPeriod) + W.headYawPeriod) % W.headYawPeriod / W.headYawPeriod;
    const yaw = sweep(u, W.headYawAmp);

    // 左臂抬起手搭凉棚（左手到额前；随头轻移）
    if (sub.armL) {
      sub.armL.rotation.x = W.armLX + yaw * W.armWobble;
      sub.armL.rotation.y = 0;
      sub.armL.rotation.z = W.armLZ + yaw * W.armWobble * 0.5;
    }
    // 肘：真折小臂（折多少由反解决定，见 PAWN_IDLE_WATCH.foreLX 注释）
    if (sub.forearmL) {
      sub.forearmL.rotation.x = W.foreLX;
      sub.forearmL.rotation.y = W.foreLY;
      sub.forearmL.rotation.z = W.foreLZ;
    }
    if (sub.forearmR) { sub.forearmR.rotation.x = 0; sub.forearmR.rotation.y = 0; sub.forearmR.rotation.z = 0; }
    // 右腕持戈：腕保持中立（戈随前臂）
    if (sub.handR) { sub.handR.rotation.x = 0; sub.handR.rotation.y = 0; sub.handR.rotation.z = 0; }
    if (sub.handL) { sub.handL.rotation.x = 0; sub.handL.rotation.y = 0; sub.handL.rotation.z = 0; }
    // 右臂垂放持戈，戈保持竖直
    if (sub.armR) { sub.armR.rotation.x = W.armRX; sub.armR.rotation.y = 0; sub.armR.rotation.z = 0; }
    if (sub.spear) { sub.spear.rotation.x = 0; sub.spear.rotation.y = 0; sub.spear.rotation.z = 0; }
    // 观望：头先转，躯干跟三成
    if (sub.head) { sub.head.rotation.y = yaw; sub.head.rotation.x = W.headX; }
    if (sub.body) { sub.body.rotation.y = yaw * W.bodyFollow; sub.body.rotation.x = 0; }
    // 下肢站立
    for (const n of ['legL', 'legR', 'shinL', 'shinR']) {
      const b = sub[n];
      if (b) { b.rotation.x = 0; b.rotation.y = 0; b.rotation.z = 0; }
    }
    if (sub.hips && sub.hipsBaseY != null) sub.hips.position.y = sub.hipsBaseY as number;
    return;
  }

  const R = PAWN_IDLE_READY;
  const br = Math.sin(((tt % R.breathPeriod) / R.breathPeriod) * TAU) * R.breathAmp;

  // 前弓步：右腿在前、左腿在后，小腿反向抵消
  if (sub.legR) { sub.legR.rotation.x = R.legFrontX; sub.legR.rotation.z = 0; }
  if (sub.shinR) { sub.shinR.rotation.x = R.shinFrontX; sub.shinR.rotation.z = 0; }
  if (sub.legL) { sub.legL.rotation.x = R.legBackX; sub.legL.rotation.z = 0; }
  if (sub.shinL) { sub.shinL.rotation.x = R.shinBackX; sub.shinL.rotation.z = 0; }
  /**
   * 🔴 P4-MOTION-07：**踝补偿**。足是平板，世界俯仰 = 大腿 + 小腿 + 踝。
   *   不补偿的话弓步两只鞋都会跟着小腿倾斜 —— 实测前脚掌翘起、脚底离地 29.7mm
   *   （补踝骨**之前**量不出来，因为当时靴子绑在小腿上，最低点就是小腿底）。
   *   取 `踝 = −(大腿 + 小腿)` ⇒ 两脚鞋底恒与地面平行。
   */
  if (sub.footR) sub.footR.rotation.x = -(R.legFrontX + R.shinFrontX);
  if (sub.footL) sub.footL.rotation.x = -(R.legBackX + R.shinBackX);
  if (sub.hips && sub.hipsBaseY != null) {
    sub.hips.position.y = (sub.hipsBaseY as number) - R.hipsDrop - br * 0.4;
  }

  // 右臂举戈向前，戈绕手心压平 ⇒ 枪尾夹在腋下、枪尖前指
  if (sub.armR) {
    sub.armR.rotation.x = R.armRX + br * 0.5;
    sub.armR.rotation.y = 0;
    sub.armR.rotation.z = R.armRZ;
  }
  /**
   * ⚠️ 备战必须**显式清零**前臂/腕/颈：这些通道在瞭望档里被写过（前臂自旋 −2.09），
   *   不清零会带过来 —— 实测会让盾牌从「体前 29°」变成「侧向 90°」、手臂姿势全错。
   */
  for (const n of ['forearmR', 'forearmL', 'handR', 'handL', 'neck']) {
    const b = sub[n];
    if (b) { b.rotation.x = 0; b.rotation.y = 0; b.rotation.z = 0; }
  }
  if (sub.spear) {
    sub.spear.rotation.x = R.spearX;
    sub.spear.rotation.y = R.spearY;
    sub.spear.rotation.z = 0;
  }

  // 左臂举盾
  if (sub.armL) {
    sub.armL.rotation.x = R.armLX - br * 0.4;
    sub.armL.rotation.y = R.armLY;
    sub.armL.rotation.z = R.armLZ;
  }

  // 躯干前压 + 抬头
  if (sub.body) { sub.body.rotation.x = R.bodyX + br; sub.body.rotation.y = 0; }
  if (sub.head) { sub.head.rotation.x = R.headX; sub.head.rotation.y = 0; }
}

/** 把待机姿态涉及的通道归零（切换 _busy / 换兵种时调用，避免残留姿态卡住） */
export function resetPawnIdle(sub: any): void {
  if (!sub) return;
  for (const n of ['legL', 'legR', 'shinL', 'shinR', 'footL', 'footR', 'armL', 'armR', 'forearmL', 'forearmR', 'handL', 'handR', 'neck', 'spear', 'head', 'body']) {
    const b = sub[n];
    if (!b) continue;
    b.rotation.x = 0; b.rotation.y = 0; b.rotation.z = 0;
  }
  if (sub.hips && sub.hipsBaseY != null) sub.hips.position.y = sub.hipsBaseY as number;
}
