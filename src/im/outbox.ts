/**
 * outbox.ts —— 社交主程演进预留：离线 outbox 与送达状态纯状态机（A-09 / B3）
 *
 * 定位：当前以游戏为主程，未来 IM 为主程时发送路径需支持「离线待发 / 发送失败重试 /
 *      送达确认」。本模块只交付可独立单测的数据结构与状态机，**不接线**：
 *      不改 ChatSession 发送路径、不改 ChatWire/ChatStore、不触网、不碰 DOM/localStorage。
 *
 * 去重口径与 src/net/chat.ts ChatStore.key 逐字一致：`${uid}:${from}:${seq}:${ts}`；
 * seq 为单会话递增，跨会话复用 seq 时靠 ts 区分，同一条消息重投仍去重。
 * 持久化一律经构造函数注入的 OutboxStorage（与 ChatStorage 结构兼容），
 * 坏注入（接口不全 / 非 JSON / 条目字段非法 / 重复键 / 写入抛错）一律拒绝且不污染内存态。
 */

export type DeliveryState = 'pending' | 'sent' | 'delivered' | 'failed';

export const DELIVERY_STATES: ReadonlyArray<DeliveryState> = ['pending', 'sent', 'delivered', 'failed'];
export const OUTBOX_DEFAULT_KEY = 'im-outbox-v1';
export const OUTBOX_MAX_PAYLOAD_SUMMARY = 280;

/** 与 ChatStorage 结构兼容的可注入持久化端口（不直接访问全局 localStorage）。 */
export interface OutboxStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 一条待发/在途/已送达/失败消息的最小持久化视图；不存密文或音频本体，只留载荷摘要。 */
export interface OutboxEntry {
  /** 发送者身份 uid（去重键 1） */
  uid: string;
  /** 发送通道/角色（去重键 2；当前 chat 通道为 Role，未来 IM 通道可扩展） */
  from: string;
  /** 单会话递增序号（去重键 3） */
  seq: number;
  /** 消息时间戳（去重键 4；跨会话 seq 从 0 重来时不撞旧键） */
  ts: number;
  /** 目标会话标识（如 'direct:<peerUid>'，与 gameIndex 完全解耦） */
  conversationId: string;
  /** 目标联系人 uid（社交主程路由主键） */
  peerUid: string;
  /** 载荷摘要（文本摘要/语音标签，不承载密文或 voiceData） */
  payloadSummary: string;
  state: DeliveryState;
  /** 已尝试发送次数（每次 markSent 自增；retryDue 受 maxAttempts 约束） */
  attempts: number;
  /** 最近一次失败原因；发送成功时清空 */
  lastError: string | null;
  createdAt: number;
  /** 最近一次状态迁移时刻（失败重试退避基准） */
  updatedAt: number;
}

export type OutboxDraft =
  Pick<OutboxEntry, 'uid' | 'from' | 'seq' | 'ts' | 'conversationId' | 'peerUid' | 'payloadSummary'> &
  { createdAt?: number };

/** 与 ChatStore.key 同口径的去重键（纯函数，供调用方与门禁核对）。 */
export function outboxKeyOf(e: Pick<OutboxEntry, 'uid' | 'from' | 'seq' | 'ts'>): string {
  return `${e.uid}:${e.from}:${e.seq}:${e.ts}`;
}

/** 仅允许的前向/重试跃迁；retryDue 独占 failed → pending。 */
const TRANSITIONS: Readonly<Record<DeliveryState, ReadonlyArray<DeliveryState>>> = {
  pending: ['sent', 'failed'],
  sent: ['delivered', 'failed'],
  delivered: [],
  failed: ['pending']
};

const PRUNE_PRIORITY: Readonly<Record<DeliveryState, number>> = {
  delivered: 0, failed: 1, sent: 2, pending: 3
};

function isValidEntry(v: unknown): v is OutboxEntry {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.uid === 'string' && o.uid.length > 0
    && typeof o.from === 'string' && o.from.length > 0
    && Number.isInteger(o.seq) && (o.seq as number) >= 0
    && Number.isFinite(o.ts) && (o.ts as number) >= 0
    && typeof o.conversationId === 'string' && o.conversationId.length > 0
    && typeof o.peerUid === 'string' && o.peerUid.length > 0
    && typeof o.payloadSummary === 'string'
    && DELIVERY_STATES.includes(o.state as DeliveryState)
    && Number.isInteger(o.attempts) && (o.attempts as number) >= 0
    && (o.lastError === null || typeof o.lastError === 'string')
    && Number.isFinite(o.createdAt) && (o.createdAt as number) >= 0
    && Number.isFinite(o.updatedAt) && (o.updatedAt as number) >= 0;
}

