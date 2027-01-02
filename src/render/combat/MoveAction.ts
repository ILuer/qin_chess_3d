/**
 * MoveAction.js — 移动序列 M0→M1→M2→M3→M4→M5
 *
 * 使用 animator.seq() 串联六拍，每拍 onStart 通过 beatSequencer.fire() 触发 SFX/VFX。
 *
 * 架构文档 §3.2 参照实现。
 */

import * as THREE from 'three';
import { PT, PALETTE, cellWorld } from '../../core/constants.ts';
import { headingYaw } from '../animator.ts';
import type { CombatDirector } from './CombatDirector.ts';
import {
  moveFlourish, resetMovePose,
  moveCharge, snapshotMovePose, settleMovePose
} from './PieceChoreography.ts';
import { cellPan, cellDistance } from './coords.ts';
import { resetPawnGait, PAWN_MOVE_BEATS, MOVE_BEATS, quantizeStride } from './gait.ts';
import { elephantLiftY, elephantMoveU } from './elephantFlight.ts';
import { lerpSmooth } from './standOff.ts';
import {
  getBeatDuration,
  MOVE_LEAN, M0_LEAN_BACK, M0_SQUASH,
  M3_OVERSHOOT, M4_SQUASH, AI_SPEED_MUL, VFX_INTERVAL,
  beatSpeedMul, distScaleFor
} from './CombatConstants.ts';

// 🔴 2026-12-02：B 腾空姿态已移到 elephantFlight.ts，由 main.ts 在 tickIdle **之后**调用。
//    写在 tween onUpdate 里会被同帧 tickIdle 覆盖（与 P 步态同一坑，main.ts:1263 已留痕）。
//    本文件只写 userData._elephantFlight = {t} 状态，不写骨骼。

/**
 * 地面灰尘雾：滑移触发步幅（每累计多少水平位移喷一次）+ 接地锚点提取。
 * 用户裁定 2026-12-02：尘雾＝棋子与棋盘在移动时摩擦而来，锚点取脚/蹄/轮接地点，不是 root 中心。
 *
 * 🔴 治本重做（L3 反馈「还是雾墙」）：旧 step 按真实步幅(0.27)/轮周(0.49–1.13) ⇒ 1 格喷约 4 次，
 *    配合旧 life 0.5s 沿路径连成带。现 step 放大到「每格仅 1 次」(1 格≈1.0 世界单位)——
 *    喷发次数砍到 1/4，配合 effects.ts 的 life ≤0.25s + spread ≤0.18，墙不成立。
 *    这是 team-lead 认可的降级方案（拿不到精确 gait 相位时）；P 的真实着地相位是 stride 整数倍，
 *    但 MoveAction.onUpdate 先于 main.ts 的 gait 写入执行，相位不可得，故用放大的位移当量。
 * 出处：procRig.ts —— P/A/B/K footL/R（:97-102 踝 y0.058、靴底≈0.001）；
 *   N 马蹄全绑 horse 单骨（:104，四蹄不可独立，禁加骨）；
 *   C 双轮 x±0.235/z-0.19 轮底 y0（:1506）/ R 双轮 x±0.335/z-0.09 轮心 y0.180（:1559-1572）。
 */
/**
 * 🔴 2026-12-02 三修：step=1.00 是死门槛——一格总位移正好 1.0 wu，
 *   逐帧累加到 1.00 时 M2 已结束，onUpdate 不再跑 ⇒ 沙尘永远喷不出来（L3：白墙没了但脚下也没尘）。
 *   白墙真凶是 afterimage 白平面（已删），不是沙尘本身，所以这里恢复"每格多次"：
 *   0.25 wu 一次 ⇒ 每格 4 次点状扬尘；配合 life≤0.25s / count≤3 / spread≤0.18，
 *   是一串快速消散的小尘点，不会连成墙。
 */
/**
 * 🔴 2026-12-02 用户身份裁定：将/帅(K) 与 仕/士(A) **不扬尘**——
 *   尊者与众近卫身份不该带尘土；沙尘只给行军/器械/马/战车。
 *   用 step = Infinity 表示该型不触发（不改触发逻辑，只是永不达门槛）。
 */
const DUST_STEP: Record<string, number> = {
  P: 0.25,
  A: Infinity,   // 仕/士：近卫，不扬尘
  B: 0.25,       // 相/象：文官御风，腾空/落地各有意像沙尘（88 号规格）
  K: Infinity,   // 将/帅：尊者，不扬尘
  N: 0.25, C: 0.25, R: 0.25
};
const DUST_STEP_DEFAULT = 0.25;
/** 单次走子的喷发次数上限（远距 8 格 = 32 次，封顶 12 防极端） */
const DUST_MAX_BURSTS_PER_MOVE = 12;

/** 相对 root 的轮接地偏移（procRig 实核；轮无独立 bone，降级取 root+偏移） */
const WHEEL_OFFSET: Record<string, Array<[number, number, number]>> = {
  C: [[-0.235, 0.0, -0.19], [0.235, 0.0, -0.19]],
  R: [[-0.335, 0.0, -0.09], [0.335, 0.0, -0.09]]
};

