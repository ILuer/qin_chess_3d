/**
 * signaling.ts —— P2P 1v1 信令状态机 + SDP 连接码纯文本编解码（纯逻辑层）。
 *
 * 分层纪律（knowledge/02 §2/§3）：
 *  - 不 import Three.js、不碰 DOM；RTCPeerConnection 只在 createPeerConnection/watchIce
 *    函数体内惰性引用，因此本模块可在 node 下直接 import 跑断言。
 *  - 对外只暴露语义事件（net:signaling-state / net:connected / net:disconnected /
 *    net:error），不写 GameState 或任何全局状态。
 *  - WebRTC 收发是薄适配；状态机与编解码是纯逻辑，两者解耦。
 *
 * 零费铁律：只用浏览器原生 RTCPeerConnection + 公共免费 STUN；无 TURN、无服务器、无部署件。
 * 连不通统一落到 failed 态 + 明确错误码，供 T-002 的 UI 提示换网络。
 */

import { createSignalVerifier, signSignalMessage, type SignalSigner } from './signalSignature.ts';

// ---------------------------------------------------------------------------
// 类型与常量（会在代码里定义，注释只写"为什么"，不写会漂移的数字）
// ---------------------------------------------------------------------------

export type Role = 'host' | 'guest' | 'spectator';

export type SigState =
  | 'idle'
  | 'offerReady'
  | 'offerReceived'
  | 'answerReady'
  | 'joinOfferReady'      // 观众：已生成加入请求（SDP offer）
  | 'joinAnswerReady'     // 房主：已生成给该观众的回执（SDP answer）
  | 'joinAnswerReceived'  // 观众：已收到房主回执，等 ICE
  | 'connected'
  | 'disconnected'
  | 'failed';

export type SigAction =
  | 'createOffer'
  | 'acceptOffer'
  | 'createAnswer'
  | 'acceptAnswer'
  | 'createJoinOffer'
  | 'acceptJoinOffer'
  | 'createJoinAnswer'
  | 'acceptJoinAnswer'
  | 'markConnected'
  | 'drop';

export type SignalErrorCode =
  | 'NO_WEBRTC'
  | 'NO_IPV6'
  | 'ICE_FAILED'
  | 'SDP_FAILED'
  | 'PEER_CLOSED'
  | 'INVALID_MESSAGE'
  | 'ILLEGAL_TRANSITION'
  | 'DIVERGENCE';

/** v1=legacy offer/answer；v2=房间邀请码/加入请求/回执（兼容读 v1）。 */
export const SIG_VERSION = 2;
export const SIG_LEGACY_VERSION = 1;
/** 连接码文本前缀：让 UI 能可靠辨认"这是一段 Qin 信令码"，也防误贴普通文本。 */
export const CODE_PREFIX = 'QINSIG1.';
/** 会话级起始值；执红轮换的真源在 match.ts 的 MatchSession，这里只是连接码默认镜像。 */
export const DEFAULT_GAME_INDEX = 1;

/** 昵称上限与过滤表：值只在代码定义，允许重名（不做唯一性校验）。 */
const NICKNAME_MAX_LEN = 24;
const NICKNAME_BLOCKLIST: ReadonlyArray<string> = ['广告', '赌博', '外挂'];

/**
 * 公共免费 STUN 池（全 stun: / 无 TURN / 无账号 / 无付费）；顺序即回退顺序。
 *
 * 选源依据（2026-11/12 两处独立实测，10 次 Binding Request 视角）：
 *  - stun.chat.bilibili.com：国内唯一稳定且最快（~45ms，4/5），置顶为国内主节点。
 *  - stun.cloudflare.com：国际主（~165ms，官方声明免费无限制，含 :53 备用端口）。
 *  - stun.l.google.com / stun1：国际备（~170ms，大陆时通时不通）。
 *  - stun.antisip.com：国际备（5/5 稳定，~210ms）。
 *
 * 🔴 已移除的历史死节点（实测 0/5，勿重新加入）：
 *  - stun.miwifi.com（小米）：2026 实测已失效。
 *  - stun.qq.com / stun.hitv.com（芒果TV）：解析但不响应。
 *
 * 为什么不做运行时测速：STUN 走裸 UDP，浏览器 JS 无法直接发 Binding Request 测 RTT
 * （ICE agent 内部探测不可从页面读取），故 STUN 用此静态国内优先目录；
 * 可对 broker（WSS CONNECT→CONNACK）做真实测速择优，见 serviceProbe.ts。
 *
 * 强制 IPv6 后 srflx(IPv4) 会被本地 SDP 过滤剔除，STUN 主要退回连通性探测角色，
 * 保留少量高可用节点即可，避免 ICE 收集阶段被死节点拖长。
 */
export const STUN_SERVERS: ReadonlyArray<string> = [
  'stun:stun.chat.bilibili.com:3478', // 国内主：最快最稳（~45ms）
  'stun:stun.cloudflare.com:3478',    // 国际主：官方免费无限制
  'stun:stun.cloudflare.com:53',      // :53 备用端口（部分网络仅放行 53）
  'stun:stun.l.google.com:19302',     // 国际备
  'stun:stun1.l.google.com:19302',    // 国际备
  'stun:stun.antisip.com:3478'        // 国际备：5/5 稳定
];

/**
 * STUN 回退游标：只对「显式重试」计数；浏览器 ICE agent 首次建连仍一次拿到全池并行探测。
 * 池耗尽即给出明确错误态，绝不静默停在最后一个地址。
 */
export class StunPool {
  readonly servers: ReadonlyArray<string>;
  /** 首次建连已用全池并行探测，故显式回退从第 2 个地址开始。 */
  private cursor = 1;

  constructor(servers: ReadonlyArray<string> = STUN_SERVERS) {
    if (!servers.length) throw new SignalError('ICE_FAILED', 'STUN 池为空');
    this.servers = servers;
  }

  get attempted(): number { return this.cursor; }
  get exhausted(): boolean { return this.cursor >= this.servers.length; }
  current(): string { return this.servers[Math.min(this.cursor, this.servers.length - 1)]!; }

  /** 切到下一个地址并返回；耗尽返回 null（调用方给明确错误态）。 */
  next(): string | null {
    if (this.exhausted) return null;
    const url = this.servers[this.cursor]!;
    this.cursor++;
    return url;
  }

