/**
 * matchWireRouter.ts —— T-32 阶段 2a 联机收帧路由纯决策外迁（严格逐字等价）
 *
 * 把 main.ts onNetWire 中 switch(wire.t) 的纯判据抽成 planMatchWireRoute(wire, ctx)，
 * 返回 discriminated union；零 three / 零 DOM / 零入口依赖，不持有 net / gs / hud 快照。
 * 前置门禁（netMode / halted / controller / matchSession）、迷阵分流、legacy 走法兼容、
 * 解码失败提示与「观战席位只读」拒绝仍留在 main.ts 的 onNetWire 薄壳内；
 * handleMoveWire / applySnapshotWire / handleUndoWire / gs.resign / ms.recordGame /
 * hud.syncAll / onGameOver / netFanoutToSpectators / netExchangeScore / netHalt /
 * hud.showToast 等副作用一律留在调用方，严格保持原调用顺序与文案。
 */
import { RED, BLACK } from '../core/constants.ts';
import {
  ScoreDivergenceError, reconcileSnapshotRecords,
  type GameRecord,
  type MatchWire,
  type MovePayload,
  type Seat,
  type SessionSnapshot,
  type UndoWire
} from './match.ts';
import type { Role } from './signaling.ts';
import { shouldFanoutGuestWire } from './spectatorSync.ts';

/** MatchSession 的只读判据子集（真源实例可直接传入）。 */
export interface MatchWireSession {
  readonly gameIndex: number;
  sideToMove(): string;
  redSeat(): Seat;
  digest(): string;
  /** A-N1：本地已有战绩（可选：缺省=无对账基线，仅测试桩可省） */
  readonly records?: ReadonlyArray<GameRecord>;
}

export interface MatchWireToastSpec {
  text: string;
  kind: 'warn';
  /** 省略表示沿用 hud.showToast 的默认时长（逐字等价原「重连快照局号不符」调用） */
  duration?: number;
}

export interface MatchWireRouteCtx {
  readonly ms: MatchWireSession;
  readonly modeRole: Role | null | undefined;
  readonly halted: boolean;
  readonly gameOver: boolean;
  readonly undoPending: unknown;
  /** 可注入扇出判据；缺省复用 spectatorSync 的 shouldFanoutGuestWire */
  readonly fanoutGate?: (wireType: string, halted: boolean) => boolean;
}

export type MatchWireRoute =
  | { kind: 'ignore' }
  | { kind: 'toast'; toast: MatchWireToastSpec }
  | { kind: 'halt'; reason: string; code: 'DIVERGENCE' }
  | { kind: 'handle-move'; m: MovePayload; h: string; fanout: boolean }
  | { kind: 'apply-snapshot'; snapshot: SessionSnapshot }
  | { kind: 'adopt-next'; snapshot: SessionSnapshot }
  | { kind: 'handle-undo'; wire: UndoWire }
  | { kind: 'resign'; side: string; fanout: boolean; exchangeScore: true }
  | { kind: 'score-ok' };

/** 收帧分流纯决策：输入已解码的合法 MatchWire 与外部真源读数，输出可执行的副作用计划。 */
export function planMatchWireRoute(wire: MatchWire, ctx: MatchWireRouteCtx): MatchWireRoute {
  const ms = ctx.ms;
  const fanout = ctx.fanoutGate ?? shouldFanoutGuestWire;
  switch (wire.t) {
    case 'move': {
      if (wire.gameIndex !== ms.gameIndex) {
        return { kind: 'toast', toast: { text: '收到上一局走法，已忽略', kind: 'warn', duration: 2 } };
      }
      return { kind: 'handle-move', m: wire.m, h: wire.h, fanout: fanout(wire.t, ctx.halted) };
    }
    case 'session': {
      // A3：全量快照只有房主（权威局号/战绩持有者）可发；其他席位一律忽略
      if (wire.from !== 'host') return { kind: 'ignore' };
      // 观众无权威局号：房间邀请码可跨局复用，首帧快照就是局号真源。
      if (ctx.modeRole !== 'spectator' && wire.s.gameIndex !== ms.gameIndex) {
        return { kind: 'toast', toast: { text: '重连快照局号不符，已忽略', kind: 'warn' } };
      }
      // A-N1：非观战端采纳快照前必须与本地已有战绩逐局对账（多出/不一致 → 停局）
      if (ctx.modeRole !== 'spectator' && ms.records) {
        const rc = reconcileSnapshotRecords(ms.records, wire.s.records);
        if (!rc.ok) return { kind: 'halt', reason: `快照战绩对账失败：${rc.reason}`, code: 'DIVERGENCE' };
      }
      return { kind: 'apply-snapshot', snapshot: wire.s };
    }
    case 'next': {
      // A3：下一局只能由房主发起
      if (wire.from !== 'host') return { kind: 'ignore' };
      if (wire.s.gameIndex !== ms.gameIndex + 1) {
        return {
          kind: 'halt',
          reason: `下一局局号不连续（本地 ${ms.gameIndex} / 收到 ${wire.s.gameIndex}）`,
          code: 'DIVERGENCE'
        };
      }
      if (wire.s.save.moves.length !== 0
        || wire.s.sideToMove !== ms.sideToMove()
        || wire.s.expectedSideToMove !== ms.sideToMove()) {
        return { kind: 'halt', reason: '下一局快照的 sideToMove 与执红判定不符', code: 'DIVERGENCE' };
      }
      // A-N1：下一局快照同样先与本地已有战绩逐局对账（多出/不一致 → 停局；观战端走见证账本）
      if (ctx.modeRole !== 'spectator' && ms.records) {
        const rc = reconcileSnapshotRecords(ms.records, wire.s.records);
        if (!rc.ok) return { kind: 'halt', reason: `下一局快照战绩对账失败：${rc.reason}`, code: 'DIVERGENCE' };
      }
      return { kind: 'adopt-next', snapshot: wire.s };
    }
    case 'undo-req':
    case 'undo-ack':
    case 'undo-nack':
    case 'undo-cancel': {
      return { kind: 'handle-undo', wire };
    }
    case 'resign': {
      if (wire.gameIndex !== ms.gameIndex || ctx.gameOver) return { kind: 'ignore' };
      if (wire.from !== 'host' && wire.from !== 'guest') return { kind: 'ignore' };
      // 认输方颜色由对端席位派生，不采信帧内可伪造的 side（C4）
      const side = ms.redSeat() === wire.from ? RED : BLACK;
      if (wire.side !== side) return { kind: 'ignore' };
      if (ctx.undoPending) {
        return { kind: 'halt', reason: '悔棋请求期间收到认输消息', code: 'DIVERGENCE' };
      }
      return { kind: 'resign', side, fanout: fanout(wire.t, ctx.halted), exchangeScore: true };
    }
    case 'score': {
      if (wire.gameIndex !== ms.gameIndex) return { kind: 'ignore' };
      try {
        if (wire.digest !== ms.digest()) throw new ScoreDivergenceError(ms.digest(), wire.digest);
      } catch (e) {
        return { kind: 'halt', reason: (e as Error).message || '战绩分叉', code: 'DIVERGENCE' };
      }
      return { kind: 'score-ok' };
    }
  }
}
