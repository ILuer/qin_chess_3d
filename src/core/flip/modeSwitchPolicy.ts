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

/** 收到 mode-propose 帧：仅「对局进行中」拒绝，终局 / 局间 / 未开局允许协商 */
export function canAcceptModeProposal(input: { isNetGameInProgress: boolean }): boolean {
  return !input.isNetGameInProgress;
}

/** G-03b：切玩法接线组的可注入纯决策（组合自愈 / 防重入 / 同玩法重开 / 坐标与提示层 / 规则） */
export interface SwitchModeInput {
  transitioning: boolean;
  boardFlipping: boolean;
  boardFlippingAlive: boolean;
  boardFoldAlive: boolean;
  wantFlip: boolean;
  active: boolean;
}

export interface SwitchModePlan {
  recover: { abortBoardFlip: boolean; clearTransitioning: boolean };
  allowEnter: boolean;
  sameModeRestart: boolean;
  clearBusy: boolean;
  resetCoordMapper: boolean;
  hintLayer: { lift: number; order: number } | null;
  ruleMode: 'flip' | 'xiangqi';
  reuseXiangqiCache: boolean;
  restartTarget: 'resetLocalGame' | 'resetXiangqiBoard';
}

export function planSwitchMode(input: SwitchModeInput): SwitchModePlan {
  const recover = planTransitionRecovery(input);
  // recoverStuckTransition 先清 transitioning，随后 switchMode 才做防重入判定
  const allowEnter = shouldReenterSwitch(input.transitioning && !recover.clearTransitioning);
  const sameModeRestart = isSameModeRestart(input.wantFlip, input.active);
  const restartTarget = input.wantFlip ? 'resetLocalGame' : 'resetXiangqiBoard';
  return {
    recover,
    allowEnter,
    sameModeRestart,
    clearBusy: true,
    resetCoordMapper: !input.wantFlip,
    hintLayer: input.wantFlip ? { lift: 0.068, order: 4 } : null,
    ruleMode: input.wantFlip ? 'flip' : 'xiangqi',
    reuseXiangqiCache: !input.wantFlip,
    restartTarget
  };
}

/** G-03b：卡死转场自愈的薄执行壳（abortBoardFlip 注入，供门禁以坏依赖验证） */
export function runStuckTransitionRecovery(
  rt: { transitioning: boolean; hooks?: any },
  input: { boardFlipping: boolean; boardFlippingAlive: boolean; boardFoldAlive: boolean },
  deps: { abortBoardFlip(): void }
): { abortBoardFlip: boolean; clearTransitioning: boolean } {
  const plan = planTransitionRecovery({ transitioning: rt.transitioning, ...input });
  if (plan.abortBoardFlip) deps.abortBoardFlip();
  if (plan.clearTransitioning) {
    rt.transitioning = false;
    rt.hooks?.getInput()?.setEnabled?.(true);
  }
  return plan;
}

/**
 * L3 解耦契约：玩法「状态装配」与「转场演出」正交。
 * immediate=true（入房/房间契约同步）只做同步装配，不锁输入、不挂跳过提示、不播补间，
 * 且必须挂载目标棋盘；在途演出不得拒绝立即装配（forceClearTransitioning）。
 */
export function planModeSwitchPresentation(input: {
  immediate: boolean;
  transitioning: boolean;
}): {
  forceClearTransitioning: boolean;
  lockInput: boolean;
  attachSkipHint: boolean;
  playTweens: boolean;
  mustMountBoard: boolean;
} {
  const immediate = !!input.immediate;
  return {
    forceClearTransitioning: immediate,
    lockInput: !immediate,
    attachSkipHint: !immediate,
    playTweens: !immediate,
    mustMountBoard: true
  };
}

/**
 * 目标棋盘唯一挂载点：animated 与 immediate 两条路径必须都经此函数挂回 holder，
 * 杜绝「立即装配丢弃 onMidpoint 返回值导致空棋盘」（L3 回归）。
 */
export function mountTargetBoard(holder: { add(o: any): void }, board: any): any {
  if (!board) return board;
  board.scale?.set(1, 1, 1);
  holder.add(board);
  return board;
}

/** G-03b：进入陷棋的接线三件套（规则 / 4×8 坐标覆写 / 提示层抬升），依赖全注入 */
export function applyEnterFlipWiring(deps: {
  setRuleMode(mode: 'flip'): void;
  setCoordMapper(fn: (file: number, rank: number) => { x: number; z: number }): void;
  flipToWorld(file: number, rank: number): { x: number; z: number };
  setHintLayer(lift: number, order: number): void;
}): { lift: number; order: number } {
  deps.setRuleMode('flip');
  deps.setCoordMapper(deps.flipToWorld);
  deps.setHintLayer(0.068, 4);
  return { lift: 0.068, order: 4 };
}
