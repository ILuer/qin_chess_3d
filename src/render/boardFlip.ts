/**
 * src/render/boardFlip.ts —— 棋盘翻转转场（进入 / 退出「迷阵」共用）
 *
 * 契约：docs/flip/01-模块契约.md §12
 *   playBoardFlip(opts) -> void
 *   isBoardFlipping()  -> boolean
 *
 * 时序：holder 绕 X 轴 0 → +π/2；在 90° 边缘瞬间调 onMidpoint() 替换棋盘尺寸/设计，
 * 并在同一帧把 rotation.x 置为 -π/2（边缘视角尺寸不穿帮）；后半段 -π/2 → 0 落位。
 * 全程 animator.add({ lock:true }) 锁输入，时长缺省 TIMING.viewTween（不新增魔数）。
 */

import { animator, Easing } from './animator.ts';
import { TIMING } from '../core/constants.ts';

export interface BoardFlipOpts {
  holder: any;                            // 棋盘容器 Group（sceneSys.boardGroup）
  duration?: number;                      // 缺省 TIMING.viewTween
  onMidpoint: () => void;                 // 过 90° 边缘瞬间替换棋盘尺寸/设计
  onComplete?: () => void;
}

let _flipping = false;
let _handle: any = null;

/** 当前是否有棋盘翻转转场在跑 */
export function isBoardFlipping(): boolean {
  return _flipping;
}

/** 转场补间是否仍存活（区分「真在转」与「killAll / 世界时间冻结导致的假 flipping」） */
export function isBoardFlippingAlive(): boolean {
  return _flipping && !!_handle && !_handle.dead;
}

/**
 * animator.killAll(false) 会跳过 onComplete，_flipping 将永久为真 ⇒ 之后所有
 * switchMode/playBoardFlip 静默早退（「切换玩法无反应」）。重开/强制切玩法前先解锁。
 */
export function abortBoardFlip(): void {
  _flipping = false;
  _handle = null;
}

export function playBoardFlip(opts: BoardFlipOpts): void {
  if (_flipping || !opts || !opts.holder) return;
  const holder = opts.holder;
  const duration = opts.duration ?? TIMING.viewTween;
  let switched = false;
  let settled = false;

  const settle = (): void => {
    if (settled) return;
    settled = true;
    _flipping = false;
    _handle = null;
  };

  _flipping = true;
  holder.rotation.x = 0;

  _handle = animator.add({
    duration,
    lock: true,
    easing: Easing.easeInOutCubic,
    onUpdate: (t: number, raw: number): void => {
      if (settled) return;
      if (!switched && raw >= 0.5) {
        // 前半段终点：边缘视角（+π/2），此刻替换棋盘，再同帧改置 -π/2
        holder.rotation.x = Math.PI / 2;
        switched = true;
        try {
          opts.onMidpoint();
        } catch (e) {
          settle();
          throw e;
        }
        holder.rotation.x = -Math.PI / 2;     // 同帧改置 -π/2，后半段由此向 0 落位
      } else if (!switched) {
        holder.rotation.x = t * Math.PI;       // 0 → +π/2
      } else {
        holder.rotation.x = (t - 1) * Math.PI; // -π/2 → 0
      }
    },
    onComplete: (): void => {
      holder.rotation.x = 0;
      if (!switched) {
        switched = true;
        opts.onMidpoint();
      }
      settle();
      if (opts.onComplete) opts.onComplete();
    }
  });
  // 打标：共享舞台复位时保留转场补间，防后半段被 killAll 截断
  if (_handle) _handle.tag = 'board-flip';
}
