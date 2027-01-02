/**
 * match.ts —— 走法通道 + 本地权威校验 + 一致性自检 + 断线重放（纯逻辑层）。
 *
 * 分层纪律（knowledge/02 §2/§3）：
 *  - 不 import Three.js、不碰 DOM；走法序列化 / 校验 / 重放全是纯函数，node 下可跑断言。
 *  - 对外只有语义事件（net:move / net:move-rejected / net:divergence / net:replay-done /
 *    net:gameover 等），本层不写 GameState 以外的全局状态。
 *  - 传输层用 serializeMove/deserializeMove 这两个纯函数；WebRTC 收发由 T-002 做薄适配。
 *
 * 冻结契约：
 *  - 走法载荷只传 {from:{file:0-8,rank:0-9}, to:{file:0-8,rank:0-9}}（与 save.moves 一致）；
 *    GameState.toUcci() 仅供显示，不作传输格式。
 *  - 收到对端走法先过 gs.move(from,to)（force=false），非法即拒绝并上报，绝不信任对端声称的结果。
 *  - 每步后双方各自独立算 board.hash() 再比对，不等即抛"局面分叉"停局。
 *  - 重连复用 save.ts 的 startFen + moves 有序重放（同 main.ts 读档），toFen() 必须逐字相等。
 */

import { GameState } from '../core/gameState.ts';
import type { MoveRecord } from '../core/gameState.ts';
import { RED, BLACK } from '../core/constants.ts';
import { buildSave, normalizeSave, type SaveData } from '../core/save.ts';
import type { Role } from './signaling.ts';

// ---------------------------------------------------------------------------
// 走法载荷：纯数据 + 严格校验（范围与 save.normalizeSave 的 moves 同口径）
// ---------------------------------------------------------------------------

export interface Coord { file: number; rank: number }
export interface MovePayload { from: Coord; to: Coord }

export class MoveValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoveValidationError';
  }
}

export function isCoord(c: unknown): c is Coord {
  if (!c || typeof c !== 'object') return false;
  const o = c as Record<string, unknown>;
  return Number.isInteger(o.file) && Number.isInteger(o.rank)
    && (o.file as number) >= 0 && (o.file as number) <= 8
    && (o.rank as number) >= 0 && (o.rank as number) <= 9;
}

export function isMovePayload(m: unknown): m is MovePayload {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  return isCoord(o.from) && isCoord(o.to);
}

export function normalizeMovePayload(m: unknown): MovePayload {
  if (!isMovePayload(m)) throw new MoveValidationError('走法载荷非法：file 需在棋盘列范围、rank 需在棋盘行范围且均为整数');
  return {
    from: { file: m.from.file, rank: m.from.rank },
    to: { file: m.to.file, rank: m.to.rank }
  };
}

/** 走法 → 纯文本（只含 from/to 四个整数；不写 UCCI）。 */
export function serializeMove(m: MovePayload): string {
  const p = normalizeMovePayload(m);
  return JSON.stringify({ from: p.from, to: p.to });
}

/** 纯文本 → 走法；坏文本抛 MoveValidationError，绝不静默丢步。 */
export function deserializeMove(text: string): MovePayload {
  let raw: unknown;
  try { raw = JSON.parse(String(text ?? '')); }
  catch (e) { throw new MoveValidationError('走法文本不是合法 JSON'); }
  return normalizeMovePayload(raw);
}

/**
 * 线协议信封：外层只加 t/h 两个元字段，内层 m 仍是冻结的 {from,to} 走法载荷。
 * hash 独立成字段、不塞进走法载荷，避免把显示/校验信息混入冻结契约。
 */
export interface MoveWire { t: 'move'; m: MovePayload; h: string }

export function encodeMoveWire(m: MovePayload, hash: string): string {
  const p = normalizeMovePayload(m);
  if (typeof hash !== 'string' || !hash) throw new MoveValidationError('走法信封缺少局面 hash');
  return JSON.stringify({ t: 'move', m: { from: p.from, to: p.to }, h: hash } as MoveWire);
}

