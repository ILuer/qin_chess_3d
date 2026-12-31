/**
 * chatBridge.ts —— T-28 聊天胶水外迁（main.ts → root 层纯逻辑桥）
 *
 * 职责：把 main.ts 的即时通讯胶水（gate 上下文化、握手驱动、观众扇出/中转、
 *       HUD/Toast 派发、信任表落盘）从入口文件剥离，行为与迁移前逐字等价。
 * 边界：只依赖 net/chat 判据与 ChatSession/ChatSessionOut 类型；不碰 three/DOM，
 *       不持有 net / gameOver / hud 快照——全部通过 deps getter 实时读取。
 * 纪律：表现层只派发语义事件（HUD 展示由调用方注入），逻辑判据统一走 canChat（D-IM3）。
 */

import { canChat, type ChatGateCtx, type ChatMessage } from '../net/chat.ts';
import type { Role } from '../net/signaling.ts';
import type { ChatSessionEvent, ChatSessionOut } from './chatSession.ts';

/** 结构化 peer 契约（不 import 入口的 NetPeer / NetSpectator） */
export interface ChatBridgePeer {
  readonly isOpen?: boolean;
  sendChat(text: string): unknown;
}

export interface ChatBridgeSession {
  readonly isReady: boolean;
  readonly sasCode: string | null;
  kick(): ChatSessionOut;
  onWire(text: string, gate?: ChatGateCtx): ChatSessionOut;
  send(raw: string, gate: ChatGateCtx): ChatSessionOut;
  sendVoice(pcm: Uint8Array, durMs: number, gate: ChatGateCtx): ChatSessionOut;
  relayChat(src: {
    from: Role; uid: string; nick: string; seq: number; gameIndex: number; ts: number;
    text: string; voiceMs?: number
  }): string | null;
  confirmTrust(): ChatSessionEvent;
}

export interface ChatBridgeSpectator {
  readonly ready: boolean;
  readonly peer: ChatBridgePeer;
  readonly chatSession: ChatBridgeSession | null;
}

export interface ChatBridgeNet {
  readonly modeRole: Role | null;
  readonly peer: ChatBridgePeer | null;
  readonly ready: boolean;
  readonly halted: boolean;
  readonly matchSession: unknown | null;
  readonly spectators: ChatBridgeSpectator[];
}

/** IM 运行时视图（A6：identity/chatSession 归 ImRuntime 所有，chatBridge 只经此读，不读 net） */
export interface ChatBridgeIm {
  readonly identity: unknown | null;
  readonly chatSession: ChatBridgeSession | null;
  /** 游戏侧发言许可（主程经 ImRuntime.registerCanSpeak 注入；IM 不读 gameOver/gameRecorded） */
  canSpeak(): boolean;
  /** 主链路出站统一出口（经 ImTransport；失败的非握手帧由 ImRuntime 记入 outbox） */
  sendWires(wires: readonly string[]): { sent: number; failed: number };
}

export interface ChatBridgeHud {
  appendChatNotice(text: string): void;
  appendChatMessage(m: ChatMessage): void;
  pushDanmaku(m: ChatMessage): void;
  appendGameoverChatLine(line: string): void;
  setChatSas(sas: string, trusted: boolean): void;
  showToast(text: string, kind?: string, durationSec?: number): void;
}

export interface ChatBridgeDeps {
  getNet(): ChatBridgeNet;
  getIm(): ChatBridgeIm;
  getGameOver(): boolean;
  getHud(): ChatBridgeHud;
  refreshChatGate(): void;
  persistTrustedUids(): void;
}

export interface ChatBridge {
  chatGateCtx(): ChatGateCtx;
  flushChatWires(out: ChatSessionOut): void;
  driveChatHandshake(): void;
  fanoutChatToSpectators(m: ChatMessage): void;
  relaySpectatorMessage(m: ChatMessage, fromSp: ChatBridgeSpectator): void;
  handleChatEvents(out: ChatSessionOut): void;
  chatLineFor(m: ChatMessage): string;
  onChatWire(text: string): void;
  netSendChat(raw: string): void;
  netSendVoice(pcm: Uint8Array, durMs: number): void;
  netConfirmChatTrust(): void;
  /** 语义等价短别名（供门禁/调用方按职责名引用） */
  gateCtx(): ChatGateCtx;
  fanoutToSpectators(m: ChatMessage): void;
  lineFor(m: ChatMessage): string;
  onWire(text: string): void;
}

