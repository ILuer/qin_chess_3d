/**
 * PieceChoreography.js — 兵种编排入口（替代旧 choreography/ 目录）
 *
 * 提供统一的兵种姿态调度：
 *   windUp(piece, type, t)           — A1 蓄势姿态
 *   strike(piece, type, victimPos, t) — A2 武器挥击
 *   settle(piece, type, t)           — A5 收势复位
 *   capturedFlourish(attacker, victim, type, victimType) — A4 受害者崩姿
 *   getDissolvePose(victimType)      → 受害者崩解姿态参数
 *
 * 数据来源：action-system §3.3（受害者被吃姿态表）和 §4.4（待机姿态表）
 */

import { PT } from '../../core/constants.ts';
import { DISSOLVE_POSE, POSE_TABLE } from './CombatConstants.ts';

// ═══════════════════════════════════════════════════════════════
// 内部工具
// ═══════════════════════════════════════════════════════════════

/**
 * 获取棋子的 orient → idleGroup 链
 * @param {THREE.Object3D} piece
 * @returns {{ orient: THREE.Object3D, idleGroup: THREE.Object3D, sub: Object }}
 */
function _getGroups(piece: any): { orient: any, idleGroup: any, sub: Record<string, any> } {
  const orient = piece.getObjectByName('orient') || piece;
  const idleGroup = orient.getObjectByName('idleGroup') || orient;
  const sub = piece.userData && piece.userData.subGroups ? piece.userData.subGroups : {};
  return { orient, idleGroup, sub };
}

/**
 * 查数据驱动姿态表（Phase A3 / ADR-1）：POSE_TABLE[type][state][stage]。
 * 缺失/未知兵种/未知状态一律返回 null —— 由调用方走 switch 回退。
 */
function _lookupPose(type: string, state: string, stage: string): any {
  const entry = POSE_TABLE[type];
  if (!entry || !entry[state]) return null;
  return entry[state][stage] || null;
}

/**
 * 通用：按线性包络应用姿态峰值（windUp 蓄势）：v = peak * t。
 * sub 缺失/未知子组安全跳过（§4.3 纪律 + A4 新子组单独注册）。
 */
function _applyPoseLinear(sub: Record<string, any>, poseSub: any, t: number): void {
  if (!poseSub || typeof poseSub !== 'object') return;
  for (const [subName, props] of Object.entries(poseSub)) {
    const sg = sub[subName];
    if (!sg) continue;
    if (!props || typeof props !== 'object') continue;
    for (const [prop, axes] of Object.entries(props)) {
      if (prop !== 'rotation' && prop !== 'position' && prop !== 'scale') continue;
      if (!sg[prop]) continue;
      for (const [axis, peak] of Object.entries(axes)) {
        if (typeof peak !== 'number') continue;
        sg[prop][axis] = peak * t;
      }
    }
  }
}

/**
 * 通用：按 sin(πt) 包络应用姿态峰值（strike 挥击 / moveFlourish 巡航）：v = peak * sin(πt)。
 * 起止归零，与待机/复位无缝衔接（设计 §3 envelope 约定）。
 */
function _applyPoseSin(sub: Record<string, any>, poseSub: any, t: number): void {
  if (!poseSub || typeof poseSub !== 'object') return;
  const k = Math.sin(Math.PI * t);
  for (const [subName, props] of Object.entries(poseSub)) {
    const sg = sub[subName];
    if (!sg) continue;
    if (!props || typeof props !== 'object') continue;
    for (const [prop, axes] of Object.entries(props)) {
      if (prop !== 'rotation' && prop !== 'position' && prop !== 'scale') continue;
      if (!sg[prop]) continue;
      for (const [axis, peak] of Object.entries(axes)) {
        if (typeof peak !== 'number') continue;
        sg[prop][axis] = peak * k;
      }
    }
  }
}

/**
 * P3：strike 打击包络 —— v = peak * sin(πt/2)（0 → 峰值，**峰值落在 t=1 = 命中帧**）。
 *
 * ★ 修复用户实机反馈「进攻动作呆」的核心根因：
 *   原实现 strike 用 _applyPoseSin（sin(πt)），峰值在 t=0.5、**t=1 归零**。
 *   而 A2 打击拍仅 70~80ms（60fps 下 4~5 帧），拍末紧接 hitstop 定格 —— 也就是
 *   「最该看清的命中定格帧」定住的是一个已经回到中位的空姿态，武器根本没停在
 *   受害者身上。玩家看到的只是一两帧模糊摆动 → 读不出攻击。
 *
 *   改为 sin(πt/2) 后：武器一路推进到命中帧达到最大伸展并**保持**，hitstop 定格
 *   住这个「戈刺入 / 剑斩下 / 长戈碾压」的极限姿态，随后由 settle 的阻尼包络
 *   （_applyPoseDamp 从当前值起算）自然收回 —— 蓄势→命中→收势三段真正可读。
 *
 *   注意：moveFlourish 仍用 _applyPoseSin（巡航需起止归零、无缝衔接待机），
 *   只有 capture.action 换用本包络。
 */
function _applyPoseStrike(sub: Record<string, any>, poseSub: any, t: number): void {
  if (!poseSub || typeof poseSub !== 'object') return;
  // 🔴 2026-12-02 L3：旧 sin(πt/2) 的导数在 t=1（命中帧）为 0 ⇒ 武器"端着停住"＝持戈硬碰。
  //   挥戈要的是"加速挥到位"：t^0.55 前段快、命中帧达峰且仍有余速（导数>0），
  //   命中定格靠 hitstop 冻结世界时间，而不是靠姿态自己停住。
  const k = Math.pow(Math.max(0, Math.min(1, t)), 0.55);
  for (const [subName, props] of Object.entries(poseSub)) {
    const sg = sub[subName];
    if (!sg) continue;
    if (!props || typeof props !== 'object') continue;
    for (const [prop, axes] of Object.entries(props)) {
      if (prop !== 'rotation' && prop !== 'position' && prop !== 'scale') continue;
      if (!sg[prop]) continue;
      for (const [axis, peak] of Object.entries(axes)) {
        if (typeof peak !== 'number') continue;
        sg[prop][axis] = peak * k;
      }
    }
  }
}

