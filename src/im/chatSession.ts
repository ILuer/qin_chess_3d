/**
 * chatSession.ts —— 一条 qin-chat 链路的 E2EE 会话状态机（T-IM-A4 / 契约 §7）
 *
 * 信任边界：用户间交互。握手 hello(签名身份) → kem(封装会话密钥) → 双方同 SAS。
 * 会话密钥建立即可发言（TOFU）：消息全程 AES-256-GCM 加密，加密强度与是否核验 SAS 无关。
 * SAS 是密码学上唯一的带外认证锚点，但在本产品降级为「可选核验」：
 *   愿意核对的人可比对 SAS 并把 uid 记入信任表（下次显示已核验徽章），不核对也能聊天。
 * 把 SAS 从发言硬门禁解绑，避免「提示核对但看不到码 → 既不能聊也点不了确认」的死锁。
 *
 * 纯逻辑：不 import three、不碰 DOM；send 不触网，只产出 wire 交调用方发。
 * 每条链路（host↔guest / host↔spectator）各持一个实例，互不共享会话密钥。
 */

import type { Role } from '../net/signaling.ts';
import type { IdentityKeys } from './identity.ts';
import { signMessage, verifySignature } from './identity.ts';
import {
  encodeChatWire, decodeChatWire, wireBytes, sanitizeChat, canChat, chatDisabledReason,
  type ChatWire, type ChatGateCtx, type ChatMessage, type ChatStore
} from '../net/chat.ts';
import {
  establishSession, acceptSession, sasBindingDigest, sealChat, openChat, sealBytes, openBytes
} from './chatCrypto.ts';
import { utf8Encode, bytesToBase64Url, base64UrlToBytes } from '../net/bin.ts';
import { VOICE_MAX_MS, VOICE_MAX_BYTES } from '../core/voiceLimits.ts';
import { createInboundRateLimiter, type InboundRateLimiter } from '../shared/rateLimit.ts';

export interface ChatSessionOptions {
  role: Role;
  /** 构造时可为空；setIdentity() 后注入（先进对局后设恢复码的真实时序）。 */
  identity: IdentityKeys | null;
  nick: string;
  /** 局内标签（IM 消息按会话键而非局号切分）；A6：gameIndex 可选，缺省按 1 记录 */
  gameIndex?: number;
  /** 由谁先发 hello：host 侧 true；guest / spectator false。 */
  initiator: boolean;
  trustedUids: Set<string>;        // TOFU 信任表（调用方持有、持久化）
  store: ChatStore;
}

export interface ChatSessionEvent {
  kind: 'ready' | 'notice';
  text: string;
  sas?: string;
  trusted?: boolean;
}

export interface ChatSessionOut {
  wires: string[];                 // 待发送的线上帧文本（调用方逐条 sendChat）
  messages: ChatMessage[];         // 本次新增的展示消息
  events: ChatSessionEvent[];      // 状态事件（SAS / 提示）
}

type State = 'idle' | 'hello-sent' | 'await-kem' | 'ready';

export class ChatSession {
  private state: State = 'idle';
  private sessionKey: Uint8Array | null = null;
  private sas: string | null = null;
  private peer: { uid: string; nick: string; signPk: Uint8Array; kemPk: Uint8Array } | null = null;
  private seq = 0;
  /** 按发送者 uid 分别记最后序号：host 中转多方消息时避免单一计数误杀后到的帧。 */
  private peerSeq = new Map<string, number>();
  /** relay 帧不带 seq，host 侧按接收顺序分配独立序号。 */
  private relaySeq = 0;
  /**
   * 握手帧缓存（🔴 重发锁）：hello / kem 一旦算出就缓存原帧。
   * DataChannel 尚未 open 时 sendChat 会静默失败，必须能原样重发同一帧——
   * 绝不能重新封装 kem（换共享密钥会让双方 SAS 漂移）。
   */
  private cachedHello: string | null = null;
  private cachedKem: string | null = null;
  /** C7：本次握手的一次性 nonce（发起方随 hello 发出并校验 kem 回显） */
  private helloNonce: string | null = null;
  /** C7：对端 hello 带来的 nonce（被动方在 kem 中回显） */
  private peerHelloNonce: string | null = null;
  /** R-06：入站消息令牌桶（仅对 chat/voice/relay 计数；握手帧不挤占） */
  private readonly inboundLimiter: InboundRateLimiter = createInboundRateLimiter(5, 5);
  private lastRateNoticeAt = 0;