/**
 * 构造聊天桥。deps 全部是 getter/回调，跟随 main.ts 的可变局部（hud / gameOver / net），
 * 绝不在构造时快照；net 声明之后调用即可，函数声明提升保证薄壳转发安全。
 */
export function createChatBridge(deps: ChatBridgeDeps): ChatBridge {
  /** 观战门禁上下文：对局中禁言，局间窗口（已终局+已记账+未开下局）可发言。 */
  function chatGateCtx(): ChatGateCtx {
    const net = deps.getNet();
    const ms = net.matchSession;
    return {
      connected: !!net.peer?.isOpen || net.spectators.some(s => s.ready),
      halted: net.halted,
      ready: net.ready,
      // A6：局间发言窗口由游戏侧经 ImRuntime.registerCanSpeak 注入（IM 不再直读 gameOver/gameRecorded）
      inInterGame: !!ms && deps.getIm().canSpeak()
    };
  }

  /** 把 ChatSession 产出的 wire 只发主链路（握手帧不扇出；观众各自有独立会话握手）。 */
  function flushChatWires(out: ChatSessionOut): void {
    if (!out.wires.length) return;
    deps.getIm().sendWires(out.wires);
  }

  /**
   * 驱动所有 chat 会话的握手（幂等 + 可重发）。
   * kick() 产出的是缓存帧：通道尚未 open 时 sendChat 静默失败，但帧缓存在会话内，
   * 下次调用原样重发，不重新封装 → SAS/会话密钥不变。看门狗每 ~1s 调一次直到 ready。
   */
  function driveChatHandshake(): void {
    const net = deps.getNet();
    const im = deps.getIm();
    const hud = deps.getHud();
    if (!im.identity) return;                  // 无身份：等 identityRestore 注入后再驱动
    if (im.chatSession && !im.chatSession.isReady) {
      const out = im.chatSession.kick();
      handleChatEvents(out);
      flushChatWires(out);
    }
    for (const sp of net.spectators) {
      if (!sp.chatSession || sp.chatSession.isReady) continue;
      const out = sp.chatSession.kick();
      for (const e of out.events) {
        if (e.kind !== 'ready') hud.appendChatNotice(e.text);
      }
      for (const w of out.wires) sp.peer.sendChat(w);
    }
  }

  /**
   * host 把一条「已解密」的消息用每个观战席各自的会话密钥重新加密后扇出。
   * 明文只在 host 内存中转，绝不上线裸奔；观众用自己链路的 key 可解。
   */
  function fanoutChatToSpectators(m: ChatMessage): void {
    const net = deps.getNet();
    if (net.modeRole !== 'host') return;
    if (m.voiceMs) return;   // 语音消息暂不向观战席中转（仅 host↔guest）
    for (const sp of net.spectators) {
      if (!sp.ready || !sp.chatSession?.isReady) continue;
      const wire = sp.chatSession.relayChat({
        from: m.from, uid: m.uid, nick: m.nick,
        seq: m.seq, gameIndex: m.gameIndex, ts: m.ts, text: m.text
      });
      if (wire) sp.peer.sendChat(wire);
    }
  }

  /** host 收到观众 relay 后：把消息回送到 guest（主会话重加密）+ 扇出其余观众 + 本地展示。 */
  function relaySpectatorMessage(m: ChatMessage, fromSp: ChatBridgeSpectator): void {
    const net = deps.getNet();
    if (net.modeRole !== 'host') return;
    if (!canChat('spectator', chatGateCtx())) return;   // 上行扇出兜底门禁（S3a）
    const hud = deps.getHud();
    hud.appendChatMessage(m);
    hud.pushDanmaku(m);
    if (deps.getGameOver()) hud.appendGameoverChatLine(`${m.nick}（观战）：${m.text}`);
    const im = deps.getIm();
    if (im.chatSession?.isReady) {
      const toGuest = im.chatSession.relayChat(m);
      if (toGuest) im.sendWires([toGuest]);
    }
    for (const sp of net.spectators) {
      if (sp === fromSp || !sp.ready || !sp.chatSession?.isReady) continue;
      const wire = sp.chatSession.relayChat({
        from: m.from, uid: m.uid, nick: m.nick,
        seq: m.seq, gameIndex: m.gameIndex, ts: m.ts, text: m.text
      });
      if (wire) sp.peer.sendChat(wire);
    }
  }

  /** 消费会话事件：SAS 提示上 HUD；信任确认后落盘（TOFU）。 */
  function handleChatEvents(out: ChatSessionOut): void {
    const hud = deps.getHud();
    for (const e of out.events) {
      if (e.kind === 'ready' && e.sas) {
        hud.setChatSas(e.sas, !!e.trusted);  // SAS 卡片：可选核验，不再阻断发言
      }
      hud.appendChatNotice(e.text);          // 就绪/提示一律入消息流，用户看得到状态
    }
  }

  /** 聊天/语音统一的历史行文案（终局内嵌聊天用）。 */
  function chatLineFor(m: ChatMessage): string {
    if (m.voiceMs) return `${m.nick}${m.mine ? '（我）' : ''}：[语音 ${(m.voiceMs / 1000).toFixed(1)} 秒]`;
    return `${m.nick}${m.mine ? '（我）' : ''}：${m.text}`;
  }

  /** 收到 qin-chat 文本：只进聊天状态机，绝不进 MatchController。 */
  function onChatWire(text: string): void {
    const net = deps.getNet();
    const im = deps.getIm();
    if (!im.chatSession) return;
    const out = im.chatSession.onWire(text);
    const hud = deps.getHud();
    handleChatEvents(out);
    for (const m of out.messages) {
      hud.appendChatMessage(m);        // 语音消息在此自动播放（非自己发的）
      hud.pushDanmaku(m);              // 文字弹幕「昵称：内容」/ 语音弹幕「昵称：喇叭（播放时动态）」
      if (deps.getGameOver()) hud.appendGameoverChatLine(chatLineFor(m));
      if (net.modeRole === 'host') fanoutChatToSpectators(m); // host 中转给观众（语音在内部跳过）
    }
    // 被动方握手会产生回 hello / kem，原路发回（不扇出：观众各自握手）。
    flushChatWires(out);
    deps.refreshChatGate();
  }

  /** 本地发送聊天（由 HUD 回调触发）。 */
  function netSendChat(raw: string): void {
    const net = deps.getNet();
    const im = deps.getIm();
    const hud = deps.getHud();
    if (!im.chatSession) { hud.showToast('请先进入联机对局', 'warn'); return; }
    const out = im.chatSession.send(raw, chatGateCtx());
    handleChatEvents(out);
    for (const m of out.messages) {
      hud.appendChatMessage(m);
      hud.pushDanmaku(m);
      if (deps.getGameOver()) hud.appendGameoverChatLine(chatLineFor(m));
      if (net.modeRole === 'host') fanoutChatToSpectators(m);
    }
    flushChatWires(out);
  }

  /** 本地发送语音消息（HUD 按住说话录音 → μ-law 8kHz → ChatSession 加密上线）。 */
  function netSendVoice(pcm: Uint8Array, durMs: number): void {
    const net = deps.getNet();
    const im = deps.getIm();
    const hud = deps.getHud();
    if (!im.chatSession) { hud.showToast('请先进入联机对局', 'warn'); return; }
    const out = im.chatSession.sendVoice(pcm, durMs, chatGateCtx());
    if (out.wires.length === 0) {
      const notice = out.events.find(e => e.kind === 'notice');
      if (notice) hud.showToast(notice.text, 'warn', 2.6);
    }
    handleChatEvents(out);
    for (const m of out.messages) {
      hud.appendChatMessage(m);
      hud.pushDanmaku(m);
      if (deps.getGameOver()) hud.appendGameoverChatLine(chatLineFor(m));
    }
    flushChatWires(out);
  }

  /** 用户点「标记为已核验」：记 uid 入信任表，仅更新徽章；不影响收发。 */
  function netConfirmChatTrust(): void {
    const im = deps.getIm();
    if (!im.chatSession) return;
    const ev = im.chatSession.confirmTrust();
    deps.persistTrustedUids();
    const hud = deps.getHud();
    hud.appendChatNotice(ev.text);
    hud.setChatSas(im.chatSession.sasCode || '', true);
    deps.refreshChatGate();
  }

  return {
    chatGateCtx, flushChatWires, driveChatHandshake, fanoutChatToSpectators,
    relaySpectatorMessage, handleChatEvents, chatLineFor, onChatWire,
    netSendChat, netSendVoice, netConfirmChatTrust,
    gateCtx: chatGateCtx,
    fanoutToSpectators: fanoutChatToSpectators,
    lineFor: chatLineFor,
    onWire: onChatWire
  };
}
