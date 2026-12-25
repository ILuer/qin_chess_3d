/**
 * boardFold.ts —— 棋盘「收缩 / 延伸」转场（象棋 ↔ 陷棋）
 *
 * 象棋 → 陷棋：9.70×10.70 象棋台面沿 XZ 机械收缩至 4.70×8.70（陷棋台面尺寸），
 *   盘面线/河字/朱漆外框等纹样随收缩渐隐；换盘后陷棋 4×8 格线渐显，再落井盖。
 *   红边随台面整体缩放并渐隐渐显，不再有折页/地下导轨突现问题。
 * 陷棋 → 象棋：陷棋盘面渐隐 → 换回象棋台面以收缩态起步 → 向外延伸至全尺寸，
 *   同时象棋线/河字/红框渐显。
 *
 * 补间全程打 'board-fold' 标签，转场期 sharedStage 复位保留、主动切玩法强杀。
 */
import { animator, Easing, restoreMaterials } from './animator.ts';
import { XIANGQI_TOP_W, XIANGQI_TOP_D } from './boardMesh.ts';
import { FLIP_TOP_W, FLIP_TOP_D } from './flipBoardMesh.ts';

export const FOLD_TAG = 'board-fold';
export const FOLD_TIMING = {
  shrinkDuration: 0.78,
  extendDuration: 0.78,
  gridFadeDuration: 0.34
} as const;

/** 收缩目标比例：象棋台面 → 陷棋台面 */
export const SHRINK_SX = FLIP_TOP_W / XIANGQI_TOP_W;
export const SHRINK_SZ = FLIP_TOP_D / XIANGQI_TOP_D;

let activeTweens = 0;
export function abortBoardFold(): void { activeTweens = 0; }
/** 真转场进行中（补间仍存活） */
export function isBoardFoldAlive(): boolean { return activeTweens > 0; }

function tag(t: any): any {
  if (t) { t.tag = FOLD_TAG; activeTweens++; }
  return t;
}

/** 盘面纹样（格线 / 河字 / 朱漆框 / 鎏金角），不含木质台面与侧壁 */
function surfaceMeshes(board: any): any[] {
  const out: any[] = [];
  board?.traverse?.((o: any) => {
    if (!o || !o.isMesh || !o.material) return;
    if (/top|side/i.test(o.name || '')) return;   // 保留木质台面实体不透明
    out.push(o);
  });
  return out;
}

function prepareFade(meshes: any[]): Array<{ mesh: any; orig: any }> {
  const backup: Array<{ mesh: any; orig: any }> = [];
  for (const o of meshes) {
    const orig = o.material;
    const c = orig.clone();
    c.transparent = true; c.depthWrite = false; c.opacity = 1;
    o.material = c;
    backup.push({ mesh: o, orig });
  }
  return backup;
}

function setFade(meshes: any[], v: number): void {
  const op = Math.min(1, Math.max(0, v));
  for (const o of meshes) {
    const ms = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of ms) if (m) m.opacity = op;
  }
}

/** 阶段②（象棋→陷棋）：台面整体收缩 + 盘面纹样渐隐 → 换盘 → 陷棋格线渐显 */
export function playBoardContractTransition(opts: {
  holder: any;
  oldBoard: any;
  onMidpoint: () => any;
  onComplete: () => void;
}): void {
  const { holder, oldBoard, onMidpoint, onComplete } = opts;
  abortBoardFold();
  const surfaces = surfaceMeshes(oldBoard);
  const backup = prepareFade(surfaces);
  tag(animator.add({
    duration: FOLD_TIMING.shrinkDuration,
    easing: Easing.easeInOutCubic,
    lock: false,
    onUpdate: (t: number) => {
      oldBoard.scale.set(1 + (SHRINK_SX - 1) * t, 1, 1 + (SHRINK_SZ - 1) * t);
      setFade(surfaces, t <= 0.25 ? 1 : 1 - (t - 0.25) / 0.75);
    },
    onComplete: () => {
      restoreMaterials(backup);
      const newBoard = onMidpoint();
      holder.add(newBoard);
      const newSurfaces = surfaceMeshes(newBoard);
      const nb = prepareFade(newSurfaces);
      setFade(newSurfaces, 0);
      activeTweens = 0;
      tag(animator.add({
        duration: FOLD_TIMING.gridFadeDuration,
        easing: Easing.easeOutCubic,
        lock: false,
        onUpdate: (t: number) => setFade(newSurfaces, t),
        onComplete: () => { restoreMaterials(nb); activeTweens = 0; onComplete(); }
      }));
    }
  }));
}

/** 逆向（陷棋→象棋）：陷棋纹样渐隐 → 换回象棋台面 → 向外延伸 + 象棋纹样渐显 */
export function playBoardExpandTransition(opts: {
  holder: any;
  sourceBoard: any;
  onMidpoint: () => any;
  onComplete: () => void;
}): void {
  const { holder, onMidpoint, onComplete } = opts;
  abortBoardFold();
  const oldBoard = holder.children.find((c: any) => c.name === 'flipBoard') || holder.children[0];
  const oldSurfaces = surfaceMeshes(oldBoard);
  const ob = prepareFade(oldSurfaces);
  tag(animator.add({
    duration: FOLD_TIMING.gridFadeDuration,
    easing: Easing.easeOutCubic,
    lock: false,
    onUpdate: (t: number) => setFade(oldSurfaces, 1 - t),
    onComplete: () => {
      restoreMaterials(ob);
      const newBoard = onMidpoint();
      holder.add(newBoard);
      newBoard.scale.set(SHRINK_SX, 1, SHRINK_SZ);
      const newSurfaces = surfaceMeshes(newBoard);
      const nb = prepareFade(newSurfaces);
      setFade(newSurfaces, 0);
      activeTweens = 0;
      tag(animator.add({
        duration: FOLD_TIMING.extendDuration,
        easing: Easing.easeInOutCubic,
        lock: false,
        onUpdate: (t: number) => {
          newBoard.scale.set(SHRINK_SX + (1 - SHRINK_SX) * t, 1, SHRINK_SZ + (1 - SHRINK_SZ) * t);
          setFade(newSurfaces, Math.min(1, t / 0.75));
        },
        onComplete: () => {
          restoreMaterials(nb);
          newBoard.scale.set(1, 1, 1);
          activeTweens = 0;
          onComplete();
        }
      }));
    }
  }));
}