/** 把 root 局部偏移按当前偏航旋转到世界（轮尘锚点随车头朝向，不歪） */
function yawRotate(offset: [number, number, number], yaw: number): [number, number, number] {
  const [x, y, z] = offset;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return [x * c + z * s, y, -x * s + z * c];
}

/**
 * 取接地锚点世界坐标数组。取不到时降级 root + 偏移（此处登记降级）。
 */
/**
 * 🔴 #124-2 / #125：B 靴底真顶点锚点——按 skinIndex **原始字节**筛 footL/footR 顶点，
 *   取最低 y 的靴底真顶点，转世界坐标后 x/z 用真值、y 压 0 贴盘。
 *   口径与 QA G-S9 真值一致（踝骨骨心近似 Δxz=0.0107wu 会真 FAIL）。
 *   取不到网格/骨时返回空数组，由 contactAnchors 的降级兜底处理。
 */
function bootSoleAnchors(piece: THREE.Object3D): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  piece.updateMatrixWorld(true);
  let mesh: THREE.SkinnedMesh | null = null;
  piece.traverse((o: THREE.Object3D) => { if (o.isSkinnedMesh && !mesh) mesh = o as THREE.SkinnedMesh; });
  const sm = mesh as THREE.SkinnedMesh | null;   // traverse 回调内赋值，TS 控制流不追踪
  if (!sm || !sm.geometry || !sm.geometry.attributes || !sm.geometry.attributes.skinIndex) return out;
  const pos = sm.geometry.attributes.position;
  const sidx = sm.geometry.attributes.skinIndex;
  const bones = sm.skeleton && sm.skeleton.bones;
  if (!bones) return out;
  for (const key of ['footL', 'footR']) {
    const bone = (piece.userData && piece.userData.subGroups && piece.userData.subGroups[key]) || null;
    if (!bone) continue;
    const boneIdx = bones.indexOf(bone);
    if (boneIdx < 0) continue;
    const ids: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      if (sidx.array[i * 4] === boneIdx) ids.push(i);   // 原始字节口径（getX() 是 normalized，不可用）
    }
    if (!ids.length) continue;
    let mn = Infinity;
    for (const i of ids) mn = Math.min(mn, pos.getY(i));
    // 与 QA 真值同口径：最低 y + 0.005 的靴底顶点集
    const v = new THREE.Vector3();
    let n = 0;
    for (const i of ids) {
      if (pos.getY(i) > mn + 0.005) continue;
      const p = new THREE.Vector3().fromBufferAttribute(pos, i)
        .applyMatrix4(sm.skeleton.boneInverses[boneIdx]!).applyMatrix4(bones[boneIdx]!.matrixWorld);
      v.add(p); n++;
    }
    if (!n) continue;
    v.multiplyScalar(1 / n); v.y = 0;   // 靴底真顶点质心 x/z，贴盘
    out.push(v);
  }
  return out;
}

/** 导出供 QA G-S9 直接调用实测（不猜源码意图） */
export function contactAnchors(piece: THREE.Object3D, type: string): THREE.Vector3[] {
  const sub = (piece.userData && piece.userData.subGroups) || {};
  const out: THREE.Vector3[] = [];
  // 🔴 #124-2：B 环锚点走靴底真顶点；其它兵种口径不动避免回归。
  if (type === PT.ELEPHANT) return bootSoleAnchors(piece);
  const addBone = (key: string) => {
    const bone = sub[key];
    if (bone && typeof bone.getWorldPosition === 'function') {
      const v = new THREE.Vector3();
      bone.getWorldPosition(v);
      // 🔴 2026-12-02 三修：骨骼锚点是踝骨 y≈0.058，不是靴底 y≈0.001。
      //   沙尘是"棋子与棋盘摩擦"⇒ 必须落在盘面 y=0，否则一片扁平小粒子悬空 5.8cm
      //   （scale.y=0.3 时垂直半径仅 0.012 ⇒ 底部 y≈0.058），俯瞰几乎不可见。
      v.y = 0;
      out.push(v);
    }
  };
  if (type === PT.HORSE) {
    // 🔴 N 马蹄全绑 horse 单骨，四蹄不可独立 → 整组一个锚点，禁加骨
    addBone('horse');
  } else if (type === PT.CANNON) {
    // C：双轮为主（降级 root+偏移，按 yaw 旋转）+ 两兵脚
    for (const o of (WHEEL_OFFSET.C || [])) {
      const [x, y, z] = yawRotate(o, piece.rotation.y || 0);
      out.push(new THREE.Vector3(piece.position.x + x, piece.position.y + y, piece.position.z + z));
    }
    addBone('footL'); addBone('footR');
  } else if (type === PT.ROOK) {
    // R：双辐轮为主（降级 root+偏移，按 yaw 旋转）+ horse（车由双马牵引）
    for (const o of (WHEEL_OFFSET.R || [])) {
      const [x, y, z] = yawRotate(o, piece.rotation.y || 0);
      out.push(new THREE.Vector3(piece.position.x + x, piece.position.y + y, piece.position.z + z));
    }
    addBone('horse');
  } else {
    // P/A/B/K：双靴脚
    addBone('footL'); addBone('footR');
  }
  // 降级：一个锚点都没取到 → root + 贴地偏移（登记：并非真实接地点，仅为不扬尘中断的兜底）
  if (!out.length) out.push(new THREE.Vector3(piece.position.x, piece.position.y + 0.01, piece.position.z));
  return out;
}

