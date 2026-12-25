/**
 * modeTransition.ts —— 象棋 → 陷棋三段式转场编排
 *
 * 时序（全程补间打 TRANSITION_TAG，转场中复位保留、主动切玩法强杀）：
 *  ① 棋子退场：普通态「原地飞起 + 消隐」；终局态「残存破败棋子原地消散」
 *     （复用 dissolvePiece 的部件级崩解，knockDist=0 禁滑出）。
 *  ② 棋盘折叠：由 boardFlip.playBoardFlip 承担 0→90° 边缘换盘 + -90°→0 落位。
 *  ③ 井盖盖落：32 枚井盖按 rank 0..7 逐排从高处以 easeOutBounce 落到井口。
 *
 * 本模块只编排共享补间，不碰玩法状态 / 棋盘容器 / 网络帧。
 */
import { animator, Easing, cloneMaterialsForFade, setTreeOpacity } from './animator.ts';
import type { FlipSiloBatch } from './flipSiloBatch.ts';

export const TRANSITION_TAG = 'mode-transition';

/** 冻结时序参数（秒 / 世界单位）；调整只需改此表并同步门禁 */
export const MODE_TRANSITION = {
  launchDuration: 0.62,
  launchHeight: 1.45,
  launchRowDelay: 0.018,
  dissolveDuration: 0.72,
  dissolveRowDelay: 0.014,
  siloDropDuration: 0.42,
  siloRowDelay: 0.075,
  siloDropHeight: 1.9,
  siloRows: 8,
  siloCols: 4
} as const;

export function tagTransitionTween(handle: any): void {
  if (handle) handle.tag = TRANSITION_TAG;
}

/** 阶段①：棋子退场。全部落定后回调进入阶段②。 */
export function playPieceExit(pieces: any[], isEndgame: boolean, onComplete: () => void): void {
  const list = pieces.filter(Boolean);
  if (!list.length) { onComplete(); return; }
  let pending = list.length;
  const done = () => { if (--pending === 0) onComplete(); };
  for (const mesh of list) {
    const cell = mesh.userData?.cell || {};
    const rank = cell.rank ?? 0;
    const file = cell.file ?? 0;
    if (isEndgame) {
      // 终局残存破败棋子：不飞起，原地部件级崩解消散（knockDist=0 禁沿盘面滑出）
      const h = animator.dissolvePiece(mesh, {
        duration: MODE_TRANSITION.dissolveDuration,
        delay: rank * MODE_TRANSITION.dissolveRowDelay + file * 0.004,
        knockDist: 0,
        lock: false,
        onComplete: () => { mesh.visible = false; done(); }
      });
      tagTransitionTween(h);
    } else {
      // 普通态：原地飞起并消隐（淡出用克隆材质，绝不污染共享模板材质）
      const baseY = mesh.position.y || 0;
      const baseScale = mesh.scale.clone();
      cloneMaterialsForFade(mesh);
      const h = animator.add({
        duration: MODE_TRANSITION.launchDuration,
        delay: rank * MODE_TRANSITION.launchRowDelay + file * 0.006,
        easing: Easing.easeInCubic,
        lock: false,
        onUpdate: (t: number) => {
          mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t;
          mesh.scale.copy(baseScale).multiplyScalar(Math.max(0.0001, 1 - t * 0.88));
          setTreeOpacity(mesh, Math.max(0, 1 - t * 1.05));
        },
        onComplete: () => { mesh.visible = false; setTreeOpacity(mesh, 0); done(); }
      });
      tagTransitionTween(h);
    }
  }
}

/** 阶段③：井盖逐排（rank 0..7）盖落到棋盘。全部落定后回调。 */
export function playSiloRowsDrop(batch: FlipSiloBatch | null, onComplete: () => void): void {
  if (!batch) { onComplete(); return; }
  batch.setDropAll(MODE_TRANSITION.siloDropHeight);
  let pending = MODE_TRANSITION.siloRows;
  const done = () => { if (--pending === 0) onComplete(); };
  for (let rank = 0; rank < MODE_TRANSITION.siloRows; rank++) {
    const h = animator.add({
      duration: MODE_TRANSITION.siloDropDuration,
      delay: rank * MODE_TRANSITION.siloRowDelay,
      easing: Easing.easeOutBounce,
      lock: false,
      onUpdate: (t: number) => {
        const y = MODE_TRANSITION.siloDropHeight * (1 - t);
        for (let file = 0; file < MODE_TRANSITION.siloCols; file++) batch.setDrop(file, rank, y);
      },
      onComplete: () => {
        for (let file = 0; file < MODE_TRANSITION.siloCols; file++) batch.setDrop(file, rank, 0);
        done();
      }
    });
    tagTransitionTween(h);
  }
}
