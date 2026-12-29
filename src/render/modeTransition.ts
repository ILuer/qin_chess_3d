/**
 * modeTransition.ts —— 象棋 ↔ 陷棋三段式转场编排
 *
 * 象棋 → 陷棋（全程补间打 TRANSITION_TAG，转场中复位保留、主动切玩法强杀）：
 *  ① 棋子退场：普通态原地高飞随机错峰淡出 / 终局破败就地部件级崩解；
 *  ② 棋盘收缩：boardFold.playBoardContractTransition（红框连续形变 + 格子同步渐变）；
 *  ③ 井盖盖落：32 枚井盖随机错峰从高处顺滑落到井口。
 * 陷棋 → 象棋（对称逆序，A2-1 重叠交接）：
 *  ① 井盖随机错峰高飞消隐 → ② 棋盘向外延伸（首帧即接棒阶段③）→ ③ 象棋棋子零前置延迟随机错峰高飞回落入场；
 *  延伸与棋子回落重叠，消除空盘空白期，两者都落定后共用 finishTransition 收尾。
 *
 * 本模块只编排共享补间，不碰玩法状态 / 棋盘容器 / 网络帧。
 */
import { animator, Easing, cloneMaterialsForFade, restoreMaterials, setTreeOpacity } from './animator.ts';
import { FOLD_TAG } from './boardFold.ts';
import { finishTaggedTweens } from '../core/flip/transitionSkipPolicy.ts';
import type { FlipSiloBatch } from './flipSiloBatch.ts';
import { shuffleCells, siloDropDelay } from './transitionRandom.ts';
import { MODE_TRANSITION } from './transitionTiming.ts';
import { prefersReducedMotion } from './motionPrefs.ts';
export { MODE_TRANSITION };

/** T-51 ④：减弱动效压缩错峰延迟/时长/高度，保留三段式顺序与完成回调 */
const rmDur = (v: number): number => prefersReducedMotion() ? v * 0.2 : v;
const rmDelay = (v: number): number => prefersReducedMotion() ? 0 : v;
const rmAmp = (): number => prefersReducedMotion() ? 0.2 : 1;

export const TRANSITION_TAG = 'mode-transition';

export function tagTransitionTween(handle: any): void {
  if (handle) handle.tag = TRANSITION_TAG;
}

/**
 * D2=A：把当前转场补间链快进到终态（跳过播放，而非另起终态路径）。
 * 只沿 animator.finish 跑原有 onUpdate(1) / onComplete 回调链：
 *   阶段①退场 → 阶段②收缩/延伸 → 阶段③盖落/入场 → 原 settle → 原 finishTransition。
 * 因此跳过后棋子位置 / 可见度 / 材质还原、finishTransition 次数与完整播逐项一致。
 * 分轮推进：onComplete 里会派生下一阶段补间，直到无带转场标签的活跃补间。
 */
export function finishModeTransitionTweens(
  anim: typeof animator = animator,
  maxRounds = 12
): number {
  return finishTaggedTweens(anim, [TRANSITION_TAG, FOLD_TAG], maxRounds);
}

/**
 * 终局破败棋子就地崩解：以当前破败姿态为起点做增量部件散架，绝不复位/位移 root/缩小。
 * 职责边界（AN-15）：仅用于切玩法转场时让已终局破败的棋子就地崩解退场；对局分出胜负后的
 * 终局溃散演出由 RoutSequence 负责，二者不合并（D-Z1 终局溃散红线 / A2-1 keepRoutPose 守卫）。
 */