/** 坏信封 / 其他类型返回 null，由调用方 toast 上报，绝不静默落子。 */
export function decodeMoveWire(text: string): MoveWire | null {
  const s = typeof text === 'string' ? text : String(text ?? '');
  // C6：总长上限先于 JSON.parse（与 decodeMatchWire 的 B3 同口径）
  if (s.length === 0 || s.length > MAX_MATCH_WIRE_CHARS) return null;
  let raw: unknown;
  try { raw = JSON.parse(s); }
  catch (e) { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.t !== 'move' || typeof o.h !== 'string' || !o.h) return null;
  try { return { t: 'move', m: normalizeMovePayload(o.m), h: o.h }; }
  catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// 本地权威校验：不信任对端声称的走子结果，一律由本地 GameState 判定
// ---------------------------------------------------------------------------

export interface ApplyResult {
  ok: boolean;
  error?: string;
  /** 成功时由本地棋盘独立算出的 hash，供一致性比对；失败时不存在。 */
  hash?: string;
  record?: MoveRecord;
}

export function applyOpponentMove(gs: GameState, raw: unknown): ApplyResult {
  let p: MovePayload;
  try { p = normalizeMovePayload(raw); }
  catch (e) { return { ok: false, error: (e as Error).message }; }
  // force=false：走子方、合法落点、自杀、白脸将全部由本地规则重判一次
  const res = gs.move(p.from, p.to, { force: false });
  if (!res.ok) return { ok: false, error: res.error || '非法走法' };
  return { ok: true, hash: gs.board.hash(), record: res.record };
}

/** 本地 hash 的唯一取法：board.hash() = toFen() 的棋子布局部分。 */
export function computeLocalHash(gs: GameState): string { return gs.board.hash(); }

// ---------------------------------------------------------------------------
// T-006 · 帧级兜底泵判据（纯函数；main.frame 与 queue.sim 共用，杜绝判据漂移）
// ---------------------------------------------------------------------------

/** 帧泵入参：全部由调用方从单一真源取值，谓词本身不读任何全局状态。 */
export interface NetPumpGate {
  netMode: boolean;
  halted: boolean;
  gameOver: boolean;
  reviewActive: boolean;
  queueLength: number;
  /** 演出 / AI 忙碌：与 main.applyMove 的 busy 判定同口径。 */
  busy: boolean;
}

/**
 * 任意一次入队都必须有消费路径：忙碌时让位（队首保留），忙碌解除后即使
 * done() 从未触发，下一帧也会消费。负样本（停局 / 非联机 / 终局 / 复盘 /
 * 空队列 / 忙碌）一律 false，杜绝恒真判据。
 */
export function shouldPumpNetQueue(g: NetPumpGate): boolean {
  return g.netMode && !g.halted && !g.gameOver && !g.reviewActive
    && g.queueLength > 0 && !g.busy;
}

// ---------------------------------------------------------------------------
// 一致性自检：两个不同来源的 hash 才允许比对，禁止用同一来源自证
// ---------------------------------------------------------------------------

export class DivergenceError extends Error {
  readonly localHash: string;
  readonly remoteHash: string;

  constructor(localHash: string, remoteHash: string) {
    super(`局面分叉：本地 ${localHash} ≠ 对端 ${remoteHash}`);
    this.localHash = localHash;
    this.remoteHash = remoteHash;
    this.name = 'DivergenceError';
  }
}

/**
 * 判据本体：localHash 由本端 GameState 独立算，remoteHash 由对端独立算并经信道传来。
 * 二者同源时本函数无法分辨（恒真），所以契约要求调用方传入不同来源——负样本见 L1 脚本。
 */
export function assertConsistent(localHash: string, remoteHash: string): void {
  if (localHash !== remoteHash) throw new DivergenceError(localHash, remoteHash);
}

// ---------------------------------------------------------------------------
// 断线重放：复用 save.ts 的 startFen + 有序 moves（同 main.ts:restoreFromSave）
// ---------------------------------------------------------------------------

/** 从起始局面重放有序走法；force=true 与 main.ts 读档同构（可信本地历史）。 */
export function replayMoves(startFen: string, moves: ReadonlyArray<MovePayload>): GameState {
  const gs = GameState.fromFen(startFen);
  for (let i = 0; i < moves.length; i++) {
    const p = normalizeMovePayload(moves[i]);
    const res = gs.move(p.from, p.to, { force: true });
    if (!res.ok) throw new Error(`重放第 ${i + 1} 步失败：${res.error || '非法走法'}`);
  }
  return gs;
}

export interface RestoreResult { gs: GameState; full: boolean; save: SaveData }

/** 非抛错版：重放后 toFen() 与断线前快照逐字比对，full=false 表示历史/快照不一致。 */
export function restoreFromSave(raw: unknown): RestoreResult {
  const save = normalizeSave(raw);
  if (!save) throw new Error('存档结构非法，无法重放');
  const gs = replayMoves(save.startFen, save.moves);
  return { gs, full: gs.toFen() === save.fen, save };
}

/** 严格版：不一致直接抛 DivergenceError（本轮 P2P 停局口径）。 */
export function restoreOrThrow(raw: unknown): GameState {
  const r = restoreFromSave(raw);
  if (!r.full) throw new DivergenceError(r.gs.toFen(), r.save.fen);
  return r.gs;
}

// ---------------------------------------------------------------------------
// 语义事件总线（对外唯一出口；表现层只订阅，不回写逻辑状态）
// ---------------------------------------------------------------------------

export type NetEvent =
  | 'net:move'
  | 'net:move-rejected'
  | 'net:divergence'
  | 'net:replay-done'
  | 'net:gameover';

export type NetListener = (payload: unknown) => void;

export class NetEmitter {
  private map = new Map<NetEvent, Set<NetListener>>();

  on(evt: NetEvent, cb: NetListener): () => void {
    let set = this.map.get(evt);
    if (!set) { set = new Set(); this.map.set(evt, set); }
    set.add(cb);
    return () => { set?.delete(cb); };
  }

  emit(evt: NetEvent, payload?: unknown): void {
    const set = this.map.get(evt);
    if (!set) return;
    for (const cb of Array.from(set)) {
      try { cb(payload); } catch (e) { console.error(`[net:match] 监听器 ${evt} 抛错`, e); }
    }
  }
}

// ---------------------------------------------------------------------------
// MatchController：持有一方 GameState，串起本地落子 / 对端来步 / 快照 / 恢复
// ---------------------------------------------------------------------------

/**
 * 桥接模式（T-002）：net 层只做预校验与序列化，真正落子回调给 main 的唯一入口 applyMove。
 * 不传 bridge 时保持 T-001 原行为（控制器自己落子，L1 断言口径不变）。
 */
export interface MatchBridge { onAcceptedMove: (m: MovePayload) => void }

export interface PreflightResult {
  ok: boolean;
  error?: string;
  hash?: string;
  fen?: string;
  move?: MovePayload;
}

export class MatchController {
  readonly bus = new NetEmitter();
  gs: GameState;
  private bridge: MatchBridge | null;

  constructor(gs: GameState = new GameState(), bridge: MatchBridge | null = null) {
    this.gs = gs;
    this.bridge = bridge;
  }

  /**
   * 在共享棋局的快照上做 force=false 权威预校验：绝不改动共享 gs。
   * 快照来自本端棋盘，hash 由本端独立算出，可与对端 hash 做双源比对。
   */
  preflightMove(raw: unknown): PreflightResult {
    let p: MovePayload;
    try { p = normalizeMovePayload(raw); }
    catch (e) { return { ok: false, error: (e as Error).message }; }
    const probe = GameState.fromFen(this.gs.toFen());
    const res = probe.move(p.from, p.to, { force: false });
    if (!res.ok) return { ok: false, error: res.error || '非法走法' };
    return { ok: true, hash: probe.board.hash(), fen: probe.toFen(), move: p };
  }

  /** 本地落子：也走 force=false，保证与对端同口径（拒绝即无副作用）。 */
  localMove(from: Coord, to: Coord): ApplyResult {
    if (this.bridge) {
      const pre = this.preflightMove({ from, to });
      if (!pre.ok) {
        this.bus.emit('net:move-rejected', { reason: pre.error, payload: { from, to }, origin: 'local' });
        return { ok: false, error: pre.error };
      }
      this.bus.emit('net:move', { payload: pre.move, hash: pre.hash, fen: pre.fen, origin: 'local' });
      return { ok: true, hash: pre.hash };
    }
    const p = normalizeMovePayload({ from, to });
    const res = this.gs.move(p.from, p.to, { force: false });
    if (!res.ok) {
      this.bus.emit('net:move-rejected', { reason: res.error, payload: p, origin: 'local' });
      return { ok: false, error: res.error };
    }
    const hash = computeLocalHash(this.gs);
    this.bus.emit('net:move', { payload: p, hash, fen: this.gs.toFen() });
    if (this.gs.isGameOver()) {
      this.bus.emit('net:gameover', { status: this.gs.status, winner: this.gs.winner, reason: this.gs.endReason });
    }
    return { ok: true, hash, record: res.record };
  }

  /**
   * 收到对端走法：本地权威重判 → 与对端独立算出的 hash 比对 → 一致才发 net:move。
   * peerHash 由对端从它自己的 GameState 计算并传来；省略则只做本地校验（重放/桩场景）。
   */
  receiveMove(raw: unknown, peerHash?: string): ApplyResult {
    if (this.bridge) {
      const pre = this.preflightMove(raw);
      if (!pre.ok) {
        this.bus.emit('net:move-rejected', { reason: pre.error, payload: raw, origin: 'remote' });
        return { ok: false, error: pre.error };
      }
      if (typeof peerHash === 'string') {
        try {
          assertConsistent(pre.hash as string, peerHash);
        } catch (e) {
          this.bus.emit('net:divergence', { local: pre.hash, remote: peerHash });
          throw e; // 停局：桥接回调不执行，共享棋盘不会被这一步改动
        }
      }
      this.bus.emit('net:move', { payload: pre.move, hash: pre.hash, fen: pre.fen, origin: 'remote' });
      this.bridge.onAcceptedMove(pre.move as MovePayload); // 唯一落子入口，恰好一次
      return { ok: true, hash: pre.hash };
    }
    const r = applyOpponentMove(this.gs, raw);
    if (!r.ok) {
      this.bus.emit('net:move-rejected', { reason: r.error, payload: raw, origin: 'remote' });
      return r;
    }
    if (typeof peerHash === 'string') {
      try {
        // 本地 hash 与本端棋盘同源；peerHash 来自对端棋盘——两个独立来源才构成有效比对
        assertConsistent(r.hash as string, peerHash);
      } catch (e) {
        this.bus.emit('net:divergence', { local: r.hash, remote: peerHash });
        throw e; // 局面分叉 → 停局，不再对外广播这一步
      }
    }
    const p = normalizeMovePayload(raw);
    this.bus.emit('net:move', { payload: p, hash: r.hash, fen: this.gs.toFen() });
    if (this.gs.isGameOver()) {
      this.bus.emit('net:gameover', { status: this.gs.status, winner: this.gs.winner, reason: this.gs.endReason });
    }
    return r;
  }

  /** 断线快照：直接复用 save.ts 的 Schema（startFen + 有序 moves + fen）。 */
  snapshot(): SaveData {
    return buildSave(this.gs, { aiEnabled: false, difficulty: 2 });
  }

  /** 新控制器从快照恢复；不合法或重放不一致则抛错（停局口径）。 */
  static restore(save: unknown): MatchController {
    const gs = restoreOrThrow(save);
    const c = new MatchController(gs);
    c.bus.emit('net:replay-done', { fen: gs.toFen() });
    return c;
  }

  /** 新一局共用同一个控制器/事件总线：只换注入的共享棋盘，不重建监听器。 */
  replaceGame(gs: GameState): void { this.gs = gs; }
}

// ===========================================================================
// T-003 · 完整多轮对局：gameIndex 唯一真源 + 从历史重算战绩 + 快照/线协议
// ===========================================================================

export type Seat = 'host' | 'guest';
export const SNAPSHOT_VERSION = 1;
/** B3：线上昵称长度上限（与 chat.ts 的 40 对齐，防超长昵称进 HUD/toast） */
export const MAX_PLAYER_NAME_LEN = 40;
/** B3：单次快照最多携带的历史对局记录数（超限即坏帧） */
export const MAX_RECORDS = 64;
/** B3：单条对局记录最多步数（与 MAX_UNDO_BASE_LEN 同口径） */
export const MAX_RECORD_MOVES = 4096;
/**
 * C-N2：全部 records 的合计步数上限（64 局 × 300 手）。
 * 单帧 512KB 允许 64 条记录各带长 moves；burst 闸只限帧数不限单帧成本 →
 * 合计上限把「一次快照全量重放」的工作量封顶，超限直接判坏帧。
 */
export const MAX_RECORDS_TOTAL_MOVES = 19200;

/** C-N2：records 合计步数是否超限（纯函数，供归一化与门禁复用） */
export function recordsMovesOverLimit(records: ReadonlyArray<unknown>, max: number = MAX_RECORDS_TOTAL_MOVES): boolean {
  let total = 0;
  for (const r of records) {
    const mv = (r as { moves?: unknown } | null | undefined)?.moves;
    if (Array.isArray(mv)) { total += mv.length; if (total > max) return true; }
  }
  return false;
}
/** B3：象棋线协议单帧字符数上限（观战快照/长记录不得无界） */
export const MAX_MATCH_WIRE_CHARS = 512_000;

export class SessionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionValidationError';
  }
}

