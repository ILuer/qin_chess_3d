/**
 * CaptureAction.js — 吃子序列 A0→A1→A2→A3→A4→A5
 *
 * 以命中帧 T（A2 onComplete）为零点，对齐所有 SFX + VFX。
 * 架构文档 §3.3 参照实现。
 */

import * as THREE from 'three';
import { PT, PALETTE, cellWorld } from '../../core/constants.ts';
import { headingYaw } from '../animator.ts';
import type { Animator, TweenConfig, MaterialBackup } from '../animator.ts';
import type { CombatDirector } from './CombatDirector.ts';
import {
  getCaptureBeat, clampA0,
  MOVE_LEAN, M0_LEAN_BACK, M0_SQUASH,
  M3_OVERSHOOT, M4_SQUASH,
  HITSTOP, AI_SPEED_MUL, IMPACT_LEVELS, CAPTURE_TOTAL, CAPTURE_BEAT, SUMMON_S1,
  beatSpeedMul, distScaleFor
} from './CombatConstants.ts';
import { windUp, strike, settle, applyDissolvePose } from './PieceChoreography.ts';
import { cellPan, cellDistance } from './coords.ts';
import { computeStandOff, lerpSmooth } from './standOff.ts';
import { cloneMaterialsForFade, setTreeOpacity, restoreMaterials } from '../animator.ts';
import { PAWN_IDLE_READY } from './pawnIdle.ts';
// 🔴 #147 K/B 召唤击杀：本体不近战——侍卫/陨石击杀完成后再走 #141 移动流程
import { applyKingSummon, applyElephantSummon, METEOR_Y_START, METEOR_Y_IMPACT, meteorSpawnXZ, type SummonState } from './summonAction.ts';
import { execute as moveExecute } from './MoveAction.ts';
// 🔴 #153 C3/C4：阶段结束/中断硬收——visibility API 是召唤骨 scale 唯一所有者
import { applyGuardVisibility, applyMeteorVisibility } from '../procRig.ts';
// 🔴 2026-12-10 镜头三件套：克制档微推/短震/分层灯光，与召唤 VFX 事件同源
import { applySummonCamera } from './summonCamera.ts';

/**
 * 🔴 2026-12-02 L3：击杀必须是**前弓步发力**，不能双脚站立。
 * 复用 PAWN_IDLE_READY 的人形弓步参数（腿/小腿/踝补偿/髋下沉，经脚底±8mm实测），
 * 按 k∈[0,1] 从出厂站姿平滑推入；k=0 精确还原出厂角，不留残留。
 * 只写 subGroups 已有骨，不新增骨。
 */
function applyStrikeLunge(sub: any, k: number): void {
  if (!sub || k <= 0) return;
  const R = PAWN_IDLE_READY;
  const s = Math.max(0, Math.min(1, k));
  if (sub.legR)   sub.legR.rotation.x   = R.legFrontX * s;
  if (sub.shinR)  sub.shinR.rotation.x  = R.shinFrontX * s;
  if (sub.legL)   sub.legL.rotation.x   = R.legBackX * s;
  if (sub.shinL)  sub.shinL.rotation.x  = R.shinBackX * s;
  // 踝补偿：鞋底恒平（否则前脚掌翘起 29.7mm）
  if (sub.footR)  sub.footR.rotation.x  = -(R.legFrontX + R.shinFrontX) * s;
  if (sub.footL)  sub.footL.rotation.x  = -(R.legBackX + R.shinBackX) * s;
  if (sub.hips && sub.hipsBaseY != null) {
    sub.hips.position.y = (sub.hipsBaseY as number) - R.hipsDrop * s;
  }
}

/**
 * 🔴 用户 L3：被击杀方也要有和 P 一致的「感知攻击者」——镜像 attacker 的 A0 转向口径，
 * 只写 victim 根 Group.rotation.y（红黑 180° 已在 orient 内），命中帧前锁定，消散期不再写。
 * 用导演时长的 tween（非帧率相关的逐帧 lerp），保证快进/掉帧下仍在受击前到位。
 */
function faceVictimToAttacker(animator: Animator, victim: THREE.Object3D, victimSide: string,
  from: { x: number, z: number }, to: { x: number, z: number }, duration: number, delay = 0): void {
  if (!victim || !victim.rotation || !duration) return;
  const startYaw = victim.rotation.y;
  let spin = headingYaw(victimSide, from.x - to.x, from.z - to.z) - startYaw;
  while (spin > Math.PI) spin -= Math.PI * 2;
  while (spin < -Math.PI) spin += Math.PI * 2;
  if (Math.abs(spin) <= 0.001) return;
  animator.add({
    duration: Math.max(0.001, duration),
    delay: Math.max(0, delay),
    easing: animator.EASE.easeInOutCubic,
    onUpdate: (t: number) => { victim.rotation.y = startYaw + spin * t; }
  });
}

/**
 * 执行吃子演出
 *
 * @param {Object} cd           CombatDirector 实例
 * @param {THREE.Object3D} attacker  攻击方棋子 Group
 * @param {THREE.Object3D} victim    被吃方棋子 Group
 * @param {{file:number,rank:number}} fromCell
 * @param {{file:number,rank:number}} toCell
 * @param {Object} opts
 * @param {boolean} [opts.aiFast=false]
 * @param {string}  [opts.impactLevel='L3']
 * @param {Function} [opts.onComplete]
 * @returns {Promise<void>}
 */
