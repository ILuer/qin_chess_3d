/**
 * chatSession.ts —— 一条 qin-chat 链路的 E2EE 会话状态机（T-IM-A4 / 契约 §7）
 *
 * 信任边界：用户间交互。握手 hello(签名身份) → kem(封装会话密钥) → 双方同 SAS。
 * SAS 首次人眼比对后按 uid 记入信任表（TOFU），同 UID 后续静默。
 * KEM 不自带认证 → 未确认信任前禁止发送（安全第一），接收仍放行以便看到对端。
 *
 * 纯逻辑：不 import three、不碰 DOM；send 不触网，只产出 wire 交调用方发。
 * 每条链路（host↔guest / host↔spectator）各持一个实例，互不共享会话密钥。
 */

import type { Role } from './net/signaling.js';
import type { IdentityKeys } from './identity.js';
import { signMessage, verifySignature } from './identity.js';
import {
  encodeChatWire, decodeChatWire, wireBytes, sanitizeChat, canChat, chatDisabledReason,
  type ChatWire, type ChatGateCtx, type ChatMessage, type ChatStore
} from './net/chat.js';
import {
  establishSession, acceptSession, sealChat, openChat
} from './chatCrypto.js';
import { utf8Encode, bytesToBase64Url } from './net/bin.js';

export interface ChatSessionOptions {
  role: Role;
  identity: IdentityKeys | null;   // 未设置身份 → 会话不可用（UI 提示设置）
  nick: string;
  gameIndex: number;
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
  private peerSeq = 0;

  constructor(private readonly opt: ChatSessionOptions) {}

  get isReady(): boolean { return this.state === 'ready' && !!this.sessionKey; }
  get sasCode(): string | null { return this.sas; }
  get peerUid(): string | null { return this.peer?.uid ?? null; }
  get isTrusted(): boolean { return !!this.peer && this.opt.trustedUids.has(this.peer.uid); }
  /** 是否已完成「首次 SAS 确认」（信任已记入表）。 */
  get canSend(): boolean { return this.isReady && this.isTrusted; }

  /** 初始化：发起方发 hello；被动方静默等待。 */
  start(): ChatSessionOut {
    const out = this.empty();
    if (!this.opt.identity) {
      out.events.push({ kind: 'notice', text: '未设置身份，聊天不可用（请先在身份入口生成或恢复恢复码）' });
      return out;
    }
    if (this.opt.initiator) {
      out.wires.push(encodeChatWire(this.helloWire()));
      this.state = 'hello-sent';
    }
    return out;
  }

  /** 收到一条 qin-chat 文本；坏帧静默忽略并出 notice，绝不影响棋局。 */
  onWire(text: string): ChatSessionOut {
    const out = this.empty();
    const w = decodeChatWire(text);
    if (!w) { out.events.push({ kind: 'notice', text: '收到无法识别的聊天消息，已忽略' }); return out; }
    switch (w.t) {
      case 'hello': return this.onHello(w, out);
      case 'kem': return this.onKem(w, out);
      case 'chat': return this.onChat(w, out);
      case 'relay': return this.onRelay(w, out);
    }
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
    if (!this.isTrusted) {
      out.events.push({ kind: 'notice', text: '请先核对并确认对方安全码后再发言' }); return out;
    }
    const ct = sealChat(this.sessionKey, text);
    const w: ChatWire = {
      v: 1, t: 'chat', from: this.opt.role,
      uid: this.opt.identity!.uid, nick: this.opt.nick,
      seq: this.seq++, gameIndex: this.opt.gameIndex, ts: Date.now(), ct
    };
    out.wires.push(encodeChatWire(w));
    out.messages.push(this.toMessage(w, text, true));
    return out;
  }