  constructor(private readonly opt: ChatSessionOptions) {}

  /** 局内标签（可选；缺省 1，与 conversationId 解耦） */
  private get gi(): number { return this.opt.gameIndex ?? 1; }

  /**
   * 身份后置注入：用户可先进对局、后设置恢复码。注入后由 kick() 续接握手。
   * 幂等：同一身份重复注入无害。
   */
  setIdentity(identity: IdentityKeys): void { this.opt.identity = identity; }

  get isReady(): boolean { return this.state === 'ready' && !!this.sessionKey; }
  get sasCode(): string | null { return this.sas; }
  get peerUid(): string | null { return this.peer?.uid ?? null; }
  /**
   * 对方 uid 是否已通过 SAS 带外核验并记入信任表（仅用于 UI「已核验」徽章，不再是发言门槛）。
   * 观战链路的带外信任根是 host 亲手发出的观战码：观众只连 host，无需 SAS 人眼比对
   * （否则并发多个观众会产生多个 SAS，UI 无法一一展示），故恒视为已核验。
   */
  get isVerified(): boolean {
    if (this.opt.role === 'spectator') return this.isReady && !!this.peer;
    return !!this.peer && this.opt.trustedUids.has(this.peer.uid);
  }
  /** 发言门槛：会话密钥建立即可。加密强度与 SAS 核验与否无关（TOFU）。 */
  get canSend(): boolean { return this.isReady; }

  /**
   * 初始化：等价于 kick()，保留旧调用点兼容。
   * 身份缺失时额外给出提示（kick 本身静默，避免看门狗刷屏）。
   */
  start(): ChatSessionOut {
    const out = this.kick();
    if (!this.opt.identity && !out.wires.length) {
      out.events.push({ kind: 'notice', text: '未设置身份，聊天不可用（请先在身份入口生成或恢复恢复码）' });
    }
    return out;
  }

  /**
   * 握手驱动（可重复调用，幂等发送、可重发）：解开「先建对局后设身份」与
   * 「通道尚未 open 导致首帧静默丢弃」两类死锁。
   *
   * - 身份未就绪：不发帧；由 setIdentity() 后再次 kick 续接。
   * - 发起方（host）：idle → 生成并缓存 hello；hello-sent/await-kem → 重发缓存的同一帧。
   *   await-kem 不回退（不能退回 hello-sent，否则永远收不到 kem）。
   * - 被动方（guest/观众）：收到 hello 记下 peer 后，若有身份则完成握手；
   *   ready 后收到重发 hello 会重发缓存的 hello+kem（同一会话密钥，SAS 不变）。
   * - ready 后：不发任何帧。
   *
   * 所有帧都来自缓存，重发绝不重新封装/重新签名出不同的密钥或 SAS。
   */
  kick(): ChatSessionOut {
    const out = this.empty();
    if (!this.opt.identity || this.state === 'ready') return out;

    if (this.opt.initiator) {
      // 发起方：尚无 hello → 生成缓存；已有 → 原样重发。状态保持 await-kem 不回退。
      if (!this.cachedHello) {
        this.cachedHello = encodeChatWire(this.helloWire());
        if (this.state === 'idle') this.state = 'hello-sent';
      }
      out.wires.push(this.cachedHello);
      return out;
    }

    // 被动方：没收到对方 hello（无 peer）时静默等待，由 onHello 驱动。
    if (!this.peer) return out;
    if (this.state === 'idle' || this.state === 'hello-sent') {
      this.guestFinishHandshake(out);
    }
    // await-kem 对被动方不会出现；ready 已在上方返回。
    return out;
  }