/** 战绩分叉：双方计数摘要不一致时停局，绝不取一方为准。 */
export class ScoreDivergenceError extends Error {
  readonly localDigest: string;
  readonly remoteDigest: string;
  constructor(localDigest: string, remoteDigest: string) {
    super(`战绩分叉：本地 ${localDigest} ≠ 对端 ${remoteDigest}`);
    this.localDigest = localDigest;
    this.remoteDigest = remoteDigest;
    this.name = 'ScoreDivergenceError';
  }
}

// —— 唯一的执红/行棋方推导：轮换、重连、观战、座位映射全部调用这里 ——

export function assertGameIndex(n: unknown): number {
  if (!Number.isInteger(n) || (n as number) < 1) {
    throw new SessionValidationError('gameIndex 非法：必须是 ≥1 的整数');
  }
  return n as number;
}

/** 执红座位：奇数局房主、偶数局客人（用户冻结口径）。 */
export function redSeatOf(gameIndex: number): Seat {
  return assertGameIndex(gameIndex) % 2 === 1 ? 'host' : 'guest';
}

export function otherSeat(seat: Seat): Seat { return seat === 'host' ? 'guest' : 'host'; }

/** 座位 → 棋子颜色：执红座位拿红，另一座位拿黑。 */
export function seatColorOf(redSeat: Seat, seat: Seat): string {
  return seat === redSeat ? RED : BLACK;
}

