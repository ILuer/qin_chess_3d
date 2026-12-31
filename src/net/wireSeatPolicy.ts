/**
 * wireSeatPolicy.ts —— 象棋联机帧「发送方席位绑定」纯策略（深度分析 A1/A2/A3 修复）
 *
 * 威胁模型：P2P DataChannel 只证明「这帧来自对端连接」，帧内 `from` 只是 JSON 字符串。
 * 因此每条入站帧都必须核对：声明的发送席位 === 当前角色视角下的对端席位。
 *  - 本地是 host ⇒ 只接受 from==='guest'；
 *  - 本地是 guest ⇒ 只接受 from==='host'；
 *  - 本地是 spectator ⇒ 只接受 host/guest（由房主转发的公开帧），观众上行另行丢弃。
 * 声称自己席位 = 伪造（停局）；声称 spectator = 只读上行（忽略并提示，沿用既有文案）。
 *
 * 走法另须满足：发送方席位持有的颜色 === 当前行棋方（替对方走棋是 A2 的利用路径）。
 * 零 three / DOM / 入口依赖，供 check-wire-binding 门禁行为断言与注入式负样本。
 */
import { RED, BLACK } from '../core/constants.ts';
import type { Role } from './signaling.ts';

export type Seat = 'host' | 'guest';

export type WireSenderGate =
  | { action: 'accept' }
  | { action: 'ignore'; reason: string }
  | { action: 'halt'; reason: string };

/** 本地角色视角下的对端棋手席位；观众 / 未选角没有对端。 */
export function peerSeatOf(role: Role | null | undefined): Seat | null {
  return role === 'host' ? 'guest' : role === 'guest' ? 'host' : null;
}

/** 席位 → 棋子颜色（由执红座位派生，不采信帧内自报颜色）。 */
export function seatColorOfSeat(redSeat: Seat, seat: Role): string | null {
  if (seat !== 'host' && seat !== 'guest') return null;
  return seat === redSeat ? RED : BLACK;
}

/** 入站帧发送方席位门禁：唯一入口，先于任何路由/状态变更。 */
export function planWireSenderGate(
  wire: { t: string; from: Role },
  ctx: { modeRole: Role | null | undefined }
): WireSenderGate {
  if (wire.from === 'spectator') {
    // 观众上行：保持既有提示文案与「忽略」语义（不是停局）
    return { action: 'ignore', reason: 'spectator-readonly' };
  }
  if (ctx.modeRole === 'spectator') {
    // 观众收到的帧由房主转发，合法来源只有 host / guest
    if (wire.from === 'host' || wire.from === 'guest') return { action: 'accept' };
    return { action: 'ignore', reason: 'spectator-readonly' };
  }
  const peer = peerSeatOf(ctx.modeRole);
  if (!peer) return { action: 'halt', reason: '未在联机席位收到对局帧' };
  if (wire.from === peer) return { action: 'accept' };
  if (wire.from === ctx.modeRole) {
    return { action: 'halt', reason: '收到冒充本席位的伪造帧' };
  }
  return { action: 'ignore', reason: 'spectator-readonly' };
}

/**
 * A1/A2：按「已从帧中取出的声明席位」做发送方门禁（象棋帧与陷棋帧共用同一道门）。
 * declared === null 表示该帧无发送方字段（例：flip-public-state 仅房主扇出、仅观众接收），
 * 由调用方路由层另行限定接收角色，这里放行。
 */
export function planDeclaredSeatGate(
  declared: string | null,
  ctx: { modeRole: Role | null | undefined }
): WireSenderGate {
  if (declared === null) return { action: 'accept' };
  return planWireSenderGate({ t: '', from: declared as Role }, ctx);
}

/**
 * 走法发送方是否就是当前行棋方（A2）：发送方可写时，其席位颜色必须等于 sideToMove。
 * senderSeat 只能是已通过座位门禁的对端席位（旧版无 from 走法信封同样按对端席位判定）。
 */
export function isMoveSenderOnTurn(
  redSeat: Seat,
  sideToMove: string,
  senderSeat: Seat
): boolean {
  const color = seatColorOfSeat(redSeat, senderSeat);
  return color !== null && color === sideToMove;
}