function assertStorage(storage: OutboxStorage | null): void {
  if (storage === null) return;
  if (typeof storage !== 'object' || typeof storage.getItem !== 'function'
      || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
    throw new Error('outbox 持久化注入非法：缺少 getItem/setItem/removeItem');
  }
}

function assertDraft(d: OutboxDraft): void {
  if (!d || typeof d !== 'object') throw new Error('outbox 入队参数非法');
  if (typeof d.uid !== 'string' || !d.uid) throw new Error('outbox 入队缺少 uid');
  if (typeof d.from !== 'string' || !d.from) throw new Error('outbox 入队缺少 from');
  if (!Number.isInteger(d.seq) || d.seq < 0) throw new Error('outbox 入队 seq 非法');
  if (!Number.isFinite(d.ts) || d.ts < 0) throw new Error('outbox 入队 ts 非法');
  if (typeof d.conversationId !== 'string' || !d.conversationId) throw new Error('outbox 入队缺少 conversationId');
  if (typeof d.peerUid !== 'string' || !d.peerUid) throw new Error('outbox 入队缺少 peerUid');
  if (typeof d.payloadSummary !== 'string') throw new Error('outbox 入队 payloadSummary 非法');
  if (d.createdAt !== undefined && (!Number.isFinite(d.createdAt) || d.createdAt < 0)) {
    throw new Error('outbox 入队 createdAt 非法');
  }
}

/** 失败退避：1s, 2s, 4s … 上限 60s；同一时刻多次 retryDue 不会重复入队。 */
export function outboxBackoffMs(attempts: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, attempts - 1));
}

const copy = (e: OutboxEntry): OutboxEntry => ({ ...e });

export class Outbox {
  private entries: OutboxEntry[] = [];
  private seen = new Set<string>();

  constructor(
    private readonly storage: OutboxStorage | null = null,
    private readonly key: string = OUTBOX_DEFAULT_KEY
  ) {
    assertStorage(storage);
    if (typeof key !== 'string' || !key) throw new Error('outbox 存储键非法');
    this.load();
  }

  /** 同键重投返回 null；新条目以 pending / attempts=0 入队。 */
  enqueue(draft: OutboxDraft, now = 0): OutboxEntry | null {
    assertDraft(draft);
    if (!Number.isFinite(now) || now < 0) throw new Error('outbox enqueue now 非法');
    const k = outboxKeyOf(draft);
    if (this.seen.has(k)) return null;
    const createdAt = draft.createdAt ?? now;
    const entry: OutboxEntry = {
      uid: draft.uid, from: draft.from, seq: draft.seq, ts: draft.ts,
      conversationId: draft.conversationId, peerUid: draft.peerUid,
      payloadSummary: draft.payloadSummary.slice(0, OUTBOX_MAX_PAYLOAD_SUMMARY),
      state: 'pending', attempts: 0, lastError: null, createdAt, updatedAt: createdAt
    };
    const next = this.entries.slice();
    next.push(entry);
    const nextSeen = new Set(this.seen);
    nextSeen.add(k);
    this.commit(next, nextSeen);
    return copy(entry);
  }

  markSent(target: string | OutboxEntry, now = 0): boolean {
    return this.transition(target, 'sent', now);
  }

  markDelivered(target: string | OutboxEntry, now = 0): boolean {
    return this.transition(target, 'delivered', now);
  }

  markFailed(target: string | OutboxEntry, error: string, now = 0): boolean {
    if (typeof error !== 'string' || !error) throw new Error('outbox markFailed 需要非空失败原因');
    return this.transition(target, 'failed', now, error.slice(0, OUTBOX_MAX_PAYLOAD_SUMMARY));
  }