  /** 用户点「确认安全码」：把对方 uid 记入信任 → 解禁发送。 */
  confirmTrust(): ChatSessionEvent {
    if (!this.peer) return { kind: 'notice', text: '对方身份尚未就绪' };
    this.opt.trustedUids.add(this.peer.uid);
    return { kind: 'notice', text: '已确认安全码，此后与该棋友通信将自动信任' };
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
    const payload = utf8Encode(`${id.uid}|${bytesToBase64Url(id.signPk)}|${bytesToBase64Url(id.kemPk)}`);
    const sig = signMessage(id, payload);
    return {
      v: 1, t: 'hello', from: this.opt.role, uid: id.uid, nick: this.opt.nick,
      sp: bytesToBase64Url(id.signPk), kp: bytesToBase64Url(id.kemPk), sig: bytesToBase64Url(sig)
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
    } catch (e) {
      out.events.push({ kind: 'notice', text: '对方身份数据非法，已拒绝' });
      return out;
    }
    // 被动方回自己的 hello（让对端也能验我方身份）。
    // KEM 角色固定：只有「收到 hello 且在等待」的一方封装并发 kem；
    // 发起方只收 kem 并解封装，避免双方各封装一次得到两个不同共享密钥。
    if (!this.opt.initiator && this.state === 'idle') {
      out.wires.push(encodeChatWire(this.helloWire()));
    }
    if (this.state === 'idle' || this.state === 'hello-sent') {
      if (!this.opt.identity) return out;
      if (!this.opt.initiator) {
        // 被动方：用对方公钥封装 → 自己立刻得到 sharedSecret/sessionKey/sas，发 kem 给对方。
        const est = establishSession(this.peer.kemPk);
        this.sessionKey = est.sessionKey;
        this.sas = est.sas;
        this.state = 'ready';
        out.wires.push(encodeChatWire({ v: 1, t: 'kem', from: this.opt.role, ct: bytesToBase64Url(est.kemCt) }));
        const trusted = this.isTrusted;
        out.events.push({
          kind: 'ready',
          text: trusted ? '加密聊天已就绪（已信任该棋友）' : '请与对方核对安全码（首次），确认后方可发言',
          sas: est.sas, trusted
        });
      } else {
        // 发起方：已发 hello，等对方 kem；这里只记录对方身份，不封装。
        this.state = 'await-kem';
      }
    }
    return out;
  }

  private onKem(w: Extract<ChatWire, { t: 'kem' }>, out: ChatSessionOut): ChatSessionOut {
    if (!this.opt.identity || !this.peer) {
      out.events.push({ kind: 'notice', text: '尚未收到对方身份，忽略会话密钥帧' });
      return out;
    }
    // 发起方在 await-kem 收到封装帧 → 解封装得同一共享密钥；被动方已就绪，忽略。
    if (this.state !== 'await-kem') return out;
    try {
      const acc = acceptSession(wireBytes(w, 'ct'), this.opt.identity.kemSk);
      this.sessionKey = acc.sessionKey;
      this.sas = acc.sas;
      this.state = 'ready';
      const trusted = this.isTrusted;
      out.events.push({
        kind: 'ready',
        text: trusted ? '加密聊天已就绪（已信任该棋友）' : '请与对方核对安全码（首次），确认后方可发言',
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
    let text: string;
    try { text = openChat(this.sessionKey, w.ct); }
    catch (e) { out.events.push({ kind: 'notice', text: '收到无法解密的聊天消息，已忽略' }); return out; }
    text = sanitizeChat(text);
    if (!text) return out;
    if (w.seq < this.peerSeq) return out; // 乱序旧帧丢弃
    this.peerSeq = w.seq;
    const msg = this.toMessage(w, text, w.uid === this.opt.identity?.uid);
    if (this.opt.store.add(msg)) out.messages.push(msg);
    return out;
  }

  /** host 转发的观战消息：结构同 chat，from=spectator。 */
  private onRelay(w: Extract<ChatWire, { t: 'relay' }>, out: ChatSessionOut): ChatSessionOut {
    // 复用 chat 处理（relay 帧无 uid/nick 字段，这里仅占位提示；实际转发走 chat 帧）。
    void w; void out;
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