  /** 把某个地址提到探测队首，供 NetPeer 重建 PC 时保证「下一个先试」。 */
  rotateToFirst(url: string): ReadonlyArray<string> {
    const i = this.servers.indexOf(url);
    if (i <= 0) return this.servers;
    return [url, ...this.servers.slice(0, i), ...this.servers.slice(i + 1)];
  }
}

/**
 * 连接码的结构化消息。v1 只有 offer/answer；v2 增加房间邀请码链路。
 * roomId / uid / ext 为未来好友、群关系预留：只存引用与作用域，不存隐私材料。
 */
export interface SignalMessage {
  v: number;
  kind: 'offer' | 'answer' | 'invite' | 'join' | 'join-answer';
  role: Role;
  gameIndex: number;
  nickname: string;
  sessionId: string;
  sdp: string;
  /** invite/join/join-answer 的房间标识；invite 时与 sessionId 同值。 */
  roomId?: string;
  /** 建议席位数（默认 10，非硬上限）。 */
  capacity?: number;
  /** 稳定身份引用：完整 uid + 显示短码；未来好友/群关系以 uid 为唯一键。 */
  uid?: string;
  uidShort?: string;
  /** S6：握手帧签名（ML-DSA-65）：签名公钥 / 签名值 / 时间戳 / 每会话递增序号（base64url） */
  signPk?: string;
  sig?: string;
  ts?: number;
  seq?: number;
  /** B-N1：握手帧与房间密钥（roomSecret）绑定的 HMAC（证明发帧者持有链接里的房间密钥） */
  roomMac?: string;
  /** 预留扩展位：ext.graph.scope = open|friends|group；解析时只做 JSON 白名单化。 */
  ext?: Record<string, unknown>;
}

/**
 * 公共信令自动帧的状态门禁（纯函数，main.ts 与门禁共用）。
 *
 * 🔴 为什么需要：公共 broker 上的 retained 旧帧、重连残留、重复投递会把「过期帧」
 * 送进自动握手。若不看状态就 acceptAnswerCode，状态机在 idle 收到 answer 会抛
 * IllegalTransitionError（曾导致快速房间建连失败）。本函数把「帧是否应被当前
 * 会话处理」收敛成一条可独立断言的规则——正常握手帧绝不会落在这些组合上。
 *
 * @param msg 解码后的信令帧
 * @param role 本端角色
 * @param state 本端 SignalingSession.state
 * @param sessionId 本端会话 id（仅用于校验 host 收到的 answer）
 * @param gameIndex 本端局号（仅用于校验 host 收到的 answer）
 * @param roomId 当前房间号（room-kind 帧按房间作用域校验）
 * @returns true=可交给状态机；false=旧帧/重复帧/异会话，静默丢弃
 *
 * 🔴 配对语义不能一刀切：guest/spectator 在 idle 时还没有对端会话，
 * acceptOffer/acceptJoinOffer 会把帧里的 sid/g 继承为本端会话真源。
 * 若此时先拿本地随机 sid 去比对 offer，正常首帧会被误判「过期」丢弃
 * （实测客人已连上 broker、收到 offer，却永远停在 signal-connecting）。
 * 只有已建立会话的 host 收到 answer 时才做 sid/g 严格配对。
 */
