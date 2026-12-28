/**
 * modeSwitchPolicy.ts —— 玩法切换 / 卡死转场自愈纯决策（阶段 2 / T-26）
 *
 * 从 flipRuntime.ts 的 recoverStuckTransition / switchMode / requestModeSwitch 抽出；
 * 零 three / DOM 依赖，使「同玩法点击＝重新开局」「转场残留标志自愈」
 * 「联机协商前置门禁」成为可注入坏依赖验证的行为契约。
 */

import type { GameModeId } from '../defaultMode.ts';

/** 功能菜单「玩法」按钮的目标玩法：当前陷棋则切回象棋，反之切陷棋 */
export function nextModeFromActive(active: boolean): GameModeId {
  return active ? 'xiangqi' : 'flip';
}

/** 卡死转场自愈：补间已被 killAll / worldDt=0 冻结时清 _flipping 与 transitioning */
export function planTransitionRecovery(input: {
  transitioning: boolean;
  boardFlipping: boolean;
  boardFlippingAlive: boolean;
  boardFoldAlive: boolean;
}): { abortBoardFlip: boolean; clearTransitioning: boolean } {
  const abortBoardFlip = input.boardFlipping && !input.boardFlippingAlive;
  // abortBoardFlip() 会把 _flipping 清零，故随后 !isBoardFlipping() 为真
  const clearTransitioning = input.transitioning
    && (!input.boardFlipping || abortBoardFlip)
    && !input.boardFoldAlive;
  return { abortBoardFlip, clearTransitioning };
}

/** 同玩法再点「玩法」＝重新开局，不得静默无响应 */
export function isSameModeRestart(wantFlip: boolean, active: boolean): boolean {
  return wantFlip === active;
}

/** 联机态发起玩法协商的前置门禁（观战席 / 断链 / 悔棋协商中均不可） */
export function canProposeModeSwitch(input: {
  linkAlive: boolean;
  undoPending: boolean;
  mySeat: string | null;
}): { ok: boolean; reason?: string } {
  if (!input.linkAlive) return { ok: false, reason: '连接已断开，无法发起玩法协商' };
  if (input.undoPending) return { ok: false, reason: '悔棋协商中，请先完成或撤销' };
  if (input.mySeat === null) return { ok: false, reason: '观战席不可发起玩法切换' };
  return { ok: true };
}

/** 真转场进行中防重入；switchMode 在进入前须先强杀残留 board-flip */
export function shouldReenterSwitch(transitioning: boolean): boolean {
  return !transitioning;
}