/** 每局红先；显式从 redSeatOf 派生，保证 color 与执红判定同源。 */
export function sideToMoveOf(gameIndex: number): string {
  const red = redSeatOf(gameIndex);
  return seatColorOf(red, red);
}

/** 第 n 手之前该谁走（moveCount = 已走手数）。 */
export function turnSeatOf(gameIndex: number, moveCount: number): Seat {
  return moveCount % 2 === 0 ? redSeatOf(gameIndex) : otherSeat(redSeatOf(gameIndex));
}

/** 重连复原后 sideToMove 的合规判据：由执红判定 + 已走手数共同决定。 */
export function expectedSideToMove(gameIndex: number, moveCount: number): string {
  return seatColorOf(redSeatOf(gameIndex), turnSeatOf(gameIndex, moveCount));
}

// —— 战绩：只存局面事件，不存胜负数字；每次都用 startFen+moves 重算 ——

export interface GameEnd {
  /** board = 棋盘自决终局；resigned = 认输事件（认输不是走法，单独记录事件本身） */
  kind: 'board' | 'resigned';
  side?: string;             // 仅 resigned 有意义：认输方颜色
}
export interface GameRecord {
  gameIndex: number;
  startFen: string;
  moves: MovePayload[];
  end: GameEnd;
}
export interface ScoreCounts { win: number; loss: number; draw: number }
export interface Scoreboard { host: ScoreCounts; guest: ScoreCounts }

function emptyCounts(): ScoreCounts { return { win: 0, loss: 0, draw: 0 }; }

/** 从 startFen+moves 重放（认输则补一次 resign 事件）→ GS 自报 status/winner。 */
export function deriveResult(record: GameRecord): { status: string; winner: string | null } {
  const gs = replayMoves(record.startFen, record.moves);
  if (record.end.kind === 'resigned') gs.resign(record.end.side || gs.sideToMove);
  return { status: gs.status, winner: gs.winner };
}

/** 胜/负/和全部从记录重算；winner 颜色经当局 redSeat 映射回座位。 */
export function computeScoreboard(records: ReadonlyArray<GameRecord>): Scoreboard {
  const sb: Scoreboard = { host: emptyCounts(), guest: emptyCounts() };
  const seen = new Set<number>();
  for (const r of records) {
    const gi = assertGameIndex(r.gameIndex);
    if (seen.has(gi)) throw new SessionValidationError(`对局记录 gameIndex 重复：${gi}`);
    seen.add(gi);
    const { winner } = deriveResult(r);
    if (!winner) { sb.host.draw++; sb.guest.draw++; continue; }
    const winnerSeat: Seat = winner === seatColorOf(redSeatOf(gi), 'host') ? 'host' : 'guest';
    const loserSeat = otherSeat(winnerSeat);
    sb[winnerSeat].win++;
    sb[loserSeat].loss++;
  }
  return sb;
}

/** 计数摘要：只编码事件本身，双方各自重算后再比对；篡改任一记录必变。 */
export function scoreDigest(records: ReadonlyArray<GameRecord>): string {
  const canonical = records
    .map(r => [r.gameIndex, r.startFen,
      r.moves.map(m => `${m.from.file},${m.from.rank}>${m.to.file},${m.to.rank}`).join(';'),
      r.end.kind, r.end.side || ''].join('/'))
    .join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `sd-${h.toString(16).padStart(8, '0')}-${records.length}`;
}

/** A-N1：两条战绩记录是否逐字段等价（局号/起始 FEN/着法序列/终局事件）。 */
export function sameGameRecord(a: GameRecord, b: GameRecord): boolean {
  if (a.gameIndex !== b.gameIndex || a.startFen !== b.startFen) return false;
  if (a.end.kind !== b.end.kind || (a.end.side || '') !== (b.end.side || '')) return false;
  if (a.moves.length !== b.moves.length) return false;
  for (let i = 0; i < a.moves.length; i++) {
    const x = a.moves[i]!, y = b.moves[i]!;
    if (x.from.file !== y.from.file || x.from.rank !== y.from.rank
      || x.to.file !== y.to.file || x.to.rank !== y.to.rank) return false;
  }
  return true;
}

/** A-N1：战绩记录深拷贝（快照/对账隔离，防共享引用被外部改写）。 */
function cloneGameRecord(r: GameRecord): GameRecord {
  return {
    gameIndex: r.gameIndex, startFen: r.startFen,
    moves: r.moves.map(m => ({ from: { ...m.from }, to: { ...m.to } })),
    end: { ...r.end }
  };
}

export type SnapshotRecordReconcile = { ok: true } | { ok: false; reason: string };

/**
 * A-N1：快照战绩与本地已有战绩逐局对账（防恶意房主用自洽快照整单伪造/追加战绩）。
 *  - 本地无历史（首次加入/首份快照）→ 无对账基线，直接接受；
 *  - 本地有历史 → 快照必须逐局覆盖本地已知记录且逐字段一致，不得缺漏、不得多出（多出即停局）。
 * 摘要（scoreDigest/scoreboard）只做自洽交叉校验，不能证明「账本本身不是编的」，故此对账是独立判据。
 */