export function shouldHandleAutoFrame(
  msg: SignalMessage,
  role: Role,
  state: SigState,
  sessionId: string,
  gameIndex: number,
  roomId?: string | null
): boolean {
  if (role === 'host') {
    // 房主只接受 answer，且必须处于已发 offer 的状态；idle 收到的一定是旧帧。
    if (msg.kind === 'answer') {
      if (msg.sessionId !== sessionId || msg.gameIndex !== gameIndex) return false;
      return state === 'offerReady' || state === 'connected';
    }
    // 观众加入请求是房间作用域帧：sid 是观众的，不能拿 host 的 sid 比。
    if (msg.kind === 'join') return !!roomId && msg.roomId === roomId;
    return false;
  }
  /** 断线/失败后重走握手：与 ANSWERER_STATES 的 acceptOffer 合法态保持一致。 */
  const canReacceptOffer = state === 'idle' || state === 'disconnected' || state === 'failed';
  if (role === 'guest') {
    return msg.kind === 'offer' && canReacceptOffer;
  }
  if (role === 'spectator') {
    if (msg.kind === 'offer') return canReacceptOffer;
    // 观战回执必须一对一绑定：同房间 + 同会话（本观众的 sessionId）+ 已发出加入请求。
    // 多观众经公共信令同时加入时，各观众都会收到全部 join-answer 帧；不校验 sid 会让
    // B 误收 A 的回执（setRemoteDescription 用错 answer → 观战永久连不上）。
    if (msg.kind === 'join-answer') {
      return !!roomId && msg.roomId === roomId && msg.sessionId === sessionId && state === 'joinOfferReady';
    }
    return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class SignalError extends Error {
  readonly code: SignalErrorCode;

  constructor(code: SignalErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'SignalError';
  }
}

export class IllegalTransitionError extends SignalError {
  constructor(role: Role, from: SigState, action: SigAction) {
    super('ILLEGAL_TRANSITION', `非法信令迁移：role=${role} state=${from} action=${action}`);
    this.name = 'IllegalTransitionError';
  }
}

// ---------------------------------------------------------------------------
// 昵称清洗 / 消息规范化
// ---------------------------------------------------------------------------

export function sanitizeNickname(raw: unknown): string {
  let s = typeof raw === 'string' ? raw : '';
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  for (const word of NICKNAME_BLOCKLIST) {
    if (word && s.includes(word)) s = s.split(word).join('*'.repeat(word.length));
  }
  return s.slice(0, NICKNAME_MAX_LEN);
}

const MESSAGE_KINDS: ReadonlyArray<string> = ['offer', 'answer', 'invite', 'join', 'join-answer'];
const ROOM_KINDS: ReadonlyArray<string> = ['invite', 'join', 'join-answer'];

/** ext 只过 JSON 一层，防原型污染/函数注入；未来关系域字段在此保持可演进。 */
function normalizeExt(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  try { return JSON.parse(JSON.stringify(raw)) as Record<string, unknown>; }
  catch (e) { return undefined; }
}

/** 校验并重建消息（固定字段顺序，保证 文本→消息 往返字段全等）。 */
function normalizeMessage(raw: unknown): SignalMessage {
  if (!raw || typeof raw !== 'object') {
    throw new SignalError('INVALID_MESSAGE', '信令消息不是对象');
  }
  const r = raw as Record<string, unknown>;
  const v = Number(r.v);
  if (v !== SIG_VERSION && v !== SIG_LEGACY_VERSION) {
    throw new SignalError('INVALID_MESSAGE', '信令版本不匹配');
  }
  const kind = r.kind;
  if (typeof kind !== 'string' || !MESSAGE_KINDS.includes(kind)) {
    throw new SignalError('INVALID_MESSAGE', 'kind 非法');
  }
  // v1 永远只表示老 offer/answer；房间链路必须 v2，避免老端误读。
  if (v === SIG_LEGACY_VERSION && ROOM_KINDS.includes(kind)) {
    throw new SignalError('INVALID_MESSAGE', '房间码需要 v2');
  }
  if (r.role !== 'host' && r.role !== 'guest' && r.role !== 'spectator') {
    throw new SignalError('INVALID_MESSAGE', 'role 非法');
  }
  if (!Number.isInteger(r.gameIndex) || (r.gameIndex as number) < 1) {
    throw new SignalError('INVALID_MESSAGE', 'gameIndex 非法');
  }
  if (typeof r.sessionId !== 'string' || !r.sessionId.trim()) {
    throw new SignalError('INVALID_MESSAGE', 'sessionId 非法');
  }
  const sdp = typeof r.sdp === 'string' ? r.sdp : '';
  // invite 只是房间描述，不携带 SDP；其余三类必须有 SDP。
  if (!ROOM_KINDS.includes(kind) || kind !== 'invite') {
    if (!sdp.trim()) throw new SignalError('INVALID_MESSAGE', 'sdp 非法');
  }
  const roomId = typeof r.roomId === 'string' && r.roomId.trim() ? r.roomId : undefined;
  if (ROOM_KINDS.includes(kind) && !roomId) {
    throw new SignalError('INVALID_MESSAGE', 'roomId 非法');
  }
  const capacity = Number.isInteger(r.capacity) && (r.capacity as number) > 0
    ? r.capacity as number : undefined;
  const uid = typeof r.uid === 'string' && /^[0-9a-f]{32}$/.test(r.uid) ? r.uid : undefined;
  const uidShort = typeof r.uidShort === 'string' && r.uidShort.length <= 8 ? r.uidShort : undefined;
  // S6：签名字段有界（防超长帧进入 ML-DSA 验签）；ts/seq 可选（无签名旧帧保持兼容字段缺省）
  const signPk = typeof r.signPk === 'string' && r.signPk && r.signPk.length <= 8192 ? r.signPk : undefined;
  const sig = typeof r.sig === 'string' && r.sig && r.sig.length <= 8192 ? r.sig : undefined;
  const roomMac = typeof r.roomMac === 'string' && r.roomMac && r.roomMac.length <= 256 ? r.roomMac : undefined;
  const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) && r.ts >= 0 ? r.ts : undefined;
  const seq = typeof r.seq === 'number' && Number.isInteger(r.seq) && r.seq >= 0 ? r.seq : undefined;
  const ext = normalizeExt(r.ext);

  return {
    v,
    kind: kind as SignalMessage['kind'],
    role: r.role,
    gameIndex: r.gameIndex as number,
    nickname: sanitizeNickname(r.nickname),
    sessionId: r.sessionId,
    sdp,
    ...(roomId ? { roomId } : {}),
    ...(capacity ? { capacity } : {}),
    ...(uid ? { uid } : {}),
    ...(uidShort ? { uidShort } : {}),
    ...(signPk ? { signPk } : {}),
    ...(sig ? { sig } : {}),
    ...(roomMac ? { roomMac } : {}),
    ...(ts !== undefined ? { ts } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(ext ? { ext } : {})
  };
}

// ---------------------------------------------------------------------------
// 剪贴板安全的 base64url（浏览器 / node 同构，只用 TextEncoder + btoa/atob）
// ---------------------------------------------------------------------------

function utf8Encode(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (b64.length % 4)) % 4;
  const bin = atob(b64 + '='.repeat(pad));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 消息 → 纯文本码（可整段粘贴，UTF-8 昵称安全）。 */
export function encodeSignalMessage(m: SignalMessage): string {
  const clean = normalizeMessage(m);
  return CODE_PREFIX + bytesToBase64Url(utf8Encode(JSON.stringify(clean)));
}

/** 纯文本码 → 消息；坏码抛 SignalError('INVALID_MESSAGE')，绝不静默。 */
export function decodeSignalMessage(text: string): SignalMessage {
  const t = String(text ?? '').trim();
  if (!t.startsWith(CODE_PREFIX)) throw new SignalError('INVALID_MESSAGE', '连接码前缀不对');
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(base64UrlToBytes(t.slice(CODE_PREFIX.length))));
  } catch (e) {
    throw new SignalError('INVALID_MESSAGE', '连接码无法解析');
  }
  return normalizeMessage(parsed);
}

/** UI 粘贴框快速判定，不做业务动作。 */
export function isSignalText(text: string): boolean {
  try { decodeSignalMessage(text); return true; } catch (e) { return false; }
}

