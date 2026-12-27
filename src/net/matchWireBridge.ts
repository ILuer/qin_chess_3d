/**
 * matchWireBridge.ts —— T-31 阶段 2a 联机出帧桥外迁（严格逐字等价）
 *
 * 把 main.ts 中三个出帧函数（netExchangeScore / undoSend / doNetNextGameXiangqi）
 * 的线协议构造与发送副作用外迁到 net 层；零 three / 零 DOM / 零入口依赖，
 * 不持有 net / gs / hud 快照——全部通过 deps getter 实时读取主入口的可变局部，
 * fanout / nextGame 复位 / netHalt 由调用方以回调注入，保证表现层不写逻辑状态。
 *
 * 同步导出三个纯帧构造器（buildScoreWire / buildUndoWire / buildNextWire）供门禁断言。
 */
import {
  encodeMatchWire,
  type MatchSession,
  type UndoWire,
  type UndoWireType
} from './match.ts';
import type { Role } from './signaling.ts';
import type { GameState } from '../core/gameState.ts';

/** 结构化 peer 契约（不 import 入口的 NetPeer） */
export interface MatchWirePeer {
  send(text: string): unknown;
}

/** 结构化 net 契约（getter 返回的是同一个可变对象引用，属性在调用时实时读取） */
export interface MatchWireNet {
  readonly modeRole: Role | null;
  readonly peer: MatchWirePeer | null;
  readonly halted: boolean;
  readonly matchSession: MatchSession | null;
  lastScoreDigest: string | null;
}

export interface MatchWireBridgeDeps {
  getNet(): MatchWireNet;
  getGs(): GameState;
  /** 跟随 main.ts 可变 hud 局部；桥本身不读写 HUD，表现层副作用仍留在调用方 */
  getHud(): unknown;
  fanoutSpectators(text: string): void;
  startNextGameLocal(): void;
  netHalt(reason: string): void;
}

export interface MatchWireBridge {
  exchangeScore(): void;
  sendUndo(t: UndoWireType, baseLen: number, steps: number, reason?: string): boolean;
  nextGameXiangqi(): void;
}

/** 终局双方交换计数摘要帧；digest 唯一真源 ms.digest()（可传已算好的同值避免重复计算）。 */
export function buildScoreWire(
  ms: MatchSession,
  modeRole: Role | null | undefined,
  digest: string = ms.digest()
): string {
  return encodeMatchWire({
    t: 'score', digest, gameIndex: ms.gameIndex, from: modeRole as Role
  });
}

/** 悔棋帧只发基准+步数，不携带任何棋盘；空 reason 按原逻辑省略字段。 */
export function buildUndoWire(
  ms: MatchSession,
  modeRole: Role | null | undefined,
  t: UndoWireType,
  baseLen: number,
  steps: number,
  reason?: string
): string {
  const from = modeRole as Role;
  const wire: UndoWire = reason
    ? { t, gameIndex: ms.gameIndex, baseLen, steps, from, reason }
    : { t, gameIndex: ms.gameIndex, baseLen, steps, from };
  return encodeMatchWire(wire);
}

/** 下一局帧：ms.buildSnapshot(gs) 权威快照，from 恒 'host'。 */
export function buildNextWire(ms: MatchSession, gs: GameState): string {
  return encodeMatchWire({ t: 'next', s: ms.buildSnapshot(gs), from: 'host' });
}

/** 构造联机出帧桥；deps 全部是 getter/回调，跟随 main.ts 的可变局部。 */
export function createMatchWireBridge(deps: MatchWireBridgeDeps): MatchWireBridge {
  /** 终局双方交换计数摘要；不一致即「战绩分叉」停局，绝不取一方为准。 */
  function exchangeScore(): void {
    const net = deps.getNet();
    const ms = net.matchSession;
    if (!ms || !net.peer) return;
    const digest = ms.digest();
    net.lastScoreDigest = digest;
    const text = buildScoreWire(ms, net.modeRole, digest);
    net.peer.send(text);
    deps.fanoutSpectators(text);
  }

  /** 悔棋帧只发基准+步数，不携带任何棋盘；观众收到的同一份文本由房主转发。 */
  function sendUndo(t: UndoWireType, baseLen: number, steps: number, reason?: string): boolean {
    const net = deps.getNet();
    const ms = net.matchSession;
    if (!ms || !net.peer || net.halted) return false;
    if (net.modeRole !== 'host' && net.modeRole !== 'guest') return false;
    const text = buildUndoWire(ms, net.modeRole, t, baseLen, steps, reason);
    if (!net.peer.send(text)) {
      deps.netHalt('悔棋消息发送失败，连接可能已断开');
      return false;
    }
    deps.fanoutSpectators(text);
    return true;
  }

  /** 象棋联机下一局：唯一真源 nextGame() → 正确 sideToMove 重开 → 广播新快照 */
  function nextGameXiangqi(): void {
    const net = deps.getNet();
    const ms = net.matchSession;
    if (!ms) return;
    ms.nextGame();             // 🔴 唯一递增点
    deps.startNextGameLocal(); // sideToMove 从 ms.sideToMove() 派生
    const text = buildNextWire(ms, deps.getGs());
    net.peer?.send(text);
    deps.fanoutSpectators(text);
  }

  return { exchangeScore, sendUndo, nextGameXiangqi };
}
