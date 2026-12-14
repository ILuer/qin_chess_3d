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

// ---------------------------------------------------------------------------
// 类型与常量（会在代码里定义，注释只写"为什么"，不写会漂移的数字）
// ---------------------------------------------------------------------------

export type Role = 'host' | 'guest' | 'spectator';

export type SigState =
  | 'idle'
  | 'offerReady'
  | 'offerReceived'
  | 'answerReady'
  | 'connected'
  | 'disconnected'
  | 'failed';

export type SigAction =
  | 'createOffer'
  | 'acceptOffer'
  | 'createAnswer'
  | 'acceptAnswer'
  | 'markConnected'
  | 'drop';

export type SignalErrorCode =
  | 'NO_WEBRTC'
  | 'ICE_FAILED'
  | 'SDP_FAILED'
  | 'PEER_CLOSED'
  | 'INVALID_MESSAGE'
  | 'ILLEGAL_TRANSITION'
  | 'DIVERGENCE';

export const SIG_VERSION = 1;
/** 连接码文本前缀：让 UI 能可靠辨认"这是一段 Qin 信令码"，也防误贴普通文本。 */
export const CODE_PREFIX = 'QINSIG1.';
/** 会话级起始值；执红轮换的真源在 match.ts 的 MatchSession，这里只是连接码默认镜像。 */
export const DEFAULT_GAME_INDEX = 1;

/** 昵称上限与过滤表：值只在代码定义，允许重名（不做唯一性校验）。 */
const NICKNAME_MAX_LEN = 24;
const NICKNAME_BLOCKLIST: ReadonlyArray<string> = ['广告', '赌博', '外挂'];

/**
 * 公共免费 STUN 池（全 stun: / 无 TURN / 无账号 / 无付费）；顺序即回退顺序。
 * 国内第三方条目的可达性受本地 DNS、运营商 NAT 策略影响，必须真机确认，
 * 因此只在本注释说明「为什么需真机确认」，不记录会漂移的可达性数字。
 */
export const STUN_SERVERS: ReadonlyArray<string> = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.cloudflare.com:53',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.miwifi.com:3478',       // 国内第三方【待验证】：DNS/NAT 策略因地域与运营商而异，需真机确认
  'stun:stun.chat.bilibili.com:3478',// 国内第三方【待验证】：DNS/NAT 策略因地域与运营商而异，需真机确认
  'stun:global.stun.twilio.com:3478'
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