  /**
   * host 中转出口：把一条已收到的消息（明文在本模块内）用「本链路会话密钥」重加密成
   * 标准 chat 帧，供宿主转发给 guest / 其他观战席。明文不出本模块，只产出密文 wire。
   * 仅 host 侧且会话 ready 时可用；观众UID/昵称由调用方从已验签的源消息透传。
   */
  relayChat(src: { from: Role; uid: string; nick: string; seq: number; gameIndex: number; ts: number; text: string; voiceMs?: number }): string | null {
    if (this.opt.role !== 'host' || !this.isReady || !this.sessionKey) return null;
    // 语音不向观战席中转（当前语音仅 host↔guest；避免把占位文本「[语音]」当文字广播）
    if (src.voiceMs) return null;
    const text = sanitizeChat(src.text);
    if (!text) return null;
    const w: ChatWire = {
      v: 1, t: 'chat', from: src.from, uid: src.uid, nick: src.nick,
      seq: src.seq, gameIndex: src.gameIndex, ts: src.ts, ct: sealChat(this.sessionKey, text)
    };
    return encodeChatWire(w);
  }

  /** 收到一条 qin-chat 文本；坏帧静默忽略并出 notice，绝不影响棋局。 */
  onWire(text: string, gate?: ChatGateCtx): ChatSessionOut {
    const out = this.empty();
    const w = decodeChatWire(text);
    if (!w) { out.events.push({ kind: 'notice', text: '收到无法识别的聊天消息，已忽略' }); return out; }
    // R-06：入站每会话令牌桶（≤5 帧/秒，突发 5）——刷卡/刷密文不再触发逐条解密与全量写盘
    // C5：hello / kem 同样计令牌（握手帧不再免费；防对端刷握手包让本机白做 ML-DSA 验签与转发放大）
    {
      const now = Date.now();
      if (!this.inboundLimiter.tryTake(now)) {
        if (now - this.lastRateNoticeAt > 1000) {
          this.lastRateNoticeAt = now;
          out.events.push({ kind: 'notice', text: '对方消息发送过快，已限流丢弃' });
        }
        return out;
      }
    }
    switch (w.t) {
      case 'hello': return this.onHello(w, out);
      case 'kem': return this.onKem(w, out);
      case 'chat': return this.onChat(w, out);
      case 'voice': return this.onVoice(w, out);
      case 'relay': return this.onRelay(w, out, gate);
    }
  }

  /**
   * 本地发送一条语音消息（μ-law 8kHz 字节）。门禁/身份/会话就绪判定与文字 send 同源；
   * 观战席暂不支持语音（不产生 relay 语音帧）。不触网，产出 voice wire 交调用方 sendChat。
   */
  sendVoice(mulawBytes: Uint8Array, durMs: number, gate: ChatGateCtx): ChatSessionOut {
    const out = this.empty();
    if (this.opt.role === 'spectator') {
      out.events.push({ kind: 'notice', text: '观战席暂不支持语音消息' });
      return out;
    }
    if (!mulawBytes || mulawBytes.length === 0) {
      out.events.push({ kind: 'notice', text: '语音内容为空' });
      return out;
    }
    if (mulawBytes.length > VOICE_MAX_BYTES) {
      out.events.push({ kind: 'notice', text: `语音过长（上限约 ${VOICE_MAX_MS / 1000} 秒）` });
      return out;
    }
    const reason = chatDisabledReason(this.opt.role, gate);
    if (reason) { out.events.push({ kind: 'notice', text: `无法发送语音：${reason}` }); return out; }
    if (!canChat(this.opt.role, gate)) { out.events.push({ kind: 'notice', text: '当前不允许发言' }); return out; }
    if (!this.isReady || !this.sessionKey) {
      out.events.push({ kind: 'notice', text: '加密会话尚未建立，请稍候' }); return out;
    }
    const dur = Math.max(1, Math.min(VOICE_MAX_MS, Math.round(Number.isFinite(durMs) ? durMs : 0)));
    const ct = sealBytes(this.sessionKey, mulawBytes);
    const w: ChatWire = {
      v: 1, t: 'voice', from: this.opt.role,
      uid: this.opt.identity!.uid, nick: this.opt.nick,
      seq: this.seq++, gameIndex: this.gi, ts: Date.now(),
      durMs: dur, ct
    };
    out.wires.push(encodeChatWire(w));
    const local: ChatMessage = {
      from: this.opt.role, uid: this.opt.identity!.uid, uidShort: this.opt.identity!.uid.slice(0, 8),
      nick: this.opt.nick, text: '[语音]', seq: w.seq, gameIndex: w.gameIndex, ts: w.ts, mine: true,
      voiceMs: dur, voiceData: bytesToBase64Url(mulawBytes)
    };
    this.opt.store.add(local);
    out.messages.push(local);
    return out;
  }