export function execute(cd: CombatDirector, attacker: THREE.Object3D, victim: THREE.Object3D, fromCell: { file: number, rank: number }, toCell: { file: number, rank: number }, opts: { aiFast?: boolean, impactLevel?: string, onComplete?: () => void } = {}): Promise<void> {
  // ── 炮远程攻击走特殊分支 ──
  const aType = attacker.userData.pieceType;
  if (aType === PT.CANNON) {
    return executeCannon(cd, attacker, victim, fromCell, toCell, opts);
  }
  // 🔴 #147：K 双侍卫 / B 陨石召唤击杀——本体不近战，击杀段 attacker 不位移，击杀后走移动
  if (aType === PT.KING || aType === PT.ELEPHANT) {
    return executeSummon(cd, attacker, victim, fromCell, toCell, opts);
  }

  return new Promise<void>((resolve) => {
   try {
    const animator = cd.animator;
    const effects = cd.effects;
    const sceneSys = cd.sceneSys;
    const sequencer = cd.sequencer;
    const hitstop = cd.hitstop;

    const vType = victim.userData.pieceType;
    const vSide = victim.userData.pieceSide;
    const aSide = attacker.userData.pieceSide;
    const impactLevel = opts.impactLevel || 'L3';
    const impactParam = (IMPACT_LEVELS as Record<string, { shakeIntensity: number, shakeDuration: number, particleCount: number, hitstop: number }>)[impactLevel] || IMPACT_LEVELS.L3;

    // ── 距离因子 ──
    // cellDist = 格数（1~N），喂给速度框架（决策 5：远距时长随距离增长）。
    // distFactor = 原归一化距离（格子/8），仅给 clampA0 算 A0 巡航时长用，语义不变。
    const cellDist = Math.max(1, cellDistance(fromCell, toCell));
    const distFactor = Math.max(0, Math.abs(toCell.file - fromCell.file) + Math.abs(toCell.rank - fromCell.rank)) / 8;
    // ★ Sprint 1 速度框架（决策 2+5）：
    //   beatSpeedMul(pt) = ANIM_SPEED × SPEED_MUL[pt]（兵种速度，放时长分母）；
    //   distScale = distScaleFor(格距)（远距时长更长，放时长分子，决策 5 物理真实）。
    //   每拍时长 = 原拍长 / speedMul × distScale。与 AI_SPEED_MUL 正交相乘；
    //   与 timeScale(dt 缩放) 正交不冲突；hitstop(A3) 不缩放（见 A3 = impactParam.hitstop）。
    const baseSpeedMul = beatSpeedMul(aType);
    const speedMul = opts.aiFast ? baseSpeedMul * AI_SPEED_MUL : baseSpeedMul;
    const distScale = distScaleFor(cellDist);
    const aTypeKey = aType;
    // 🔴 2026-12-02 用户裁定「所有棋子按兵/卒放慢、曲线控速」：
    //    旧 A0/A1/A2/A5 = 拍长 ÷ speedMul × distScale，speedMul>1 的兵种（N 1.1）
    //    被压缩到 0.08s 一闪而过。现在 CAPTURE_BEAT 是导演时长，直接用（仅远距 ×distScale）。
    //    ⚠ AI 快进仍用 speedMul 全程压缩，这是刻意保留的对局节奏开关。
    const dirScale = opts.aiFast ? speedMul : 1;
    const A0 = clampA0(aTypeKey, distFactor) * distScale / dirScale;
    const A1 = getCaptureBeat('A1', aTypeKey) * distScale / dirScale;
    const A2 = getCaptureBeat('A2', aTypeKey) * distScale / dirScale;
    const A3 = impactParam.hitstop;  // hitstop 不用 speedMul（冻结 dt 流，冻结项不动）
    const A4 = getCaptureBeat('A4', aTypeKey) * distScale / dirScale;
    const A5 = getCaptureBeat('A5', aTypeKey) * distScale / dirScale;

    const leanBackA1 = (M0_LEAN_BACK[aType] || 0.08) * 1.3; // 蓄势后仰略大于 M0
    const leanForwardA2 = -(MOVE_LEAN[aType] || -0.12) * 1.2;

    // ── 获取 orient/idleGroup ──
    const aOrient = attacker.getObjectByName('orient') || attacker;
    const aIdle = aOrient.getObjectByName('idleGroup') || aOrient;
    const baseScale = attacker.userData.__baseScale || attacker.scale.clone();
    if (!attacker.userData.__baseScale) attacker.userData.__baseScale = baseScale.clone();
    // ★ K 预缩放锁定：以 idleGroup 自身基准（K=1.25，其余=1）做相对缩放扰动。
    const aIdleBase = aIdle.scale.clone();

    // ── 位置 ──
    const fromW = cellWorld(fromCell.file, fromCell.rank);
    const toW = cellWorld(toCell.file, toCell.rank);
    const startPos = new THREE.Vector3(fromW.x, 0, fromW.z);
    const endPos = new THREE.Vector3(toW.x, 0, toW.z);

    attacker.position.copy(startPos);

    // ── 朝向：冲锋前（A0 的 M0+M1 蓄力段）平滑转向受害者 ──
    // 只写根 Group 的 rotation.y（相对偏航），绝不写 orient.rotation（黑方 180° 已在 orient 内）。
    // 落地后保留最终朝向（不回正），后续着法以当前 attacker.rotation.y 为起点做增量转向。
    const capDx = endPos.x - startPos.x;
    const capDz = endPos.z - startPos.z;
    const capStartYaw = attacker.rotation.y;
    let capSpin = headingYaw(aSide, capDx, capDz) - capStartYaw;
    while (capSpin > Math.PI) capSpin -= Math.PI * 2;
    while (capSpin < -Math.PI) capSpin += Math.PI * 2;
    if (Math.abs(capSpin) > 0.001) {
      // 转向时长对齐整段 A0 冲锋：旋转与平移在 A0 末同时到位，攻方恰好面向 victim 落定。
      animator.add({
        duration: Math.max(0.001, A0),
        easing: animator.EASE.easeInOutCubic,
        onUpdate: (t: number) => { attacker.rotation.y = capStartYaw + capSpin * t; }
      });
    }
    // 用户 L3：受方感知与攻方同拍完成，命中帧前锁定；standOff 只取攻方 handR，不被此转向影响。
    faceVictimToAttacker(animator, victim, vSide, startPos, endPos, A0);

    // ── 85 §2 近战三段：先算旁位 standOff ──
    // 只改近战 P/A/N/R（C 已在 executeCannon 分出）；K/B 本批仍走此路径（批次 3-4 另立召唤流）。
    // 选侧用 handR 相对 root 的偏移 + yawSpin 旋转后比距离，零硬编码红黑符号（85 §2.2.2）。
    // 旁位参数 a（沿来向退让）/ b（横向让位）取格距的比例常量；不是秒数、不新增骨。
    // ⚠ 几何量 a/b 待 L3 标定（85 §7 #2）；此处给可复跑的保守初值：半格退让 + 半格侧移，
    //    保证旁位不与目标格重合（避免两段位移中第二段为 0）。
    const STAND_OFF_RETREAT = 0.38;   // a：沿来向退让（世界单位，GRID=1.0）
    const STAND_OFF_LATERAL = 0.42;   // b：横向让位（世界单位）
    let handOffset = { x: 0, z: 0 };
    try {
      if (attacker.userData.subGroups && attacker.userData.subGroups.handR) {
        const hw = attacker.userData.subGroups.handR.getWorldPosition(new THREE.Vector3());
        handOffset = { x: hw.x - startPos.x, z: hw.z - startPos.z };
      }
    } catch (e) { /* 无 handR 时退化为零偏移：两候选对称，取 +，仍不直达目标 */ }
    const standOff = computeStandOff({
      start: { x: startPos.x, z: startPos.z },
      target: { x: endPos.x, z: endPos.z },
      handOffset, yawSpin: capSpin,
      retreat: STAND_OFF_RETREAT, lateral: STAND_OFF_LATERAL
    });
    const standPos = new THREE.Vector3(standOff.pos.x, 0, standOff.pos.z);

    // ── 计算命中帧 T ──
    const totalBeforeT = A0 + A1 + A2;
    const impactPerfTime = performance.now() + totalBeforeT * 1000;

    // C2（ADR-2）：松耦合 3D 源定位通道 —— 把受害者格 world pos 喂给 sfx 的 sourceWorldPos，
    // 使本拍的 PannerNode 直接落点（render 侧不 import audio 内容；Safari 回退标量 pan 零破坏）。
    try {
      if (cd.sfx && cd.sfx._internals && cd.sfx._internals.updateSourceWorldPos) {
        cd.sfx._internals.updateSourceWorldPos({ x: toW.x, y: 0, z: toW.z });
      }
    } catch (e) { console.warn('[AUDIO:combat] CaptureAction sfx 调用异常', aTypeKey, e); }

    // 音效：plan（若 sfx 就绪）—— C3（ADR-4）：combat.plan 内部已改 ctx 绝对时间渲染（无 setTimeout）
    try {
      if (cd.sfx && cd.sfx.combat && cd.sfx.combat.plan) {
        const clock = cd.sfx.clock ? cd.sfx.clock() : { ctxTime: 0, perfTime: performance.now() };
        const impactCtxTime = clock.ctxTime + (impactPerfTime - clock.perfTime) / 1000;
        cd.sfx.combat.plan({
          piece: aTypeKey, action: 'capture',
          faction: aSide,
          victim: { type: vType, side: victim.userData.pieceSide },
          impactAt: impactCtxTime,
          panFrom: cellPan(fromCell), panTo: cellPan(toCell),
          hitstop: A3, density: 'full', tension: 0
        });
      }
    } catch (e) { console.warn('[AUDIO:combat] CaptureAction sfx 调用异常', aTypeKey, e); }

    // ── 命中帧集中触发（在 A2 onComplete 中）──
    const fireImpact = () => {
      const pos = endPos.clone();
      sequencer.fire('T_ZERO');

      // ★ 粒子
      effects.spawnImpactParticles(pos, PALETTE.chiHong, { count: impactParam.particleCount, ripple: true });
      // ★ 尘土迸发 + 地面裂闪（T3 · 战场 VFX）
      // 🔴 2026-12-02 治本：命中尘降到软档（count≤4/life≤0.25），不再用大颗粒长寿命尘；
      //    命中重量由 hitstop + 屏震 + 火花承担，尘只是辅助（74 §3.1 分层）。
      effects.spawnImpactDust(pos, { count: 4, life: 0.25, size: 0.06, spread: 0.15 });
      effects.spawnGroundFlash(pos, { color: PALETTE.liuJinLight });
      // ★ 震屏
      effects.screenShake(impactParam.shakeIntensity, impactParam.shakeDuration);
      // ★ 武器拖痕 stub（Phase 3c 实现）
      if (effects.spawnWeaponTrail) effects.spawnWeaponTrail(attacker, aType);
      // ★ 战斗灯光 stub（Phase 3c 实现）
      if (sceneSys && sceneSys.pulseCombatLight) sceneSys.pulseCombatLight(impactLevel);

      // ★ 攻击方 SFX 通过 plan 排布，A2 onComplete 就是命中时刻

      // ★ Hitstop 冻结
      if (A3 > 0) {
        hitstop.freeze(A3);
      }
    };

    // ── Beat 回调 ──
    const unreg = sequencer.registerAll({
      'A0_start': () => {},
      'A1_start': () => {},
      'A4_start': () => {
        // 🔴 N 马销毁（86 §3.4）：分段崩解姿态由 horseRig.applyHorseDissolve 在 tickIdle 之后写。
        //   dissolvePiece 自带 tween 不暴露 t ⇒ 另起一条等长 state tween 供 main 读取进度。
        if (vType === PT.HORSE) {
          victim.userData._horseDissolve = { t: 0 };
          animator.add({
            duration: Math.max(0.001, A4), delay: 0, lock: false,
            easing: animator.EASE.linear,
            onUpdate: (_e: number, raw: number) => {
              if (victim.userData._horseDissolve) victim.userData._horseDissolve.t = raw == null ? _e : raw;
            },
            onComplete: () => { victim.userData._horseDissolve = null; }
          });
        }
        // 受害者消散
        animator.dissolvePiece(victim, {
          duration: A4,
          delay: 0,
          lock: true,
          // ★ R-1 贴地败退：败退方向 = 攻方突进向量（受害者被沿攻方前进方向击退滑出）
          knockDir: { x: endPos.x - startPos.x, z: endPos.z - startPos.z },
          onComplete: (m) => {
            try { cd.piecesGroup.remove(m); } catch (e) {}
          }
        });
      },
      'A5_start': () => {}
    });

    // ── 用 seq 串联 ──
    const steps = [];

    // A0 · APPROACH = M0+M1+M2+M3 简化版
    const leanVal = MOVE_LEAN[aType] || -0.12;

    // A0 sub-beats = S-I「接近旁位」（85 §2.1）：贴地冲到 standPos，不再直达目标格。
    // F-1（71 §1.3 / 73 §1.2）：位置 = smoothstep(raw)，速度 v(u)=6v̄u(1−u)，起止速度为 0。
    //   ⚠ 用 animator.update 回调第 2 参 raw（线性进度），easing 设 linear（否则二次整形）；
    //   原实现 lerpVectors+easeInCubic 是"慢起快停"的移动效果，违反红线。
    // 四拍占比固定(A0*0.30/0.20/0.35/0.15)，总时长===A0 保证命中时刻对齐。
    const a0b0 = A0 * 0.30, a0b1 = A0 * 0.20, a0b2 = A0 * 0.35, a0b3 = A0 * 0.15;
    [
      { dur: a0b0, id: 'A0_M0' },
      { dur: a0b1, id: 'A0_M1' },
      { dur: a0b2, id: 'A0_M2' },
      { dur: a0b3, id: 'A0_M3' }
    ].forEach((sub, i) => {
      const isLast = i === 3;
      steps.push({
        duration: Math.max(0.001, sub.dur),
        lock: true,
        easing: animator.EASE.linear,   // F-1：位置由 smoothstep(raw) 承担，这里禁二次整形
        onStart: () => { if (i === 0) sequencer.fire('A0_start'); },
        onUpdate: (_eased: number, raw: number) => {
          const u = (i + (raw == null ? _eased : raw)) / 4;   // 跨四拍连续 0..1
          // S-I 位移：startPos → standPos，smoothstep 位置
          attacker.position.x = lerpSmooth(startPos.x, standPos.x, u);
          attacker.position.z = lerpSmooth(startPos.z, standPos.z, u);
          // ★ R-1：root 恒贴地，无整体抛物
          attacker.position.y = 0;
          aIdle.rotation.x = leanVal * Math.sin(Math.PI * u);
          if (isLast) {
            aIdle.scale.x = aIdleBase.x * (1 + 0.04 * (1 - raw) * Math.sin(Math.PI * raw));
            aIdle.scale.y = aIdleBase.y * (1 - 0.02 * (1 - raw) * Math.sin(Math.PI * raw));
          }
        }
      });
    });

    // A1 · WIND UP 蓄势
    steps.push({
      duration: Math.max(0.001, A1),
      lock: true,
      // 🔴 2026-12-02 L3「曲线速度更自然」：蓄势改 easeInOutCubic（起手缓→中段匀→末段缓），
      //    旧 easeOutQuad 一上来就最快，读不出蓄力过程。
      easing: animator.EASE.easeInOutCubic,
      onStart: () => { sequencer.fire('A1_start'); },
      onUpdate: (t: number) => {
        aIdle.rotation.x = leanBackA1 * t;
        windUp(attacker, aType, t);
        // 蓄势期推入前弓步：重心下沉、后腿蹬地，为命中发力（k=t 线性推入）
        applyStrikeLunge(attacker.userData.subGroups, t);
        // A 士殳法：姿态由 main.ts 在 tickIdle 后写（POSE_TABLE.A 的 sword 是死通道）
        if (aType === PT.ADVISOR) attacker.userData._advisorKill = { stage: 'windup', t };
        // N 马挥戈：姿态由 main.ts 在 tickIdle 后写（horseRig.ts）
        if (aType === PT.HORSE) attacker.userData._horseKill = { stage: 'windup', t };
      }
    });

    // A2 · STRIKE 斩击（核心拍）
    steps.push({
      duration: Math.max(0.001, A2),
      lock: true,
      // 🔴 2026-12-02 L3「曲线控速」：挥击拍 easeInCubic 前段几乎不动＝观感硬撞；
      //    改 easeInOutCubic 起手/挥出/收势都有速度，配合 A2 0.20s 才读得出"挥"。
      easing: animator.EASE.easeInOutCubic,
      onUpdate: (t: number) => {
        // 🔴 2026-12-02 L3「击杀是硬撞不是挥击」：旧整体前压 leanForwardA2*t
        //    + 全程满弓步把挥击淹没了。A 士改为：前压减弱（0.35×），
        //    弓步只在命中峰值（t≥0.8）才到位——让"挥殳"成为主体，身子只是配合。
        const isAdvisor = aType === PT.ADVISOR;
        aIdle.rotation.x = leanBackA1 * (1 - t) + leanForwardA2 * t * (isAdvisor ? 0.35 : 1);
        strike(attacker, aType, endPos, t);
        // 弓步：A 在命中峰值才推到满（t≥0.8 线性），其余兵种维持全程满弓步
        applyStrikeLunge(attacker.userData.subGroups, isAdvisor ? Math.max(0, (t - 0.8) / 0.2) : 1);
        // A 士殳法：竖击峰在命中帧（t=1）保持
        if (aType === PT.ADVISOR) attacker.userData._advisorKill = { stage: 'strike', t };
        // N 马挥戈：命中峰 spear.x=+1.20（继承式）
        if (aType === PT.HORSE) attacker.userData._horseKill = { stage: 'strike', t };
      },
      onComplete: () => {
        // ★★★★★ 命中帧 T ★★★★★
        fireImpact();
      }
    });

    // A3 · HITSTOP 不放入 seq（hitstop.freeze 已在 fireImpact 中执行）
    // 若 hitstop 时间 > 0，需要等待其完成后再进入 A4
    // — 通过 animator.delay 等待 hitstop 完成

    // A3 · HITSTOP 已由 fireImpact 内 hitstop.freeze(A3) 执行；冻结期 worldDt=0 ⇒ 本 step 自然暂停。
    // X12：A4 不再用 A3 长度的 delay 等待——delay 是普通补间、freeze 期不推进会二次计 A3。

    // A4 · COLLAPSE 受害者崩塌（在 hitstop ramp 结束后）
    steps.push({
      duration: Math.max(0.001, A4),  // 纯 A4：A3 冻结由 HitstopManager + worldDt 承担
      lock: true,
      easing: animator.EASE.linear,
      onStart: () => {
        sequencer.fire('A4_start');   // step 自然推进到起点即触发，无需 delay(A3)
      },
      onUpdate: () => {
        // 受害者崩姿由 dissolvePiece 内部驱动；X12 已删除 A3 前半段门槛
      }
    });

    // A5 · SETTLE 收势 = S-III「进位到目标位」（85 §2.1）：standPos → endPos 的 smoothstep 位移。
    //   ⚠ 原实现 onUpdate/onComplete 两处 position.copy(endPos) 是瞬移（违反 F-1 / A4），
    //     已改为 F-1 合规的 smoothstep(raw)；onComplete 的 copy 仅作终态钉死（u=1 时值已相等，非跳变）。
    steps.push({
      duration: Math.max(0.001, A5),
      lock: true,
      easing: animator.EASE.linear,   // F-1：位置由 smoothstep(raw) 承担
      onStart: () => { sequencer.fire('A5_start'); },
      onUpdate: (_eased: number, raw: number) => {
        const u = raw == null ? _eased : raw;
        attacker.position.x = lerpSmooth(standPos.x, endPos.x, u);
        attacker.position.z = lerpSmooth(standPos.z, endPos.z, u);
        attacker.position.y = 0;
        aIdle.rotation.x = leanForwardA2 * (1 - u);
        aIdle.scale.copy(aIdleBase);
        settle(attacker, aType, u);
        // 收势退出弓步：随 u 平滑回站姿（k=0 精确还原出厂角，不留残留）
        applyStrikeLunge(attacker.userData.subGroups, 1 - u);
        // A 士殳法阻尼归位；A5 末清 state
        if (aType === PT.ADVISOR) attacker.userData._advisorKill = { stage: 'settle', t: u };
        // N 马挥戈阻尼回摆
        if (aType === PT.HORSE) attacker.userData._horseKill = { stage: 'settle', t: u };
      },
      onComplete: () => {
        attacker.userData._busy = false;
        if (aType === PT.ADVISOR) attacker.userData._advisorKill = null;
        if (aType === PT.HORSE) attacker.userData._horseKill = null;
        // 终态钉死：u=1 时 smoothstep 已得 endPos，此 copy 仅消除浮点残差（非瞬移）
        attacker.position.copy(endPos);
        attacker.position.y = 0;
        aIdle.rotation.x = 0;
        aIdle.scale.copy(aIdleBase);

        // 清理
        unreg();
        ['A0_start', 'A1_start', 'A4_start', 'A5_start', 'T_ZERO'].forEach(id => sequencer.clear(id));

        if (opts.onComplete) opts.onComplete();
        resolve();
      }
    });

    animator.seq(steps);
   } catch (e) {
    console.error('[ANIM:combat] CaptureAction.execute 吃子演出构建异常', {
      attackerType: attacker?.userData?.pieceType, victimType: victim?.userData?.pieceType,
      from: fromCell, to: toCell
    }, e);
    throw e;
   }
  });
}