function collapseBatteredPiece(mesh: any, delay: number, onDone: () => void): void {
  const sub = mesh.userData?.subGroups || {};
  const start = new Map<any, { rx: number; ry: number; rz: number; px: number; py: number; pz: number; sy: number }>();
  for (const b of Object.values(sub) as any[]) {
    if (b && typeof b === 'object' && b.rotation && b.position) {
      start.set(b, {
        rx: b.rotation.x || 0, ry: b.rotation.y || 0, rz: b.rotation.z || 0,
        px: b.position.x || 0, py: b.position.y || 0, pz: b.position.z || 0,
        sy: b.scale?.y ?? 1
      });
    }
  }
  cloneMaterialsForFade(mesh);
  const h = animator.add({
    duration: rmDur(MODE_TRANSITION.collapseDuration),
    delay: rmDelay(delay),
    easing: Easing.easeInOutCubic,
    lock: false,
    onUpdate: (t: number) => {
      for (const [b, s] of start) {
        // 通用散架：骨向下沉、向外倾、微旋，各自保留破败基准姿态
        b.rotation.x = s.rx + 0.32 * t;
        b.rotation.z = s.rz + ((s.px >= 0 ? 1 : -1) * 0.45 * t);
        b.position.y = s.py - 0.16 * t;
      }
      if (sub.hips) sub.hips.position.y = (start.get(sub.hips)?.py ?? 0) - 0.22 * t;
      if (sub.seat?.scale) sub.seat.scale.y = (start.get(sub.seat)?.sy ?? 1) * (1 - 0.32 * t);
      if (sub.crown) sub.crown.rotation.z = (start.get(sub.crown)?.rz ?? 0) + 0.8 * t;
      if (sub.banner) sub.banner.rotation.z = (start.get(sub.banner)?.rz ?? 0) - 0.42 * t;
      const fade = t <= 0.52 ? 1 : Math.max(0, 1 - (t - 0.52) / 0.48);
      setTreeOpacity(mesh, fade);
    },
    onComplete: () => { mesh.visible = false; setTreeOpacity(mesh, 0); onDone(); }
  });
  tagTransitionTween(h);
}

/** 阶段①：棋子退场。全部落定后回调进入阶段②。 */
export function playPieceExit(pieces: any[], isEndgame: boolean, onComplete: () => void): void {
  const list = pieces.filter(Boolean);
  if (!list.length) { onComplete(); return; }
  let pending = list.length;
  const done = () => { if (--pending === 0) onComplete(); };
  for (const mesh of list) {
    // 起飞 / 崩解顺序随机，避免整排齐刷刷同时动作
    const delay = rmDelay(Math.random() * (isEndgame ? MODE_TRANSITION.collapseDelayMax : MODE_TRANSITION.launchDelayMax));
    if (isEndgame) {
      collapseBatteredPiece(mesh, delay, done);
    } else {
      // 普通态：原地高飞（保持原尺寸，绝不缩小）+ 克隆材质淡出
      const baseY = mesh.position.y || 0;
      cloneMaterialsForFade(mesh);
      const h = animator.add({
        duration: rmDur(MODE_TRANSITION.launchDuration),
        delay,
        easing: Easing.easeInCubic,
        lock: false,
        onUpdate: (t: number) => {
          mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t * rmAmp();
          const fade = t <= 0.45 ? 1 : Math.max(0, 1 - (t - 0.45) / 0.55);
          setTreeOpacity(mesh, fade);
        },
        onComplete: () => { mesh.visible = false; setTreeOpacity(mesh, 0); done(); }
      });
      tagTransitionTween(h);
    }
  }
}

/** 阶段③：空棋盘上 32 枚井盖（含井口环）随机错峰、细腻顺滑盖落。全部落定后回调。 */
export function playSiloRowsDrop(batch: FlipSiloBatch | null, onComplete: () => void): void {
  if (!batch) { onComplete(); return; }
  // 折叠完成瞬间：全部 32 格隐藏 ⇒ 空棋盘
  batch.setDropAll(MODE_TRANSITION.siloDropHeight * rmAmp());
  const total = MODE_TRANSITION.siloRows * MODE_TRANSITION.siloCols;
  const cells = Array.from({ length: total }, (_, i) => i);
  // Fisher–Yates 洗牌：落盖顺序完全随机，但与棋子起飞一样保持均匀小步进
  const shuffled = shuffleCells(cells);
  let pending = total;
  const done = () => { if (--pending === 0) onComplete(); };
  shuffled.forEach((cell, order) => {
    const file = cell % MODE_TRANSITION.siloCols;
    const rank = Math.floor(cell / MODE_TRANSITION.siloCols);
    const delay = rmDelay(siloDropDelay(order, total, MODE_TRANSITION.siloDropSpread, MODE_TRANSITION.siloDropJitter));
    const duration = rmDur(MODE_TRANSITION.siloDropDuration + (Math.random() - 0.5) * 0.06);
    const h = animator.add({
      duration,
      delay,
      easing: Easing.easeOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        // 首次调用 setDrop 即显现该格整座井，从高处顺滑落位
        batch.setDrop(file, rank, MODE_TRANSITION.siloDropHeight * (1 - t) * rmAmp());
      },
      onComplete: () => { batch.setDrop(file, rank, 0); done(); }
    });
    tagTransitionTween(h);
  });
}