export function reconcileSnapshotRecords(
  local: ReadonlyArray<GameRecord>,
  snapshot: ReadonlyArray<GameRecord>
): SnapshotRecordReconcile {
  if (local.length === 0) return { ok: true };
  if (snapshot.length > local.length) {
    const known = new Set(local.map(r => r.gameIndex));
    const extra = snapshot.filter(r => !known.has(r.gameIndex)).map(r => r.gameIndex);
    if (extra.length) return { ok: false, reason: `快照多出本地未见战绩（局号 ${extra.join(',')}）` };
    return { ok: false, reason: '快照战绩局数多于本地' };
  }
  if (snapshot.length < local.length) {
    const have = new Set(snapshot.map(r => r.gameIndex));
    const missing = local.filter(r => !have.has(r.gameIndex)).map(r => r.gameIndex);
    if (missing.length) return { ok: false, reason: `快照缺少本地已有战绩（局号 ${missing.join(',')}）` };
    return { ok: false, reason: '快照战绩局数少于本地' };
  }
  for (let i = 0; i < local.length; i++) {
    if (!sameGameRecord(local[i]!, snapshot[i]!)) {
      return { ok: false, reason: `快照战绩与本地不一致（局号 ${local[i]!.gameIndex}）` };
    }
  }
  return { ok: true };
}

// —— 全量会话快照：重连复原与观战广播共用同一个构造器 ——

export interface SessionSnapshot {
  v: number;
  gameIndex: number;
  redSeat: Seat;
  hostName: string;
  guestName: string;
  scoreboard: Scoreboard;
  scoreDigest: string;
  records: GameRecord[];
  save: SaveData;             // startFen + 有序 moves + fen（断线复原唯一依据）
  fen: string;
  sideToMove: string;
  expectedSideToMove: string;
}

/** 严格归一化线上快照；任何字段缺失/自相矛盾返回 null，调用方 toast 而非静默。 */
export function normalizeSnapshot(raw: unknown): SessionSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (Number(o.v) !== SNAPSHOT_VERSION) return null;
  let gi: number;
  try { gi = assertGameIndex(o.gameIndex); } catch (e) { return null; }
  if (o.redSeat !== redSeatOf(gi)) return null;
  if (typeof o.hostName !== 'string' || typeof o.guestName !== 'string') return null;
  // B3：昵称/记录数/单局步数全部有界，防一帧超长数据把主线程 JSON 解析与重放拖垮
  if (o.hostName.length > MAX_PLAYER_NAME_LEN || o.guestName.length > MAX_PLAYER_NAME_LEN) return null;
  if (!Array.isArray(o.records) || o.records.length > MAX_RECORDS || !Array.isArray((o.save as any)?.moves)) return null;
  if (recordsMovesOverLimit(o.records as unknown[])) return null;   // C-N2：合计步数超限判坏帧
  const records: GameRecord[] = [];
  for (const r of o.records as any[]) {
    if (!r || !Number.isInteger(r.gameIndex) || typeof r.startFen !== 'string') return null;
    if (r.startFen.length > 256) return null;
    if (Array.isArray(r.moves) && r.moves.length > MAX_RECORD_MOVES) return null;
    const moves: MovePayload[] = [];
    let mvOk = true;
    for (const m of (Array.isArray(r.moves) ? r.moves : [])) {
      try { moves.push(normalizeMovePayload(m)); } catch (e) { mvOk = false; break; }
    }
    if (!mvOk || (r.end?.kind !== 'board' && r.end?.kind !== 'resigned')) return null;
    records.push({ gameIndex: r.gameIndex, startFen: r.startFen, moves,
      end: { kind: r.end.kind, side: typeof r.end.side === 'string' ? r.end.side : undefined } });
  }
  const save = normalizeSave(o.save);
  if (!save) return null;
  if (typeof o.fen !== 'string' || o.fen !== save.fen) return null;
  const expected = expectedSideToMove(gi, save.moves.length);
  if (o.sideToMove !== save.sideToMove || o.expectedSideToMove !== expected) return null;
  let sb: Scoreboard;
  let digest: string;
  try { sb = computeScoreboard(records); digest = scoreDigest(records); }
  catch (e) { return null; }
  // 摘要字段只做交叉校验：对方篡改胜场数字或记录，这里立刻暴露
  if ((o.scoreDigest as string) !== digest) return null;
  const remoteSb = o.scoreboard as any;
  if (!remoteSb || ['host', 'guest'].some(s => ['win', 'loss', 'draw'].some(k => remoteSb[s]?.[k] !== sb[s as Seat][k as keyof ScoreCounts]))) return null;
  return { v: SNAPSHOT_VERSION, gameIndex: gi, redSeat: o.redSeat as Seat,
    hostName: o.hostName, guestName: o.guestName, scoreboard: sb, scoreDigest: digest,
    records, save, fen: save.fen, sideToMove: save.sideToMove, expectedSideToMove: expected };
}

/**
 * gameIndex 的唯一可写持有者。main 只保存一个实例；轮换 / 重连 / 观战 / 座位
 * 全部通过它派生，杜绝三处各存一份。
 */
export class MatchSession {
  private idx = 1;
  hostName: string;
  guestName: string;
  records: GameRecord[] = [];

  constructor(opts: { gameIndex?: number; hostName?: string; guestName?: string } = {}) {
    this.idx = opts.gameIndex != null ? assertGameIndex(opts.gameIndex) : 1;
    this.hostName = opts.hostName || '房主';
    this.guestName = opts.guestName || '客人';
  }

  get gameIndex(): number { return this.idx; }
  redSeat(): Seat { return redSeatOf(this.idx); }
  /** 本角色控制的棋子颜色；观战恒 null（不可落子的唯一判据来源）。 */
  mySeat(role: Role): string | null {
    if (role === 'spectator') return null;
    return seatColorOf(this.redSeat(), role);
  }
  sideToMove(): string { return sideToMoveOf(this.idx); }

  /** 下一局：原地递增；返回的 gameIndex 即广播/重开/HUD 文案的唯一取值。 */
  nextGame(): number { this.idx++; return this.idx; }

