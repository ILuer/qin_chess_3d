/**
 * chat.ts —— 即时通讯纯逻辑（T-IM-A2 / 契约 §3）
 *
 * 独立 qin-chat 通道协议；绝不进 MatchController，棋局帧也绝不进这里。
 * 线上三段：hello（交换身份公钥）/ kem（封装会话密钥）/ chat（AES 密文）。
 * 文本在发送端清洗+加密，密文上线的 `ct` 是 base64url，明文不裸奔。
 *
 * 纪律：不 import three、不碰 DOM（存储层用可注入 Storage 接口）、node 可直接断言。
 */

import type { Role } from './signaling.ts';
import { gcm } from '@noble/ciphers/aes.js';
import { bytesToBase64Url, base64UrlToBytes, concatBytes, equalBytes } from './bin.ts';
import { VOICE_MAX_MS, VOICE_MAX_BYTES } from '../core/voiceLimits.ts';
import { MAX_MATCH_WIRE_CHARS } from './match.ts';

export const CHAT_VERSION = 1;
export const CHAT_MAX_TEXT = 280;                 // 单条文本上限，防刷屏
import { STORAGE_KEYS } from '../core/storageKeys.ts';

export const CHAT_STORE_KEY = STORAGE_KEYS.chatHistory;
export const CHAT_STORE_LIMIT = 300;              // 环形缓冲上限
/** R-06：单条密文 base64url 长度上限（正常密文远小于此值；超限即坏帧，防大 ct 打满解码）。 */
export const CHAT_MAX_CT_LEN = 4096;
/** C5：hello 身份字段定长上限（ML-DSA-65 sp≈2604 / ML-KEM-768 kp≈1580 / ML-DSA-65 sig≈4412 字符，留余量） */
export const CHAT_MAX_HELLO_SP_LEN = 4096;
export const CHAT_MAX_HELLO_KP_LEN = 2048;
export const CHAT_MAX_HELLO_SIG_LEN = 8192;
/** C6：聊天帧总长上限（与 decodeMatchWire 的 MAX_MATCH_WIRE_CHARS 同口径，防超长帧整串 JSON.parse） */
export const CHAT_MAX_WIRE_CHARS = MAX_MATCH_WIRE_CHARS;
export const CHAT_BLOCKLIST: ReadonlyArray<string> = ['广告', '赌博', '外挂'];

/** 线上帧（全部 base64url 携带二进制；文本已加密，ct 为密文）。 */
export type ChatWire =
  /** C7：hello 可带握手 nonce `n`（发起方生成）；kem 原样回显该 nonce，发起方据此拒绝重放的旧 kem */
  | { v: number; t: 'hello'; from: Role; uid: string; nick: string; sp: string; kp: string; sig: string; n?: string }
  | { v: number; t: 'kem'; from: Role; ct: string; n?: string }
  | { v: number; t: 'relay'; from: Role; ct: string }
  | { v: number; t: 'chat'; from: Role; uid: string; nick: string; seq: number; gameIndex: number; ts: number; ct: string }
  /** 语音消息：ct 是二进制 μ-law 8kHz 字节的 AES-GCM 密文（base64url）；durMs 为时长。 */
  | { v: number; t: 'voice'; from: Role; uid: string; nick: string; seq: number; gameIndex: number; ts: number; durMs: number; ct: string };

/** 解密后的展示消息（本地视图）。 */
export interface ChatMessage {
  from: Role;
  uid: string;
  uidShort: string;
  nick: string;
  text: string;
  seq: number;
  gameIndex: number;
  ts: number;
  mine: boolean;
  /** 语音消息时长（ms）；>0 表示这是一条语音弹幕 */
  voiceMs?: number;
  /** 语音原始 μ-law 字节的 base64url（仅内存态；落盘时剥离，避免 localStorage 膨胀） */
  voiceData?: string;
}

function isRole(v: unknown): v is Role {
  return v === 'host' || v === 'guest' || v === 'spectator';
}

/** 严格编码：拒绝非法字段，坏数据不上线（对称于 encodeMatchWire 的纪律）。 */
export function encodeChatWire(w: ChatWire): string {
  const clean = normalizeChatWire(w);
  if (!clean) throw new Error('聊天帧字段非法');
  return JSON.stringify(clean);
}

/** 坏帧返回 null，由调用方 toast/忽略，绝不静默执行。 */
export function decodeChatWire(text: string): ChatWire | null {
  const s = typeof text === 'string' ? text : String(text ?? '');
  // C6：总长上限先于 JSON.parse（与 decodeMatchWire 同口径）
  if (s.length === 0 || s.length > CHAT_MAX_WIRE_CHARS) return null;
  let raw: unknown;
  try { raw = JSON.parse(s); } catch (e) { return null; }
  return normalizeChatWire(raw);
}