/**
 * 执行普通移动演出
 *
 * @param {Object} cd           CombatDirector 实例
 * @param {THREE.Object3D} piece  移动棋子 Group
 * @param {{file:number,rank:number}} fromCell
 * @param {{file:number,rank:number}} toCell
 * @param {Object} opts
 * @param {boolean} [opts.aiFast=false]
 * @param {Function} [opts.onComplete]
 * @returns {Promise<void>}
 */
export function execute(cd: CombatDirector, piece: THREE.Object3D, fromCell: { file: number, rank: number }, toCell: { file: number, rank: number }, opts: { aiFast?: boolean, onComplete?: () => void } = {}): Promise<void> {
  return new Promise<void>((resolve) => {
   try {
    const animator = cd.animator;
    const effects = cd.effects;
    const sequencer = cd.sequencer;

    const type = piece.userData.pieceType;
    // ★ Sprint 1 速度框架（决策 2+5）：
    //   beatSpeedMul(pt) = ANIM_SPEED × SPEED_MUL[pt]（兵种速度，放时长分母）；
    //   distScale = distScaleFor(格距)（远距时长更长，放时长分子，决策 5 物理真实）。
    //   每拍时长 = 原拍长 / beatSpeedMul × distScale。
    //   与 AI_SPEED_MUL 正交相乘；与 animator 的 timeScale（dt 缩放）正交不冲突。
    const distFactor = cellDistance(fromCell, toCell);
    const distScale = distScaleFor(distFactor);
    const baseSpeedMul = beatSpeedMul(type);
    const speedMul = opts.aiFast ? baseSpeedMul * AI_SPEED_MUL : baseSpeedMul;

    // ── 取参数（每拍时长 = 原拍长 / speedMul × distScale）──
    let M0 = getBeatDuration('M0', type) / speedMul * distScale;
    let M1 = getBeatDuration('M1', type) / speedMul * distScale;
    let M2 = getBeatDuration('M2', type) / speedMul * distScale;
    let M3 = getBeatDuration('M3', type) / speedMul * distScale;
    let M4 = getBeatDuration('M4', type) / speedMul * distScale;
    let M5 = getBeatDuration('M5', type) / speedMul * distScale;

    /**
     * 🔴 P4-MOTION-05：兵/卒 移动动作**固定 1 秒**（L3 要求，便于逐帧观察动作细节）。
     *
     * ══ 为什么必须连拍长一起重分配，而不是只把总时长拉到 1 秒 ══
     * 位移**全部发生在 M2**（M0/M1 蓄力、M3~M5 收势都不平移）。原表 M2 只占
     * 0.14/0.58 = 24%，即使总时长拉到 1 秒，腿也只有 0.24 秒在动。
     * 而 1 格 = 1.0 世界单位、步幅 0.27 ⇒ 一次走子要 3.7 个摆腿周期；
     * 3.7 周期 / 0.24 秒 = **15 Hz**，60fps 下每帧推进 0.25 个周期 ⇒ **时间混叠**，
     * 画面上腿看着根本不动（这正是「连腿都不迈了」的真因，不是幅度也不是相位）。
     * 现把 M2 提到 0.50 秒（占一半），步频降到 4~6 Hz，肉眼可辨。
     *
     * 注：这里的 1 秒是**导演时长**，与 distScale（远距更长）冲突时以本表为准 ——
     *    L3 明确要求「固定一秒」，可预测的节奏比物理正确更重要。
     */
    // 🔴 2026-12-02 用户裁定「所有棋子时长按兵/卒放慢，曲线控速」：
    //    旧仅 P 走 PAWN_MOVE_BEATS，其余六型走 MOVE_BEAT÷speedMul ⇒ A M2 仅 0.08s 看着瞬移。
    //    现在七型统一查 MOVE_BEATS 导演表（总 1.00–1.30s、M2≥0.45s 步态可读）。
    {
      const B = MOVE_BEATS[type] || PAWN_MOVE_BEATS;
      M0 = B.M0; M1 = B.M1; M2 = B.M2; M3 = B.M3; M4 = B.M4; M5 = B.M5;
    }

    // 🔴 #60：|| → ?? —— MOVE_LEAN.N=0 时旧 `||` 会静默回退成 −0.12（前压穿盘复活），必须保住 0。
    const leanVal = MOVE_LEAN[type] ?? -0.12;
    const leanBack = M0_LEAN_BACK[type] || 0.08;
    const m0Squash = M0_SQUASH[type] || 0.97;
    const m3Over = M3_OVERSHOOT[type] || 1.04;
    const m4Squash = M4_SQUASH[type] || 0.22;

    // ── 获取 orient/idleGroup ──
    const orient = piece.getObjectByName('orient') || piece;
    const idleGroup = orient.getObjectByName('idleGroup') || orient;
    const baseScale = piece.userData.__baseScale || piece.scale.clone();
    if (!piece.userData.__baseScale) piece.userData.__baseScale = baseScale.clone();
    // ★ K 预缩放锁定：以 idleGroup 自身基准（K=1.25，其余=1）做相对缩放扰动，
    //   绝不写死 1.0 抹掉 K 的整体放大（piece-image-v4 §5 风险 2）。
    const idleBase = idleGroup.scale.clone();

    // ── 位置计算 ──
    const fromW = cellWorld(fromCell.file, fromCell.rank);
    const toW = cellWorld(toCell.file, toCell.rank);
    const startPos = new THREE.Vector3(fromW.x, 0, fromW.z);
    const endPos = new THREE.Vector3(toW.x, 0, toW.z);

    piece.position.copy(startPos);

    // ── 朝向：起步阶段（M0 蓄力 + M1 起步）平滑转向移动方向 ──
    // 黑方 orient 的 Y=180° 已烘焙进 orient，红朝 -Z / 黑朝 +Z 由 headingYaw 处理；
    // 这里只写根 Group 的 rotation.y（相对偏航），绝不写 orient.rotation。
    // 落地后保留最终朝向（不回正），故下一着以当前 piece.rotation.y 为起点做增量转向。
    const moveSide = piece.userData.pieceSide;
    const dx = endPos.x - startPos.x;
    const dz = endPos.z - startPos.z;
    const startYaw = piece.rotation.y;
    let moveSpin = headingYaw(moveSide, dx, dz) - startYaw;
    while (moveSpin > Math.PI) moveSpin -= Math.PI * 2;
    while (moveSpin < -Math.PI) moveSpin += Math.PI * 2;
    if (Math.abs(moveSpin) > 0.001) {
      animator.add({
        duration: Math.max(0.001, M0 + M1),
        easing: animator.EASE.easeInOutCubic,
        onUpdate: (t: number) => { piece.rotation.y = startYaw + moveSpin * t; }
      });
    }

    // ── 每拍回调注册 ──
    const unreg = sequencer.registerAll({
      'M1_start': () => {
        // C2（ADR-2）：源定位通道 —— 目标格 world pos 喂给 sfx（PannerNode 3D；Safari 回退标量 pan）
        try {
          if (cd.sfx && cd.sfx._internals && cd.sfx._internals.updateSourceWorldPos) {
            cd.sfx._internals.updateSourceWorldPos({ x: toW.x, y: 0, z: toW.z });
          }
        } catch (e) { console.warn('[AUDIO:combat] MoveAction updateSourceWorldPos 异常', type, e); }
        try { cd.sfx && cd.sfx.move(type, { pan: cellPan(toCell), faction: piece.userData.pieceSide }); } catch (e) { console.warn('[AUDIO:combat] MoveAction.move 调用异常', type, e); }
      },
      'M4_start': () => {
        // 🔴 2026-12-02 治本（雾墙真因=落地这一蓬）：火花 42→12；落地尘不再用 DustBurst 大颗粒，
        //    改用已治本的 spawnContactDust 软雾档（life 0.15–0.25s、count≤3、贴地快散）。
        effects.spawnImpactParticles(endPos.clone(), PALETTE.liuJin, { count: 12, ripple: true });
        effects.screenShake(0.03, 0.18);
        if (effects.spawnContactDust) effects.spawnContactDust(endPos.clone(), type, 1);
        else effects.spawnImpactDust(endPos.clone(), { count: 4, life: 0.25 }); // 桩兼容兜底
        effects.spawnGroundFlash(endPos.clone(), { color: PALETTE.liuJinLight, life: 0.34 });
        try { animator.boardImpact(cd.boardGroup, 0.055, 0.34); } catch (e) { /* no board */ }
      }
    });

    // ── 残影计时器 ──
    // 🔴 2026-12-02：删除尘雾假计时（原计时器累加 M2 却从未判定/清零 ⇒ 每帧铺尘成墙）。
    //   尘雾改由 M2 onUpdate 的真实水平位移累计 slip 触发，见下方 walkDust 状态。
    let afterTimer = 0;
    // 尘雾位移触发：prevDustPos 由 M2 onStart 初始化，dustSlip 累计真实水平位移
    let prevDustPos: THREE.Vector3 | null = null;
    let dustSlip = 0;
    let dustBursts = 0; // 本次走子已喷次数（上限 DUST_MAX_BURSTS_PER_MOVE）
    // 🔴 B 相腾空两次环形沙尘（88 号）：t≈0.10 起跳圈 / t≈0.90 落地前圈，各只一次
    let elephantRingDone = [false, false];

    // ★ P3 跨拍进度换算（设计 §4.2 三段式映射）：
    //   anticipation = M0+M1，recovery = M3+M4+M5。子组姿态必须在**合并时间轴**上
    //   连续推进，否则每拍各自 0→1 会造成姿态反复重置（视觉抖动/静止）。
    const antTot = Math.max(1e-6, M0 + M1);
    const wM0 = M0 / antTot;
    const recTot = Math.max(1e-6, M3 + M4 + M5);
    const wM3 = M3 / recTot;
    const wM4 = M4 / recTot;
    /** M2 落点姿态快照（M3 onStart 采样），供 M3~M5 阻尼收势用 */
    let movePoseSnap: Record<string, number> | null = null;

    // ── 用 seq 串联六拍 ──
    const steps = [];

    // M0 · CHARGE 蓄力
    steps.push({
      duration: M0,
      easing: animator.EASE.easeOutQuad,
      onStart: () => { sequencer.fire('M0_start'); },
      onUpdate: (t: number) => {
        idleGroup.rotation.x = leanBack * t;
        idleGroup.scale.y = idleBase.y * (1 - (1 - m0Squash) * t);
        idleGroup.scale.x = idleBase.x * (1 + (1 - m0Squash) * t * 0.4);
        moveCharge(piece, type, t * wM0);   // ★ P3：起步蓄势子组随动（原缺失）
      }
    });

    // M1 · LAUNCH 起步
    steps.push({
      duration: M1,
      easing: animator.EASE.easeInCubic,
      onStart: () => { sequencer.fire('M1_start'); },
      onUpdate: (t: number) => {
        idleGroup.rotation.x = leanBack * (1 - t);  // 后仰 → 0
        idleGroup.scale.copy(idleBase);             // 回弹（保留 K 预缩放）
        moveCharge(piece, type, wM0 + (1 - wM0) * t);  // ★ P3：蓄势推进到峰值
      }
    });

    // M2 · DASH 加速巡航
    steps.push({
      duration: M2,
      lock: true,  // ★ 输入锁在此开始
      easing: animator.EASE.easeInCubic,
      onStart: () => {
        sequencer.fire('M2_start');
        // 步态交给主循环（tickIdle 之后）写 —— 见 main.ts 里的顺序说明
        // 🔴 只对 P 打标记：N/R 也有 legL（骑手腿/车兵），别的步态还没写，不能误套 P 的步态。
        if (type === PT.PAWN) piece.userData._gait = {
          x0: startPos.x, z0: startPos.z,
          total: Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z)   // 收步淡出用
        };
        // 🔴 2026-12-02（86 号规格）：A 士稳重步态状态——姿态由 main.ts 在 tickIdle 之后写。
        //   stride 与 main 的 quantizeStride(total) 同源，保证相位由位移驱动（U1 整数周期）。
        if (type === PT.ADVISOR) {
          const aTotal = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
          // 🔴 2026-12-02 L3「A 碎步」根因：旧 stride=quantizeStride(aTotal) 用 P 的
          //    strokeTarget .50 ⇒ 一格 2 周期、每周期 .5wu，但腿摆 0.38 的物理行程仅 .18wu
          //    ⇒ 脚在地面滑 + 小碎步。改：**一格一步**（stride=total，1 周期），
          //    配合 ADVISOR_GAIT.thighAmp 加大 ⇒ 稳重大步、有气势。
          piece.userData._advisorGait = { total: aTotal, stride: aTotal, dist: 0, k: 1 };
        }
        // 🔴 2026-12-02（86 §3.2）：N 马 trot 状态——每格 1 周期（M2=.50s / 1周期=2Hz，远低于 8Hz 混叠）。
        //   姿态由 main.ts 在 tickIdle 之后写；只写规范通道 bodyHorse/rider（horseRig.ts）。
        if (type === PT.HORSE) {
          const nTotal = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
          piece.userData._horseGait = { dist: 0, stride: nTotal, distPerCell: nTotal, k: 1 };
        }
        // 🔴 #60：C/R/K 走子肢体状态——φ=已行距离/格距（位移驱动，首尾同姿），
        //   K 另记 rise=M2 前 25% 起身进度。姿态由 main.ts 在 tickIdle 之后写。
        if (type === PT.CANNON || type === PT.ROOK || type === PT.KING) {
          const total = Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z);
          const st: { dist: number; distPerCell: number; phi: number; rise: number; u?: number; seatV?: number; sitPhase?: boolean } = { dist: 0, distPerCell: total, phi: 0, rise: 0 };
          // 🔴 #120 K 五步序列：u 分段进度 + seatV（席位可见度），与 rise 一并交给 main 在 tickIdle 后写。
          if (type === PT.KING) { st.u = 0; st.seatV = 1; st.sitPhase = false; }
          if (type === PT.CANNON) piece.userData._cannonGait = st;
          if (type === PT.ROOK) piece.userData._rookGait = st;
          if (type === PT.KING) piece.userData._kingGait = st;
        }
        // 尘雾真实位移触发状态：prevDustPos = 上一帧水平位置，dustSlip = 累计滑移
        prevDustPos = piece.position.clone();
        dustSlip = 0;
        dustBursts = 0;
      },
      /**
       * 🔴 2026-12-02 F-1 地基修复（用户批准）：旧 `lerpVectors(start,end,t)` 是棋式平移，
       *   违反 71 §1.3 INV-2「速度积分，禁 lerp(from,to,t)」。
       *   改 `lerpSmooth(start,end,raw)`：位置 = smoothstep(3u²−2u³)，
       *   其导数 v = 6u(1−u) 即纯抛物线速度，起止速度为 0（步态接地）。
       *   ⚠ 必须用第 2 参 raw，不能用 easing 后的 t —— 否则二次整形（CaptureAction 注释同源坑）。
       */
      onUpdate: (_eased: number, raw: number) => {
        const u = raw == null ? _eased : raw;
        // 🔴 #141 K 六步：起身 → 走下坐席 → 消隐 → 走 → 显席 → 坐下。
        //   真几何量得：坐 hips=0.378/脚底=0.1245(席面 0.12)；站起 hips=0.518/脚底=0.1459；
        //   下台两级 hips=0.445(脚底 .073)→0.372(脚底≈0 落盘)。研究员 0.712 与真几何不符，未照抄。
        const kSmooth = (x: number) => { const q = Math.max(0, Math.min(1, x)); return q * q * (3 - 2 * q); };
        // 边界 0.25/0.33/0.82/0.92 = 消隐起/止、显席起/止（写成字面量便于门禁逐帧求值）
        const kSeatV = u < 0.25 ? 1 : u < 0.33 ? 1 - kSmooth((u - 0.25) / 0.08)
          : u < 0.82 ? 0 : u < 0.92 ? kSmooth((u - 0.82) / 0.10) : 1;
        // 位移：起身 0；下台段 0→0.3 格（脚落盘、人离开席位）；隐藏段 0.3→1 走到目标；显席后冻结 1。
        //   其余六型 moveU=u 不回归。
        const moveU = type === PT.KING
          ? (u < 0.25 ? 0 : u < 0.33 ? 0.3 * ((u - 0.25) / 0.08)
            : u < 0.82 ? 0.3 + 0.7 * ((u - 0.33) / 0.49) : 1)
          : type === PT.ELEPHANT ? elephantMoveU(u)   // 🔴 #161/93 §2.1：水平位移只在巡航段
          : u;
        // 具名布尔守卫：#141 下台段(u∈[kA,kB])允许离开席位 ≤0.3 格；显席后(kB 之后)冻结。
        //   起身段 u<kA 完全静止（席位可见且脚在座面）；其余六型不受限。
        const seatHidden = type !== PT.KING || (u >= 0.25 && u <= 0.82);
        if (seatHidden) {
          piece.position.x = lerpSmooth(startPos.x, endPos.x, moveU);
          piece.position.z = lerpSmooth(startPos.z, endPos.z, moveU);
        }
        // A 士步态相位由已行进距离驱动（与主循环 tickIdle 后的姿态写入同源）
        if (piece.userData._advisorGait) {
          piece.userData._advisorGait.dist = Math.hypot(
            piece.position.x - startPos.x, piece.position.z - startPos.z);
        }
        // N 马 trot 相位由已行进距离驱动（每格 1 周期）
        if (piece.userData._horseGait) {
          piece.userData._horseGait.dist = Math.hypot(
            piece.position.x - startPos.x, piece.position.z - startPos.z);
        }
        // 🔴 #60：C/R/K 肢体相位 φ=已行距离/格距；K 起身 rise=M2 前 25%（raw u/0.25）
        const limbSt = piece.userData._cannonGait || piece.userData._rookGait || piece.userData._kingGait;
        if (limbSt) {
          limbSt.dist = Math.hypot(piece.position.x - startPos.x, piece.position.z - startPos.z);
          limbSt.phi = limbSt.distPerCell > 0 ? limbSt.dist / limbSt.distPerCell : 0;
          if (type === PT.KING) {
            // 🔴 #120 用户 L3 五步：起身[0,.25] → 消隐[.25,.33] → 走[.33,.82] → 显席[.82,.92] → 坐下[.92,1]
            const smooth = (x: number) => { const q = Math.max(0, Math.min(1, x)); return q * q * (3 - 2 * q); };
            limbSt.u = u;
            // #141 走下坐席进度：起身段 0 → 下台段 [.25,.33] 0→1 → 走/显席维持 1 → 坐下 [.92,1] 1→0
            limbSt.stepDown = u < 0.25 ? 0 : u < 0.33 ? smooth((u - 0.25) / 0.08)
              : u < 0.92 ? 1 : 1 - smooth((u - 0.92) / 0.08);
            limbSt.sitPhase = u >= 0.92;   // 坐下段髋随 rise 平滑回落，起身段保留 min(1,2r)
            // #141 六步 rise：起身 0→1([0,.25]) → 下台两级 1→0.5→0（[.25,.33]，脚落盘）
            //   → 走/显席维持 0 → 坐下 u≥.92 由 sitPhase 平滑回坐。
            limbSt.rise = u < 0.25 ? Math.min(1, u / 0.25)
              : u < 0.33 ? 1 - 0.5 * smooth((u - 0.25) / 0.08) - 0.5 * smooth((u - 0.29) / 0.04)
              : u < 0.92 ? 1 : 1 - smooth((u - 0.92) / 0.08);
            limbSt.seatV = kSeatV;   // 与 root 位移守卫同源，消除重复公式漂移
          } else {
            limbSt.rise = Math.min(1, u / 0.25);   // C/R 忽略 rise
          }
        }
        // ★ R-1（冻结红线）：**root 恒贴地，绝不做整体抛物** —— 但 **B 相/象除外**。
        // 🔴 2026-12-02 用户新裁定：取消 B 的「低弧滑翔/严守贴地」约束，
        //    B 的移动是「展臂腾起 → 背手前倾飞向目标上空 → 直立展臂落地」的御风飞行，
        //    与旧冻结否决的「棋牌式 LiftAndMove 平移」语义不同（见 `88` 号规格）。
        //    旧设计原文（research_report §2.8，2026-09-07 冻结）对 B 的约束已被用户覆盖，留此追溯。
        //    其余六型仍恒贴地，垂直重量感仍由下列三者承担：
        //     ① idleGroup.scale —— M0 后仰压扁 → M3 过冲 → M4 squashLand 顿挫（既有）
        //     ② MOVE_LEAN 前压角 idleGroup.rotation.x（既有）
        //     ③ 部件级**关节旋转** —— moveFlourish 的 P legL/legR 踏步、N 四腿 trot、
        //        R/C 车轮自转、B 袍袖/下摆、K 披风（既有）
        //   ⚠️ 不得把该弧改挂到子组 position.y：0.17 的躯干平移会让马身浮在自己四条腿
        //   上方；且 A 的 body 含腿靴、B 的 bodyRobe 含靴、C 的 cart 是地面接触层，
        //   抬它们会顶起整体 Box3 底面，同样违反 R-1 的 Box3 判别式。
        // 🔴 2026-12-02 用户新裁定：B 相/象**腾空飞行**（取消旧贴地约束，见 88 号规格）。
        //   抛物线 4u(1-u)：起止 0、中段峰 —— 与 F-1 速度积分同形，不是棋式瞬移。
        //   其余六型仍恒贴地（root.y=0）；高度初值待 L3 标定。
        if (type === PT.ELEPHANT) {
          // 垂直与水平同用 raw 进度 u，保证腾空顶与水平中点同步（否则相位错位）
          piece.position.y = elephantLiftY(u);
          // 🔴 状态交给 main.ts 在 tickIdle 之后写姿态（否则同帧被覆盖）
          piece.userData._elephantFlight = { t: u };
        } else {
          piece.position.y = 0;
        }
        // 前压 ramp
        idleGroup.rotation.x = leanVal * Math.sin(Math.PI * u);
        // 兵种子组随动（贴地冲锋姿态：戈前指 / 马前扑 / 双兵推车等）
        moveFlourish(piece, type, u);
        // 🔴 B 相/象腾空姿态（88 号规格）：展开双臂→背手前倾飞行→直立展臂落地。
        //    必须写在 moveFlourish 之后覆盖它那两条不存在的 arms/bodyRobe 通道。
        if (type === PT.ELEPHANT) {
          // 姿态由 main.ts 在 tickIdle 后写（见 userData._elephantFlight），这里只处理沙尘环
          // 腾空起跳圈(t≈0.10) + 落地前圈(t≈0.90)：脚下一圈沙尘，各触发一次
          // 🔴 #110 七拍：起跳圈(u≈0.10) + 落地前圈(u≈0.90)，**每拍一圈**、不累积成墙。
          //   vfx-expert #117 契约：spawnContactRing(anchor,{radius,dirs}) 内部钳 y 到盘面；
          //   anchor 传 footL/footR 双脚接地点**中点**（contractAnchors 已按骨取真顶点并压 y=0）。
          //   一圈=count16/dirs8，每拍 16 粒；两拍间隔一个腾空拍，不会叠加成墙。
          const ringIdx = u >= 0.10 && !elephantRingDone[0] ? 0 : (u >= 0.90 && !elephantRingDone[1] ? 1 : -1);
          if (ringIdx >= 0 && effects.spawnContactRing) {
            elephantRingDone[ringIdx] = true;
            const anchors = contactAnchors(piece, type);   // B: footL + footR 真顶点(y=0)
            const mid = new THREE.Vector3();
            for (const a of anchors) mid.add(a);
            if (anchors.length) mid.multiplyScalar(1 / anchors.length);
            mid.y = 0;   // 盘面（ring 内部也会钳）
            effects.spawnContactRing(mid, { radius: 0.16, dirs: 8 });
          }
        }

        // ── 地面灰尘雾：真实水平位移驱动（2026-12-02 撤销假计时/方形墙）──
        // 物理：尘雾 ∝ 接地单元相对棋盘的滑移。静止/垂直位移不扬尘（本拍 y 恒 0，天然排除垂直）。
        // 触发：累计 |Δpos| 达该型 step 才喷一次并清零 —— 与帧率/速度解耦（F-1 位移同口径）。
        if (effects.spawnContactDust && prevDustPos) {
          const dx = piece.position.x - prevDustPos.x;
          const dz = piece.position.z - prevDustPos.z;
          const planar = Math.hypot(dx, dz);
          if (planar > 1e-6) {
            prevDustPos.copy(piece.position);
            dustSlip += planar;
            const step = DUST_STEP[type] || DUST_STEP_DEFAULT;
            // 🔴 治本：触发后直接清零（不保留余量补足），且每次走子最多 DUST_MAX_BURSTS_PER_MOVE 次
            if (dustSlip >= step && dustBursts < DUST_MAX_BURSTS_PER_MOVE) {
              dustSlip = 0;
              dustBursts++;
              const dirX = dx / planar, dirZ = dz / planar;
              const slipK = 1; // 强度不再随位移放大（防爆发成墙）
              for (const anchor of contactAnchors(piece, type)) {
                effects.spawnContactDust(anchor, type, slipK, dirX, dirZ);
              }
            }
            // 达上限后 dustSlip 停止累计，后续不再喷（静止/远距都不会再铺尘）
          }
          // 静止帧：prevDustPos 不更新也不喷（planar≈0），尘雾增量为 0
        }
        // 🔴 2026-12-02 L3 终审：删除旧"残影白平面"调用——
        //   它就是沿路径那排白色方块墙（PlaneGeometry .9×.9 ×6 + 上飘）。
        //   行军扬尘统一由上方 contactDust 按真实位移、在脚/马蹄/车轮接地点生成，
        //   这里是第二个重复喷源，直接移除，不再有非沙尘的路径视觉。
      }
    });

    // M3 · BRAKE 急停
    steps.push({
      duration: M3,
      lock: true,
      easing: animator.EASE.easeOutBack,
      onStart: () => {
        sequencer.fire('M3_start');
        // 急停：步态归零。否则脚会**停在某个相位**（一脚前一脚后），收势看起来像卡住。
        if (type === PT.PAWN) resetPawnGait(piece.userData.subGroups);
        piece.userData._gait = null;   // 停车即停步态
        // A 士步态清除：停车即交回 tickIdle 的宿卫待机
        piece.userData._advisorGait = null;
        // N 马步态清除：停车不残留相位
        piece.userData._horseGait = null;
        // 🔴 #60：C/R/K 走子肢体清除 + 标记待机复位（main tickIdle 后执行）
        if (type === PT.CANNON) { piece.userData._cannonGait = null; piece.userData._cnidle = true; }
        if (type === PT.ROOK)   { piece.userData._rookGait = null; piece.userData._rnidle = true; }
        if (type === PT.KING)   { piece.userData._kingGait = null; piece.userData._knidle = true; }
        // 🔴 B 腾空状态清除：落地后姿态交回 tickIdle，否则飞行姿态残留
        //   #60：同步复位 elephantFlight 写过的真通道（armL/R.z+x、body.x、head.x），
        //   否则 M3~M5 无写入方，armL.z 会残留 0.85（49°）到落地。
        if (type === PT.ELEPHANT) resetMovePose(piece, type);
        piece.userData._elephantFlight = null;
        // ★ P3：在落点刹那快照冲锋极限姿态，M3~M5 由此做帧率无关的阻尼收势
        movePoseSnap = snapshotMovePose(piece, type);
      },
      onUpdate: (t: number) => {
        // 过冲
        const k = 1 - t;
        const osc = Math.sin(Math.PI * k * 2) * k;
        idleGroup.scale.x = idleBase.x * (1 + (m3Over - 1) * osc);
        idleGroup.scale.y = idleBase.y * (1 - (m3Over - 1) * 0.5 * osc);
        idleGroup.scale.z = idleBase.z * (1 + (m3Over - 1) * osc);
        idleGroup.rotation.x = leanVal;
        settleMovePose(piece, type, movePoseSnap, t * wM3);   // ★ P3：子组阻尼回摆
      }
    });

    // M4 · IMPACT 落点顿挫
    steps.push({
      duration: M4,
      lock: true,
      easing: animator.EASE.easeOutQuad,
      onStart: () => { sequencer.fire('M4_start'); },
      onUpdate: (t: number) => {
        // squashLand 手工：前一半压扁，后一半回弹
        piece.position.copy(endPos);
        piece.position.y = 0;
        if (t < 0.5) {
          const s = t * 2;
          idleGroup.scale.y = idleBase.y * (1 - m4Squash * s);
          idleGroup.scale.x = idleBase.x * (1 + m4Squash * 0.6 * s);
          idleGroup.scale.z = idleBase.z * (1 + m4Squash * 0.6 * s);
        } else {
          const s = (t - 0.5) * 2;
          idleGroup.scale.y = idleBase.y * ((1 - m4Squash) + m4Squash * s);
          idleGroup.scale.x = idleBase.x * ((1 + m4Squash * 0.6) - m4Squash * 0.6 * s);
          idleGroup.scale.z = idleBase.z * ((1 + m4Squash * 0.6) - m4Squash * 0.6 * s);
        }
        idleGroup.rotation.x = leanVal * (1 - t);
        settleMovePose(piece, type, movePoseSnap, wM3 + wM4 * t);   // ★ P3 收势续接
      }
    });

    // M5 · RECOVERY 收势
    steps.push({
      duration: M5,
      lock: true,
      easing: animator.EASE.easeInOutQuad,
      onUpdate: (t: number) => {
        piece.position.copy(endPos);
        piece.position.y = 0;
        idleGroup.rotation.x = leanVal * (1 - t);
        idleGroup.scale.copy(idleBase);
        settleMovePose(piece, type, movePoseSnap, wM3 + wM4 + (1 - wM3 - wM4) * t); // ★ P3 收势归零
      },
      onComplete: () => {
        // 释放 busy
        piece.userData._busy = false;
        piece.position.copy(endPos);
        piece.position.y = 0;
        idleGroup.rotation.x = 0;
        idleGroup.scale.copy(idleBase);
        resetMovePose(piece, type);   // 归零移动随动的兵种子组，无缝衔接待机

        // 清理
        unreg();
        sequencer.clear('M0_start');
        sequencer.clear('M1_start');
        sequencer.clear('M2_start');
        sequencer.clear('M3_start');
        sequencer.clear('M4_start');

        if (opts.onComplete) opts.onComplete();
        resolve();
      }
    });

    animator.seq(steps);
   } catch (e) {
    console.error('[ANIM:combat] MoveAction.execute 移动演出构建异常', {
      pieceType: piece?.userData?.pieceType, from: fromCell, to: toCell
    }, e);
    throw e;
   }
  });
}
