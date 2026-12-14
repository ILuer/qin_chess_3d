/**
 * room.ts —— 房间级邀请码（纯逻辑 / node 可跑）
 *
 * 设计边界：
 *  - 邀请码只描述「房间」，不含 SDP，可一人发多人、跨下一局复用，直到离开对局；
 *  - 真正建连仍是一对一：观众生成 join 请求，房主逐个回 join-answer（零第三方信令）；
 *  - 容量默认是建议值（10），不是硬上限：后续好友/群关系可自行做准入策略；
 *  - ext.graph 是未来社交域的扩展位：只放 scope / groupId / uid 引用，不放隐私材料。
 */
import {
  SignalError, SIG_VERSION, type SignalMessage,
  encodeSignalMessage, decodeSignalMessage
} from './signaling.ts';
import { bytesToHex } from './bin.ts';

/** 默认建议席位数；不是上限，房主与后续社交层都可覆盖。 */
export const DEFAULT_ROOM_CAPACITY = 10;
export const ROOM_SCOPES = ['open', 'friends', 'group'] as const;
export type RoomScope = typeof ROOM_SCOPES[number];

export interface RoomIdentityRef {
  uid: string;                 // 完整 32 hex UID，关系域唯一键
  uidShort?: string;           // 仅展示
  nickname?: string;
}

export interface RoomInviteView {
  roomId: string;
  host: Required<Pick<RoomIdentityRef, 'uid' | 'uidShort'>> & { nickname: string };
  gameIndex: number;
  capacity: number;            // 建议值，无硬上限
  scope: RoomScope;
  ext: Record<string, unknown>;
}

export interface CreateRoomInviteInput {
  roomId?: string;
  host: RoomIdentityRef;
  gameIndex: number;
  nickname?: string;
  capacity?: number;
  scope?: RoomScope;
  ext?: Record<string, unknown>;
}

type RandomSource = (len: number) => Uint8Array;
const defaultRandom: RandomSource = (len) => {
  const b = new Uint8Array(len);
  (globalThis.crypto as Crypto).getRandomValues(b);
  return b;
};

function isUid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
}

/** 房间 ID：128 bit 随机 hex；与对局 sessionId 解耦，跨下一局稳定。 */
export function createRoomId(rnd: RandomSource = defaultRandom): string {
  return bytesToHex(rnd(16));
}

/** host 生成房间邀请码（可群发；不含任何 SDP）。 */
export function createRoomInvite(input: CreateRoomInviteInput): string {
  if (!isUid(input.host.uid)) {
    throw new SignalError('INVALID_MESSAGE', '房主 UID 非法，无法生成房间邀请码');
  }
  const roomId = input.roomId && input.roomId.trim() ? input.roomId : createRoomId();
  const capacity = Number.isInteger(input.capacity) && (input.capacity as number) > 0
    ? input.capacity as number : DEFAULT_ROOM_CAPACITY;
  const scope = ROOM_SCOPES.includes(input.scope as RoomScope) ? input.scope as RoomScope : 'open';
  const uidShort = input.host.uidShort && input.host.uidShort.length <= 8
    ? input.host.uidShort : input.host.uid.slice(0, 8);
  const ext = { ...(input.ext || {}), graph: { ...((input.ext?.graph as object) || {}), scope } };

  const msg: SignalMessage = {
    v: SIG_VERSION,
    kind: 'invite',
    role: 'host',
    gameIndex: Number.isInteger(input.gameIndex) && input.gameIndex >= 1 ? input.gameIndex : 1,
    nickname: input.nickname || input.host.nickname || '房主',
    sessionId: roomId,
    sdp: '',
    roomId,
    capacity,
    uid: input.host.uid,
    uidShort,
    ext
  };
  return encodeSignalMessage(msg);
}

/** 观众粘贴邀请码：严格校验 kind / roomId / host uid，失败一律抛错不静默。 */
export function decodeRoomInvite(text: string): RoomInviteView {
  const msg = decodeSignalMessage(text);
  if (msg.kind !== 'invite' || msg.role !== 'host' || !msg.roomId || !isUid(msg.uid)) {
    throw new SignalError('INVALID_MESSAGE', '这不是有效的房间邀请码');
  }
  const graph = (msg.ext?.graph && typeof msg.ext.graph === 'object' && !Array.isArray(msg.ext.graph))
    ? msg.ext.graph as Record<string, unknown> : {};
  const scope = ROOM_SCOPES.includes(graph.scope as RoomScope) ? graph.scope as RoomScope : 'open';
  return {
    roomId: msg.roomId,
    host: {
      uid: msg.uid,
      uidShort: msg.uidShort || msg.uid.slice(0, 8),
      nickname: msg.nickname || '房主'
    },
    gameIndex: msg.gameIndex,
    capacity: msg.capacity && msg.capacity > 0 ? msg.capacity : DEFAULT_ROOM_CAPACITY,
    scope,
    ext: msg.ext || {}
  };
}

/** 供 UI/契约断言：从任意连接码只取房间 id（join/join-answer 也可用）。 */
export function roomIdOf(text: string): string | null {
  try {
    const msg = decodeSignalMessage(text);
    return msg.roomId || null;
  } catch (e) { return null; }
}