function normalizeChatWire(raw: unknown): ChatWire | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (Number(o.v) !== CHAT_VERSION || !isRole(o.from)) return null;
  /** 键集合校验：必须字段齐全且不得夹带未知字段（可选字段白名单由调用方给出） */
  const keysWithin = (obj: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean => {
    const keys = Object.keys(obj);
    for (const k of required) if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
    const allowed = new Set([...required, ...optional]);
    return keys.every((k) => allowed.has(k));
  };
  // base64url 严格性由 base64UrlToBytes 验证；这里先做字符集合法性预检。
  const b64ok = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v);
  const uidOk = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
  switch (o.t) {
    case 'hello': {
      // C7：hello 可选带握手 nonce n（base64url 8–64 字符）；键集合须恰为已知字段（防夹带未知字段）
      if (!keysWithin(o, ['v', 't', 'from', 'uid', 'nick', 'sp', 'kp', 'sig'], ['n'])) return null;
      if (!uidOk(o.uid) || typeof o.nick !== 'string' || !b64ok(o.sp) || !b64ok(o.kp) || !b64ok(o.sig)) return null;
      if (o.nick.length > 40) return null;
      if (o.n !== undefined && (typeof o.n !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(o.n))) return null;
      // C5：身份字段定长上限（超长 sp/kp/sig 在验签前就拒收，不再让超长帧进入 ML-DSA 验签）
      if (o.sp.length > CHAT_MAX_HELLO_SP_LEN || o.kp.length > CHAT_MAX_HELLO_KP_LEN
        || o.sig.length > CHAT_MAX_HELLO_SIG_LEN) return null;
      return { v: CHAT_VERSION, t: 'hello', from: o.from, uid: o.uid, nick: o.nick, sp: o.sp, kp: o.kp, sig: o.sig,
        ...(o.n !== undefined ? { n: o.n as string } : {}) };
    }
    case 'kem': {
      // R-06：base64url 定长有界；C7：kem 可回显 nonce n（发起方校验）
      if (!keysWithin(o, ['v', 't', 'from', 'ct'], ['n'])) return null;
      if (!b64ok(o.ct) || o.ct.length > CHAT_MAX_CT_LEN) return null;
      if (o.n !== undefined && (typeof o.n !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(o.n))) return null;
      return { v: CHAT_VERSION, t: 'kem', from: o.from, ct: o.ct, ...(o.n !== undefined ? { n: o.n as string } : {}) };
    }
    case 'relay': {
      if (!keysWithin(o, ['v', 't', 'from', 'ct'])) return null;
      if (!b64ok(o.ct) || o.ct.length > CHAT_MAX_CT_LEN) return null;
      return { v: CHAT_VERSION, t: 'relay', from: o.from, ct: o.ct };
    }
    case 'chat':
      if (!uidOk(o.uid) || typeof o.nick !== 'string' || o.nick.length > 40) return null;
      if (!Number.isInteger(o.seq) || (o.seq as number) < 0) return null;
      // A6：gameIndex 可选（IM 消息按对话而非局号切分；缺省归一为 1，老帧/新帧互操作）
      if (o.gameIndex !== undefined && (!Number.isInteger(o.gameIndex) || (o.gameIndex as number) < 1)) return null;
      if (!Number.isFinite(o.ts) || (o.ts as number) < 0) return null;
      if (!b64ok(o.ct) || o.ct.length > CHAT_MAX_CT_LEN) return null;
      return { v: CHAT_VERSION, t: 'chat', from: o.from, uid: o.uid, nick: o.nick,
        seq: o.seq as number, gameIndex: o.gameIndex === undefined ? 1 : o.gameIndex as number, ts: o.ts as number, ct: o.ct };
    case 'voice':
      if (!uidOk(o.uid) || typeof o.nick !== 'string' || o.nick.length > 40) return null;
      if (!Number.isInteger(o.seq) || (o.seq as number) < 0) return null;
      if (o.gameIndex !== undefined && (!Number.isInteger(o.gameIndex) || (o.gameIndex as number) < 1)) return null;
      if (!Number.isFinite(o.ts) || (o.ts as number) < 0) return null;
      if (!Number.isInteger(o.durMs) || (o.durMs as number) < 1 || (o.durMs as number) > VOICE_MAX_MS) return null;
      if (!b64ok(o.ct) || o.ct.length > Math.ceil((VOICE_MAX_BYTES + 28) * 4 / 3) + 8) return null;
      return { v: CHAT_VERSION, t: 'voice', from: o.from, uid: o.uid, nick: o.nick,
        seq: o.seq as number, gameIndex: o.gameIndex === undefined ? 1 : o.gameIndex as number, ts: o.ts as number,
        durMs: o.durMs as number, ct: o.ct };
    default: return null;
  }
}