// ═══════════════════════════════════════════════════════════════
// 🔴 #147 K 双侍卫 / B 陨石召唤击杀（本体不近战）
// ═══════════════════════════════════════════════════════════════

/**
 * S0 令 → S1 现 → S2 击（T_ZERO）→ S3 散，击杀完成后走 #141 移动（"击杀后移动"）。
 * 复用 A0–A5 拍长（CAPTURE_BEAT.K/B），不写死绝对秒数；击杀段 attacker.position 恒在 fromCell。
 */
function executeSummon(cd: CombatDirector, attacker: THREE.Object3D, victim: THREE.Object3D, fromCell: { file: number, rank: number }, toCell: { file: number, rank: number }, opts: { aiFast?: boolean, impactLevel?: string, onComplete?: () => void } = {}): Promise<void> {
  return new Promise<void>((resolve) => {
   try {
    const animator = cd.animator;
    const sequencer = cd.sequencer;
    const effects = cd.effects;   // 🔴 #147：事件 id = vfx 契约，必须真的调用 fx 函数（否则只 fire 事件无视觉）
    const isK = attacker.userData.pieceType === PT.KING;
    const kind = isK ? 'K' : 'B';
    const speedMul = (opts.aiFast ? AI_SPEED_MUL : 1) * beatSpeedMul(attacker.userData.pieceType);
    const beat = (CAPTURE_BEAT as unknown as Record<string, typeof CAPTURE_BEAT.K>)[kind] || CAPTURE_BEAT.K;
    const S0 = Math.max(0.06, (beat.A1 || 0.21) * speedMul);
    const S1 = Math.max(0.06, SUMMON_S1[kind] * speedMul);   // 🔴 #161/93：单列 .30/.34，不再复用 A0_clamp[0]
    const S2 = Math.max(0.06, (beat.A2 || 0.20) * speedMul);
    const S3 = Math.max(0.06, (beat.A5 || 0.42) * speedMul);
    const fromW = cellWorld(fromCell.file, fromCell.rank);
    const toW = cellWorld(toCell.file, toCell.rank);
    const startPos = new THREE.Vector3(fromW.x, 0, fromW.z);
    const endPos = new THREE.Vector3(toW.x, 0, toW.z);
    const vType = victim.userData.pieceType;
    attacker.position.copy(startPos);   // 击杀段整段钉在原格，不位移到 endPos
    // 🔴 用户 L3：攻方「击杀目标感知」也须与 P 一致——P 在 A0 写 root.rotation.y 朝 victim。
    //   召唤段无 A0 冲锋，改为同 S0+S1 拍转向，S2 命中帧前锁定；只写 root，不写 orient（红黑 180° 在 orient 内）。
    //   root 偏航是 summonAction 世界→骨父局部映射的基准，但映射取骨父**当前帧实际世界矩阵**
    //   （updateWorldMatrix(true,false)），故转向不使召唤锚点漂离 victim；check-summon-target 另有独立断言。
    const capDx = endPos.x - startPos.x;
    const capDz = endPos.z - startPos.z;
    const capStartYaw = attacker.rotation.y;
    let capSpin = headingYaw(attacker.userData.pieceSide, capDx, capDz) - capStartYaw;
    while (capSpin > Math.PI) capSpin -= Math.PI * 2;
    while (capSpin < -Math.PI) capSpin += Math.PI * 2;
    if (Math.abs(capSpin) > 0.001) {
      animator.add({
        duration: Math.max(0.001, S0 + S1),
        easing: animator.EASE.easeInOutCubic,
        onUpdate: (t: number) => { attacker.rotation.y = capStartYaw + capSpin * t; }
      });
    }
    // 用户 L3：受方感知与攻方同拍完成，S2 命中帧锁定；不改召唤锚点。
    faceVictimToAttacker(animator, victim, victim.userData.pieceSide, startPos, endPos, S0 + S1);

    // 击杀段 root 钉在 attackerXZ；击杀后 B 水平位移：moveU 只在巡航段变化（elephantMoveU）
    // 🔴 侍卫旁位按 victim 横向尺寸：procParts 的 x 并集 /2（红方镜像已烘进 bbox）。
    //   无 procParts 的桩/非程序化 victim 不写字段 ⇒ summonAction 回退 P 半宽，契约向后兼容。
    const vParts = victim.userData && victim.userData.procParts;
    let victimHalfWidth: number | undefined;
    if (Array.isArray(vParts) && vParts.length) {
      let lo = Infinity, hi = -Infinity;
      for (const p of vParts) {
        if (Number.isFinite(p && p.x0)) lo = Math.min(lo, p.x0);
        if (Number.isFinite(p && p.x1)) hi = Math.max(hi, p.x1);
      }
      const hw = (hi - lo) / 2;
      if (Number.isFinite(hw) && hw > 0) victimHalfWidth = hw;
    }
    const state: SummonState = { kind, stage: 'S0', t: 0, victimX: endPos.x, victimZ: endPos.z,
      attackerX: startPos.x, attackerZ: startPos.z,
      ...(victimHalfWidth !== undefined ? { victimHalfWidth } : {}) };
    // 🔴 2026-12-10 镜头三件套：精确对齐击杀时序——
    //   S0 令/S1 现的镜头拍在各自 onStart（阶段首帧）；
    //   S2 的短震+爆光必须落在 **T_ZERO 命中帧**（= S2 onComplete，不是首帧！否则提前 0.58s）。
    //   每拍只调用一次，逐帧 setStage 不重复触发（防多帧推镜叠加抖动）。
    const camBeat = (phase: 'S0' | 'S1' | 'S2') => {
      try {
        let follow = false;
        try { follow = !!(cd.isFollowActive && cd.isFollowActive()); } catch (e) { /* 桩：默认 fixed */ }
        applySummonCamera(cd.sceneSys, kind, phase, follow);
      } catch (e) { /* 镜头桩兼容：不影响击杀主链 */ }
    };
    const setStage = (s: SummonState['stage'], t: number, ev?: string) => {
      state.stage = s; state.t = t;
      if (isK) attacker.userData._kingSummon = state; else attacker.userData._elephantSummon = state;
      if (ev) emitVfx(ev, t);
    };
    // 🔴 #147 vfx 契约：事件 id 冻结，emitVfx = sequencer.fire + 真调用 fx 函数（vfx #148 接口签名）
    const guardAnchor = (i: 1 | 2) => {
      const sub = attacker.userData.subGroups;
      const b = sub && sub['guard' + i + '_hips'];
      if (b && b.getWorldPosition) {
        // 用户 L3：VFX 锚点必须与真骨同源；先按当前状态摆到 victim 旁位，再读世界位（不读出厂 K 侧位）。
        applyKingSummon(sub, state);
        const v = b.getWorldPosition(new THREE.Vector3());
        v.y = 0; return v;
      }
      return new THREE.Vector3(endPos.x, 0, endPos.z);
    };
    // 🔴 用户 L3：出现位置=victim；93 §1.1 的 attacker.x/z 头顶只保留为入射方向参考，不再当召唤起点。
    const meteorFrom = new THREE.Vector3(attacker.position.x, METEOR_Y_START, attacker.position.z);  // 93 §1.1 attacker.x/z 头顶：仅入射方向参考，非出现位置
    const spawnXZ = meteorSpawnXZ(state, meteorFrom.x, meteorFrom.z);
    const meteorSummon = new THREE.Vector3(spawnXZ.x, METEOR_Y_START, spawnXZ.z);
    const meteorTo = new THREE.Vector3(endPos.x, METEOR_Y_IMPACT, endPos.z);
    const emitVfx = (ev: string, t: number) => {
      try { sequencer && sequencer.fire(ev); } catch (e) { /* 未就绪 */ }
      if (!effects) return;
      try {
        switch (ev) {
          case 'GUARD_SPAWN_L': effects.spawnSummonRise && effects.spawnSummonRise(guardAnchor(1), 'r', 0); break;
          case 'GUARD_SPAWN_R': effects.spawnSummonRise && effects.spawnSummonRise(guardAnchor(2), 'b', 0.5); break;
          case 'GUARD_STRIKE_L': effects.spawnGuardStrike && effects.spawnGuardStrike(guardAnchor(1), 'r'); break;
          case 'GUARD_STRIKE_R': effects.spawnGuardStrike && effects.spawnGuardStrike(guardAnchor(2), 'b'); break;
          case 'GUARD_DISSOLVE_L': effects.spawnDissolveGather && effects.spawnDissolveGather(guardAnchor(1), 'guard'); break;
          case 'GUARD_DISSOLVE_R': effects.spawnDissolveGather && effects.spawnDissolveGather(guardAnchor(2), 'guard'); break;
          case 'METEOR_TELEGRAPH': effects.spawnMeteorTelegraph && effects.spawnMeteorTelegraph(meteorTo.clone()); break;
          case 'METEOR_FLIGHT': effects.spawnMeteorTrail && effects.spawnMeteorTrail(meteorSummon.clone(), meteorTo.clone(), t); break;
          case 'METEOR_IMPACT': effects.spawnMeteorImpact && effects.spawnMeteorImpact(meteorTo.clone(), 'L4'); break;
          case 'METEOR_DISSOLVE': effects.spawnMeteorDissolve && effects.spawnMeteorDissolve(meteorTo.clone()); break;
        }
      } catch (e) { /* 特效桩兼容 */ }
    };
    const steps: TweenConfig[] = [];
    steps.push({ duration: S0, lock: true, easing: animator.EASE.easeInOutQuad,
      onStart: () => { camBeat('S0'); setStage('S0', 0, isK ? undefined : 'METEOR_TELEGRAPH'); },
      onUpdate: (t: number) => setStage('S0', t), onComplete: () => setStage('S0', 1) });
    steps.push({ duration: S1, lock: true, easing: animator.EASE.easeInCubic,
      onStart: () => { camBeat('S1'); setStage('S1', 0, isK ? 'GUARD_SPAWN_L' : 'METEOR_FLIGHT'); },
      onUpdate: (t: number) => {
        setStage('S1', t);
        if (isK) { if (t >= 0.25) setStage('S1', t, 'GUARD_SPAWN_R'); }
        else emitVfx('METEOR_FLIGHT', t);   // 拖尾每帧一次（池上限 1 复用）
      },
      onComplete: () => setStage('S1', 1) });
    steps.push({ duration: S2, lock: true, easing: animator.EASE.easeOutQuad,
      onStart: () => setStage('S2', 0, isK ? 'GUARD_STRIKE_L' : undefined),
      onUpdate: (t: number) => setStage('S2', t),
      onComplete: () => {
        setStage('S2', 1, isK ? 'GUARD_STRIKE_R' : 'METEOR_IMPACT');
        camBeat('S2');   // 🔴 短震+爆光L4 精确落在 T_ZERO 命中帧（与 sequencer.fire 同帧）
        try { sequencer && sequencer.fire('T_ZERO'); } catch (e) { /* 未就绪 */ }
        try { cd.sfx && cd.sfx.capture && cd.sfx.capture(attacker.userData.pieceType, { pan: cellPan(toCell) }); } catch (e) { /* 桩 */ }
        try { cd.sfx && cd.sfx.captured && cd.sfx.captured(vType, victim.userData.pieceSide, { pan: cellPan(toCell) }); } catch (e) { /* 桩 */ }
        try { animator.dissolvePiece(victim, { delay: 0, duration: 0.30,
          onComplete: (m) => { try { cd.piecesGroup.remove(m); } catch (e) { /* 已移除 */ } } }); } catch (e) { /* 桩 */ }
      } });
    steps.push({ duration: S3, lock: true, easing: animator.EASE.easeOutQuad,
      onStart: () => setStage('S3', 0, isK ? 'GUARD_DISSOLVE_L' : 'METEOR_DISSOLVE'),
      onUpdate: (t: number) => setStage('S3', t),
      onComplete: () => {
        setStage('S3', 1, isK ? 'GUARD_DISSOLVE_R' : undefined);
        // 🔴 #153 C3：硬收 v=0 在清 state 之前（规格 92 §4.2）——只清 state 不会复位骨
        if (isK) {
          applyGuardVisibility(attacker.userData.subGroups, 1, 0);
          applyGuardVisibility(attacker.userData.subGroups, 2, 0);
          attacker.userData._kingSummon = null;
        } else {
          applyMeteorVisibility(attacker.userData.subGroups, 0);
          attacker.userData._elephantSummon = null;
        }
        attacker.userData._busy = false;
        // 击杀完成后才走移动：K 六步 / B 七拍（MoveAction 写 _kingGait/_elephantFlight）
        try {
          const p = moveExecute(cd, attacker, fromCell, toCell, { ...opts, onComplete: () => {
            if (opts.onComplete) opts.onComplete(); resolve();
          } });
          if (p && typeof p.catch === 'function') p.catch(() => resolve());
        } catch (e) { if (opts.onComplete) opts.onComplete(); resolve(); }
      } });
    animator.seq(steps);
   } catch (e) {
    console.error('[ANIM:combat] executeSummon 召唤击杀构建异常', {
      attackerType: attacker?.userData?.pieceType, victimType: victim?.userData?.pieceType, e
    });
    if (opts.onComplete) opts.onComplete();
    resolve();
   }
  });
}