  /** 重连：把快照的 gameIndex 回写同一个实例，不 new 第二份真源。 */
  adoptSnapshot(s: SessionSnapshot): void {
    assertGameIndex(s.gameIndex);
    if (s.redSeat !== redSeatOf(s.gameIndex)) {
      throw new SessionValidationError('快照执红座位与 gameIndex 不一致');
    }
    // A-N1：与本地已有战绩逐局对账（本地为空=首次接受无基线；有本地记录则必须逐局一致且不得多出/缺失）
    const rc = reconcileSnapshotRecords(this.records, s.records);
    if (!rc.ok) throw new SessionValidationError(`快照战绩与本地不一致：${rc.reason}`);
    this.idx = s.gameIndex;
    this.hostName = s.hostName;
    this.guestName = s.guestName;
    this.records = s.records.map(cloneGameRecord);
  }

  /**
   * A-N1 观战记账：仅当 host/guest 双方 score 摘要一致且候选战绩重算摘要相符后，
   * 观战端才提交（追认）这批战绩记录；只允许在已确认记录基础上追加/保持不变。
   */
  commitConfirmedRecords(records: ReadonlyArray<GameRecord>): void {
    if (records.length < this.records.length) {
      throw new SessionValidationError('观战记账候选短于已确认记录');
    }
    for (let i = 0; i < this.records.length; i++) {
      if (!sameGameRecord(this.records[i]!, records[i]!)) {
        throw new SessionValidationError('观战记账候选与已确认记录不一致');
      }
    }
    this.records = records.map(cloneGameRecord);
  }

  /** 终局记账：只记局面事件（startFen+moves+认输事件），胜负留给 deriveResult 重算。 */
  recordGame(gs: GameState, kind: GameEnd['kind'] = 'board', side?: string): GameRecord {
    const rec: GameRecord = {
      gameIndex: this.idx,
      startFen: gs.startFen,
      moves: gs.history.map(r => ({ from: { ...r.from }, to: { ...r.to } })),
      end: { kind, side: kind === 'resigned' ? side : undefined }
    };
    const dup = this.records.findIndex(r => r.gameIndex === this.idx);
    if (dup >= 0) this.records[dup] = rec; else this.records.push(rec);
    return rec;
  }

  scoreboard(): Scoreboard { return computeScoreboard(this.records); }
  digest(): string { return scoreDigest(this.records); }

  /** 唯一快照构造器：重连复原与观战广播都走这里。 */
  buildSnapshot(gs: GameState): SessionSnapshot {
    const save = buildSave(gs, { aiEnabled: false, difficulty: 2 });
    const expected = expectedSideToMove(this.idx, save.moves.length);
    return {
      v: SNAPSHOT_VERSION,
      gameIndex: this.idx,
      redSeat: this.redSeat(),
      hostName: this.hostName,
      guestName: this.guestName,
      scoreboard: this.scoreboard(),
      scoreDigest: this.digest(),
      records: this.records.map(r => ({
        gameIndex: r.gameIndex, startFen: r.startFen,
        moves: r.moves.map(m => ({ from: { ...m.from }, to: { ...m.to } })),
        end: { ...r.end }
      })),
      save,
      fen: save.fen,
      sideToMove: save.sideToMove,
      expectedSideToMove: expected
    };
  }

  /**
   * 用快照复原局面：startFen+moves 重放 → toFen() 逐字相等 → sideToMove 合规。
   * 任一不符返回 ok=false + errors（调用方停局），绝不半恢复。
   */
  restoreSnapshot(raw: unknown): { ok: boolean; gs: GameState | null; errors: string[] } {
    const errors: string[] = [];
    const s = normalizeSnapshot(raw);
    if (!s) return { ok: false, gs: null, errors: ['快照结构校验失败'] };
    let gs: GameState;
    try { gs = restoreOrThrow(s.save); }
    catch (e) { return { ok: false, gs: null, errors: [(e as Error).message] }; }
    if (gs.toFen() !== s.fen) errors.push('FEN 逐字比对不一致');
    const expected = expectedSideToMove(s.gameIndex, s.save.moves.length);
    if (gs.sideToMove !== expected) errors.push(`sideToMove 不合规：期望 ${expected}，实得 ${gs.sideToMove}`);
    if (s.sideToMove !== expected) errors.push('快照声明的 sideToMove 与执红判定不符');
    return { ok: errors.length === 0, gs: errors.length ? null : gs, errors };
  }
}

// —— 线协议：move / session / next / resign / score / undo-*（观战只收不发） ——

/**
 * T-008 悔棋帧只承载「共识基准」：gameIndex + baseLen + from。
 * 棋盘 / FEN / moves 一律不入帧——双方各自从同一基准 undo，再各自独立比对 FEN。
 */
export type UndoWireType = 'undo-req' | 'undo-ack' | 'undo-nack' | 'undo-cancel';
export interface UndoWire {
  t: UndoWireType;
  gameIndex: number;
  baseLen: number;
  /** 请求方算出的回退步数：退到"我方最后一次落子之前"。双方/观战都退这个数，绝不各算各的。 */
  steps: number;
  from: Role;
  reason?: string;
}

export const MAX_WIRE_GAME_INDEX = 1_000_000;
export const MAX_UNDO_BASE_LEN = 4096;
export const UNDO_STEPS = 2;

const UNDO_WIRE_TYPES: ReadonlySet<string> = new Set<UndoWireType>(
  ['undo-req', 'undo-ack', 'undo-nack', 'undo-cancel']
);
const UNDO_WIRE_KEYS: ReadonlySet<string> = new Set(['t', 'gameIndex', 'baseLen', 'steps', 'from', 'reason']);

export type MatchWire =
  | { t: 'move'; m: MovePayload; h: string; from: Role; gameIndex: number }
  | { t: 'session'; s: SessionSnapshot; from: Role }
  | { t: 'next'; s: SessionSnapshot; from: Role }
  | { t: 'resign'; side: string; gameIndex: number; from: Role }
  | { t: 'score'; digest: string; gameIndex: number; from: Role }
  | UndoWire;

function isRole(v: unknown): v is Role {
  return v === 'host' || v === 'guest' || v === 'spectator';
}

