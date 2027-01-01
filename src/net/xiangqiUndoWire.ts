/**
 * xiangqiUndoWire.ts —— 象棋悔棋帧分派状态机（A9/G3：main.ts handleUndoWire 外迁 + 行为可测）
 *
 * 四路悔棋帧（undo-req / undo-ack / undo-nack / undo-cancel）的完整控制流：
 *   - 观众：只跟随「与已见证 undo-req 同基准」的 ack；伪造/乱序 ack 一律拒绝（C4）。
 *   - 棋手：请求预检走 UndoConsensus.planRequest（代价：被拒帧不得扇出）；同意校验走 planAck；
 *     校验通过之后才 fanout 给观众（C4：先校验后扇出）。
 *   - 人工确认：收到 undo-req 只挂起 pending + 弹确认浮层，本地同意/拒绝由浮层回调触发。
 *
 * 纯状态机：零 DOM / 零 three / 零入口依赖；所有副作用经 deps 注入（同一真源 net.undoPending /
 * net.spectatorUndo 由调用方读取与回写）。main.ts 仅保留依赖装配薄壳。
 */
import type { UndoWire, Seat } from './match.ts';
import { undoConsensusFor } from '../core/undoConsensus.ts';

export interface UndoPendingShape {
  requester: Seat;
  baseLen: number;
  steps: number;
}

/** C4：观众端最近见证的 undo-req 基准（仅同基准 ack 允许回退） */
export interface SpectatorUndoWitness {
  from: Seat;
  baseLen: number;
  steps: number;
}

export interface XiangqiUndoWireDeps {
  /** 当前玩法 id（只有象棋/回退默认策略由本处理器消费；陷棋自持路线走 flipRuntime） */
  activeModeId(): string;
  /** net.matchSession?.gameIndex ?? null */
  gameIndex(): number | null;
  isHalted(): boolean;
  modeRole(): 'host' | 'guest' | 'spectator' | null;
  undoPending(): UndoPendingShape | null;
  setUndoPending(p: UndoPendingShape): void;
  clearUndoPending(): void;
  spectatorUndo(): SpectatorUndoWitness | null;
  setSpectatorUndo(w: SpectatorUndoWitness | null): void;
  /** verifyUndoBasis(gs, baseLen) */
  verifyBasis(baseLen: number): boolean;
  /** canApproveUndo(gs, steps, undoRequestCtx()) */
  canApprove(steps: number): { ok: boolean; reason?: string };
  /** gs.moveNumber */
  moveNumber(): number;
  showToast(text: string, kind: 'warn' | 'info' | 'success' | 'error', duration?: number): void;
  showUndoRequest(req: { requesterName: string; steps: number; turn: number; onAccept(): void; onReject(): void }): void;
  hideUndoRequest(): void;
  completeUndo(baseLen: number, steps: number): void;
  halt(reason: string, code: 'DIVERGENCE'): void;
  fanout(text: string): void;
  /** undoSend：返回是否已成功发出 */
  sendUndo(t: 'undo-ack' | 'undo-nack' | 'undo-cancel', baseLen: number, steps: number, reason?: string): boolean;
  armUndoTimer(): void;
  seatOwnerName(seat: Seat): string;
  otherSeat(seat: Seat): Seat;
  syncControls(): void;
}