// ═══════════════════════════════════════════════════════════════
// 炮特殊流程 executeCannon
// ═══════════════════════════════════════════════════════════════

/**
 * 炮远程吃子：本体不平移，显式四段 seq（装填 LOAD → 瞄准 AIM → 射击 FIRE → 后坐 RECOIL）。
 *
 * Phase A2 重构（docs/piece-combat-implementation-plan.md A2 + animation-spec §3.6）：
 *   - 四段总长锚定 CAPTURE_TOTAL.C = 1.25s（P5 节奏硬规则：写实只做内部时间重分配，不拖局）
 *   - 装填段锚定 CAPTURE_BEAT.C.A1 = 0.22（R1 指出现状未使用，本次落地）
 *   - 保留「全程输入锁 + onLand(_busy 释放) 回调」收尾契约；命中帧 T 落 FIRE 末
 *   - AN-14 核证：旧 animator.cannonCapture 无调用点已删除，本路径为炮吃子唯一实现
 */
function executeCannon(cd: CombatDirector, attacker: THREE.Object3D, victim: THREE.Object3D, fromCell: { file: number, rank: number }, toCell: { file: number, rank: number }, opts: { aiFast?: boolean, impactLevel?: string, onComplete?: () => void } = {}): Promise<void> {
  return new Promise<void>((resolve) => {
   try {
    const animator = cd.animator;
    const effects = cd.effects;
    // ★ Sprint 1 速度框架：炮接入 beatSpeedMul(C=0.9 慢)，与 AI 正交相乘。
    //   炮为隔山打牛、总长锚定 CAPTURE_TOTAL.C（内部时间重分配），不随格距拉长，
    //   故此处不含 distScale（与决策 5「炮慢」一致，距离因子对炮无意义）。
    const _baseSpeedMul = beatSpeedMul(PT.CANNON);
    const speedMul = opts.aiFast ? _baseSpeedMul * AI_SPEED_MUL : _baseSpeedMul;

    const vType = victim.userData.pieceType;
    const aSide = attacker.userData.pieceSide;
    const impactLevel = opts.impactLevel || 'L4';
    const impactParam = (IMPACT_LEVELS as Record<string, { shakeIntensity: number, shakeDuration: number, particleCount: number, hitstop: number }>)[impactLevel] || IMPACT_LEVELS.L4;
    const A3 = impactParam.hitstop;

    const fromW = cellWorld(fromCell.file, fromCell.rank);
    const toW = cellWorld(toCell.file, toCell.rank);
    const fromVec = new THREE.Vector3(fromW.x, 0, fromW.z);
    const toVec = new THREE.Vector3(toW.x, 0, toW.z);
    const dist = fromVec.distanceTo(toVec);
    const flightTime = Math.max(0.12, Math.min(0.36, dist * 0.06 / speedMul));

    // ── 四段时长（总长锚定 CAPTURE_TOTAL.C；装填引用 CAPTURE_BEAT.C.A1=0.22）──
    const totalTarget = CAPTURE_TOTAL.C;                                 // 1.25s（A2 验收锚点）
    const distFactor = Math.max(0, Math.abs(toCell.file - fromCell.file) + Math.abs(toCell.rank - fromCell.rank)) / 8;
    const A0 = clampA0('C', distFactor) * speedMul;                      // 冲锋接近（装填前置）
    const A1 = CAPTURE_BEAT.C.A1 * speedMul;                             // 装填拍 0.22（CAN-003 锚点）
    const A2 = getCaptureBeat('A2', 'C') * speedMul;                     // 射击（抛臂甩出）0.07
    const A5 = getCaptureBeat('A5', 'C') * speedMul;                     // 后坐复位 0.36
    const loadDur = A0 + A1;                                             // ① 装填 = 冲锋 + 装填拍
    const fireDur = A2 + flightTime;                                     // ③ 射击 = 甩臂 + 弹道飞行
    const recoilDur = A5;                                                // ④ 后坐复位
    const aimDur = Math.max(0.001, totalTarget - loadDur - fireDur - recoilDur); // ② 瞄准 = 余量（总长恒定 = CAPTURE_TOTAL.C）
    // ⑤/⑥ 换位拍（不参与 totalTarget 锚定 —— 命中帧 T 仍在 FIRE 末，验收锚点不变）
    const VANISH_OUT = 0.16 * speedMul;   // 原位淡出
    const VANISH_IN = 0.20 * speedMul;    // 目标位淡入

    // 起始落位（保证淡出发生在原格；防上游未同步 position）
    attacker.position.copy(fromVec);

    const sg = attacker.userData.subGroups || {};
    const orient = attacker.getObjectByName('orient') || attacker;
    const idleGroup = orient.getObjectByName('idleGroup') || orient;

    // ── 朝向：瞄准段平滑转体对准目标（只写根 Group.rotation.y，绝不写 orient）──
    const aimSpin = headingYaw(aSide, toVec.x - fromVec.x, toVec.z - fromVec.z) - attacker.rotation.y;
    let spin = aimSpin;
    while (spin > Math.PI) spin -= Math.PI * 2;
    while (spin < -Math.PI) spin += Math.PI * 2;
    if (Math.abs(spin) > 0.001) {
      const startYaw = attacker.rotation.y;
      animator.add({
        duration: Math.max(0.001, aimDur),
        delay: Math.max(0, loadDur),
        easing: animator.EASE.easeInOutCubic,
        onUpdate: (t: number) => { attacker.rotation.y = startYaw + spin * t; }
      });
    }
    // 用户 L3：远程击杀也让受方在 FIRE 前感知来向，装填+瞄准段完成，命中帧锁定。
    faceVictimToAttacker(animator, victim, victim.userData.pieceSide, fromVec, toVec, loadDur + aimDur);

    // ── 命中帧集中触发（FIRE 末 = 弹丸着点；SFX/VFX/hitstop/受害者崩解全部对齐）──
    const fireImpact = (v: THREE.Object3D): void => {
      const pos = toVec.clone();
      try { cd.sequencer && cd.sequencer.fire('T_ZERO'); } catch (e) { /* sequencer 未就绪 */ }
      // SFX（炮吃子命中音）
      // C3（ADR-4）：命中帧 T 用 ctx 绝对时间触发 stoneImpact（playAt 无节流、帧级对齐）；
      //   C2（ADR-2）：先喂 sourceWorldPos 通道做 PannerNode 3D 定位（受害者格）。
      //   旧 SFX 无 playAt 时回退 capture/captured（标量 pan，行为不变）。
      try {
        const wPos = { x: toW.x, y: 0, z: toW.z };
        if (cd.sfx && cd.sfx._internals && cd.sfx._internals.updateSourceWorldPos) {
          cd.sfx._internals.updateSourceWorldPos(wPos);
        }
        if (cd.sfx && typeof cd.sfx.playAt === 'function') {
          const clk = cd.sfx.clock ? cd.sfx.clock() : null;
          const tHit = clk && clk.ctxTime != null ? clk.ctxTime + 0.002 : 0;
          cd.sfx.playAt('cannon.capture.stoneImpact', tHit, { faction: aSide });
        } else if (cd.sfx && cd.sfx.capture) {
          cd.sfx.capture(PT.CANNON, { pan: cellPan(toCell), faction: aSide });
        }
        if (cd.sfx && cd.sfx.captured) {
          cd.sfx.captured(vType, victim.userData.pieceSide, { pan: cellPan(toCell) });
        }
      } catch (e) { console.warn('[AUDIO:combat] CaptureAction 炮击/被吃 sfx 调用异常', PT.CANNON, e); }
      // 溶解受害者
      try {
        animator.dissolvePiece(v, {
          delay: 0, duration: 0.42,
          // ★ R-1 贴地败退：炮击为远程压制，败退方向 = 弹道方向（炮位 → 目标格）
          knockDir: { x: toVec.x - fromVec.x, z: toVec.z - fromVec.z },
          onComplete: (m) => { try { cd.piecesGroup.remove(m); } catch (e) { /* 已移除 */ } }
        });
      } catch (e) { /* 安全兜底 */ }
      // VFX
      effects.spawnImpactParticles(pos, PALETTE.chiHong, { count: impactParam.particleCount });
      // 🔴 2026-12-02 治本：炮击命中尘降软档（同 150 行，重量由 hitstop+屏震+火花承担）
      effects.spawnImpactDust(pos, { count: 4, life: 0.25, size: 0.06, spread: 0.15 });
      effects.spawnGroundFlash(pos, { color: PALETTE.liuJinLight });
      effects.screenShake(impactParam.shakeIntensity, impactParam.shakeDuration);
      // hitstop
      if (A3 > 0 && cd.hitstop) cd.hitstop.freeze(A3);
    };

    // ── 弹丸（场景缺失时安全跳过 —— node 测试桩无 parent）──
    const scene = attacker.parent;
    let proj: THREE.Mesh | null = null;
    let arc: THREE.CatmullRomCurve3 | null = null;
    const tmp = new THREE.Vector3();

    const steps = [];

    // ① LOAD · 装填（抱石 → 上弦 → 拉弦 → 就位）
    steps.push({
      duration: Math.max(0.001, loadDur),
      lock: true,
      easing: animator.EASE.easeOutCubic,
      onUpdate: (t: number) => {
        // 抛臂拉弦：全程累计，越拉越慢 = 蓄力感（easeOutCubic 已由 step easing 施加）
        if (sg.trebuchet) sg.trebuchet.rotation.z = -0.48 * t;
        if (sg.counterweight) sg.counterweight.rotation.z = 0.42 * t; // 配重反向上扬（蓄力）
        // 双兵协作：前 1/3 抱石 / 中 1/3 上弦 / 后 1/3 就位警戒
        if (sg.soldierL && sg.soldierR) {
          if (t < 1 / 3) {
            sg.soldierL.rotation.x = -0.45 * (t * 3);
            sg.soldierR.rotation.x = 0;
          } else if (t < 2 / 3) {
            sg.soldierR.rotation.x = 0.35 * ((t - 1 / 3) * 3);
            sg.soldierL.rotation.x = -0.45;
          } else {
            sg.soldierL.rotation.x = -0.15;
            sg.soldierR.rotation.x = -0.15;
          }
        }
      }
    });

    // ② AIM · 瞄准（锁定拉弦峰值 + 车架压稳 + 整体转体对准）
    steps.push({
      duration: Math.max(0.001, aimDur),
      lock: true,
      easing: animator.EASE.easeInOutCubic,
      onUpdate: (t: number) => {
        if (sg.trebuchet) sg.trebuchet.rotation.z = -0.48;   // 峰值锁定（瞄准期不动）
        if (sg.counterweight) sg.counterweight.rotation.z = 0.42; // 配重同步锁定
        if (sg.cart) sg.cart.rotation.x = -0.06 * t;         // 双兵压身稳住车架
      }
    });

    // ③ FIRE · 射击（抛臂甩出 → 石弹抛物线飞行；命中帧 T 在末）
    const swingRatio = Math.max(0.001, A2 / fireDur);
    steps.push({
      duration: Math.max(0.001, fireDur),
      lock: true,
      easing: animator.EASE.easeInCubic,
      onStart: () => {
        if (scene) {
          proj = new THREE.Mesh(
            new THREE.SphereGeometry(0.07, 10, 8),
            new THREE.MeshStandardMaterial({ color: 0x6f7d63, emissive: 0x241f15, emissiveIntensity: 0.45, roughness: 0.9, metalness: 0.1 })
          );
          proj.castShadow = true;
          const start = fromVec.clone(); start.y = (attacker.userData.topY || 1.0) * 0.6 + 0.2;
          proj.position.copy(start);
          const mid = new THREE.Vector3((start.x + toVec.x) / 2, Math.max(start.y, toVec.y) + 0.95, (start.z + toVec.z) / 2);
          arc = new THREE.CatmullRomCurve3([start, mid, toVec.clone()]);
          scene.add(proj);
        }
      },
      onUpdate: (t: number) => {
        const swingT = Math.min(1, t / swingRatio);   // 抛臂甩出进度（前 A2 占比）
        if (sg.trebuchet) sg.trebuchet.rotation.z = -0.48 * (1 - swingT) + 0.40 * Math.sin(Math.PI * swingT);
        if (sg.counterweight) sg.counterweight.rotation.z = 0.42 * (1 - swingT) - 0.36 * Math.sin(Math.PI * swingT); // 配重猛砸（反向）
        if (proj && arc) {
          const flightT = Math.max(0, (t - swingRatio) / (1 - swingRatio));
          arc.getPoint(Math.min(1, flightT), tmp);
          proj.position.copy(tmp);
        }
      },
      onComplete: () => {
        if (scene && proj) {
          scene.remove(proj);
          if (proj.geometry && proj.geometry.dispose) proj.geometry.dispose();
          if (proj.material && proj.material.dispose) proj.material.dispose();
        }
        fireImpact(victim);   // ★★★★★ 命中帧 T ★★★★★
      }
    });

    // ④ RECOIL · 后坐（抛臂惯性过冲 +0.18 阻尼回摆；车架后坐；双兵戒备复位）
    steps.push({
      duration: Math.max(0.001, recoilDur),
      lock: true,
      easing: animator.EASE.easeOutQuad,
      onUpdate: (t: number) => {
        const osc = Math.sin(Math.PI * t) * (1 - t);   // 阻尼随动（随动不回弹过冲）
        if (sg.trebuchet) sg.trebuchet.rotation.z = 0.18 * osc;
        if (sg.counterweight) sg.counterweight.rotation.z = -0.16 * osc; // 配重回摆
        if (sg.cart) sg.cart.rotation.x = -0.10 * (1 - t);
        if (sg.soldierL) sg.soldierL.rotation.x = -0.20 * (1 - t);
        if (sg.soldierR) sg.soldierR.rotation.x = -0.20 * (1 - t);
      },
      onComplete: () => {
        // 复位全部子组（幂等）
        if (sg.trebuchet) sg.trebuchet.rotation.z = 0;
        if (sg.counterweight) sg.counterweight.rotation.z = 0;
        if (sg.cart) sg.cart.rotation.x = 0;
        if (sg.soldierL) sg.soldierL.rotation.x = 0;
        if (sg.soldierR) sg.soldierR.rotation.x = 0;
        idleGroup.rotation.x = 0;
        // ★ 不在此释放 _busy —— 炮还要走 ⑤/⑥ 换位（隔山打牛：原位淡出 → 目标位淡入）
      }
    });

    // ⑤ VANISH · 原位淡出（设计稿 §3.6「本体原位淡出」）
    // 炮吃子后必须落到目标格（中国象棋规则），但炮不是走过去的 —— 隔山打牛，
    // 所以用「原位淡出 → 目标位淡入」表达换位，而非平移穿越挡子。
    // ★ 这是上一轮重构丢失的动作（旧已删 animator.cannonCapture 曾有，executeCannon 漏了），
    //   导致画面里炮停在原格、与棋局状态脱节。此处复原。
    let fadeBackup: MaterialBackup[] | null = null;
    steps.push({
      duration: VANISH_OUT,
      lock: true,
      easing: animator.EASE.easeInQuad,
      onStart: () => {
        fadeBackup = cloneMaterialsForFade(attacker);
        // 消散尘：原位一小团软雾，掩护「消失」突兀感（🔴 2026-12-02 降软档，禁大颗粒炸开）
        try { effects.spawnImpactDust(fromVec.clone(), { count: 4, life: 0.25, size: 0.06, spread: 0.15 }); } catch (e) { /* effects 桩 */ }
      },
      onUpdate: (t: number) => { setTreeOpacity(attacker, 1 - t); },
      onComplete: () => { attacker.position.copy(toVec); }
    });

    // ⑥ EMERGE · 目标位淡入 + 落定警戒
    steps.push({
      duration: VANISH_IN,
      lock: true,
      easing: animator.EASE.easeOutQuad,
      onStart: () => {
        try { effects.spawnImpactDust(toVec.clone(), { count: 4, life: 0.25, size: 0.06, spread: 0.15 }); } catch (e) { /* effects 桩 */ }
      },
      onUpdate: (t: number) => {
        setTreeOpacity(attacker, t);
        // 落定警戒：抛臂随动一次 + 双兵戒备（淡入同步，避免「凭空出现」的僵硬）
        const k = Math.sin(Math.PI * t);
        if (sg.trebuchet) sg.trebuchet.rotation.z = 0.14 * k;
        if (sg.soldierL) sg.soldierL.rotation.x = -0.18 * k;
        if (sg.soldierR) sg.soldierR.rotation.x = -0.18 * k;
      },
      onComplete: () => {
        setTreeOpacity(attacker, 1);
        restoreMaterials(fadeBackup);
        fadeBackup = null;
        if (sg.trebuchet) sg.trebuchet.rotation.z = 0;
        if (sg.soldierL) sg.soldierL.rotation.x = 0;
        if (sg.soldierR) sg.soldierR.rotation.x = 0;
        // 收尾契约：释放 _busy + onComplete 回调（与旧 onLand 时机一致）
        attacker.userData._busy = false;
        if (opts.onComplete) opts.onComplete();
        resolve();
      }
    });

    animator.seq(steps);
   } catch (e) {
    console.error('[ANIM:combat] CaptureAction.executeCannon 炮击演出构建异常', {
      attackerType: attacker?.userData?.pieceType, victimType: victim?.userData?.pieceType,
      from: fromCell, to: toCell
    }, e);
    throw e;
   }
  });
}
