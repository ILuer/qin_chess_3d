/**
 * src/core/flip/undo.ts —— 悔棋下限（不跨越最近一次翻棋）
 *
 * 契约：docs/flip/01-模块契约.md §7
 * maxUndoSteps = actions.length − (lastFlipIndex + 1)
 * 🔴 flipNo 单调递增、不随悔棋回退；牌池不变。
 */
import type { FlipAction } from './state.ts';
import { registerUndoConsensus, type UndoConsensus } from '../undoConsensus.ts';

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

// ---------------------------------------------------------------------------
// A4/B1：联机悔棋共识纯策略（人工确认 + ack 绑定 pending + 先判可执行再 ack）
// ---------------------------------------------------------------------------

export interface FlipUndoPendingShape {
  requester: 'host' | 'guest';
  baseLen: number;
  steps: number;
}

export type FlipUndoReqDecision =
  | { kind: 'present'; steps: number }
  | { kind: 'nack'; reason: string }
  | { kind: 'ignore'; reason: string };

/**
 * 收到对端 `flip-undo-req` 的决策：
 *  - 先做下限/基准/可执行性预检，任何一项不过都 nack（绝不再「先 ack 后失败」造成双端分叉，B1）；
 *  - 通过后交给本地玩家人工确认（present），与象棋悔棋口径对齐（A4）。
 */
export function planFlipUndoRequest(i: {
  hasState: boolean;
  gameIndexOk: boolean;
  baseLen: number;
  steps: number;
  actions: readonly FlipAction[];
  pending: FlipUndoPendingShape | null;
  requester: 'host' | 'guest';
  executable: boolean;
}): FlipUndoReqDecision {
  if (!i.hasState || !i.gameIndexOk) return { kind: 'ignore', reason: '无对局或局号不符' };
  if (i.pending) {
    if (i.pending.requester === i.requester && i.pending.baseLen === i.baseLen && i.pending.steps === i.steps) {
      return { kind: 'ignore', reason: '重复请求（幂等）' };
    }
    return { kind: 'nack', reason: '已有悔棋请求处理中' };
  }
  if (i.baseLen !== i.actions.length) return { kind: 'nack', reason: '悔棋基准不符' };
  const floor = checkUndoFloor(i.actions, i.steps);
  if (!floor.ok) return { kind: 'nack', reason: floor.reason || '悔棋超出下限' };
  if (!i.executable) return { kind: 'nack', reason: '当前演出未结束，暂时不能悔棋' };
  return { kind: 'present', steps: i.steps };
}

export type FlipUndoAckDecision =
  | { kind: 'apply' }
  | { kind: 'ignore'; reason: string }
  | { kind: 'halt'; reason: string };

/**
 * 收到对端 `flip-undo-ack` 的决策：必须绑定「本端发起且仍在等的同基准请求」；
 * 同意后若本地无法执行回退（动画/基准/下限不满足）必须停局，绝不静默分叉（B1）。
 */
export function planFlipUndoAck(i: {
  pending: FlipUndoPendingShape | null;
  mySeat: 'host' | 'guest' | null;
  from: string;
  peer: 'host' | 'guest' | null;
  baseLen: number;
  steps: number;
  actions: readonly FlipAction[];
  executable: boolean;
}): FlipUndoAckDecision {
  if (!i.pending) return { kind: 'ignore', reason: '收到未请求的悔棋同意，已忽略' };
  if (i.mySeat === null || i.pending.requester !== i.mySeat) {
    return { kind: 'ignore', reason: '收到非本人请求的悔棋同意，已忽略' };
  }
  if (i.peer === null || i.from !== i.peer) return { kind: 'halt', reason: '悔棋同意来自错误的座位' };
  if (i.baseLen !== i.pending.baseLen || i.steps !== i.pending.steps) {
    return { kind: 'halt', reason: '悔棋同意与请求基准不一致' };
  }
  if (i.baseLen !== i.actions.length) return { kind: 'halt', reason: '悔棋基准与本地历史不符' };
  const floor = checkUndoFloor(i.actions, i.steps);
  if (!floor.ok) return { kind: 'halt', reason: floor.reason || '悔棋超出下限' };
  if (!i.executable) return { kind: 'halt', reason: '悔棋回退时本机仍在演出，状态无法收敛' };
  return { kind: 'apply' };
}

// ---------------------------------------------------------------------------
// A3：统一悔棋共识接口（UndoConsensus）的陷棋实现 —— 注册进查表（modeId='flip'）
// ---------------------------------------------------------------------------

export const flipUndoConsensus: UndoConsensus = {
  modeId: 'flip',
  planRequest: (i) => planFlipUndoRequest({
    hasState: i.hasState,
    gameIndexOk: i.gameIndexOk,
    baseLen: i.baseLen,
    steps: i.steps,
    actions: i.actions as readonly FlipAction[],
    pending: i.pending as FlipUndoPendingShape | null,
    requester: i.requester === 'guest' ? 'guest' : 'host',
    executable: i.executable
  }),
  planAck: (i) => planFlipUndoAck({
    pending: i.pending as FlipUndoPendingShape | null,
    mySeat: i.mySeat === 'host' || i.mySeat === 'guest' ? i.mySeat : null,
    from: i.from,
    peer: i.peer === 'host' || i.peer === 'guest' ? i.peer : null,
    baseLen: i.baseLen,
    steps: i.steps,
    actions: i.actions as readonly FlipAction[],
    executable: i.executable
  })
};
registerUndoConsensus(flipUndoConsensus);