/** 绑定依赖生成悔棋帧处理器 `(wire, text) => void`（handleUndoWire 的等价实现）。 */
export function createXiangqiUndoWireHandler(d: XiangqiUndoWireDeps): (wire: UndoWire, text: string) => void {
  return (wire: UndoWire, text: string): void => {
    // A3：悔棋共识统一查表（UndoConsensus）—— 象棋策略由本函数消费；陷棋等自持玩法经同一接口在运行时处理
    const consensus = undoConsensusFor(d.activeModeId());
    if (!consensus || consensus.modeId !== 'xiangqi') return;
    const gi = d.gameIndex();
    if (gi === null || d.isHalted()) return;
    if (wire.gameIndex !== gi) {
      d.showToast('收到上一局的悔棋消息，已忽略', 'warn', 2);
      return;
    }
    // ── C4：观众端只跟随「与已见证 undo-req 同基准」的 ack；其余一律忽略 ─────────
    // 此前观众对任意 undo-ack 直接 netCompleteUndo，一句伪造/乱序的 ack 即可把观众盘面单方面退回。
    if (d.modeRole() === 'spectator') {
      switch (wire.t) {
        case 'undo-req':
          if (wire.from !== 'host' && wire.from !== 'guest') return;
          d.setSpectatorUndo({ from: wire.from, baseLen: wire.baseLen, steps: wire.steps });
          return;
        case 'undo-ack': {
          const sp = d.spectatorUndo();
          if (!sp || sp.baseLen !== wire.baseLen || sp.steps !== wire.steps
            || (wire.from !== 'host' && wire.from !== 'guest') || wire.from === sp.from) {
            d.showToast('收到无对应请求的悔棋同意，已忽略', 'warn', 2);
            return;
          }
          d.setSpectatorUndo(null);
          d.completeUndo(wire.baseLen, wire.steps);
          return;
        }
        case 'undo-nack':
        case 'undo-cancel':
          d.setSpectatorUndo(null);
          return;
        default:
          return;
      }
    }
    const p = d.undoPending();
    switch (wire.t) {
      case 'undo-req': {
        // A3：请求预检决策统一走 UndoConsensus.planRequest（象棋策略=xiangqiUndoConsensus，行为与旧内联逐字等价）
        const basisOk = d.verifyBasis(wire.baseLen);
        // 批准方只判"能否安全批准"，不要求自己走过——对方可能一步未走却有权同意。
        // steps 一律采用请求方发来的 wire.steps：双方座位不同，各自算 undoTargetFor
        // 会得到不同步数，绝不能各算各的。
        const approve = basisOk ? d.canApprove(wire.steps) : { ok: false, reason: '' };
        const dReq = consensus.planRequest({
          hasState: true, gameIndexOk: true, baseLen: wire.baseLen, steps: wire.steps,
          actions: [], pending: p, requester: wire.from, mySeat: d.modeRole(), executable: true,
          basisOk, approveOk: basisOk ? approve.ok : true, approveReason: approve.ok ? '' : (approve.reason || '')
        });
        if (dReq.kind === 'ignore') return;
        if (dReq.kind === 'halt') { d.halt(dReq.reason, 'DIVERGENCE'); return; }
        if (dReq.kind === 'cancel-both') {
          // 双方同时请求：对称撤回，不比先后，避免出现两个基准
          d.sendUndo('undo-cancel', p!.baseLen, p!.steps, dReq.reason);
          d.clearUndoPending();
          d.showToast(dReq.toast, 'info', 3);
          return;
        }
        if (dReq.kind === 'nack') {
          d.sendUndo('undo-nack', wire.baseLen, wire.steps, dReq.reason);
          if (dReq.toast) d.showToast(dReq.toast, 'warn', 3);
          return;
        }
        // C4：校验全部通过后才扇出给观众（此前在验证前扇出，伪造/被拒帧会直达观众）
        d.fanout(text);
        d.setUndoPending({ requester: wire.from as Seat, baseLen: wire.baseLen, steps: wire.steps });
        d.armUndoTimer();
        d.showUndoRequest({
          requesterName: d.seatOwnerName(wire.from as Seat),
          steps: wire.steps,
          turn: d.moveNumber(),
          onAccept: () => {
            const cur = d.undoPending();
            d.hideUndoRequest();
            if (!cur || cur.requester !== wire.from || cur.baseLen !== wire.baseLen || cur.steps !== wire.steps) return;
            if (d.sendUndo('undo-ack', cur.baseLen, cur.steps)) d.completeUndo(cur.baseLen, cur.steps);
          },
          onReject: () => {
            const cur = d.undoPending();
            d.hideUndoRequest();
            if (!cur || cur.requester !== wire.from) return;
            if (d.sendUndo('undo-nack', cur.baseLen, cur.steps, '对方拒绝')) {
              d.clearUndoPending();
              d.showToast('已拒绝对方的悔棋请求', 'info', 2.4);
            }
          }
        });
        d.syncControls();
        return;
      }
      case 'undo-ack': {
        // A3：同意校验统一走 UndoConsensus.planAck（无挂起/非本人请求/错席/基准或步数不符 → halt）
        const dAck = consensus.planAck({
          pending: p, mySeat: d.modeRole(), from: wire.from,
          peer: p ? d.otherSeat(p.requester) : null, baseLen: wire.baseLen, steps: wire.steps,
          actions: [], executable: true
        });
        if (dAck.kind === 'ignore') return;
        if (dAck.kind === 'halt') { d.halt(dAck.reason, 'DIVERGENCE'); return; }
        d.fanout(text);   // C4：仅已通过校验的 ack 才转发给观众
        d.completeUndo(p!.baseLen, p!.steps);
        return;
      }
      case 'undo-nack': {
        if (!p || p.requester !== d.modeRole() || wire.from !== d.otherSeat(p.requester)) {
          d.halt('悔棋拒绝来自错误的座位', 'DIVERGENCE'); return;
        }
        d.fanout(text);
        d.clearUndoPending();
        d.showToast('对方拒绝悔棋', 'warn', 2.6);
        return;
      }
      case 'undo-cancel': {
        d.fanout(text);   // C4：撤回帧转发给观众，用于清掉其见证的挂起请求
        if (!p || p.requester !== wire.from) {
          d.showToast('对方已撤回请求', 'info', 2.2);
          return;
        }
        d.clearUndoPending();
        d.showToast('对方已撤回悔棋请求', 'info', 2.6);
        return;
      }
    }
  };
}
