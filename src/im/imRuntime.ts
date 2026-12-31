/**
 * imRuntime.ts —— IM 运行时（北极星 ② 第一步：IM 生命周期从游戏 NetRuntime 拆出）
 *
 * 职责：IM 状态唯一所有者 —— 身份根（仅内存）/ 本机聊天记录 ChatStore / 主会话（host↔guest）/
 *       TOFU 信任表 / 出站 outbox / 会话键 conversationId（对端 uid 派生，与 gameIndex 解耦）/
 *       ChatSession 唯一工厂（主会话与观战链路共用，main 不再 new ChatSession）。
 *
 * 边界：只依赖 im/* 与 net 纯逻辑类型（不 import main.ts / gameState / flipRuntime / three / DOM）。
 * 接线：游戏主程只注入 ImTransport 适配器（isOpen/sendRaw/roleOf）与 canSpeak() 回调，
 *       IM 自身不读 gameOver / net 联机字段；后续以 IM 为主程时可直接替换 transport 实现。
 */
import { ChatSession, type ChatSessionOptions } from './chatSession.ts';
import { ChatStore, decodeChatWire, type ChatStorage } from '../net/chat.ts';
import { Outbox, type OutboxStorage } from './outbox.ts';
import { directConversationId } from './conversationModel.ts';
import type { IdentityKeys } from './identity.ts';
import type { Role } from '../net/signaling.ts';

/** 发送通道适配器：主程把游戏数据通道（或未来 IM 通道）包成这三件事交给 IM */
export interface ImTransport {
  /** 通道是否已打开可发 */
  isOpen(): boolean;
  /** 发送一条 qin-chat 文本；返回是否已交付 */
  sendRaw(text: string): boolean;
  /** 当前本地角色（host/guest/spectator），未入房为 null */
  roleOf(): Role | null;
}

export interface ImRuntimeDeps {
  /** chatStore + outbox 共用的持久化适配（不可用时为 null → 静默内存态） */
  storage: (ChatStorage & OutboxStorage) | null;
  loadTrusted(): Set<string>;
  persistTrusted(uids: Set<string>): void;
}

export interface ImSessionSpec {
  role: Role;
  nick: string;
  /** 局内标签；可省略（与 IM 会话键解耦，缺省按第 1 局记录） */
  gameIndex?: number;
  initiator: boolean;
}

export class ImRuntime {
  /** 用户自持身份根；仅内存，永不落盘（C1） */
  identity: IdentityKeys | null = null;
  /** 本机聊天记录（跨刷新保留，本机视图） */
  readonly chatStore: ChatStore;
  /** host↔guest 的 E2EE 主会话 */
  chatSession: ChatSession | null = null;
  /** SAS 首次确认后按 uid 记住（TOFU） */
  readonly trustedUids: Set<string>;
  /** 出站待发/失败重试队列（社交主程预留；当前仅记录发送失败的 chat 帧） */
  readonly outbox: Outbox;

  private readonly deps: ImRuntimeDeps;
  private transport: ImTransport | null = null;
  private canSpeakCb: (() => boolean) | null = null;
  /** 会话键提示：对端 uid（握手完成后以 chatSession.peerUid 为准，此前可由主程显式 notePeer） */
  private peerUidHint: string | null = null;

  constructor(deps: ImRuntimeDeps) {
    this.deps = deps;
    this.chatStore = new ChatStore(deps.storage);
    this.trustedUids = deps.loadTrusted();
    this.outbox = new Outbox(deps.storage);
  }

  /** 当前会话键（direct:<peerUid>，与 gameIndex 完全解耦） */
  get conversationId(): string | null {
    const uid = this.chatSession?.peerUid ?? this.peerUidHint;
    return uid ? directConversationId(uid) : null;
  }

  /** 主程显式告知对端 uid（如入房信令里的房主 uid），供 outbox 路由 */
  notePeer(uid: string | null): void {
    this.peerUidHint = uid && /^[0-9a-f]{32}$/.test(uid) ? uid : null;
  }

