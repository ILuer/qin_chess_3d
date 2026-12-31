/**
 * undoConsensus.ts —— 悔棋共识统一契约（A3：象棋 / 陷棋 / 未来第 N 玩法共用一套协商接口 + 查表）
 *
 * 背景：此前象棋悔棋共识散落 net/undoConsensusPolicy + main.handleUndoWire 内联分支，
 *       陷棋又在 core/flip/undo.ts 平行写了一套 planFlipUndoRequest/planFlipUndoAck —— 两套协议各改各的。
 * 现在：每种玩法实现一份 `UndoConsensus { modeId, planRequest, planAck }` 并注册进本表；
 *       主程/运行时只按当前玩法 id 取策略调用（`undoConsensusFor(modeId)`），新增玩法只需注册策略，
 *       共用控制流零改动。
 * 边界：纯逻辑（零 three / DOM / net 线协议 import）；输入用结构化字段，便于门禁注入正/负样本。
 */

export interface UndoConsensusPendingShape {
  requester: string;
  baseLen: number;
  steps: number;
}

/** 收到对端悔棋请求（undo-req）时的决策输入 */
export interface UndoConsensusRequestInput {
  hasState: boolean;
  gameIndexOk: boolean;
  baseLen: number;
  steps: number;
  /** 玩法历史动作序列（陷棋用于自算下限；象棋不使用） */
  actions: readonly unknown[];
  pending: UndoConsensusPendingShape | null;
  /** 发件席位 */
  requester: string;
  /** 本机席位（观众/未入座为 null） */
  mySeat: string | null;
  /** 本端此刻是否可执行回退（动画/演出中为 false） */
  executable: boolean;
  /** 规则前置校验（象棋=verifyUndoBasis+canApproveUndo 结果；缺省视为通过） */
  basisOk?: boolean;
  approveOk?: boolean;
  approveReason?: string;
}

export type UndoConsensusRequestDecision =
  | { kind: 'present'; steps: number }
  | { kind: 'nack'; reason: string; toast?: string }
  | { kind: 'ignore'; reason: string }
  | { kind: 'halt'; reason: string }
  | { kind: 'cancel-both'; reason: string; toast: string };

/** 收到对端对同意（undo-ack）时的决策输入 */
export interface UndoConsensusAckInput {
  pending: UndoConsensusPendingShape | null;
  mySeat: string | null;
  from: string;
  peer: string | null;
  baseLen: number;
  steps: number;
  actions: readonly unknown[];
  executable: boolean;
}

export type UndoConsensusAckDecision =
  | { kind: 'apply' }
  | { kind: 'ignore'; reason: string }
  | { kind: 'halt'; reason: string };

export interface UndoConsensus {
  readonly modeId: string;
  planRequest(i: UndoConsensusRequestInput): UndoConsensusRequestDecision;
  planAck(i: UndoConsensusAckInput): UndoConsensusAckDecision;
}

const table = new Map<string, UndoConsensus>();

/** 注册一种玩法的悔棋共识策略（幂等：同 modeId 同实现重复注册无害；异实现覆盖报错） */
export function registerUndoConsensus(c: UndoConsensus): void {
  if (!c || typeof c.modeId !== 'string' || !c.modeId) throw new Error('UndoConsensus 缺少 modeId');
  if (typeof c.planRequest !== 'function' || typeof c.planAck !== 'function') {
    throw new Error(`UndoConsensus(${c.modeId}) 缺少 planRequest/planAck`);
  }
  const prev = table.get(c.modeId);
  if (prev && prev !== c) throw new Error(`UndoConsensus 重复注册: ${c.modeId}`);
  table.set(c.modeId, c);
}

/** 按玩法 id 查悔棋共识策略；未注册回退默认玩法（xiangqi）策略，都没有返回 null */
export function undoConsensusFor(modeId: string | null | undefined, fallback = 'xiangqi'): UndoConsensus | null {
  if (typeof modeId === 'string' && table.has(modeId)) return table.get(modeId)!;
  return table.get(fallback) ?? null;
}

/** 已注册的玩法 id 列表（诊断/门禁用） */
export function registeredUndoConsensusModes(): string[] {
  return Array.from(table.keys());
}

/** 仅测试/门禁用：清空注册表（避免污染后续用例） */
export function resetUndoConsensusRegistry(): void {
  table.clear();
}
