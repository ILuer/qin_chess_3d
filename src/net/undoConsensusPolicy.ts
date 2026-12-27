/**
 * undoConsensusPolicy.ts —— 悔棋协商纯决策（T-30 / 阶段 2a）
 *
 * 把 main.ts 中「谁发起 / 断连撤销 / 终局兜底 / 请求与再点撤回 / 超时自撤」的
 * 决策树外迁为纯函数：零 DOM / 零 three / 零 socket / 零全局状态。
 * 副作用（undoSend / armUndoTimer / netClearUndoPending / flipRuntime.cancelNegotiations /
 * hud.showToast / syncControls）仍留在 main.ts 同名薄壳内，严格逐字等价。
 *
 * 步数唯一真源仍为 canRequestUndo(gs, undoRequestCtx()) 的 gate.steps；
 * 本模块只接收调用方传入的判据结果，不另算回退步数。
 */
import type { Role } from './signaling.ts';
import type { Seat, UndoGateResult, UndoPending } from './match.ts';

export type UndoToastKind = 'info' | 'warn' | 'success' | 'error';

export interface UndoToastSpec {
  text: string;
  kind: UndoToastKind;
  duration: number;
}

/** 请求方判定只读 pending 真源，不另设 flag。 */
export function isSelfUndoRequester(
  p: UndoPending,
  modeRole: Role | null | undefined
): boolean {
  return p.requester === modeRole;
}

export interface AbortOnDisconnectInput {
  pending: UndoPending | null;
  hasFlipNeg: boolean;
  peerOpen: boolean;
  halted: boolean;
  modeRole: Role | null | undefined;
}

export interface AbortOnDisconnectPlan {
  shouldAct: boolean;
  sendCancel: boolean;
  clearPending: boolean;
  cancelFlipNeg: boolean;
  toast: UndoToastSpec | null;
}

/** 断连即撤回全部挂起协商（悔棋 + 玩法切换），防止「对方永远不答」导致浮层卡死与锁盘。 */
export function planAbortOnDisconnect(i: AbortOnDisconnectInput): AbortOnDisconnectPlan {
  const shouldAct = !!(i.pending || i.hasFlipNeg);
  return {
    shouldAct,
    sendCancel: !!(
      shouldAct && i.pending && isSelfUndoRequester(i.pending, i.modeRole) && i.peerOpen && !i.halted
    ),
    clearPending: shouldAct,
    cancelFlipNeg: shouldAct,
    toast: shouldAct ? { text: '连接中断，联机协商已自动撤销', kind: 'info', duration: 3 } : null
  };
}

export interface AbortOnGameOverInput {
  pending: UndoPending | null;
  peerOpen: boolean;
  halted: boolean;
  modeRole: Role | null | undefined;
}

export interface AbortOnGameOverPlan {
  sendCancel: boolean;
  clearPending: boolean;
}

/** 终局兜底：能发就补发撤回，随后一律清 pending 解锁。 */
export function planAbortOnGameOver(i: AbortOnGameOverInput): AbortOnGameOverPlan {
  return {
    sendCancel: !!(
      i.pending && isSelfUndoRequester(i.pending, i.modeRole) && i.peerOpen && !i.halted
    ),
    clearPending: !!i.pending
  };
}

export interface UndoRequestInput {
  modeRole: Role | null | undefined;
  hasMatchSession: boolean;
  hasController: boolean;
  hasHud: boolean;
  pending: UndoPending | null;
  peerOpen: boolean;
  ready: boolean;
  halted: boolean;
  disconnected: boolean;
  hasFlipNegotiation: boolean;
  /** 调用方传入 canRequestUndo(gs, undoRequestCtx()) 的结果；步数唯一真源 gate.steps */
  canRequestGate: UndoGateResult | null | undefined;
  baseLen: number;
}

export type UndoRequestDecision =
  | { kind: 'noop' }
  | { kind: 'toast'; toast: UndoToastSpec }
  | { kind: 'cancel'; baseLen: number; steps: number; toast: UndoToastSpec }
  | { kind: 'request'; requester: Seat; baseLen: number; steps: number; toast: UndoToastSpec };

const WARN_2_6 = (text: string): UndoToastSpec => ({ text, kind: 'warn', duration: 2.6 });

/** 按钮 / 快捷键统一入口的决策树：请求 → 挂起锁盘；再点 → 撤回。 */
export function planUndoRequest(i: UndoRequestInput): UndoRequestDecision {
  if (!i.hasMatchSession || !i.hasController || !i.hasHud) return { kind: 'noop' };
  if (i.modeRole !== 'host' && i.modeRole !== 'guest') return { kind: 'noop' };
  const role: Seat = i.modeRole;

  if (i.pending) {
    if (i.pending.requester !== role) {
      return { kind: 'toast', toast: WARN_2_6('对方已请求悔棋，请在弹出的浮层中答复') };
    }
    return {
      kind: 'cancel',
      baseLen: i.pending.baseLen,
      steps: i.pending.steps,
      toast: { text: '已撤回悔棋请求', kind: 'info', duration: 2.4 }
    };
  }
  if (!i.peerOpen || !i.ready || i.halted || i.disconnected) {
    return { kind: 'toast', toast: WARN_2_6('连接已断开，无法发起悔棋协商') };
  }
  if (i.hasFlipNegotiation) {
    return { kind: 'toast', toast: WARN_2_6('玩法切换协商中，请先完成或撤销') };
  }
  const gate = i.canRequestGate;
  if (!gate || !gate.ok) {
    return { kind: 'toast', toast: WARN_2_6(gate?.reason || '当前不能请求悔棋') };
  }
  const steps = gate.steps!;
  return {
    kind: 'request',
    requester: role,
    baseLen: i.baseLen,
    steps,
    toast: { text: `已请求退回 ${steps} 步，等待对方同意…`, kind: 'info', duration: 4 }
  };
}

export interface UndoTimerFiringInput {
  pending: UndoPending | null;
  modeRole: Role | null | undefined;
  halted: boolean;
}

export interface UndoTimerFiringPlan {
  selfRequester: boolean;
  sendCancel: boolean;
  toast: UndoToastSpec | null;
}

/** 无应答兜底：避免对端标签关闭 / 切后台后双方永久锁盘，到时自动撤回 / 解锁。 */
export function planUndoTimerFiring(i: UndoTimerFiringInput): UndoTimerFiringPlan {
  if (!i.pending) return { selfRequester: false, sendCancel: false, toast: null };
  const selfRequester = isSelfUndoRequester(i.pending, i.modeRole);
  return {
    selfRequester,
    sendCancel: !!(selfRequester && !i.halted),
    toast: {
      text: selfRequester ? '对方未应答，已自动撤回悔棋请求' : '对方悔棋请求超时，已自动解除',
      kind: 'info',
      duration: 3
    }
  };
}