/** SDP 连接码的结构化消息：role / gameIndex / 昵称 均为冻结字段。 */
export interface SignalMessage {
  v: number;
  kind: 'offer' | 'answer';
  role: Role;
  gameIndex: number;
  nickname: string;
  sessionId: string;
  sdp: string;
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

/** 校验并重建消息（固定字段顺序，保证 文本→消息 往返字段全等）。 */
function normalizeMessage(raw: unknown): SignalMessage {
  if (!raw || typeof raw !== 'object') {
    throw new SignalError('INVALID_MESSAGE', '信令消息不是对象');
  }
  const r = raw as Record<string, unknown>;
  if (Number(r.v) !== SIG_VERSION) throw new SignalError('INVALID_MESSAGE', '信令版本不匹配');
  if (r.kind !== 'offer' && r.kind !== 'answer') throw new SignalError('INVALID_MESSAGE', 'kind 非法');
  if (r.role !== 'host' && r.role !== 'guest' && r.role !== 'spectator') {
    throw new SignalError('INVALID_MESSAGE', 'role 非法');
  }
  if (!Number.isInteger(r.gameIndex) || (r.gameIndex as number) < 1) {
    throw new SignalError('INVALID_MESSAGE', 'gameIndex 非法');
  }
  if (typeof r.sessionId !== 'string' || !r.sessionId.trim()) {
    throw new SignalError('INVALID_MESSAGE', 'sessionId 非法');
  }
  if (typeof r.sdp !== 'string' || !r.sdp.trim()) {
    throw new SignalError('INVALID_MESSAGE', 'sdp 非法');
  }
  return {
    v: SIG_VERSION,
    kind: r.kind,
    role: r.role,
    gameIndex: r.gameIndex as number,
    nickname: sanitizeNickname(r.nickname),
    sessionId: r.sessionId,
    sdp: r.sdp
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

/** 只需收 answer 的一方（guest / spectator）走同一条 offer→answer 握手。 */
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

const TRANSITIONS: TransitionTable = {
  host: {
    idle: { createOffer: 'offerReady' },
    offerReady: { acceptAnswer: 'connected' },
    connected: { drop: 'disconnected' },
    disconnected: { createOffer: 'offerReady' },
    failed: { createOffer: 'offerReady' }
  },
  guest: ANSWERER_STATES,
  spectator: ANSWERER_STATES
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
  localCode: string | null = null;
  remoteMessage: SignalMessage | null = null;

  private localMessage: SignalMessage | null = null;
  private listeners = new Map<SignalEvent, Set<(payload: unknown) => void>>();

  constructor(opts: { role: Role; gameIndex?: number; nickname?: string; sessionId?: string }) {
    if (opts.role !== 'host' && opts.role !== 'guest' && opts.role !== 'spectator') {
      throw new SignalError('INVALID_MESSAGE', '未知角色');
    }
    this.role = opts.role;
    this.gameIndex = Number.isInteger(opts.gameIndex) && (opts.gameIndex as number) >= 1
      ? opts.gameIndex as number : DEFAULT_GAME_INDEX;
    this.nickname = sanitizeNickname(opts.nickname ?? '玩家');
    this.sessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim()
      ? opts.sessionId : newSessionId();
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

  /** host：生成 offer 码（sdp 由薄适配层传入；纯逻辑测试可传桩串）。 */
  createOffer(sdp = ''): string {
    this.transition('createOffer', 'offerReady');
    const msg: SignalMessage = {
      v: SIG_VERSION,
      kind: 'offer',
      role: 'host',
      gameIndex: this.gameIndex,
      nickname: this.nickname,
      sessionId: this.sessionId,
      sdp
    };
    this.localMessage = msg;
    this.localCode = encodeSignalMessage(msg);
    return this.localCode;
  }

  /** guest / spectator：粘贴 host 的 offer 码；先解码校验，成功才推进状态。 */
  acceptOffer(code: string): void {
    const msg = decodeSignalMessage(code);
    if (msg.kind !== 'offer' || msg.role !== 'host') {
      throw new SignalError('INVALID_MESSAGE', '这不是 host 的 offer 码');
    }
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
    this.localMessage = msg;
    this.localCode = encodeSignalMessage(msg);
    return this.localCode;
  }

  /** host：粘贴 guest/spectator 的 answer 码，校验会话配对后建连。 */
  acceptAnswer(code: string): void {
    const msg = decodeSignalMessage(code);
    if (msg.kind !== 'answer' || (msg.role !== 'guest' && msg.role !== 'spectator')) {
      throw new SignalError('INVALID_MESSAGE', '这不是 guest/spectator 的 answer 码');
    }
    if (msg.sessionId !== this.sessionId || msg.gameIndex !== this.gameIndex) {
      throw new SignalError('INVALID_MESSAGE', 'answer 与本地会话不匹配');
    }
    this.transition('acceptAnswer', 'connected');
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

/** 惰性构造原生 RTCPeerConnection；无 WebRTC 时抛 NO_WEBRTC，绝不用 TURN 兜底。 */
export function createPeerConnection(stunUrls: ReadonlyArray<string> = STUN_SERVERS): RTCPeerConnection {
  if (typeof RTCPeerConnection === 'undefined') {
    throw new SignalError('NO_WEBRTC', '当前环境不支持 RTCPeerConnection');
  }
  return new RTCPeerConnection({ iceServers: stunUrls.map(url => ({ urls: url })) });
}

/**
 * 监听 ICE 连通性，把结果回调给状态机。
 * T-002 接线约定：kind==='connected' → session.markConnected()；否则 → session.fail('ICE_FAILED', detail)。
 */
export function watchIce(
  pc: RTCPeerConnection,
  onOutcome: (kind: 'connected' | 'failed', detail: string) => void
): () => void {
  const handler = () => {
    const s = pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') onOutcome('connected', '');
    else if (s === 'failed' || s === 'disconnected' || s === 'closed') {
      onOutcome('failed', 'ICE 连接失败，请检查网络或换一个网络再试');
    }
  };
  pc.addEventListener('iceconnectionstatechange', handler);
  return () => pc.removeEventListener('iceconnectionstatechange', handler);
}

/** ICE 收集超时上限（毫秒）；超时仍允许建连尝试，由 ICE 状态兜底报错。 */
const ICE_GATHER_TIMEOUT_MS = 8000;

function waitIceGathering(pc: RTCPeerConnection): Promise<void> {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pc.removeEventListener('icegatheringstatechange', onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => { if (pc.iceGatheringState === 'complete') finish(); };
    const timer = setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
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
    this.stopWatch = watchIce(pc, (kind, detail) => {
      const tried = this.stun.attempted || 1;
      this.hooks.onIce(kind, kind === 'failed' ? `${detail}（已尝试 ${tried} 个免费 STUN）` : detail);
    });
    pc.addEventListener('datachannel', (ev: any) => this.attachChannel(ev.channel));
    pc.addEventListener('connectionstatechange', () => {
      if (this.closing) return;
      if (pc.connectionState === 'failed') {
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
      // 只有主通道驱动连通性结论，避免第二条通道重复触发 connected/failed。
      else this.hooks.onIce('connected', '');
    });
    ch.addEventListener('message', (ev: any) => {
      if (isChat) this.hooks.onChatMessage?.(textOf(ev));
      else this.hooks.onMessage(textOf(ev));
    });
    ch.addEventListener('close', () => {
      if (!isChat && !this.closing) this.hooks.onIce('failed', '数据通道已关闭');
    });
  }

  /** host：建数据通道（含独立 qin-chat，若启用）+ 生成 offer 连接码。 */
  async createOfferCode(): Promise<string> {
    const pc = this.ensurePc();
    if (!this.channel) this.attachChannel(pc.createDataChannel(this.channelLabel));
    if (this.enableChat && !this.chatChannel) this.attachChannel(pc.createDataChannel(CHAT_CHANNEL_LABEL));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc);
    return this.session.createOffer(pc.localDescription?.sdp || offer.sdp || '');
  }

  /** guest / spectator：粘贴 offer 码 → 设置远端描述。 */
  async acceptOfferCode(code: string): Promise<void> {
    const msg = decodeSignalMessage(code);
    this.session.acceptOffer(code);
    await this.ensurePc().setRemoteDescription({ type: 'offer', sdp: msg.sdp });
  }

  /** guest / spectator：生成 answer 连接码（含已收集完 ICE 的 SDP）。 */
  async createAnswerCode(): Promise<string> {
    const pc = this.ensurePc();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceGathering(pc);
    return this.session.createAnswer(pc.localDescription?.sdp || answer.sdp || '');
  }

  /** host：粘贴 answer 码 → 设置远端描述。 */
  async acceptAnswerCode(code: string): Promise<void> {
    const msg = decodeSignalMessage(code);
    this.session.acceptAnswer(code);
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
    ch.send(text);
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
  }
}

export default SignalingSession;