  /**
   * 本地发送一条文本（先清洗、门禁、信任校验）。
   * 不触网：产出 chat wire 交调用方 sendChat。
   */
  send(raw: string, gate: ChatGateCtx): ChatSessionOut {
    const out = this.empty();
    const text = sanitizeChat(raw);
    if (!text) { out.events.push({ kind: 'notice', text: '消息为空或已被过滤' }); return out; }
    const reason = chatDisabledReason(this.opt.role, gate);
    if (reason) { out.events.push({ kind: 'notice', text: `无法发言：${reason}` }); return out; }
    if (!canChat(this.opt.role, gate)) { out.events.push({ kind: 'notice', text: '当前不允许发言' }); return out; }
    if (!this.isReady || !this.sessionKey) {
      out.events.push({ kind: 'notice', text: '加密会话尚未建立，请稍候' }); return out;
    }
    // SAS 核验为可选：会话就绪即可发言，消息始终 AES-256-GCM 加密。
    const ct = sealChat(this.sessionKey, text);
    // 观战席只与 host 有一条会话：发 relay 帧让 host 解密后用各链路会话重加密扇出。
    // 其余角色（host/guest）直发标准 chat 帧。
    if (this.opt.role === 'spectator') {
      const w: ChatWire = { v: 1, t: 'relay', from: 'spectator', ct };
      out.wires.push(encodeChatWire(w));
      const local: ChatMessage = {
        from: 'spectator', uid: this.opt.identity!.uid, uidShort: this.opt.identity!.uid.slice(0, 8),
        nick: this.opt.nick, text, seq: this.seq++, gameIndex: this.gi,
        ts: Date.now(), mine: true
      };
      if (this.opt.store.add(local)) out.messages.push(local);
      return out;
    }
    const w: ChatWire = {
      v: 1, t: 'chat', from: this.opt.role,
      uid: this.opt.identity!.uid, nick: this.opt.nick,
      seq: this.seq++, gameIndex: this.gi, ts: Date.now(), ct
    };
    out.wires.push(encodeChatWire(w));
    const local = this.toMessage(w, text, true);
    // 自己发出的消息同样落盘：旧实现只推 out.messages 不写 store，刷新后自己的记录全部消失。
    this.opt.store.add(local);
    out.messages.push(local);
    return out;
  }

  /**
   * 用户核对 SAS 后点「标记为已核验」：把对方 uid 记入信任表，仅用于徽章/后续提示。
   * 不调用也不影响收发——核验是可选增强，不是发言前置条件。
   */
  confirmTrust(): ChatSessionEvent {
    if (!this.peer) return { kind: 'notice', text: '对方身份尚未就绪' };
    this.opt.trustedUids.add(this.peer.uid);
    return { kind: 'notice', text: '已标记该棋友身份（本次安全码已核对），下次连接将显示已核验' };
  }

  // —— 供 host 做跨链路转发：解/加密载荷（会话密钥不出模块）——
  decryptPayload(ct: string): string | null {
    if (!this.sessionKey) return null;
    try { return sanitizeChat(openChat(this.sessionKey, ct)); } catch (e) { return null; }
  }
  encryptPayload(text: string): string | null {
    if (!this.sessionKey) return null;
    return sealChat(this.sessionKey, sanitizeChat(text));
  }