  /** 注入发送通道适配器（主程只传适配器，IM 不读 net 内部字段） */
  attachTransport(t: ImTransport | null): void { this.transport = t; }

  /** 注入游戏侧发言许可回调（局中禁言 / 局间窗口 / 身份就绪），由主程注册；IM 不读 gameOver */
  registerCanSpeak(fn: (() => boolean) | null): void { this.canSpeakCb = fn; }

  /** 当前是否允许发言（未注册回调时默认允许） */
  canSpeak(): boolean { return this.canSpeakCb ? !!this.canSpeakCb() : true; }

  /** 信任表落盘（唯一出口） */
  persistTrusted(): void {
    try { this.deps.persistTrusted(this.trustedUids); } catch { /* 静默降级 */ }
  }

  /** 身份注入：写身份根 + 按 uid 分片重读加密历史 + 续接已存在的主会话 */
  installIdentity(keys: IdentityKeys): void {
    this.identity = keys;
    this.chatStore.setStorageKey(keys.storageKey, keys.uid);
    if (this.chatSession) this.chatSession.setIdentity(keys);
  }

  /** 忘记本机：清内存身份（聊天密文留待下次身份重设，自动解不开） */
  clearIdentity(): void { this.identity = null; }

  /** ChatSession 唯一工厂（主会话 / 观战链路共用；main 不再 new ChatSession） */
  private newSession(spec: ImSessionSpec): ChatSession {
    const opt: ChatSessionOptions = {
      role: spec.role,
      identity: this.identity,
      nick: spec.nick,
      gameIndex: spec.gameIndex ?? 1,
      initiator: spec.initiator,
      trustedUids: this.trustedUids,
      store: this.chatStore
    };
    return new ChatSession(opt);
  }

  /** 建立 host↔guest 主会话（替换旧会话并清空旧会话键） */
  createMainSession(spec: ImSessionSpec): ChatSession {
    this.chatSession = this.newSession(spec);
    return this.chatSession;
  }

  /** 建立 host↔某观众的独立 E2EE 会话（不改主会话；host 侧每条观战链路一个实例） */
  createSpectatorSession(spec: { nick: string; gameIndex?: number }): ChatSession {
    return this.newSession({ role: 'host', nick: spec.nick, gameIndex: spec.gameIndex, initiator: true });
  }

  /** 离开/清场：会话密钥仅内存，离开即弃 */
  clearMainSession(): void {
    this.chatSession = null;
    this.peerUidHint = null;
  }

  /**
   * 出站统一出口：经注入 transport 发出 wires；失败的非握手帧进 outbox（待重试；社交主程预留）。
   * 握手帧（hello/kem）不进 outbox —— ChatSession 内部已缓存原帧可重发，重入 outbox 会破坏握手幂等。
   */
  sendWires(wires: readonly string[], now = Date.now()): { sent: number; failed: number } {
    let sent = 0, failed = 0;
    for (const w of wires) {
      if (this.trySendRaw(w)) { sent++; continue; }
      failed++;
      this.enqueueFailedWire(w, now);
    }
    return { sent, failed };
  }

  private trySendRaw(text: string): boolean {
    const t = this.transport;
    if (!t || !t.isOpen()) return false;
    try { return !!t.sendRaw(text); } catch { return false; }
  }

  /** 出站失败入 outbox：仅记录可路由的 chat 帧（需会话键 + 对端 uid 已知） */
  private enqueueFailedWire(wire: string, now: number): void {
    const w = decodeChatWire(wire);
    if (!w || w.t !== 'chat') return;
    const peerUid = this.chatSession?.peerUid ?? this.peerUidHint;
    const conv = peerUid ? directConversationId(peerUid) : null;
    if (!peerUid || !conv) return;
    try {
      const entry = this.outbox.enqueue({
        uid: w.uid, from: w.from, seq: w.seq, ts: w.ts,
        conversationId: conv, peerUid, payloadSummary: '[chat]', createdAt: now
      }, now);
      if (entry) this.outbox.markFailed(entry, 'transport-send-failed', now);
    } catch { /* outbox 写入失败不阻断发送主链路 */ }
  }
}