  /**
   * 退避到期且 attempts < maxAttempts 的 failed 条目转回 pending，返回需重发的条目。
   * 超上限或退避未到期的条目保持 failed，绝不重复重投。
   */
  retryDue(now: number, maxAttempts: number): OutboxEntry[] {
    if (!Number.isFinite(now) || now < 0) throw new Error('outbox retryDue now 非法');
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('outbox retryDue maxAttempts 非法');
    const requeued: OutboxEntry[] = [];
    const next = this.entries.map((e) => {
      if (e.state !== 'failed' || e.attempts >= maxAttempts || now - e.updatedAt < outboxBackoffMs(e.attempts)) {
        return e;
      }
      const updated: OutboxEntry = { ...e, state: 'pending', updatedAt: now };
      requeued.push(updated);
      return updated;
    });
    if (requeued.length) this.commit(next, new Set(this.seen));
    return requeued.map(copy);
  }

  list(state?: DeliveryState): OutboxEntry[] {
    if (state !== undefined && !DELIVERY_STATES.includes(state)) throw new Error('outbox 未知送达状态');
    return this.entries.filter((e) => state === undefined || e.state === state).map(copy);
  }

  /** 优先清理已送达、再清理失败/在途/待发；同优先级按 createdAt 由旧到新，返回剔除条数。 */
  prune(maxEntries: number): number {
    if (!Number.isInteger(maxEntries) || maxEntries < 0) throw new Error('outbox prune maxEntries 非法');
    if (this.entries.length <= maxEntries) return 0;
    const keep = this.entries.slice().sort((a, b) => {
      const dp = PRUNE_PRIORITY[a.state] - PRUNE_PRIORITY[b.state];
      if (dp !== 0) return -dp;
      return b.createdAt - a.createdAt || b.seq - a.seq || b.ts - a.ts;
    }).slice(0, maxEntries);
    const keepKeys = new Set(keep.map(outboxKeyOf));
    const removed = this.entries.length - keep.length;
    this.commit(keep, keepKeys);
    return removed;
  }

  size(): number { return this.entries.length; }
  clear(): void { this.commit([], new Set()); }

  private transition(
    target: string | OutboxEntry,
    nextState: DeliveryState,
    now: number,
    error?: string
  ): boolean {
    if (!Number.isFinite(now) || now < 0) throw new Error('outbox 状态迁移 now 非法');
    const k = typeof target === 'string' ? target : outboxKeyOf(target);
    const i = this.entries.findIndex((e) => outboxKeyOf(e) === k);
    if (i < 0) return false;
    const cur = this.entries[i]!;
    if (!TRANSITIONS[cur.state].includes(nextState)) {
      throw new Error(`outbox 非法状态跃迁：${cur.state} → ${nextState}`);
    }
    const updated: OutboxEntry = {
      ...cur,
      state: nextState,
      attempts: nextState === 'sent' ? cur.attempts + 1 : cur.attempts,
      lastError: nextState === 'sent' ? null : (error !== undefined ? error : cur.lastError),
      updatedAt: now
    };
    const next = this.entries.slice();
    next[i] = updated;
    this.commit(next, new Set(this.seen));
    return true;
  }

  private load(): void {
    if (!this.storage) return;
    const blob = this.storage.getItem(this.key);
    if (blob === null || blob === '') return;
    let raw: unknown;
    try { raw = JSON.parse(blob); }
    catch (e) { throw new Error(`outbox 持久化数据非法：JSON 损坏（${e instanceof Error ? e.message : String(e)}）`); }
    if (!Array.isArray(raw)) throw new Error('outbox 持久化数据非法：根节点必须为数组');
    const seen = new Set<string>();
    const entries: OutboxEntry[] = [];
    for (const item of raw) {
      if (!isValidEntry(item)) throw new Error('outbox 持久化数据非法：条目字段不合法');
      const k = outboxKeyOf(item);
      if (seen.has(k)) throw new Error('outbox 持久化数据非法：重复去重键');
      seen.add(k);
      entries.push(copy(item));
    }
    this.entries = entries;
    this.seen = seen;
  }

  /** 事务式落盘：写入失败时回滚内存态并抛出，坏持久化注入绝不静默吞掉。 */
  private commit(next: OutboxEntry[], nextSeen: Set<string>): void {
    if (!this.storage) {
      this.entries = next;
      this.seen = nextSeen;
      return;
    }
    const prevEntries = this.entries;
    const prevSeen = this.seen;
    this.entries = next;
    this.seen = nextSeen;
    try {
      this.storage.setItem(this.key, JSON.stringify(next));
    } catch (e) {
      this.entries = prevEntries;
      this.seen = prevSeen;
      throw new Error(`outbox 持久化写入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