  private helloWire(): ChatWire {
    const id = this.opt.identity!;
    // C7：每次握手生成一次性 nonce（随 hello 发出，由对方 kem 回显；发起方据此拒绝重放/串接的旧 kem）
    if (!this.helloNonce) {
      const b = new Uint8Array(16);
      (globalThis.crypto as Crypto).getRandomValues(b);
      this.helloNonce = bytesToBase64Url(b);
    }
    const payload = utf8Encode(`${id.uid}|${bytesToBase64Url(id.signPk)}|${bytesToBase64Url(id.kemPk)}`);
    const sig = signMessage(id, payload);
    return {
      v: 1, t: 'hello', from: this.opt.role, uid: id.uid, nick: this.opt.nick,
      sp: bytesToBase64Url(id.signPk), kp: bytesToBase64Url(id.kemPk), sig: bytesToBase64Url(sig),
      n: this.helloNonce
    };
  }

  private onHello(w: Extract<ChatWire, { t: 'hello' }>, out: ChatSessionOut): ChatSessionOut {
    // 校验签名 + UID 绑定：伪造公钥/UID 一律拒收。
    const payload = utf8Encode(`${w.uid}|${w.sp}|${w.kp}`);
    let sig: Uint8Array;
    try {
      sig = wireBytes(w, 'sig');
      const sp = wireBytes(w, 'sp');
      const kp = wireBytes(w, 'kp');
      if (!verifySignature(w.uid, sp, payload, sig)) {
        out.events.push({ kind: 'notice', text: '对方身份签名校验失败，已拒绝该聊天会话' });
        return out;
      }
      this.peer = { uid: w.uid, nick: w.nick, signPk: sp, kemPk: kp };
      // C7：记下发起方 hello 的 nonce，本端 kem 原样回显（绑定「kem 应答的是这次握手」）
      this.peerHelloNonce = w.n ?? null;
    } catch (e) {
      out.events.push({ kind: 'notice', text: '对方身份数据非法，已拒绝' });
      return out;
    }
    // 发起方：已发 hello 收到对方 hello → 转入等 kem；这里只记录对方身份，不封装。
    if (this.opt.initiator && (this.state === 'idle' || this.state === 'hello-sent')) {
      this.state = 'await-kem';
      return out;
    }
    // 被动方 ready 后收到发起方重发的 hello → 原样回缓存的 hello+kem，帮对端拿到 kem。
    // 🔴 关键：绝不重新封装（否则共享密钥/SAS 漂移）。
    if (!this.opt.initiator && this.state === 'ready') {
      if (this.cachedHello) out.wires.push(this.cachedHello);
      if (this.cachedKem) out.wires.push(this.cachedKem);
      return out;
    }
    // 被动方：身份尚未就绪时不能封装，先记下 peer，等 setIdentity() 后由 kick() 续接完成握手。
    if (!this.opt.identity) return out;
    if (!this.opt.initiator && (this.state === 'idle' || this.state === 'hello-sent')) {
      this.guestFinishHandshake(out);
    }
    return out;
  }

  /**
   * 被动方完成握手：回自己的 hello（让对端验我方身份）+ 用对方公钥封装 → 立即得到
   * sharedSecret/sessionKey/sas，发 kem 给对方。KEM 角色固定，只有被动方封装。
   * 缓存两帧：首帧因 DataChannel 未 open 被丢弃时，kick/onHello 可原样重发。
   */
  private guestFinishHandshake(out: ChatSessionOut): void {
    if (!this.opt.identity || !this.peer) return;
    if (!this.cachedHello) this.cachedHello = encodeChatWire(this.helloWire());
    if (!this.cachedKem) {
      // C7：SAS 绑定双方身份公钥（uid+signPk 摘要排序），MITM 换钥后两侧 SAS 不可能一致
      const binding = sasBindingDigest([
        { uid: this.opt.identity.uid, signPk: this.opt.identity.signPk },
        { uid: this.peer.uid, signPk: this.peer.signPk }
      ]);
      const est = establishSession(this.peer.kemPk, binding);
      this.sessionKey = est.sessionKey;
      this.sas = est.sas;
      this.cachedKem = encodeChatWire({
        v: 1, t: 'kem', from: this.opt.role, ct: bytesToBase64Url(est.kemCt),
        ...(this.peerHelloNonce ? { n: this.peerHelloNonce } : {})
      });
      this.state = 'ready';
      const trusted = this.isVerified;
      out.events.push({
        kind: 'ready',
        text: trusted ? '加密聊天已就绪（该棋友已核验）' : '加密聊天已就绪，可直接发言；如需核验身份可与对方核对下方安全码',
        sas: est.sas, trusted
      });
    }
    out.wires.push(this.cachedHello, this.cachedKem);
  }