function isUndoWireType(v: unknown): v is UndoWireType {
  return typeof v === 'string' && UNDO_WIRE_TYPES.has(v);
}

/** 线上 gameIndex：正整数 + 合理上限，越界即坏帧（不进入会话真源）。 */
function assertWireGameIndex(n: unknown): number {
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_WIRE_GAME_INDEX) {
    throw new SessionValidationError('gameIndex 越界');
  }
  return n as number;
}

/** baseLen 是双方回退基准：正整数 + 合理上限，且与本地 history 长度逐字比对。 */
function assertUndoBaseLen(n: unknown): number {
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_UNDO_BASE_LEN) {
    throw new SessionValidationError('baseLen 越界');
  }
  return n as number;
}

/**
 * 严格归一化悔棋帧：未知字段（含 fen / moves / board / s / h 等任何局面载荷）一律拒绝。
 * 这是防「单边灌局面」的第一道闸：悔棋只能回退，不能携带棋盘。
 */
export function normalizeUndoWire(raw: unknown): UndoWire | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isUndoWireType(o.t) || !isRole(o.from)) return null;
  if (Object.keys(o).some(k => !UNDO_WIRE_KEYS.has(k))) return null;
  if (o.reason !== undefined && (typeof o.reason !== 'string' || o.reason.length > 120)) return null;
  let gameIndex: number;
  let baseLen: number;
  let steps: number;
  try {
    gameIndex = assertWireGameIndex(o.gameIndex);
    baseLen = assertUndoBaseLen(o.baseLen);
    // steps 必须为正整数，且不超过基准长度（回退步数不可能大于历史长度）。
    // 这条约束把它钉死在"本次共识基准"内，杜绝借 steps 越界回退。
    steps = assertUndoBaseLen(o.steps);
    if (steps > baseLen) return null;
  } catch (e) { return null; }
  const base: UndoWire = { t: o.t, gameIndex, baseLen, steps, from: o.from };
  return o.reason === undefined ? base : { ...base, reason: o.reason as string };
}

export function encodeMatchWire(w: MatchWire): string {
  if (isUndoWireType(w.t)) {
    const clean = normalizeUndoWire(w);
    if (!clean) throw new SessionValidationError('悔棋帧字段非法（不得携带局面）');
    return JSON.stringify(clean);
  }
  return JSON.stringify(w);
}