/**
 * B4：settle 阻尼式随动 —— 对 recovery 姿态列出的每个通道做
 *   v = v_current * (1-t)·cos(πt/2)
 * （t=0 保持现值，t=1 归零；带 1 次阻尼回摆，替换旧线性 (1-t) 归零，制造随动感）。
 */
function _applyPoseDamp(sub: Record<string, any>, poseSub: any, t: number): void {
  if (!poseSub || typeof poseSub !== 'object') return;
  const damp = (1 - t) * Math.cos(Math.PI * t / 2);
  for (const [subName, props] of Object.entries(poseSub)) {
    const sg = sub[subName];
    if (!sg) continue;
    if (!props || typeof props !== 'object') continue;
    for (const [prop, axes] of Object.entries(props)) {
      if (prop !== 'rotation' && prop !== 'position' && prop !== 'scale') continue;
      if (!sg[prop]) continue;
      for (const [axis] of Object.entries(axes)) {
        if (typeof sg[prop][axis] === 'number') {
          sg[prop][axis] = sg[prop][axis] * damp;
        }
      }
    }
  }
}

/**
 * P3 辅助：把「只在 prevPose 出现、nextPose 不再涉及」的通道按 k 线性淡出。
 * 用于 move 蓄势→冲锋的交接：蓄势写过 arm.x，若冲锋段不写它，就会冻在蓄势峰值。
 */
function _fadeResidualChannels(
  sub: Record<string, any>, prevPose: any, nextPose: any, k: number
): void {
  if (!prevPose || typeof prevPose !== 'object') return;
  for (const [subName, props] of Object.entries(prevPose)) {
    const sg = sub[subName];
    if (!sg || !props || typeof props !== 'object') continue;
    for (const [prop, axes] of Object.entries(props)) {
      if (prop !== 'rotation' && prop !== 'position' && prop !== 'scale') continue;
      if (!sg[prop]) continue;
      for (const [axis, peak] of Object.entries(axes)) {
        if (typeof peak !== 'number') continue;
        // next 里已有同通道 → 交给 next 的包络，不淡出
        const nx = nextPose && nextPose[subName] && nextPose[subName][prop];
        if (nx && typeof nx[axis] === 'number') continue;
        sg[prop][axis] = peak * k;
      }
    }
  }
}

/**
 * P3 辅助：收集一个姿态段涉及的所有通道键（'sub.prop.axis'），用于快照/收势。
 */