  private onKem(w: Extract<ChatWire, { t: 'kem' }>, out: ChatSessionOut): ChatSessionOut {
    if (!this.opt.identity || !this.peer) {
      out.events.push({ kind: 'notice', text: '尚未收到对方身份，忽略会话密钥帧' });
      return out;
    }
    // 发起方在 await-kem 收到封装帧 → 解封装得同一共享密钥；被动方已就绪，忽略。
    if (this.state !== 'await-kem') return out;
    // C7：kem 必须回显本次 hello 的 nonce（拒绝旧握手重放/串接的 kem；本端发起必带 nonce）
    if (this.helloNonce && w.n !== this.helloNonce) {
      out.events.push({ kind: 'notice', text: '会话密钥帧与本次握手不匹配（nonce 校验失败），已忽略' });
      return out;
    }
    try {
      const binding = sasBindingDigest([
        { uid: this.opt.identity.uid, signPk: this.opt.identity.signPk },
        { uid: this.peer.uid, signPk: this.peer.signPk }
      ]);
      const acc = acceptSession(wireBytes(w, 'ct'), this.opt.identity.kemSk, binding);
      this.sessionKey = acc.sessionKey;
      this.sas = acc.sas;
      this.state = 'ready';
      const trusted = this.isVerified;
      out.events.push({
        kind: 'ready',
        text: trusted ? '加密聊天已就绪（该棋友已核验）' : '加密聊天已就绪，可直接发言；如需核验身份可与对方核对下方安全码',
        sas: acc.sas,
        trusted
      });
    } catch (e) {
      out.events.push({ kind: 'notice', text: '会话密钥协商失败，请重新连接' });
    }
    return out;
  }

  private onChat(w: Extract<ChatWire, { t: 'chat' }>, out: ChatSessionOut): ChatSessionOut {
    if (!this.isReady || !this.sessionKey) return out;
    // 身份一致性：直连对端（host↔guest、观众↔host）的消息必须用 hello 验签得到的 uid。
    // 帧里的 uid/nick 是明文元数据，不校验就等于允许会话内冒充他人身份并被 host 扇出。
    const peerFrom: Role = this.opt.role === 'host' ? 'guest' : 'host';
    if (w.from === peerFrom) {
      if (!this.peer || w.uid !== this.peer.uid) {
        out.events.push({ kind: 'notice', text: '收到身份与握手不符的聊天消息，已忽略' });
        return out;
      }
    } else if (this.opt.role === 'host') {
      return out;   // host 主链路只接受 guest 来源；观众消息经各自独立链路 relay 进入
    }
    let text: string;
    try { text = openChat(this.sessionKey, w.ct); }
    catch (e) { out.events.push({ kind: 'notice', text: '收到无法解密的聊天消息，已忽略' }); return out; }
    text = sanitizeChat(text);
    if (!text) return out;
    // 乱序旧帧按「同一发送者」丢弃；不同 uid（host 中转的观战消息）各自独立计数。
    const last = this.peerSeq.get(w.uid) ?? -1;
    if (w.seq <= last) return out;
    this.peerSeq.set(w.uid, w.seq);
    // 直连对端昵称以 hello 验签时记录的名片为准，不用帧内可被篡改的 nick。
    const verifiedNick = (this.peer && w.uid === this.peer.uid && this.peer.nick) ? this.peer.nick : w.nick;
    const msg = this.toMessage({ ...w, nick: verifiedNick }, text, w.uid === this.opt.identity?.uid);
    if (this.opt.store.add(msg)) out.messages.push(msg);
    return out;
  }