function newSessionId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `s-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

// ---------------------------------------------------------------------------
// 显式迁移表：三角色各自独立，非法迁移一律抛错而非静默忽略
// ---------------------------------------------------------------------------

type TransitionTable = Record<Role, Partial<Record<SigState, Partial<Record<SigAction, SigState>>>>>;

/** 只需收 answer 的一方（guest / 老 spectator）走同一条 offer→answer 握手。 */
const ANSWERER_STATES: Partial<Record<SigState, Partial<Record<SigAction, SigState>>>> = {
  idle: { acceptOffer: 'offerReceived' },
  offerReceived: { createAnswer: 'answerReady' },
  answerReady: { markConnected: 'connected' },
  connected: { drop: 'disconnected' },
  // 断线重连：重新走一次握手，而不是直接复活连接
  disconnected: { acceptOffer: 'offerReceived' },
  // ICE 全池失败也允许换 STUN 后重走握手（错误态不变成永久死锁）
  failed: { acceptOffer: 'offerReceived' }
};

/** 观众改走「邀请码 → 加入请求 → 房主回执」；老 offer→answer 仍保留兼容。 */
const SPECTATOR_STATES: Partial<Record<SigState, Partial<Record<SigAction, SigState>>>> = {
  ...ANSWERER_STATES,
  idle: { ...ANSWERER_STATES.idle, createJoinOffer: 'joinOfferReady' },
  joinOfferReady: { acceptJoinAnswer: 'joinAnswerReceived' },
  joinAnswerReceived: { markConnected: 'connected' }
};

const TRANSITIONS: TransitionTable = {
  host: {
    idle: { createOffer: 'offerReady', acceptJoinOffer: 'offerReceived' },
    offerReady: { acceptAnswer: 'connected' },
    // 房间链路：收观众加入请求 → 出回执 → ICE 连通
    offerReceived: { createJoinAnswer: 'joinAnswerReady' },
    joinAnswerReady: { markConnected: 'connected' },
    connected: { drop: 'disconnected' },
    disconnected: { createOffer: 'offerReady' },
    failed: { createOffer: 'offerReady' }
  },
  guest: ANSWERER_STATES,
  spectator: SPECTATOR_STATES
};

export type SignalEvent =
  | 'net:signaling-state'
  | 'net:connected'
  | 'net:disconnected'
  | 'net:error';

export interface SessionStateView {
  role: Role;
  state: SigState;
  error: SignalErrorCode | null;
  errorDetail: string;
  gameIndex: number;
  nickname: string;
  sessionId: string;
  roomId: string | null;
  uid: string | null;
  localCode: string | null;
}

export class SignalingSession {
  readonly role: Role;
  state: SigState = 'idle';
  error: SignalErrorCode | null = null;
  errorDetail = '';
  gameIndex: number;
  nickname: string;
  sessionId: string;
  roomId: string | null;
  uid: string | null;
  localCode: string | null = null;
  remoteMessage: SignalMessage | null = null;

  private localMessage: SignalMessage | null = null;
  private listeners = new Map<SignalEvent, Set<(payload: unknown) => void>>();
  /** S6：握手帧签名者（身份密钥或一次性房间密钥；null=不签，仅测试/旧兼容） */
  private readonly signer: SignalSigner | null;
  /** S6：是否强制要求对方帧带有效签名（旧版 v1 链接可降级为 false） */
  private readonly requireSignature: boolean;
  private readonly verifier = createSignalVerifier();
  private sigSeq = 0;
  /** B-N1：房间临时密钥（有链接/快速房间时非空；null=手动码/legacy 且不做绑定校验） */
  private _roomSecret: string | null;
  /** B-N1：是否强制对端帧带 roomMac（观战邀请码 / 信令失败转手动码置 false：对端无 roomSecret） */
  private _roomMacRequired: boolean;

  constructor(opts: {
    role: Role;
    gameIndex?: number;
    nickname?: string;
    sessionId?: string;
    roomId?: string;
    uid?: string;
    signer?: SignalSigner | null;
    requireSignature?: boolean;
    /** B-N1：握手帧房间密钥绑定；可由主程在密钥就绪/轮换后经 setRoomSecret 更新 */
    roomSecret?: string | null;
    /** B-N1：是否强制对端带 roomMac（缺省 true；邀请码观众会话与手动码降级置 false） */
    roomMacRequired?: boolean;
  }) {
    if (opts.role !== 'host' && opts.role !== 'guest' && opts.role !== 'spectator') {
      throw new SignalError('INVALID_MESSAGE', '未知角色');
    }
    this.role = opts.role;
    this.gameIndex = Number.isInteger(opts.gameIndex) && (opts.gameIndex as number) >= 1
      ? opts.gameIndex as number : DEFAULT_GAME_INDEX;
    this.nickname = sanitizeNickname(opts.nickname ?? '玩家');
    this.sessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim()
      ? opts.sessionId : newSessionId();
    this.roomId = typeof opts.roomId === 'string' && opts.roomId.trim() ? opts.roomId : null;
    this.uid = typeof opts.uid === 'string' && /^[0-9a-f]{32}$/.test(opts.uid) ? opts.uid : null;
    this.signer = opts.signer ?? null;
    this.requireSignature = opts.requireSignature ?? (opts.signer != null);
    this._roomSecret = typeof opts.roomSecret === 'string' && opts.roomSecret ? opts.roomSecret : null;
    this._roomMacRequired = opts.roomMacRequired !== false;
  }

  /** B-N1：设置是否强制对端帧带 roomMac（false 时允许缺省，但带了仍必须正确） */
  setRoomMacRequired(req: boolean): void { this._roomMacRequired = !!req; }

  /** B-N1：查询当前是否强制要求对端带 roomMac（重连新会话继承用） */
  isRoomMacRequired(): boolean { return this._roomMacRequired; }

  /** B-N1：更新房间密钥（快速房间生成/链接入房/每局轮换后由主程同步）；null 表示无密钥不绑定 */
  setRoomSecret(sec: string | null): void {
    const next = typeof sec === 'string' && sec ? sec : null;
    if (next === this._roomSecret) return;
    this._roomSecret = next;
    this.refreshLocalCodeWithSecret();
  }

  /**
   * B-N1 时序修复：快速房间下 offer 先于 roomSecret 生成（netBegin 即出码，quickRoom 才建密钥）——
   * 密钥到位后必须重签已缓存的本地握手码（新 seq + 重算 roomMac），否则对端持链接密钥验签必拒。
   */
  private refreshLocalCodeWithSecret(): void {
    if (!this.localMessage || !this.signer) return;
    this.sigSeq += 1;
    const resigned = signSignalMessage(this.localMessage as any, this.signer, Date.now(), this.sigSeq, this._roomSecret) as SignalMessage;
    this.localMessage = resigned;
    this.localCode = encodeSignalMessage(resigned);
  }

  /** S6：给将要发出的握手帧附加签名（无 signer 原样返回；seq 单调递增） */
  private signOutgoing(msg: SignalMessage): SignalMessage {
    if (!this.signer) return msg;
    this.sigSeq += 1;
    return signSignalMessage(msg as any, this.signer, Date.now(), this.sigSeq, this._roomSecret) as SignalMessage;
  }

  /** S6：校验入站握手帧签名；失败抛 INVALID_MESSAGE（调用方 catch 后拒绝，不推进状态） */
  private verifyIncoming(msg: SignalMessage): void {
    const vr = this.verifier.verify(msg, { requireSignature: this.requireSignature, roomSecret: this.requireSignature ? this._roomSecret : null, roomMacRequired: this._roomMacRequired });
    if (!vr.ok) throw new SignalError('INVALID_MESSAGE', vr.reason || '信令帧签名校验失败');
  }

  // —— 语义事件（对外唯一出口） ——

  on(evt: SignalEvent, cb: (payload: unknown) => void): () => void {
    let set = this.listeners.get(evt);
    if (!set) { set = new Set(); this.listeners.set(evt, set); }
    set.add(cb);
    return () => { set?.delete(cb); };
  }

  private emit(evt: SignalEvent, payload: unknown): void {
    const set = this.listeners.get(evt);
    if (!set) return;
    for (const cb of Array.from(set)) {
      try { cb(payload); } catch (e) { console.error(`[net:signaling] 监听器 ${evt} 抛错`, e); }
    }
  }

  view(): SessionStateView {
    return {
      role: this.role,
      state: this.state,
      error: this.error,
      errorDetail: this.errorDetail,
      gameIndex: this.gameIndex,
      nickname: this.nickname,
      sessionId: this.sessionId,
      roomId: this.roomId,
      uid: this.uid,
      localCode: this.localCode
    };
  }

  private transition(action: SigAction, to: SigState): void {
    const allowed = TRANSITIONS[this.role][this.state]?.[action];
    if (allowed !== to) throw new IllegalTransitionError(this.role, this.state, action);
    this.state = to;
    this.error = null;
    this.errorDetail = '';
    this.emit('net:signaling-state', this.view());
    if (to === 'connected') this.emit('net:connected', { role: this.role, gameIndex: this.gameIndex });
    if (to === 'disconnected') this.emit('net:disconnected', { role: this.role });
  }

  // —— 握手动作 ——

  /**
   * host：生成 offer 码（sdp 由薄适配层传入；纯逻辑测试可传桩串）。
   *
   * 幂等：建局时 netBegin 已生成一次 offer（idle→offerReady），用户随后点
   * 「开启快速房间」会再次触发 netOffer；若重复 transition，offerReady 只接受
   * acceptAnswer，会抛 ILLEGAL_TRANSITION 并停局。同一会话重复求同一份码，
   * 直接返回已缓存的 localCode —— 并发两次 netOffer 也安全。
   */
  createOffer(sdp = '', roomMode?: string): string {
    if (this.state === 'offerReady' && this.localCode) return this.localCode;
    this.transition('createOffer', 'offerReady');
    const msg: SignalMessage = {
      v: SIG_VERSION,
      kind: 'offer',
      role: 'host',
      gameIndex: this.gameIndex,
      nickname: this.nickname,
      sessionId: this.sessionId,
      sdp,
      // 房间级玩法契约随 offer 码传递（手动贴码路径无房间链接，需由此同步房客玩法）
      ...(roomMode ? { ext: { mode: roomMode } } : {})
    };
    const signed = this.signOutgoing(msg);
    this.localMessage = signed;
    this.localCode = encodeSignalMessage(signed);
    return this.localCode;
  }

  /** guest / spectator：粘贴 host 的 offer 码；先解码校验（含签名），成功才推进状态。 */
  acceptOffer(code: string): void {
    const msg = decodeSignalMessage(code);
    if (msg.kind !== 'offer' || msg.role !== 'host') {
      throw new SignalError('INVALID_MESSAGE', '这不是 host 的 offer 码');
    }
    this.verifyIncoming(msg);
    this.transition('acceptOffer', 'offerReceived');
    this.remoteMessage = msg;
    // gameIndex / sessionId 仅透传：从 offer 继承，本轮不提供轮换 UI
    this.gameIndex = msg.gameIndex;
    this.sessionId = msg.sessionId;
  }

  /** guest / spectator：生成 answer 码；无 offer 时迁移表会抛 IllegalTransitionError。 */
  createAnswer(sdp = ''): string {
    const remote = this.remoteMessage;
    if (!remote) throw new IllegalTransitionError(this.role, this.state, 'createAnswer');
    this.transition('createAnswer', 'answerReady');
    const msg: SignalMessage = {
      v: SIG_VERSION,
      kind: 'answer',
      role: this.role,
      gameIndex: this.gameIndex,
      nickname: this.nickname,
      sessionId: this.sessionId,
      sdp
    };
    const signed = this.signOutgoing(msg);
    this.localMessage = signed;
    this.localCode = encodeSignalMessage(signed);
    return this.localCode;
  }

  /** host：粘贴 guest/spectator 的 answer 码，校验签名与会话配对后建连。 */
  acceptAnswer(code: string): void {
    const msg = decodeSignalMessage(code);
    if (msg.kind !== 'answer' || (msg.role !== 'guest' && msg.role !== 'spectator')) {
      throw new SignalError('INVALID_MESSAGE', '这不是 guest/spectator 的 answer 码');
    }
    this.verifyIncoming(msg);
    if (msg.sessionId !== this.sessionId || msg.gameIndex !== this.gameIndex) {
      throw new SignalError('INVALID_MESSAGE', 'answer 与本地会话不匹配');
    }
    this.transition('acceptAnswer', 'connected');
    this.remoteMessage = msg;
  }

  // —— 房间邀请码链路（v2）：邀请码 → 加入请求 → 房主回执 ——

  /** spectator：以已接收的房间邀请码为根，生成自己的加入请求（含 SDP offer）。 */
  createJoinOffer(sdp = ''): string {
    if (this.role !== 'spectator' || !this.roomId) {
      throw new SignalError('INVALID_MESSAGE', '观众尚未取得房间邀请码');
    }
    this.transition('createJoinOffer', 'joinOfferReady');
    const msg: SignalMessage = {
      v: SIG_VERSION,
      kind: 'join',
      role: 'spectator',
      gameIndex: this.gameIndex,
      nickname: this.nickname,
      sessionId: this.sessionId,
      sdp,
      roomId: this.roomId,
      ...(this.uid ? { uid: this.uid, uidShort: this.uid.slice(0, 8) } : {})
    };
    const signed = this.signOutgoing(msg);
    this.localMessage = signed;
    this.localCode = encodeSignalMessage(signed);
    return this.localCode;
  }

  /** host：粘贴观众加入请求；校验签名与 roomId 后把会话真源切到该观众。 */
  acceptJoinOffer(code: string): void {
    const msg = decodeSignalMessage(code);
    if (this.role !== 'host' || msg.kind !== 'join' || msg.role !== 'spectator') {
      throw new SignalError('INVALID_MESSAGE', '这不是观众的加入请求');
    }
    this.verifyIncoming(msg);
    if (!msg.roomId || msg.roomId !== this.roomId) {
      throw new SignalError('INVALID_MESSAGE', '加入请求与房间不匹配');
    }
    this.transition('acceptJoinOffer', 'offerReceived');
    this.remoteMessage = msg;
    this.gameIndex = msg.gameIndex;
    this.sessionId = msg.sessionId;
    this.uid = msg.uid ?? null;
  }

  /** host：为已接收的加入请求生成回执（含 SDP answer）。 */
  createJoinAnswer(sdp = ''): string {
    const remote = this.remoteMessage;
    if (this.role !== 'host' || !remote || remote.kind !== 'join') {
      throw new IllegalTransitionError(this.role, this.state, 'createJoinAnswer');
    }
    this.transition('createJoinAnswer', 'joinAnswerReady');
    const msg: SignalMessage = {
      v: SIG_VERSION,
      kind: 'join-answer',
      role: 'host',
      gameIndex: this.gameIndex,
      nickname: this.nickname,
      sessionId: this.sessionId,       // 观众 sessionId：一对一回执
      sdp,
      roomId: remote.roomId!,
      ...(this.uid ? { uid: this.uid, uidShort: this.uid.slice(0, 8) } : {})
    };
    const signed = this.signOutgoing(msg);
    this.localMessage = signed;
    this.localCode = encodeSignalMessage(signed);
    return this.localCode;
  }

  /** spectator：粘贴房主回执；校验签名且房间/会话/局号三项全匹配才推进。 */
  acceptJoinAnswer(code: string): void {
    const msg = decodeSignalMessage(code);
    if (this.role !== 'spectator' || msg.kind !== 'join-answer' || msg.role !== 'host') {
      throw new SignalError('INVALID_MESSAGE', '这不是房主发来的观战回执');
    }
    this.verifyIncoming(msg);
    if (msg.roomId !== this.roomId || msg.sessionId !== this.sessionId || msg.gameIndex !== this.gameIndex) {
      throw new SignalError('INVALID_MESSAGE', '观战回执与本地会话不匹配');
    }
    this.transition('acceptJoinAnswer', 'joinAnswerReceived');
    this.remoteMessage = msg;
  }

  /** guest/spectator：薄适配层收到 ICE connected 后调用，进入 connected。 */
  markConnected(): void { this.transition('markConnected', 'connected'); }

  /** 掉线：进入明确的 disconnected 态，供 UI 提示重连。 */
  drop(): void { this.transition('drop', 'disconnected'); }

  /** 任何失败（无 WebRTC / ICE 失败 / SDP 失败）统一落 failed + 明确错误码。 */
  fail(code: SignalErrorCode, detail = ''): void {
    this.state = 'failed';
    this.error = code;
    this.errorDetail = detail;
    this.emit('net:signaling-state', this.view());
    this.emit('net:error', { code, detail });
  }

  /** 取本地 SDP（薄适配层用；纯逻辑层只读自己的字段）。 */
  getLocalMessage(): SignalMessage | null { return this.localMessage; }
}

// ---------------------------------------------------------------------------
// WebRTC 薄适配（浏览器侧由 T-002 调用；node 侧只 import 不执行）
// ---------------------------------------------------------------------------

import { netDiag } from './diagnostics.ts';
import { buildLocalSdp, localSdpIpv6Stats } from './localSdp.ts';

/** 惰性构造原生 RTCPeerConnection；无 WebRTC 时抛 NO_WEBRTC，绝不用 TURN 兜底。 */
export function createPeerConnection(stunUrls: ReadonlyArray<string> = STUN_SERVERS): RTCPeerConnection {
  if (typeof RTCPeerConnection === 'undefined') {
    throw new SignalError('NO_WEBRTC', '当前环境不支持 RTCPeerConnection');
  }
  return new RTCPeerConnection({ iceServers: stunUrls.map(url => ({ urls: url })) });
}

/** disconnected 宽限窗口：多数短暂抖动会自行恢复；超时未恢复才升级为失败。 */
export const ICE_DISCONNECT_GRACE_MS = 5000;

/**
 * 监听 ICE 连通性，把结果回调给状态机。
 * T-002 接线约定：kind==='connected' → session.markConnected()；否则 → session.fail('ICE_FAILED', detail)。
 * 关键：disconnected 是暂时态，给 5s 宽限（期间恢复则取消），避免「假成功→秒报错」；
 * failed/closed 是确定失败，立即上报。
 */
export function watchIce(
  pc: RTCPeerConnection,
  onOutcome: (kind: 'connected' | 'failed', detail: string) => void
): () => void {
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearGrace = () => { if (graceTimer !== null) { clearTimeout(graceTimer); graceTimer = null; } };
  const handler = () => {
    const s = pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') {
      clearGrace();
      onOutcome('connected', '');
    } else if (s === 'failed' || s === 'closed') {
      clearGrace();
      onOutcome('failed', 'ICE 连接失败，请检查网络或换一个网络再试');
    } else if (s === 'disconnected') {
      clearGrace();
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
          onOutcome('failed', 'ICE 连接中断且未能自动恢复，请检查网络或换一个网络再试');
        }
      }, ICE_DISCONNECT_GRACE_MS);
    }
  };
  pc.addEventListener('iceconnectionstatechange', handler);
  return () => {
    clearGrace();
    pc.removeEventListener('iceconnectionstatechange', handler);
  };
}

/** ICE 收集超时上限（毫秒）；超时仍允许建连尝试，由 ICE 状态兜底报错。 */
export const ICE_GATHER_TIMEOUT_MS = 8000;

function waitIceGathering(pc: RTCPeerConnection, onDone?: (elapsedMs: number, timedOut: boolean) => void): Promise<void> {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') { onDone?.(0, false); resolve(); return; }
    const started = Date.now();
    let settled = false;
    let handle: ReturnType<typeof setTimeout> | null = null;
    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      pc.removeEventListener('icegatheringstatechange', onChange);
      if (handle !== null) clearTimeout(handle);
      onDone?.(Date.now() - started, timedOut);
      resolve();
    };
    const onChange = () => { if (pc.iceGatheringState === 'complete') finish(false); };
    handle = setTimeout(() => finish(true), ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

/**
 * IPv6 优先 + 局域网直连（2026-12-25 用户裁定，取代旧「强制 IPv6」红线）：
 * 本地 SDP 原样发送，不剔除任何 ICE 候选 —— 保留 IPv4 / mDNS(.local) / ULA / link-local host 候选，
 * 同局域网多设备、同设备双浏览器直接 host 直连；跨网继续走 STUN srflx；无 TURN、零费用。
 * IPv6 优先由浏览器 ICE 原生优先级（RFC 8445：host > srflx，IPv6 优先）承担。
 * filterSdpToGlobalIpv6 仅用于统计全局 IPv6 候选数供 netDiag 观测，不改写 SDP。
 */
function observeLocalSdp(sdp: string): string {
  netDiag.setIpv6Filter(localSdpIpv6Stats(sdp));
  return buildLocalSdp(sdp);
}

/** 独立 IM 通道标签：与主通道 qin-move 共用同一 PC / 同一次 SDP 握手 / 同一份连接码。 */
export const CHAT_CHANNEL_LABEL = 'qin-chat';

export interface NetPeerHooks {
  /** 数据通道收到纯文本（走法信封） */
  onMessage: (text: string) => void;
  /** T-IM：qin-chat 通道收到纯文本（聊天信封）。未启用双通道时不会触发。 */
  onChatMessage?: (text: string) => void;
  /** T-IM：qin-chat 通道打开（可开始发握手帧）。 */
  onChatOpen?: () => void;
  /** ICE / 数据通道连通性结论，交给状态机与 UI */
  onIce: (kind: 'connected' | 'failed', detail: string) => void;
}

/**
 * WebRTC 薄适配：只负责 SDP 文本往返与数据通道收发。
 * 不持有 GameState、不落子、不写 UI；失败一律经 hooks.onIce('failed', ...) 上报。
 */
export class NetPeer {
  readonly session: SignalingSession;
  /** 观战通道用独立标签，避免与对局走法通道混淆。 */
  readonly channelLabel: string;
  readonly stun = new StunPool();
  private stunUrls: ReadonlyArray<string> = STUN_SERVERS;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  /** T-IM：同一 PC 上的第二条 DataChannel（qin-chat），默认不创建（零回归）。 */
  private chatChannel: RTCDataChannel | null = null;
  private readonly enableChat: boolean;
  private stopWatch: (() => void) | null = null;
  private hooks: NetPeerHooks;
  private closing = false;
  /**
   * offer/answer 生成去重：ICE 收集（含 8s 超时）很贵，而 SignalingSession.createOffer
   * 的幂等判断发生在 SDP 收集之后。旧实现下 netBegin 自动出码 + 点「快速房间」再出码会
   * 跑两轮完整 gather（实测 8.2s + 8.9s）。缓存在 NetPeer 层，命中直接返回同一码。
   */
  private offerCode: string | null = null;
  private offerInFlight: Promise<string> | null = null;
  private answerCode: string | null = null;
  private answerInFlight: Promise<string> | null = null;

  constructor(session: SignalingSession, hooks: NetPeerHooks, channelLabel = 'qin-move', enableChat = false) {
    this.session = session;
    this.hooks = hooks;
    this.channelLabel = channelLabel;
    this.enableChat = enableChat;
  }

  private ensurePc(): RTCPeerConnection {
    if (this.pc) return this.pc;
    this.closing = false;
    const pc = createPeerConnection(this.stunUrls);
    this.pc = pc;
    netDiag.setStunTried(this.stun.attempted || 1);
    this.stopWatch = watchIce(pc, (kind, detail) => {
      const tried = this.stun.attempted || 1;
      if (kind === 'failed') netDiag.fail(detail);
      this.hooks.onIce(kind, kind === 'failed' ? `${detail}（已尝试 ${tried} 个免费 STUN）` : detail);
    });
    pc.addEventListener('iceconnectionstatechange', () => netDiag.iceState(pc.iceConnectionState));
    pc.addEventListener('datachannel', (ev: any) => this.attachChannel(ev.channel));
    pc.addEventListener('connectionstatechange', () => {
      netDiag.connState(pc.connectionState);
      if (this.closing) return;
      if (pc.connectionState === 'failed') {
        netDiag.fail('connectionState=failed');
        this.hooks.onIce('failed', 'P2P 连接已断开，请检查网络或换一个网络再试');
      }
    });
    return pc;
  }

  /**
   * ICE 全池失败后调用：切到下一个 STUN 并把它提到探测队首， Destroy 旧 PC。
   * 返回新地址；池耗尽返回 null，调用方必须给明确错误态而不是继续重试。
   */
  retryStun(): string | null {
    const url = this.stun.next();
    if (!url) return null;
    this.stunUrls = this.stun.rotateToFirst(url);
    this.close();
    return url;
  }

  /**
   * 按 label 把一条 DataChannel 挂到正确槽位（T-IM 双通道）。
   * - 主通道（qin-move / qin-spectator）：驱动 ICE 状态 + onMessage。
   * - qin-chat（仅 enableChat 时接受）：onChatMessage；不重复上报 ICE。
   * 未知 label / 未启用 chat 的通道一律忽略，杜绝串帧。
   */
  private attachChannel(ch: RTCDataChannel): void {
    const isChat = ch.label === CHAT_CHANNEL_LABEL;
    if (isChat) {
      if (!this.enableChat || this.chatChannel) return;
      this.chatChannel = ch;
    } else {
      if (ch.label !== this.channelLabel || this.channel) return;
      this.channel = ch;
    }
    const textOf = (ev: any): string => typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
    ch.addEventListener('open', () => {
      if (isChat) this.hooks.onChatOpen?.();
      else {
        // 只有主通道驱动连通性结论，避免第二条通道重复触发 connected/failed。
        netDiag.markConnected();
        this.hooks.onIce('connected', '');
      }
    });
    ch.addEventListener('message', (ev: any) => {
      if (isChat) this.hooks.onChatMessage?.(textOf(ev));
      else this.hooks.onMessage(textOf(ev));
    });
    ch.addEventListener('close', () => {
      if (!isChat && !this.closing) this.hooks.onIce('failed', '数据通道已关闭');
    });
  }

  /** 主通道 + 可选 qin-chat 只建一次，三条握手链路共用。 */
  private ensureChannels(pc: RTCPeerConnection): void {
    if (!this.channel) this.attachChannel(pc.createDataChannel(this.channelLabel));
    if (this.enableChat && !this.chatChannel) this.attachChannel(pc.createDataChannel(CHAT_CHANNEL_LABEL));
  }

  /** 本地 offer SDP：收集完 ICE 才交给状态机编码。 */
  private async localOfferSdp(): Promise<string> {
    const pc = this.ensurePc();
    this.ensureChannels(pc);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdp = pc.localDescription?.sdp || offer.sdp || '';
    let gatherMs = 0, gatherTimedOut = false;
    await waitIceGathering(pc, (ms, timedOut) => { gatherMs = ms; gatherTimedOut = timedOut; });
    const gathered = pc.localDescription?.sdp || sdp;
    const filtered = observeLocalSdp(gathered);
    netDiag.setLocalSdp(filtered);   // 诊断展示实际发出的 SDP（默认全候选，IPv6 优先）
    netDiag.gatheringDone(gatherMs, gatherTimedOut);
    return filtered;
  }

  /** 本地 answer SDP：收集完 ICE 才交给状态机编码。 */
  private async localAnswerSdp(): Promise<string> {
    const pc = this.ensurePc();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const sdp = pc.localDescription?.sdp || answer.sdp || '';
    let gatherMs = 0, gatherTimedOut = false;
    await waitIceGathering(pc, (ms, timedOut) => { gatherMs = ms; gatherTimedOut = timedOut; });
    const gathered = pc.localDescription?.sdp || sdp;
    const filtered = observeLocalSdp(gathered);
    netDiag.setLocalSdp(filtered);
    netDiag.gatheringDone(gatherMs, gatherTimedOut);
    return filtered;
  }

  /** 记录远端 SDP 候选，供诊断对比两端是否都拿到反射地址。 */
  private noteRemoteSdp(code: string): void {
    try { netDiag.setRemoteSdp(decodeSignalMessage(code).sdp); }
    catch (e) { /* 解码失败由调用方处理，这里只不影响诊断 */ }
  }

  /** host：建数据通道（含独立 qin-chat，若启用）+ 生成 offer 连接码（同码/在途去重）。 */
  async createOfferCode(roomMode?: string): Promise<string> {
    if (this.offerCode) return this.offerCode;
    if (this.offerInFlight) return this.offerInFlight;
    this.offerInFlight = (async () => {
      const code = this.session.createOffer(await this.localOfferSdp(), roomMode);
      this.offerCode = code;
      return code;
    })().finally(() => { this.offerInFlight = null; });
    return this.offerInFlight;
  }

  /** guest / spectator：粘贴 offer 码 → 设置远端描述。 */
  async acceptOfferCode(code: string): Promise<void> {
    const msg = decodeSignalMessage(code);
    this.session.acceptOffer(code);
    // 新 offer = 新握手：旧 answer 缓存/在途必须作废，否则重连会复用上一轮的 answer。
    this.answerCode = null;
    this.answerInFlight = null;
    this.noteRemoteSdp(code);
    await this.ensurePc().setRemoteDescription({ type: 'offer', sdp: msg.sdp });
  }

  /** guest / spectator：生成 answer 连接码（含已收集完 ICE 的 SDP；在途/同码去重）。 */
  async createAnswerCode(): Promise<string> {
    if (this.answerCode) return this.answerCode;
    if (this.answerInFlight) return this.answerInFlight;
    this.answerInFlight = (async () => {
      const code = this.session.createAnswer(await this.localAnswerSdp());
      this.answerCode = code;
      return code;
    })().finally(() => { this.answerInFlight = null; });
    return this.answerInFlight;
  }

  /** host：粘贴 answer 码 → 设置远端描述。 */
  async acceptAnswerCode(code: string): Promise<void> {
    const msg = decodeSignalMessage(code);
    this.session.acceptAnswer(code);
    this.noteRemoteSdp(code);
    await this.ensurePc().setRemoteDescription({ type: 'answer', sdp: msg.sdp });
  }

  // —— v2 房间邀请码链路 ——

  /** spectator：生成加入请求码（自己的 SDP offer，绑定房间邀请码）。 */
  async createJoinOfferCode(): Promise<string> {
    return this.session.createJoinOffer(await this.localOfferSdp());
  }

  /** host：粘贴观众的加入请求 → 设置远端描述。 */
  async acceptJoinOfferCode(code: string): Promise<void> {
    const msg = decodeSignalMessage(code);
    this.session.acceptJoinOffer(code);
    this.noteRemoteSdp(code);
    await this.ensurePc().setRemoteDescription({ type: 'offer', sdp: msg.sdp });
  }

  /** host：生成该观众的回执码（SDP answer）。 */
  async createJoinAnswerCode(): Promise<string> {
    return this.session.createJoinAnswer(await this.localAnswerSdp());
  }

  /** spectator：粘贴房主回执 → 设置远端描述。 */
  async acceptJoinAnswerCode(code: string): Promise<void> {
    const msg = decodeSignalMessage(code);
    this.session.acceptJoinAnswer(code);
    this.noteRemoteSdp(code);
    await this.ensurePc().setRemoteDescription({ type: 'answer', sdp: msg.sdp });
  }

  /** 发一条纯文本（主通道）；通道未开返回 false（调用方 toast，不静默丢步）。 */
  send(text: string): boolean {
    return this.sendOn(this.channel, text);
  }

  /** T-IM：在独立 qin-chat 通道发一条纯文本；未开返回 false。 */
  sendChat(text: string): boolean {
    return this.sendOn(this.chatChannel, text);
  }

  private sendOn(ch: RTCDataChannel | null, text: string): boolean {
    if (!ch || ch.readyState !== 'open') return false;
    // DataChannel 单帧超上限（如部分移动端 64KB 限制）时抛异常，转为发送失败而非冒泡崩溃。
    try { ch.send(text); } catch (e) { return false; }
    return true;
  }

  get isOpen(): boolean { return !!this.channel && this.channel.readyState === 'open'; }
  /** T-IM：chat 通道是否就绪（与棋局通道独立判定）。 */
  get isChatOpen(): boolean { return !!this.chatChannel && this.chatChannel.readyState === 'open'; }

  close(): void {
    this.closing = true;
    try { if (this.channel) this.channel.close(); } catch (e) { /* 忽略 */ }
    try { if (this.chatChannel) this.chatChannel.close(); } catch (e) { /* 忽略 */ }
    try { if (this.pc) this.pc.close(); } catch (e) { /* 忽略 */ }
    if (this.stopWatch) { this.stopWatch(); this.stopWatch = null; }
    this.channel = null;
    this.chatChannel = null;
    this.pc = null;
    this.offerCode = null;
    this.offerInFlight = null;
    this.answerCode = null;
    this.answerInFlight = null;
  }
}

export default SignalingSession;
