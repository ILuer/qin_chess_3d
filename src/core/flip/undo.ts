/**
 * src/core/flip/undo.ts —— 悔棋下限（不跨越最近一次翻棋）
 *
 * 契约：docs/flip/01-模块契约.md §7
 * maxUndoSteps = actions.length − (lastFlipIndex + 1)
 * 🔴 flipNo 单调递增、不随悔棋回退；牌池不变。
 */
import type { FlipAction } from './state.ts';

/** 最近一次翻棋在 actions 中的下标；不存在返回 -1 */
export function lastFlipIndex(actions: readonly FlipAction[]): number {
  for (let i = actions.length - 1; i >= 0; i--) {
    if (actions[i]?.kind === 'flip') return i;
  }
  return -1;
}

/** 最多可悔步数＝最近一次翻棋之后发生的动作数 */
export function maxUndoSteps(actions: readonly FlipAction[]): number {
  return actions.length - (lastFlipIndex(actions) + 1);
}

/** 校验 steps 是否落在悔棋下限内 */
export function checkUndoFloor(
  actions: readonly FlipAction[], steps: number
): { ok: boolean; maxSteps: number; reason?: string } {
  const maxSteps = maxUndoSteps(actions);
  if (!Number.isInteger(steps) || steps < 0) {
    return { ok: false, maxSteps, reason: '悔棋步数必须为非负整数' };
  }
  if (steps > maxSteps) {
    return {
      ok: false, maxSteps,
      reason: '最近一步是翻棋，不能悔棋——翻棋结果不可撤回（不可跨越翻棋）'
    };
  }
  return { ok: true, maxSteps };
}