function _collectChannels(poseSub: any, out: Set<string>): void {
  if (!poseSub || typeof poseSub !== 'object') return;
  for (const [subName, props] of Object.entries(poseSub)) {
    if (!props || typeof props !== 'object') continue;
    for (const [prop, axes] of Object.entries(props)) {
      if (prop !== 'rotation' && prop !== 'position' && prop !== 'scale') continue;
      for (const [axis, peak] of Object.entries(axes as Record<string, unknown>)) {
        if (typeof peak !== 'number') continue;
        out.add(`${subName}.${prop}.${axis}`);
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// 兵种编排方法
// ═══════════════════════════════════════════════════════════════

/**
 * A1 蓄势姿态：攻击者整体后仰 + 子组收势
 * @param {THREE.Object3D} piece  攻击方棋子 Group
 * @param {string} type    PT 值
 * @param {number} t       缓动后进度 0..1
 */
export function windUp(piece: any, type: string, t: number): void {
  const { idleGroup, sub } = _getGroups(piece);
  // 整体由 CaptureAction 控制 idleGroup.rotation.x，这里只操作子组

  // 🔴 2026-12-02（89 号规格 §1.1）：P 专用蓄势——继承式写法，消除 windup→strike 相位跳变。
  //   POSE_TABLE.P.capture.anticipation 是静态持戈姿态，走它会与 strike 的专用挥戈不连续。
  if (type === PT.PAWN) {
    const u = Math.max(0, Math.min(1, t));
    if (sub.armR)     sub.armR.rotation.x     = +0.20 * u;
    if (sub.forearmR) sub.forearmR.rotation.x = 0;
    if (sub.spear)    sub.spear.rotation.x    = -0.55 * u;
    return;
  }

  // 🔴 N 马死通道复活防护（#44 暴露 bodyHorse/rider 后）：N 姿态由 horseRig.ts 在 tickIdle 之后写。
  //   旧 HORSE switch 分支（bodyHorse=+0.10t / rider=−0.20t）一旦执行会与真姿态打架；N 早返回空操作。
  if (type === PT.HORSE) return;

  // ★ 数据驱动：查 POSE_TABLE[type].capture.anticipation（A3 / ADR-1）。
  //   查表成功则按线性包络应用峰值（蓄势段），未知子组安全跳过；失败回退 switch。
  const entry = _lookupPose(type, 'capture', 'anticipation');
  if (entry && entry.sub) {
    _applyPoseLinear(sub, entry.sub, t);
    return;
  }

  // 各兵种子组收势（switch 回退）
  switch (type) {
    case PT.PAWN:
      if (sub.armR) sub.armR.rotation.x = -0.25 * t;  // 戈后收（右臂持戈）
      break;
    case PT.HORSE:
      if (sub.bodyHorse) sub.bodyHorse.rotation.x = 0.1 * t;  // 马首微扬
      if (sub.rider) sub.rider.rotation.x = -0.2 * t; // 骑手提戟
      break;
    case PT.ELEPHANT:
      if (sub.arms) sub.arms.rotation.z = -0.3 * t;   // 袖收紧
      if (sub.bodyRobe) sub.bodyRobe.rotation.x = 0.15 * t;   // 袍角张开
      break;
    case PT.ADVISOR:
      if (sub.sword) sub.sword.rotation.z = -0.4 * t; // 拔剑预位
      break;
    case PT.ROOK:
      if (sub.spearman) sub.spearman.rotation.x = -0.3 * t;
      if (sub.driver) sub.driver.rotation.x = -0.15 * t;
      break;
    case PT.CANNON:
      if (sub.trebuchet) sub.trebuchet.rotation.z = -0.4 * t; // 抛臂后拉
      if (sub.soldierL) { sub.soldierL.rotation.x = -0.3 * t; sub.soldierR.rotation.x = -0.3 * t; }
      break;
    // K 佩剑腰挂不占手（62 §U-4/X-11），击杀靠虚空召唤侍卫；本分支禁写 sword。
    case PT.KING:
      if (sub.throne) sub.throne.rotation.x = -0.1 * t;
      if (sub.capeHem) sub.capeHem.rotation.z = 0.05 * t;   // 披风蓄势微扬
      break;
    default: break;
  }
}

/**
 * A2 武器挥击：攻击者前压突进 + 武器挥向受害者
 * @param {THREE.Object3D} piece      攻击方棋子 Group
 * @param {string} type                PT 值
 * @param {{x:number,y:number,z:number}|THREE.Vector3} victimPos  受害者世界位置
 * @param {number} t                   缓动后进度 0..1
 */
export function strike(piece: any, type: string, victimPos: any, t: number): void {
  const { sub } = _getGroups(piece);
  // ★ 数据驱动：查 POSE_TABLE[type].capture.action。
  //   P3：包络改为 sin(πt/2) —— **峰值落在 t=1（命中帧）并保持**，让 hitstop
  //   定格住武器伸展到位的极限姿态（原 sin(πt) 在命中帧归零，定格空姿态 = 「呆」）。
  // 🔴 2026-12-02 L3「持戈硬碰」根因：P 走 POSE_TABLE 数据驱动分支后直接 return，
  //    下面 switch 里的挥戈代码永远不执行 ⇒ 实际只有 armR.x=-0.58 的静态持戈。
  //    现在 P 用专用挥戈（扫→啄→推复合），跳过 POSE_TABLE 的静态持戈姿态。
  // 🔴 2026-12-02 89 号规格 §1.1「从上至下挥戈」：真实 three 骨链实测参数，禁自行调参。
  //   继承 windup 起点 (armR+0.20/forearmR 0/spear.x−0.55)，k=t^0.55 命中帧仍余速。
  //   实测头端 y 单调 0.552→0.124（穿手位）、Δz=+0.333、min y=0.124 不擦地、无后甩。
  if (type === PT.PAWN) {
    const k = Math.pow(Math.max(0, Math.min(1, t)), 0.55);
    if (sub.armR)      sub.armR.rotation.x      = 0.20 - 0.65 * k;
    if (sub.forearmR)  sub.forearmR.rotation.x  = -0.20 * k;
    if (sub.handR)     sub.handR.rotation.x     = -0.05 * k;
    if (sub.spear) {
      sub.spear.rotation.x = -0.55 + 3.60 * k;
      sub.spear.rotation.z = 0;
    }
    return;
  }
  // 🔴 N 马：旧 HORSE strike 分支含 bodyHorse.x=−0.35（真实骨链实测马蹄穿地 76mm），
  //   #44 暴露 bodyHorse 后会真的生效 ⇒ N 早返回交 horseRig.applyHorseKill（带 bob 防穿）。
  if (type === PT.HORSE) return;
  const entry = _lookupPose(type, 'capture', 'action');
  if (entry && entry.sub) {
    _applyPoseStrike(sub, entry.sub, t);
    return;
  }
  // 各兵种武器挥击（switch 回退）
  const k = Math.sin(Math.PI * t / 2);
  switch (type) {
    case PT.HORSE:
      if (sub.rider) sub.rider.rotation.x = -0.75 * k; // 骑手长戟下劈
      if (sub.bodyHorse) sub.bodyHorse.rotation.x = -0.35 * k;  // 马身前扑
      break;
    case PT.ELEPHANT:
      if (sub.arms) sub.arms.rotation.z = 0.75 * k;   // 宽袖横扫
      if (sub.bodyRobe) sub.bodyRobe.rotation.z = 0.40 * k;   // 袍角翻飞
      break;
    case PT.ADVISOR:
      if (sub.sword) sub.sword.rotation.z = -0.85 * k; // 拔剑下斩
      break;
    case PT.ROOK:
      if (sub.spearman) sub.spearman.rotation.x = -0.70 * k; // 长戈碾压
      if (sub.horses) sub.horses.rotation.x = -0.35 * k;     // 双马前冲
      if (sub.driver) sub.driver.rotation.x = -0.25 * k;
      break;
    case PT.KING:
      if (sub.throne) sub.throne.rotation.x = -0.15 * k;
      if (sub.capeHem) sub.capeHem.rotation.z = 0.14 * k;  // 披风随召唤令翻飞
      break;
    default: break;
  }
}

/**
 * A5 收势复位：攻击者踏占受害者格 + 武器复位
 * @param {THREE.Object3D} piece  攻击方棋子 Group
 * @param {string} type            PT 值
 * @param {number} t               缓动后进度 0..1
 */
export function settle(piece: any, type: string, t: number): void {
  const { idleGroup, sub } = _getGroups(piece);
  // idleGroup 由 CaptureAction 控制归零，这里复位子组
  // 🔴 89 号规格 §1.1 隐藏 bug：POSE_TABLE.P.capture.recovery 原本只有 spear.z、漏 spear.x，
  //    收势 spear.x 残留 −2.40、武器卡在 y=0.033。P 专用 settle 覆盖全部 5 通道阻尼。
  if (type === PT.PAWN) {
    const damp = (1 - t) * Math.cos(Math.PI * t / 2);
    if (sub.armR)     sub.armR.rotation.x     *= damp;
    if (sub.forearmR) sub.forearmR.rotation.x *= damp;
    if (sub.handR)    sub.handR.rotation.x    *= damp;
    if (sub.spear) {
      sub.spear.rotation.x *= damp;
      sub.spear.rotation.z *= damp;
    }
    return;
  }
  // 🔴 N 马：旧 HORSE settle 分支写四蹄假通道 legFL/legBR/legFR/legBL（procRig 根本无此骨，永久 ghost）
  //   与 bodyHorse.x 摆动 ⇒ N 早返回，交 horseRig.applyHorseKill(settle)；L1-N0 禁四蹄写入。
  if (type === PT.HORSE) return;
  // ★ 数据驱动：查 POSE_TABLE[type].capture.recovery，对列出通道做阻尼式随动
  //   v = v·(1-t)·cos(πt/2)（B4：替换线性归零，全兵种统一阻尼）。
  const entry = _lookupPose(type, 'capture', 'recovery');
  if (entry && entry.sub) {
    _applyPoseDamp(sub, entry.sub, t);
    return;
  }
  // switch 回退（同样使用阻尼式）
  const damp = (1 - t) * Math.cos(Math.PI * t / 2);
  switch (type) {
    case PT.PAWN:
      if (sub.armR) sub.armR.rotation.x = sub.armR.rotation.x * damp;  // 阻尼归零
      if (sub.spear) sub.spear.rotation.z = sub.spear.rotation.z * damp;
      if (sub.shield) sub.shield.rotation.x = sub.shield.rotation.x * damp;
      break;
    case PT.HORSE:
      if (sub.rider) sub.rider.rotation.x = sub.rider.rotation.x * damp;
      if (sub.bodyHorse) sub.bodyHorse.rotation.x = sub.bodyHorse.rotation.x * damp;
      break;
    case PT.ELEPHANT:
      if (sub.arms) sub.arms.rotation.z = sub.arms.rotation.z * damp;
      if (sub.bodyRobe) { sub.bodyRobe.rotation.z = sub.bodyRobe.rotation.z * damp; sub.bodyRobe.rotation.x = sub.bodyRobe.rotation.x * damp; }
      if (sub.hem) { sub.hem.rotation.z = sub.hem.rotation.z * damp; sub.hem.rotation.x = sub.hem.rotation.x * damp; }  // 下摆余摆阻尼
      break;
    case PT.ADVISOR:
      if (sub.sword) sub.sword.rotation.z = sub.sword.rotation.z * damp;
      break;
    case PT.ROOK:
      if (sub.spearman) sub.spearman.rotation.x = sub.spearman.rotation.x * damp;
      if (sub.driver) sub.driver.rotation.x = sub.driver.rotation.x * damp;
      break;
    case PT.CANNON:
      if (sub.trebuchet) sub.trebuchet.rotation.z = sub.trebuchet.rotation.z * damp;
      if (sub.soldierL) { sub.soldierL.rotation.x = sub.soldierL.rotation.x * damp; sub.soldierR.rotation.x = sub.soldierR.rotation.x * damp; }
      break;
    case PT.KING:
      if (sub.throne) sub.throne.rotation.x = sub.throne.rotation.x * damp;
      if (sub.capeHem) sub.capeHem.rotation.z = sub.capeHem.rotation.z * damp;  // 披风余摆阻尼收敛
      break;
    default: break;
  }
}

/**
 * P3 新增：移动**起步蓄势**（M0 CHARGE + M1 LAUNCH）的兵种子组随动。
 *
 * ★ 修复用户实机反馈「移动动作呆呆的」根因之一：
 *   原 MoveAction 的 M0/M1 两拍（合计 140~170ms）**只写 idleGroup 的整体后仰 + scale 压扁**，
 *   POSE_TABLE[type].move.anticipation（兵戈后收 / 骑手勒缰 / 士敛袖…）明明配好了，
 *   却从头到尾没有任何调用方读取 —— 起步段的子组完全静止。
 *   现由本函数按线性包络驱动（v = peak * t），补齐设计 §4.2「预备·蓄力起步」。
 *
 * @param {THREE.Object3D} piece
 * @param {string} type  PT 值
 * @param {number} t     M0+M1 合并进度 0..1（由 MoveAction 换算跨拍累计值）
 */
export function moveCharge(piece: any, type: string, t: number): void {
  const { sub } = _getGroups(piece);
  // 🔴 N 马：move 姿态由 horseRig.applyHorseGait 在 tickIdle 之后写；此处 HORSE 分支（rider.x=−0.10t）
  //   与 POSE_TABLE move.anticipation 都不执行（数据层也已归零），双保险。
  if (type === PT.HORSE) return;
  const entry = _lookupPose(type, 'move', 'anticipation');
  if (entry && entry.sub) {
    _applyPoseLinear(sub, entry.sub, t);
    return;
  }
  // switch 回退（与 POSE_TABLE move.anticipation 数值保持一致）
  switch (type) {
    case PT.PAWN:
      if (sub.armR) sub.armR.rotation.x = -0.15 * t;      // 戈后收蓄力
      break;
    case PT.HORSE:
      if (sub.rider) sub.rider.rotation.x = -0.10 * t;  // 骑手勒缰
      break;
    case PT.ELEPHANT:
      if (sub.arms) sub.arms.rotation.z = -0.10 * t;    // 宽袖敛起
      break;
    case PT.ADVISOR:
      if (sub.sword) sub.sword.rotation.z = -0.08 * t;  // 剑归中
      break;
    case PT.ROOK:
      if (sub.driver) sub.driver.rotation.x = -0.15 * t; // 御者伏身
      break;
    case PT.CANNON:
      if (sub.soldierL) sub.soldierL.rotation.x = -0.15 * t; // 左兵蹬地
      break;
    case PT.KING:
      if (sub.throne) sub.throne.rotation.x = 0.06 * t;  // 龙椅后坐
      break;
    default: break;
  }
}

/**
 * 移动巡航（M2 DASH）时的兵种子组随动：让各兵种在贴地冲锋时呈现可辨识姿态。
 * 由 MoveAction 的 M2 onUpdate 调用。
 *
 * ★ P3 包络改造：sin(πt) → **sin(πt/2)**（0 → 峰值，峰值落在 t=1 = 落点刹那并保持）。
 *   原因：M2 巡航按设计只有 80~220ms，用 sin(πt) 时姿态在 40~110ms 就已回到中位，
 *   而随后 M3+M4+M5「急停收势」有 260~320ms（占整个移动 55%~62%）——那段里子组
 *   一动不动。玩家看到的是「一闪而过的抖动 + 半秒静止滑行落地」，正是「呆」的观感。
 *   改为 sin(πt/2) 后冲锋姿态一路推进到落点达最大伸展，再由 settleMovePose 在
 *   M3~M5 做阻尼回摆收势，全程 580ms 都有可读的子组运动。
 *
 * ★ 通道避让约定：MoveAction 期间 piece.userData._busy=true，主循环 tickIdle 会在
 *   updateTweens 之后把 IDLE_PIECE.zeroChannels 列出的通道每帧归零。因此本函数
 *   绝不写那些「待机专属且被 busy 归零」的通道（如 P.body.x / N.rider.z / K.banner.z），
 *   否则随动会被同一帧的 tickIdle 覆盖成 0，视觉无效。
 * @param {THREE.Object3D} piece
 * @param {string} type  PT 值
 * @param {number} t     巡航缓动进度 0..1
 */
export function moveFlourish(piece: any, type: string, t: number): void {
  const { sub } = _getGroups(piece);
  // 🔴 N 马：move.action 的 bodyHorse.x=−0.22（≈−49mm 穿盘）由 horseRig.applyHorseGait 取代；
  //   N 早返回让 POSE_TABLE 与 switch HORSE 分支都不执行（数据层亦已归零）。
  if (type === PT.HORSE) return;
  // ★ 数据驱动：查 POSE_TABLE[type].move.action；sin(πt/2) 包络（0 → 峰值，落点保持）。
  const entry = _lookupPose(type, 'move', 'action');
  if (entry && entry.sub) {
    _applyPoseStrike(sub, entry.sub, t);
    // 蓄势段写过、但 action 段不再涉及的通道 → 线性淡出，避免冻在蓄势峰值
    const ant = _lookupPose(type, 'move', 'anticipation');
    if (ant && ant.sub) _fadeResidualChannels(sub, ant.sub, entry.sub, 1 - t);
    return;
  }
  const k = Math.sin(Math.PI * t / 2);   // 0 → 峰值（落点保持）
  switch (type) {
    case PT.PAWN:
      if (sub.armR) sub.armR.rotation.x = -0.32 * k;   // 戈前指（右臂持戈前指）
      if (sub.armL) sub.armL.rotation.x = -0.22 * k;   // 左臂协同前指
      if (sub.legR) sub.legR.rotation.x = 0.16 * k;    // 双足交替步频（错相位）
      if (sub.legL) sub.legL.rotation.x = -0.16 * k;
      break;
    case PT.HORSE:
      // 🔴 2026-12-02 N 马实施：整段四蹄假通道（legFL/legBR/legFR/legBL）已删除——
      //   procRig 只有一根 horse 骨，这四条是永久 ghost（写进空气）。真 trot 由 horseRig.ts 在
      //   tickIdle 之后写 bodyHorse/rider；且 windUp/strike/settle 的 N 早返回已让本 switch 不可达。
      //   保留空分支仅为 switch 结构完整；L1-N0 硬门禁禁四蹄写入。
      break;
    case PT.ELEPHANT:
      // 🔴 #60：arms/bodyRobe/hem 是 procRig 未物化的 ghost（0/3），真飞行姿态由 elephantFlight 写。
      //   删死通道写入（contract 的 B 基线同步见 check-piece-contract）。
      break;
    case PT.ADVISOR:
      if (sub.sword) sub.sword.rotation.z = -0.12 * k;  // 稳剑于前
      break;
    case PT.ROOK:
      if (sub.driver) sub.driver.rotation.x = -0.20 * k;    // 御者勒缰
      if (sub.spearman) sub.spearman.rotation.x = -0.25 * k; // 长戈前压
      if (sub.wheelL) sub.wheelL.rotation.x = 7.5 * k;       // 双轮自转（巡航段累积）
      if (sub.wheelR) sub.wheelR.rotation.x = 7.5 * k;
      break;
    case PT.CANNON:
      if (sub.soldierL) sub.soldierL.rotation.x = -0.30 * k; // 双兵推车
      if (sub.soldierR) sub.soldierR.rotation.x = -0.30 * k;
      if (sub.trebuchet) sub.trebuchet.rotation.z = 0.15 * k; // 抛臂随车颠簸
      if (sub.wheelL) sub.wheelL.rotation.x = 6.0 * k;        // 推行轮自转
      if (sub.wheelR) sub.wheelR.rotation.x = 6.0 * k;
      break;
    case PT.KING:
      if (sub.throne) sub.throne.rotation.x = -0.06 * k;  // 龙椅微倾
      if (sub.capeHem) sub.capeHem.rotation.z = 0.10 * k; // 披风随步辇飘动
      break;
    default: break;
  }
}

/** switch 回退用的移动通道清单（与 resetMovePose 的归零集合一致） */
const _MOVE_FALLBACK_CHANNELS: Record<string, string[]> = {
  [PT.PAWN]:     ['armR.rotation.x', 'armL.rotation.x', 'legR.rotation.x', 'legL.rotation.x'],
  // 🔴 N 马：四蹄 ghost 通道（legFL/FR/BL/BR）已删除——procRig 只有一根 horse 骨，清单只留真通道。
  [PT.HORSE]:    ['bodyHorse.rotation.x', 'rider.rotation.x'],
  [PT.ELEPHANT]: ['arms.rotation.z', 'bodyRobe.rotation.x', 'hem.rotation.x', 'hem.rotation.z'],
  [PT.ADVISOR]:  ['sword.rotation.z', 'shield.rotation.x'],
  [PT.ROOK]:     ['driver.rotation.x', 'spearman.rotation.x', 'wheelL.rotation.x', 'wheelR.rotation.x'],
  [PT.CANNON]:   ['soldierL.rotation.x', 'soldierR.rotation.x', 'trebuchet.rotation.z'],
  [PT.KING]:     ['throne.rotation.x', 'capeHem.rotation.z']
};

/**
 * P3 新增：在 M2 巡航结束（落点刹那）对移动姿态做**快照**。
 * 由 MoveAction 的 M3 onStart 调用一次，返回 { 'sub.prop.axis': 当前值 }。
 *
 * 用快照而非「每帧乘阻尼系数」（旧 _applyPoseDamp 的做法）是为了让收势
 * **与帧率无关**：60fps 和 30fps 下收势曲线完全一致，不会因帧数差异衰减快慢不同。
 */
export function snapshotMovePose(piece: any, type: string): Record<string, number> {
  const { sub } = _getGroups(piece);
  const keys = new Set<string>();
  const ant = _lookupPose(type, 'move', 'anticipation');
  const act = _lookupPose(type, 'move', 'action');
  if (ant && ant.sub) _collectChannels(ant.sub, keys);
  if (act && act.sub) _collectChannels(act.sub, keys);
  if (keys.size === 0) {
    for (const k of (_MOVE_FALLBACK_CHANNELS[type] || [])) keys.add(k);
  }
  const snap: Record<string, number> = {};
  for (const key of keys) {
    const parts = key.split('.');
    if (parts.length !== 3) continue;
    const subName = parts[0] as string, prop = parts[1] as string, axis = parts[2] as string;
    const sg = sub[subName];
    if (!sg || !sg[prop]) continue;
    const v = sg[prop][axis];
    if (typeof v === 'number' && v !== 0) snap[key] = v;
  }
  return snap;
}

/**
 * P3 新增：移动**急停收势**（M3 BRAKE + M4 IMPACT + M5 RECOVERY）的子组阻尼回摆。
 *
 * v = v_snapshot * (1-t)·cos(πt/2) —— t=0 保持落点极限姿态，中途带一次回摆，t=1 精确归零。
 * 补齐设计 §4.2「复位·急停收势（过冲回弹 + 落点顿挫 + 复位）」在子组层的缺失：
 * 原实现这 260~320ms 内子组零运动，是「移动呆」的最大单一成因。
 *
 * @param {number} t  M3+M4+M5 合并进度 0..1（由 MoveAction 换算跨拍累计值）
 */
export function settleMovePose(
  piece: any, type: string, snap: Record<string, number> | null, t: number
): void {
  if (!snap) return;
  const { sub } = _getGroups(piece);
  const damp = (1 - t) * Math.cos(Math.PI * t / 2);
  for (const [key, v0] of Object.entries(snap)) {
    const parts = key.split('.');
    if (parts.length !== 3) continue;
    const subName = parts[0] as string, prop = parts[1] as string, axis = parts[2] as string;
    const sg = sub[subName];
    if (!sg || !sg[prop]) continue;
    if (typeof sg[prop][axis] !== 'number') continue;
    sg[prop][axis] = v0 * damp;
  }
}

/**
 * 复位移动随动的兵种子组（MoveAction M5 onComplete 调用）。
 * 只归零 moveFlourish 写过的通道，确保子组回到待机基线，避免 tickIdle 接管时残留非零姿态。
 * @param {THREE.Object3D} piece
 * @param {string} type  PT 值
 */
export function resetMovePose(piece: any, type: string): void {
  const { sub } = _getGroups(piece);
  switch (type) {
    case PT.PAWN:
      if (sub.armR) sub.armR.rotation.x = 0;
      if (sub.armL) sub.armL.rotation.x = 0;
      if (sub.legR) sub.legR.rotation.x = 0;
      if (sub.legL) sub.legL.rotation.x = 0;
      if (sub.spear) sub.spear.rotation.z = 0;
      if (sub.shield) sub.shield.rotation.x = 0;
      break;
    case PT.HORSE:
      // 🔴 N 马：四蹄 ghost 归零已删除（无此骨），真姿态复位由 horseRig.resetHorsePose 负责。
      if (sub.bodyHorse) sub.bodyHorse.rotation.x = 0;
      if (sub.rider) sub.rider.rotation.x = 0;
      break;
    case PT.ELEPHANT:
      // 🔴 #60：补归零 elephantFlight.ts 写过的全部真通道（修前 M5 后 armL.z 仍 0.85＝49° 残留）。
      if (sub.armL) { sub.armL.rotation.z = 0; sub.armL.rotation.x = 0; }
      if (sub.armR) { sub.armR.rotation.z = 0; sub.armR.rotation.x = 0; }
      if (sub.body) sub.body.rotation.x = 0;
      if (sub.head) sub.head.rotation.x = 0;
      // 🔴 #72/#110：hem 袍摆真骨落地必须清两轴——z（展臂包络）+ x（七拍负手包络），否则冻结末态。
      if (sub.hem) { sub.hem.rotation.z = 0; sub.hem.rotation.x = 0; }
      break;
    case PT.ADVISOR:
      if (sub.sword) sub.sword.rotation.z = 0;
      if (sub.shield) sub.shield.rotation.x = 0;   // P3：move.action 已含盾，补归零
      break;
    case PT.ROOK:
      if (sub.driver) sub.driver.rotation.x = 0;
      if (sub.spearman) sub.spearman.rotation.x = 0;
      if (sub.wheelL) sub.wheelL.rotation.x = 0;   // P3：move.action 已含车轮，补归零
      if (sub.wheelR) sub.wheelR.rotation.x = 0;
      break;
    case PT.CANNON:
      if (sub.soldierL) sub.soldierL.rotation.x = 0;
      if (sub.soldierR) sub.soldierR.rotation.x = 0;
      if (sub.trebuchet) sub.trebuchet.rotation.z = 0;
      break;
    case PT.KING:
      if (sub.throne) sub.throne.rotation.x = 0;
      if (sub.capeHem) sub.capeHem.rotation.z = 0;
      break;
    default: break;
  }
}

/**
 * A4 受害者崩姿：在 dissolvePiece 的 onUpdate 中每帧调用
 * @param {THREE.Object3D} attacker
 * @param {THREE.Object3D} victim
 * @param {string} type          攻击方兵种
 * @param {string} victimType    受害方兵种
 */
export function capturedFlourish(attacker: any, victim: any, type: string, victimType: string): void {
  // 受害者崩姿在 dissolvePiece 的 onUpdate 中已经由 _applyDissolvePose 驱动
  // 这里可供将来做攻击方受击反冲姿态
}

/**
 * 在 dissolvePiece 的 onUpdate 中施加分兵种崩解姿态
 * @param {THREE.Object3D} victim
 * @param {string} victimType
 * @param {number} t   dissolvePiece 的缓动进度 0..1
 */
export function applyDissolvePose(victim: any, victimType: string, t: number): void {
  const pose = DISSOLVE_POSE[victimType];
  if (!pose) return;

  const { idleGroup, sub } = _getGroups(victim);

  // ★ R-1（冻结红线）：「整枚（idleGroup）倾倒」通道已按红线**移除**。
  //   原因：idleGroup 原点在盘面（y=0）形心，绕形心倾倒必然把朝倾倒侧的顶点压到盘面以下
  //   （例：R 半宽 ≈0.26、倾 0.55 rad → |Δy| ≈ 0.14，是 GLOBAL-1 容差 0.02 的 7 倍），
  //   违反「整体 Box3 底面 穿透=0 且 悬空=0」。DISSOLVE_POSE 的 rotX / rotZ 已一并置 0。
  //   「贴地败退」改由 ① 整枚沿盘面滑出（animator.dissolvePiece 的 knockDir/knockDist）
  //   ② 下方 subGroupActions 的**部件级**崩解 承担。
  //   ⚠️ 待办：实现「前缘铰接式倾倒」（绕朝败退方向那一侧的底边旋转，其余顶点只抬起）
  //      后方可按铰接口径重新启用整枚倾倒。

  // 绕盘面原点的纵向压缩（idleGroup 原点在盘面，压缩不产生穿透 → 合规保留）
  if (pose.scaleY && t > 0.5) {
    const s = (t - 0.5) * 2; // 后半段
    // ★ K 预缩放锁定：相对 idleGroup 自身基准（K=1.25）做压缩，绝不写回 1.0。
    if (idleGroup.userData.__dissolveBase == null) {
      idleGroup.userData.__dissolveBase = { x: idleGroup.scale.x, y: idleGroup.scale.y, z: idleGroup.scale.z };
    }
    const base = idleGroup.userData.__dissolveBase;
    idleGroup.scale.y = base.y * (1 - (1 - pose.scaleY) * s);
    idleGroup.scale.x = base.x;
    idleGroup.scale.z = base.z;
  }

  // 子组姿态
  if (pose.subGroupActions) {
    for (const [key, action] of Object.entries(pose.subGroupActions)) {
      if (!sub[key]) continue;
      const sg = sub[key];

      if (action.rotX) {
        if (action.rotX === 'pulse') {
          sg.rotation.x = 0.3 * Math.sin(Math.PI * t * 3) * (1 - t);
        } else {
          sg.rotation.x = action.rotX * t;
        }
      }
      if (action.rotZ) {
        const dir = action.dir === 'match' ? _pieceRandomDir(victim) : 1;
        sg.rotation.z = action.rotZ * dir * t;
      }
      if (action.translateY !== undefined) {
        if (action.then && action.then.translateY !== undefined) {
          // 两段式位移：先线性上抛到 t0，再「重力」加速下落至 t1（easeInQuad）。
          // 用于 K.crown 冕落：crown { translateY: +0.25, then: { translateY: -0.35, mode: 'gravity' } }
          const SPLIT = 0.30;                 // 上抛段占比
          const t0 = action.translateY;
          const t1 = action.then.translateY;
          if (t < SPLIT) {
            sg.position.y = t0 * (t / SPLIT);
          } else {
            const rel = (t - SPLIT) / (1 - SPLIT);
            const ease = action.then.mode === 'gravity' ? (u: number) => u * u : (u: number) => u;
            sg.position.y = t0 + (t1 - t0) * ease(rel);
          }
        } else {
          sg.position.y = action.translateY * t;
        }
      }
    }
  }

  // 🔴 2026-12-02 L3：「销毁还是压小消失」——给 P 补真正的部件级崩解。
  //   59 §4.3「弃戈 → 单膝跪 → 前伏」，全用现有 17 骨，零新增骨。
  //   分段：D0 [0,.30] 弃戈(腕翻+戈倒) / D1 [.30,.65] 单膝跪 / D2 [.65,1] 前伏。
  //   踝补偿让鞋底恒平（否则脚穿盘面），并关闭上面的整体 scaleY 压缩（改姿态叙事，不压扁）。
  if (victimType === PT.PAWN && sub) {
    idleGroup.scale.y = idleGroup.userData?.__dissolveBase?.y ?? idleGroup.scale.y;
    const seg = (a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)));
    const d0 = seg(0, 0.30);     // 弃戈
    const d1 = seg(0.30, 0.65);  // 单膝跪
    const d2 = seg(0.65, 1.0);   // 前伏
    // D0 弃戈：右手腕翻转、戈脱手倒地
    if (sub.handR) sub.handR.rotation.z = -1.1 * d0;
    if (sub.spear) sub.spear.rotation.z = -1.3 * d0;
    if (sub.armR)  sub.armR.rotation.x  = -0.5 * d0;
    // D1 单膝跪：右膝前折跪地、左腿后撑、髋下沉
    if (sub.legR)  sub.legR.rotation.x   = -0.55 * d1;
    if (sub.shinR) sub.shinR.rotation.x  = 1.05 * d1;
    if (sub.legL)  sub.legL.rotation.x   = 0.35 * d1;
    if (sub.shinL) sub.shinL.rotation.x  = 0.15 * d1;
    // D2 前伏：上身前倾、头低、双臂垂落
    if (sub.body) { sub.body.rotation.x = 0.55 * d2; sub.body.rotation.z = 0; }
    if (sub.neck) sub.neck.rotation.x = 0.30 * d2;
    if (sub.head) sub.head.rotation.x = 0.20 * d2;
    if (sub.armL) sub.armL.rotation.x = 0.6 * d2;
    // 踝补偿：鞋底恒平（取 D1 后的两腿角度）
    if (sub.footR) sub.footR.rotation.x = -((-0.55 + 1.05) * d1);
    if (sub.footL) sub.footL.rotation.x = -((0.35 + 0.15) * d1);
    if (sub.hips && sub.hipsBaseY != null) {
      sub.hips.position.y = (sub.hipsBaseY as number) - 0.045 * d1;
    }
  }

  // 🔴 2026-12-02（86 号规格实施）：A 士部件级崩解「殳脱手 → 后仰僵仆 → 轻压缩」。
  //   59 §4.3 A 行「甲重，倒得快而硬」；60 §2.3 A 执殳（竖线+圆点首）。
  //   分段 D0 [0,.30] 殳脱手 / D1 [.30,.65] 僵仆 / D2 [.65,1] 轻压缩。
  //   整体 rotX 恒 0（R-1），只写 subGroups 17 骨，零新增骨。
  if (victimType === PT.ADVISOR && sub) {
    const seg = (a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)));
    const d0 = seg(0, 0.30);     // 殳脱手
    const d1 = seg(0.30, 0.65);  // 僵仆
    const d2 = seg(0.65, 1.0);   // 轻压缩收束
    // D0 殳脱手：腕翻 + 殳前倒 + 右臂随落（覆盖上面通用 subGroupActions 的线性值）
    if (sub.handR) sub.handR.rotation.x = -0.9 * d0;
    if (sub.spear) sub.spear.rotation.x = -1.10 * d0;   // 殳前倒（team-lead 已定 -1.10 峰值）
    if (sub.armR) sub.armR.rotation.x = -0.55 * d0;
    // D1 僵仆：甲重倒得快而硬——膝几乎不弯（与 P 的单膝跪区分），整体后仰靠 body + 髋下沉
    if (sub.body) sub.body.rotation.x = 0.30 * d1;      // team-lead 已定 +0.30 峰值
    if (sub.neck) sub.neck.rotation.x = 0.14 * d1;
    if (sub.head) sub.head.rotation.x = 0.12 * d1;
    if (sub.legR) sub.legR.rotation.x = -0.18 * d1;     // 轻微屈膝（僵仆不是跪）
    if (sub.legL) sub.legL.rotation.x = 0.14 * d1;
    if (sub.shinR) sub.shinR.rotation.x = 0.20 * d1;
    if (sub.shinL) sub.shinL.rotation.x = 0.16 * d1;
    if (sub.footR) sub.footR.rotation.x = -((-0.18 + 0.20) * d1);  // 踝反补
    if (sub.footL) sub.footL.rotation.x = -((0.14 + 0.16) * d1);
    if (sub.hips && sub.hipsBaseY != null) {
      sub.hips.position.y = (sub.hipsBaseY as number) - 0.035 * d1;
    }
    // D2 轻压缩：覆盖上面的整体 scaleY（pose.scaleY 未设则用自身基准 ×0.88）
    const base = idleGroup.userData?.__dissolveBase?.y ?? idleGroup.scale.y;
    idleGroup.scale.y = base * (1 - 0.12 * d2);
  }
}

/** 按棋子 userData 生成稳定的方向系数 ±1 */
const _dirCache = new WeakMap();
function _pieceRandomDir(piece: any): number {
  if (_dirCache.has(piece)) return _dirCache.get(piece);
  const dir = (piece.userData.idlePhase || Math.random() * Math.PI * 2) % 2 < 1 ? 1 : -1;
  _dirCache.set(piece, dir);
  return dir;
}

/**
 * 获取受害者崩解姿态参数
 * @param {string} victimType  PT 值
 * @returns {Object|null}  DISSOLVE_POSE 条目
 */
export function getDissolvePose(victimType: string): any {
  return DISSOLVE_POSE[victimType] || null;
}
