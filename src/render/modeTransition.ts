/**
 * modeTransition.ts —— 象棋 ↔ 陷棋三段式转场编排
 *
 * 象棋 → 陷棋（全程补间打 TRANSITION_TAG，转场中复位保留、主动切玩法强杀）：
 *  ① 棋子退场：普通态原地高飞随机错峰淡出 / 终局破败就地部件级崩解；
 *  ② 棋盘收缩：boardFold.playBoardContractTransition（红框连续形变 + 格子同步渐变）；
 *  ③ 井盖盖落：32 枚井盖随机错峰从高处顺滑落到井口。
 * 陷棋 → 象棋（对称逆序）：
 *  ① 井盖随机错峰高飞消隐 → ② 棋盘向外延伸 → ③ 象棋棋子随机错峰高飞回落入场。
 *
 * 本模块只编排共享补间，不碰玩法状态 / 棋盘容器 / 网络帧。
 */
import { animator, Easing, cloneMaterialsForFade, restoreMaterials, setTreeOpacity } from './animator.ts';
import type { FlipSiloBatch } from './flipSiloBatch.ts';

export const TRANSITION_TAG = 'mode-transition';

/** 冻结时序参数（秒 / 世界单位）；调整只需改此表并同步门禁 */
export const MODE_TRANSITION = {
  launchDuration: 0.78,
  launchHeight: 3.2,
  launchDelayMax: 0.52,
  collapseDuration: 0.86,
  collapseDelayMax: 0.28,
  siloDropDuration: 0.46,
  /** 32 枚井盖随机错峰总窗（细腻小步进，非整排齐落） */
  siloDropSpread: 0.68,
  siloDropJitter: 0.015,
  siloDropHeight: 1.9,
  siloRows: 8,
  siloCols: 4,
  /** 陷棋→象棋：井盖掀离 */
  siloLiftDuration: 0.42,
  siloLiftSpread: 0.55,
  siloLiftHeight: 3.2,
  /** 陷棋→象棋：棋子回落入场 */
  enterDuration: 0.62,
  enterHeight: 3.2,
  enterDelayMax: 0.52
} as const;

export function tagTransitionTween(handle: any): void {
  if (handle) handle.tag = TRANSITION_TAG;
}

/** 终局破败棋子就地崩解：以当前破败姿态为起点做增量部件散架，绝不复位/位移 root/缩小 */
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
    duration: MODE_TRANSITION.collapseDuration,
    delay,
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
    const delay = Math.random() * (isEndgame ? MODE_TRANSITION.collapseDelayMax : MODE_TRANSITION.launchDelayMax);
    if (isEndgame) {
      collapseBatteredPiece(mesh, delay, done);
    } else {
      // 普通态：原地高飞（保持原尺寸，绝不缩小）+ 克隆材质淡出
      const baseY = mesh.position.y || 0;
      cloneMaterialsForFade(mesh);
      const h = animator.add({
        duration: MODE_TRANSITION.launchDuration,
        delay,
        easing: Easing.easeInCubic,
        lock: false,
        onUpdate: (t: number) => {
          mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t;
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
  batch.setDropAll(MODE_TRANSITION.siloDropHeight);
  const total = MODE_TRANSITION.siloRows * MODE_TRANSITION.siloCols;
  const cells = Array.from({ length: total }, (_, i) => i);
  // Fisher–Yates 洗牌：落盖顺序完全随机，但与棋子起飞一样保持均匀小步进
  for (let i = total - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = cells[i]!; cells[i] = cells[j]!; cells[j] = tmp;
  }
  let pending = total;
  const done = () => { if (--pending === 0) onComplete(); };
  cells.forEach((cell, order) => {
    const file = cell % MODE_TRANSITION.siloCols;
    const rank = Math.floor(cell / MODE_TRANSITION.siloCols);
    const delay = Math.max(0, (order / Math.max(1, total - 1)) * MODE_TRANSITION.siloDropSpread
      + (Math.random() - 0.5) * MODE_TRANSITION.siloDropJitter);
    const duration = MODE_TRANSITION.siloDropDuration + (Math.random() - 0.5) * 0.06;
    const h = animator.add({
      duration,
      delay,
      easing: Easing.easeOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        // 首次调用 setDrop 即显现该格整座井，从高处顺滑落位
        batch.setDrop(file, rank, MODE_TRANSITION.siloDropHeight * (1 - t));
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
  const cells = Array.from({ length: total }, (_, i) => i);
  for (let i = total - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = cells[i]!; cells[i] = cells[j]!; cells[j] = tmp;
  }
  let pending = total;
  const done = () => { if (--pending === 0) onComplete(); };
  cells.forEach((cell, order) => {
    const file = cell % MODE_TRANSITION.siloCols;
    const rank = Math.floor(cell / MODE_TRANSITION.siloCols);
    const hasCover = closed.has(cell);
    const delay = Math.max(0, (order / Math.max(1, total - 1)) * MODE_TRANSITION.siloLiftSpread
      + (Math.random() - 0.5) * MODE_TRANSITION.siloDropJitter);
    const duration = (hasCover ? MODE_TRANSITION.siloLiftDuration : 0.34)
      + (Math.random() - 0.5) * 0.06;
    const h = animator.add({
      duration,
      delay,
      easing: hasCover ? Easing.easeInCubic : Easing.easeOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        if (hasCover) batch.setDrop(file, rank, MODE_TRANSITION.siloLiftHeight * t);
        else batch.setWellFade(file, rank, 1 - t);   // 已翻井盖：井口环渐隐收没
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
    mesh.position.y = baseY + MODE_TRANSITION.enterHeight;
    const h = animator.add({
      duration: MODE_TRANSITION.enterDuration,
      delay: Math.random() * MODE_TRANSITION.enterDelayMax,
      easing: Easing.easeOutCubic,
      lock: false,
      onUpdate: (t: number) => {
        mesh.position.y = baseY + MODE_TRANSITION.enterHeight * (1 - t);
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