/** base64url 字段安全取出（归一化已保证合法，失败即坏帧）。 */
export function wireBytes(w: ChatWire, field: 'sp' | 'kp' | 'sig' | 'ct'): Uint8Array {
  const v = (w as unknown as Record<string, unknown>)[field];
  if (typeof v !== 'string') throw new Error('字段不是 base64url');
  return base64UrlToBytes(v);
}

/** 文本清洗：控制字符剥离 + 空白归一 + blocklist 打码 + 长度上限。返回空串表示拒发。 */
export function sanitizeChat(raw: unknown): string {
  let s = typeof raw === 'string' ? raw : '';
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  for (const word of CHAT_BLOCKLIST) {
    if (word && s.includes(word)) s = s.split(word).join('*'.repeat(word.length));
  }
  return s.slice(0, CHAT_MAX_TEXT);
}

/** 快捷短语（秦风，克制 6 条）。 */
export const CHAT_QUICK_PHRASES: ReadonlyArray<string> = [
  '请指教', '好棋', '承让', '再来一局', '认输了', '手下留情'
];

/** 发言门禁上下文（唯一真源由 main 注入，门禁本身纯函数）。 */
export interface ChatGateCtx {
  connected: boolean;
  halted: boolean;
  ready: boolean;
  /** 观战专用：处于「对局结束且已记账、下一局未开始」的局间窗口。 */
  inInterGame: boolean;
}

/**
 * canChat：统一判据。观战对局中禁言，仅局间可发言（契约 D-IM3）。
 * 负样本（未连接/停局/未就绪/观战对局中/局间已关）全部 false。
 */
export function canChat(role: Role, ctx: ChatGateCtx): boolean {
  if (!ctx.connected || ctx.halted || !ctx.ready) return false;
  if (role === 'spectator') return ctx.inInterGame;
  return true;
}

/** 门禁禁用原因（UI title 用；可发言返回空串）。 */
export function chatDisabledReason(role: Role, ctx: ChatGateCtx): string {
  if (!ctx.connected) return '尚未连接对端';
  if (ctx.halted) return '对局已停止';
  if (!ctx.ready) return '数据通道未就绪';
  if (role === 'spectator' && !ctx.inInterGame) return '观战席对局中禁言，局间方可发言';
  return '';
}

/** 可注入 Storage：node 测试传内存实现；浏览器传 window.localStorage。 */
export interface ChatStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * 聊天记录环形缓冲（按 uid+seq 去重，ts 排序）。
 * 🔴 C3 存储加密：落盘前用 identity.storageKey（AES-256-GCM）加密，
 *    无 key 时只在内存保留、绝不写明文。旧版明文记录一律忽略（不兼容即丢弃）。
 */
export class ChatStore {
  private messages: ChatMessage[] = [];
  private seen = new Set<string>();
  private encKey: Uint8Array | null = null;
  /** 按 uid 分片：换身份读写各自的密文，避免解不开旧 key 的历史被静默吞掉。 */
  private shard = '';
  /** load() 批量 add 期间抑制逐条 persist，避免 O(n²) 全量加密写盘。 */
  private loading = false;

  constructor(private readonly storage: ChatStorage | null = null, encKey: Uint8Array | null = null, uid?: string) {
    this.encKey = encKey;
    this.shard = typeof uid === 'string' && /^[0-9a-f]{32}$/.test(uid) ? uid.slice(0, 8) : '';
    if (encKey) this.load();
  }

  /** 当前身份的落盘键（无分片时保持旧键名，兼容既有测试/数据）。 */
  private storeKey(): string { return this.shard ? `${CHAT_STORE_KEY}:${this.shard}` : CHAT_STORE_KEY; }

  /**
   * 身份派生完成后注入存储 key 并重读加密历史（冷启动恢复路径）。
   * 🔴 换 key（换身份）必须先清空内存，否则上一身份的历史会串进新身份视图；
   *    同时切换 uid 分片键，各身份密文互不覆盖。
   */
  setStorageKey(encKey: Uint8Array, uid?: string): void {
    const nextShard = typeof uid === 'string' && /^[0-9a-f]{32}$/.test(uid) ? uid.slice(0, 8) : '';
    const keyChanged = !this.encKey || !equalKey(this.encKey, encKey) || nextShard !== this.shard;
    if (keyChanged) {
      this.messages = [];
      this.seen.clear();
    }
    this.encKey = encKey;
    this.shard = nextShard;
    this.load();
  }