/**
 * 陷棋→象棋阶段①：按当前盘面真实状态退场（silos = 仍在的盖板，openPieces = 在场明棋）。
 * - 非终局：在场明棋高飞消隐，同时未翻井盖随机高飞掀离、已翻/空井口环渐隐收没；
 * - 终局：在场破败明棋**先就地部件级崩解**，再播井盖飞离与井口环收没。
 */
export function playFlipExit(
  batch: FlipSiloBatch | null,
  closedCells: Array<{ file: number; rank: number }>,
  openPieces: any[],
  isEndgame: boolean,
  onComplete: () => void
): void {
  const covers = () => playFlipCoversExit(batch, closedCells, onComplete);
  if (isEndgame) {
    playPieceExit(openPieces, true, covers);
    return;
  }
  let pending = 2;
  const done = () => { if (--pending === 0) onComplete(); };
  playPieceExit(openPieces, false, done);
  covers();
}

/** 井盖按当前 silos 状态飞离；已翻/空井口环一并渐隐，确保所有格彻底消失 */
function playFlipCoversExit(
  batch: FlipSiloBatch | null,
  closedCells: Array<{ file: number; rank: number }>,
  onComplete: () => void
): void {
  if (!batch) { onComplete(); return; }
  const total = MODE_TRANSITION.siloRows * MODE_TRANSITION.siloCols;
  const closed = new Set(closedCells.map(c => c.rank * MODE_TRANSITION.siloCols + c.file));
  const cells = shuffleCells(Array.from({ length: total }, (_, i) => i));
  let pending = total;
  const done = () => { if (--pending === 0) onComplete(); };
  cells.forEach((cell, order) => {
    const file = cell % MODE_TRANSITION.siloCols;
    const rank = Math.floor(cell / MODE_TRANSITION.siloCols);
    const hasCover = closed.has(cell);
    const delay = rmDelay(siloDropDelay(order, total, MODE_TRANSITION.siloLiftSpread, MODE_TRANSITION.siloDropJitter));
    const duration = rmDur((hasCover ? MODE_TRANSITION.siloLiftDuration : 0.34)
      + (Math.random() - 0.5) * 0.06);
    const h = animator.add({
      duration,
      delay,
      easing: hasCover ? Easing.easeInCubic : Easing.easeOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        if (hasCover) {
          // 减弱动效下仅收敛抬升幅度；常规路径保留原字面量（受三段转场门禁锁定）
          if (prefersReducedMotion()) batch.setDrop(file, rank, MODE_TRANSITION.siloLiftHeight * t * 0.2);
          else batch.setDrop(file, rank, MODE_TRANSITION.siloLiftHeight * t);
        } else batch.setWellFade(file, rank, 1 - t);   // 已翻井盖：井口环渐隐收没
      },
      onComplete: () => { batch.hideSlot(file, rank); done(); }
    });
    tagTransitionTween(h);
  });
}

/** 陷棋→象棋阶段③：象棋棋子随机错峰从高处回落入场（保持原尺寸，不缩小） */
export function playPieceEnter(pieces: any[], onComplete: () => void): void {
  const list = pieces.filter(Boolean);
  if (!list.length) { onComplete(); return; }
  let pending = list.length;
  const done = () => { if (--pending === 0) onComplete(); };
  for (const mesh of list) {
    const baseY = mesh.position.y || 0;
    const backup = cloneMaterialsForFade(mesh);
    mesh.visible = true;
    setTreeOpacity(mesh, 0);
    mesh.position.y = baseY + MODE_TRANSITION.enterHeight * rmAmp();
    const h = animator.add({
      duration: rmDur(MODE_TRANSITION.enterDuration),
      delay: rmDelay(MODE_TRANSITION.enterLeadDelay + Math.random() * MODE_TRANSITION.enterDelayMax),
      easing: Easing.easeOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        if (prefersReducedMotion()) mesh.position.y = baseY + MODE_TRANSITION.enterHeight * (1 - t) * 0.2;
        else mesh.position.y = baseY + MODE_TRANSITION.enterHeight * (1 - t);
        setTreeOpacity(mesh, Math.min(1, t * 2.4));
      },
      onComplete: () => {
        mesh.position.y = baseY;
        setTreeOpacity(mesh, 1);
        restoreMaterials(backup);
        done();
      }
    });
    tagTransitionTween(h);
  }
}