  /**
   * host 侧收到观战席 relay 帧：用本链路会话密钥解开明文，还原成一条来源=spectator
   * 的消息交给宿主扇出。观众身份（uid/nick）由观战码带外绑定，不在此帧里伪造。
   * 非 host 收到 relay 一律忽略（观众/客人无中转职责）。
   */
  /** 收到语音消息：身份绑定/去重与 onChat 同规则；音频仅内存态（store 落盘时剥离）。 */
  private onVoice(w: Extract<ChatWire, { t: 'voice' }>, out: ChatSessionOut): ChatSessionOut {
    if (!this.isReady || !this.sessionKey) return out;
    const peerFrom: Role = this.opt.role === 'host' ? 'guest' : 'host';
    if (w.from === peerFrom) {
      if (!this.peer || w.uid !== this.peer.uid) {
        out.events.push({ kind: 'notice', text: '收到身份与握手不符的语音消息，已忽略' });
        return out;
      }
    } else if (this.opt.role === 'host') {
      return out;
    }
    let raw: Uint8Array;
    try { raw = openBytes(this.sessionKey, w.ct); }
    catch (e) { out.events.push({ kind: 'notice', text: '收到无法解密的语音消息，已忽略' }); return out; }
    if (!raw || raw.length === 0 || raw.length > VOICE_MAX_BYTES) {
      out.events.push({ kind: 'notice', text: '语音消息长度非法，已忽略' });
      return out;
    }
    const last = this.peerSeq.get(w.uid) ?? -1;
    if (w.seq <= last) return out;
    this.peerSeq.set(w.uid, w.seq);
    const verifiedNick = (this.peer && w.uid === this.peer.uid && this.peer.nick) ? this.peer.nick : w.nick;
    const msg: ChatMessage = {
      from: w.from, uid: w.uid, uidShort: w.uid.slice(0, 8), nick: verifiedNick,
      text: '[语音]', seq: w.seq, gameIndex: w.gameIndex, ts: w.ts,
      mine: w.uid === this.opt.identity?.uid,
      voiceMs: w.durMs, voiceData: bytesToBase64Url(raw)
    };
    if (this.opt.store.add(msg)) out.messages.push(msg);
    return out;
  }

  private onRelay(w: Extract<ChatWire, { t: 'relay' }>, out: ChatSessionOut, gate?: ChatGateCtx): ChatSessionOut {
    if (this.opt.role !== 'host' || !this.isReady || !this.sessionKey || !this.peer) return out;
    // D-IM3 必须在接收端独立执行：恶意观众可用自有 sessionKey 构造合法 relay 密文绕过 send() 门禁（S3a）。
    // gate 缺省仅用于纯逻辑单测；真实链路一律由宿主注入当前门禁上下文。
    if (gate && !canChat('spectator', gate)) return out;
    let text: string;
    try { text = openChat(this.sessionKey, w.ct); }
    catch (e) { out.events.push({ kind: 'notice', text: '观战消息无法解密，已忽略' }); return out; }
    text = sanitizeChat(text);
    if (!text) return out;
    const msg: ChatMessage = {
      from: 'spectator', uid: this.peer.uid, uidShort: this.peer.uid.slice(0, 8),
      nick: this.peer.nick, text, seq: this.relaySeq++, gameIndex: this.gi,
      ts: Date.now(), mine: false
    };
    if (this.opt.store.add(msg)) out.messages.push(msg);
    return out;
  }

  private toMessage(w: ChatWire & { t: 'chat' }, text: string, mine: boolean): ChatMessage {
    return {
      from: w.from, uid: w.uid, uidShort: w.uid.slice(0, 8), nick: w.nick,
      text, seq: w.seq, gameIndex: w.gameIndex, ts: w.ts, mine
    };
  }

  private empty(): ChatSessionOut { return { wires: [], messages: [], events: [] }; }
}