  /**
   * 去重键必须带 ts：seq 是「单会话内递增」，重连/刷新后新会话 seq 从 0 重来，
   * 若只按 uid:from:seq 去重，新会话来消息会撞上历史记录里的旧键被静默丢弃
   * （旧实现实测：刷新后收到 hello-2/reply-2 均为空）。
   * 同一条帧重投时 uid/from/seq/ts 四项全同，仍能正常去重。
   */
  private key(m: ChatMessage): string { return `${m.uid}:${m.from}:${m.seq}:${m.ts}`; }

  add(m: ChatMessage): boolean {
    const k = this.key(m);
    if (this.seen.has(k)) return false;
    this.seen.add(k);
    this.messages.push(m);
    if (this.messages.length > CHAT_STORE_LIMIT) {
      const dropped = this.messages.splice(0, this.messages.length - CHAT_STORE_LIMIT);
      for (const d of dropped) this.seen.delete(this.key(d));
    }
    this.messages.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    if (!this.loading) this.persist();   // load 批量装载时抑制逐条全量写盘
    return true;
  }

  list(): ReadonlyArray<ChatMessage> { return this.messages.slice(); }
  size(): number { return this.messages.length; }

  clear(): void {
    this.messages = [];
    this.seen.clear();
    try { this.storage?.removeItem(this.storeKey()); } catch (e) { /* 静默降级 */ }
  }

  private load(): void {
    if (!this.storage || !this.encKey) return;
    this.loading = true;
    let loaded = 0;
    try {
      const blob = this.storage.getItem(this.storeKey());
      if (!blob) return;
      const raw = base64UrlToBytes(blob);
      if (raw.length < 12 + 16) return; // nonce + GCM tag 最小长度
      const nonce = raw.subarray(0, 12);
      const pt = gcm(this.encKey, nonce).decrypt(raw.subarray(12));
      const arr = JSON.parse(new TextDecoder().decode(pt));
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const m = item as Record<string, unknown>;
        if (typeof m.uid !== 'string' || typeof m.text !== 'string' || !isRole(m.from)) continue;
        const before = this.messages.length;
        const voiceMs = Number.isInteger(m.voiceMs) && (m.voiceMs as number) > 0 && (m.voiceMs as number) <= VOICE_MAX_MS
          ? m.voiceMs as number : undefined;
        this.add({
          from: m.from,
          uid: m.uid,
          uidShort: typeof m.uidShort === 'string' ? m.uidShort : m.uid.slice(0, 8),
          nick: typeof m.nick === 'string' ? m.nick : '玩家',
          text: sanitizeChat(m.text).slice(0, CHAT_MAX_TEXT),
          seq: Number.isInteger(m.seq) ? (m.seq as number) : 0,
          gameIndex: Number.isInteger(m.gameIndex) ? (m.gameIndex as number) : 1,
          ts: Number.isFinite(m.ts) ? (m.ts as number) : 0,
          mine: !!m.mine,
          // 音频本体不落盘（见 persist 剥离）：重载后只保留「语音 N 秒」记录，不可重播。
          ...(voiceMs ? { voiceMs } : {})
        });
        if (this.messages.length > before) loaded++;
      }
    } catch (e) { /* 坏 JSON / 不可用 → 静默降级为空 */ }
    finally {
      this.loading = false;
      // 只在真正读入了消息时回写一次（规范化 seq/ts 等），避免 O(n²) 逐条写盘。
      if (loaded > 0) this.persist();
    }
  }

  private persist(): void {
    if (!this.storage || !this.encKey) return; // 无 key 绝不写明文
    try {
      const nonce = new Uint8Array(12);
      crypto.getRandomValues(nonce);
      // 语音音频仅内存态：落盘前剥离 voiceData（历史只留 voiceMs 记录，避免每次写盘全量加密几十 KB 音频）。
      const slim = this.messages.map(m => m.voiceData ? { ...m, voiceData: undefined } : m);
      const pt = new TextEncoder().encode(JSON.stringify(slim));
      const ct = gcm(this.encKey, nonce).encrypt(pt);
      this.storage.setItem(this.storeKey(), bytesToBase64Url(concatBytes(nonce, ct)));
    } catch (e) { /* 隐私模式配额拒绝 → 静默降级，功能降为内存态 */ }
  }
}

/** Uint8Array 等值比较（定长 key，定长短路即可）。 */
function equalKey(a: Uint8Array, b: Uint8Array): boolean {
  return equalBytes(a, b);
}
