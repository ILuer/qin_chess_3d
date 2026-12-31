/**
 * xiangqiUndoConsensus.ts —— 象棋悔棋共识策略（A3：UndoConsensus 统一接口的象棋实现）
 *
 * 逐字等价迁移 main.ts handleUndoWire 原内联决策（undo-req / undo-ack）：
 *  - 请求：发件=本机 → halt；已有挂起 → 幂等忽略 / 双方同时请求对称撤回 / 已有请求 nack；
 *          基准不符或不可批准 → nack（带提示文案）；否则 present（交人工确认）。
 *  - 同意：无挂起 / 非本人请求 / 错误席位 / 基准或步数不一致 → halt；否则 apply。
 * 注册在模块加载时完成（modeId='xiangqi'）。
 */
import {
  registerUndoConsensus,
  type UndoConsensus,
  type UndoConsensusAckDecision,
  type UndoConsensusRequestDecision
} from './undoConsensus.ts';

const SELF_REQUEST_HALT = '收到自己发出的悔棋请求';
const BASIS_TOAST = '对方悔棋请求的时机与当前棋局不符，已拒绝';

export const xiangqiUndoConsensus: UndoConsensus = {
  modeId: 'xiangqi',
  planRequest(i): UndoConsensusRequestDecision {
    if (!i.hasState || !i.gameIndexOk) return { kind: 'ignore', reason: '无对局或局号不符' };
    if (i.requester === i.mySeat) return { kind: 'halt', reason: SELF_REQUEST_HALT };
    const p = i.pending;
    if (p) {
      if (p.requester === i.requester) return { kind: 'ignore', reason: '重发幂等' };
      if (p.requester === i.mySeat) {
        return { kind: 'cancel-both', reason: '双方同时请求', toast: '双方同时请求悔棋，已自动撤回，请稍后重试' };
      }
      return { kind: 'nack', reason: '已有悔棋请求' };
    }
    if (i.basisOk === false) return { kind: 'nack', reason: '回退基准不符', toast: BASIS_TOAST };
    if (i.approveOk === false) {
      const reason = i.approveReason || '已拒绝对方的悔棋请求';
      return { kind: 'nack', reason, toast: i.approveReason || '已拒绝对方的悔棋请求' };
    }
    return { kind: 'present', steps: i.steps };
  },
  planAck(i): UndoConsensusAckDecision {
    const p = i.pending;
    if (!p) return { kind: 'halt', reason: '收到未请求的悔棋同意' };
    if (p.requester !== i.mySeat || i.peer === null || i.from !== i.peer) {
      return { kind: 'halt', reason: '悔棋同意来自错误的座位' };
    }
    if (i.baseLen !== p.baseLen) return { kind: 'halt', reason: '悔棋回退基准不一致' };
    if (i.steps !== p.steps) return { kind: 'halt', reason: '悔棋回退步数不一致' };
    return { kind: 'apply' };
  }
};

registerUndoConsensus(xiangqiUndoConsensus);