/** 坏包 / 未知类型 / 字段非法一律 null，由调用方 toast，绝不静默执行。 */
export function decodeMatchWire(text: string): MatchWire | null {
  const s = String(text ?? '');
  // B3：单帧字符上限（与 decodeFlipWire 的 1MB 上限同一威胁模型）
  if (s.length === 0 || s.length > MAX_MATCH_WIRE_CHARS) return null;
  let raw: unknown;
  try { raw = JSON.parse(s); } catch (e) { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isRole(o.from)) return null;
  if (isUndoWireType(o.t)) return normalizeUndoWire(o);
  switch (o.t) {
    case 'move': {
      if (typeof o.h !== 'string' || !o.h) return null;
      try {
        return { t: 'move', m: normalizeMovePayload(o.m), h: o.h,
          from: o.from, gameIndex: assertWireGameIndex(o.gameIndex) };
      } catch (e) { return null; }
    }
    case 'session':
    case 'next': {
      const s = normalizeSnapshot(o.s);
      return s ? { t: o.t, s, from: o.from } : null;
    }
    case 'resign': {
      if (o.side !== RED && o.side !== BLACK) return null;
      try { return { t: 'resign', side: o.side, gameIndex: assertWireGameIndex(o.gameIndex), from: o.from }; }
      catch (e) { return null; }
    }
    case 'score': {
      if (typeof o.digest !== 'string' || !/^sd-[0-9a-f]{8}-\d+$/.test(o.digest)) return null;
      try { return { t: 'score', digest: o.digest, gameIndex: assertWireGameIndex(o.gameIndex), from: o.from }; }
      catch (e) { return null; }
    }
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// T-008 · 悔棋共识判据（纯函数；main 与本地模拟共用，杜绝「恒真判据」漂移）
// ---------------------------------------------------------------------------

/** 挂起态：会话级唯一真源的形状；main 只存 net.undoPending 一份。 */
export interface UndoPending { requester: Seat; baseLen: number; steps: number }

/** 请求资格的全部外部条件都由调用方从单一真源取值，谓词本身不碰 DOM / 全局。 */
export interface UndoRequestCtx {
  netMode: boolean;
  role: Role;
  /** 本角色执子颜色（RED/BLACK）；观战为 null。判"我方是否走过"的唯一依据。 */
  mySide: string | null;
  pending: UndoPending | null;
  halted: boolean;
  gameOver: boolean;
  gameRecorded: boolean;
  reviewActive: boolean;
  busy: boolean;
  /** 未连接时不能发请求；缺省时按已连接处理（纯逻辑桩场景）。 */
  ready?: boolean;
}

export interface UndoGateResult { ok: boolean; reason?: string; steps?: number }
export interface UndoTargetResult { ok: boolean; steps: number; reason?: string }
export interface AgreedUndoResult { ok: boolean; fen?: string; error?: string }

/**
 * 回退步数真源：退到"我方最后一次落子之前"。
 *
 * 从 history 末尾倒推，找最后一个 `rec.side === mySide` 的下标 i，
 * steps = history.length - i（撤销我方最后那步及其之后所有步）。
 * 推演（红先）：
 *   [我红]        → 退 1（对方没回，撤回我方单步）
 *   [我红, 黑]    → 退 2（对方已回，等同 T-008 冻结的"退一回合"）
 *   [我红, 黑, 我红] → 退 1（回到我第二次落子前）
 *   [红, 我黑]    → 退 1（我方执黑的情形）
 *
 * 这是 T-008"退 2 步"的自然推广：双方各走一步时仍退 2，不违背冻结语义。
 * 🔴 判据（我方落子记录）与被判对象（回退后 toFen）不同源，避免恒真自证。
 */
export function undoTargetFor(gs: GameState, mySide: string | null): UndoTargetResult {
  if (!mySide) return { ok: false, steps: 0, reason: '观战席位不能悔棋' };
  const h = gs.history;
  let i = -1;
  for (let k = h.length - 1; k >= 0; k--) {
    if (h[k]?.side === mySide) { i = k; break; }
  }
  if (i < 0) return { ok: false, steps: 0, reason: '自己的棋子还没有走过，不能悔棋' };
  const steps = h.length - i;
  if (steps < 1 || steps > MAX_UNDO_BASE_LEN) {
    return { ok: false, steps: 0, reason: '回退步数超出可悔范围' };
  }
  return { ok: true, steps };
}

/**
 * 退 2 步·一回合的资格判定。负样本（步数不足 / 终局 / 已记账 / 观战 / 停局 /
 * 挂起 / 忙碌 / 未连接）全部拒绝，确保不是恒真判据。
 */
export function canRequestUndo(gs: GameState, ctx: UndoRequestCtx): UndoGateResult {
  if (!ctx.netMode) return { ok: false, reason: '仅联机对局可请求悔棋' };
  if (ctx.pending) return { ok: false, reason: '悔棋请求处理中，暂不能落子' };
  if (ctx.halted) return { ok: false, reason: '联机已停局，不能请求悔棋' };
  if (ctx.role !== 'host' && ctx.role !== 'guest') return { ok: false, reason: '观战席位不能请求悔棋' };
  if (ctx.ready === false) return { ok: false, reason: '联机尚未连接，不能请求悔棋' };
  if (ctx.gameOver || gs.isGameOver()) return { ok: false, reason: '对局已结束，不能请求悔棋' };
  if (ctx.gameRecorded) return { ok: false, reason: '本局战绩已记录，不能请求悔棋' };
  if (ctx.reviewActive || ctx.busy) return { ok: false, reason: '请等当前演出结束后再请求悔棋' };
  // 🔴 核心修正：判定"我方棋子是否走过"+ 动态步数，取代旧的"走满一回合(≥2步)"硬门槛。
  //    用户裁定：只要自己的棋子走过就该能发起悔棋。
  const target = undoTargetFor(gs, ctx.mySide);
  if (!target.ok) return { ok: false, reason: target.reason };
  if (!gs.canUndo()) return { ok: false, reason: '当前局面不能悔棋' };
  return { ok: true, steps: target.steps };
}

/**
 * 批准方判据：能否安全同意对方的悔棋请求。
 *
 * 🔴 与 canRequestUndo 的区别：批准方**不需要**自己的棋子走过——
 *   我方先手走1步、对方一步未走时，对方完全有权同意我方悔棋。
 *   若错误复用 canRequestUndo（含"我方走过"判定），这种情形会被对方误拒。
 * steps 采用请求方发来的值，这里只校验它与本地基准相容 + 无破坏性状态。
 */
export function canApproveUndo(gs: GameState, steps: number, ctx: UndoRequestCtx): UndoGateResult {
  if (ctx.pending) return { ok: false, reason: '已有悔棋请求处理中' };
  if (ctx.halted) return { ok: false, reason: '联机已停局' };
  if (ctx.ready === false) return { ok: false, reason: '联机尚未连接' };
  if (ctx.gameOver || gs.isGameOver()) return { ok: false, reason: '对局已结束' };
  if (ctx.gameRecorded) return { ok: false, reason: '本局战绩已记录' };
  if (ctx.reviewActive || ctx.busy) return { ok: false, reason: '请等当前演出结束后再答复' };
  if (!Number.isInteger(steps) || steps < 1) return { ok: false, reason: '回退步数非法' };
  if (steps > gs.history.length) return { ok: false, reason: '回退步数超过历史长度' };
  if (!gs.canUndo()) return { ok: false, reason: '当前局面不能悔棋' };
  return { ok: true };
}

/**
 * 回退基准校验：只认请求时锁定的 history 长度。任何一端在挂起期间多走一步都会失配，
 * 失配即停局，绝不「以某端为准」偷偷修正。
 */
export function verifyUndoBasis(gs: GameState, baseLen: unknown): boolean {
  // 旧版下界为 UNDO_STEPS(2)，与"我方走过1步即可悔"冲突；放宽到 >=1。
  // 上限与"我方必须走过"的约束由 undoTargetFor + steps<=baseLen 共同把关。
  return Number.isInteger(baseLen) && (baseLen as number) >= 1
    && (baseLen as number) <= MAX_UNDO_BASE_LEN
    && gs.history.length === (baseLen as number);
}

/**
 * 执行双方共识回退：先校验基准，再回退，最后用「startFen + history 重放」独立复算 FEN
 * 与实时棋盘 FEN 逐字比对。判据（历史重放）与被判对象（实时棋盘）不同源，
 * 任一端若被单边灌入局面，重放与棋盘必然不等 → 返回 error 由调用方停局。
 * 不发送、不接受任何对端棋盘字段。
 */
export function applyAgreedUndo(gs: GameState, steps: number, baseLen: unknown): AgreedUndoResult {
  // 动态步数：steps 必须在 [1, baseLen] 内。旧版写死 <= UNDO_STEPS(2)，
  // 会拒绝"我方走过超过一回合"的合法回退（如 [我,黑,我] 退到第二次落子前，steps 可能 >2）。
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_UNDO_BASE_LEN) {
    return { ok: false, error: '回退步数非法' };
  }
  if (!verifyUndoBasis(gs, baseLen)) return { ok: false, error: '回退基准不一致' };
  if (steps > (baseLen as number)) return { ok: false, error: '回退步数超过基准' };
  try {
    const before = gs.toFen();
    if (replayMoves(gs.startFen, gs.history).toFen() !== before) {
      return { ok: false, error: '回退前局面与历史重放不一致' };
    }
    const undone = gs.undo(steps);
    if (undone.length !== steps) return { ok: false, error: '回退步数不足' };
    const fen = gs.toFen();
    if (replayMoves(gs.startFen, gs.history).toFen() !== fen) {
      return { ok: false, error: '回退后局面与历史重放不一致' };
    }
    return { ok: true, fen };
  } catch (e) { return { ok: false, error: (e as Error).message || '回退校验失败' }; }
}

export default MatchController;
