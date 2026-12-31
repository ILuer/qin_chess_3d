/**
 * flipWire.ts —— 「秦风·迷阵」暗棋专用封闭协议（§10）
 *
 * 独立封闭联合，不进 MatchWire ⇒ 老版本对端按未知 t 安全忽略。
 * decodeFlipWire 白名单严检：未知 t / 缺字段 / 多字段 / 非法类型一律返回 null。
 * flip-public-state 的 view 走 assertPublicView：结构上绝不含暗棋身份。
 *
 * 依赖红线：禁 three；可依赖 core/flip。
 */
import { assertPublicView, type FlipPublicView } from '../core/flip/publicView.ts';
import { FLIP_FILES, FLIP_RANKS, type FlipCoord } from '../core/flip/constants.ts';

import { SUPPORTED_MODES, type GameModeId } from '../core/defaultMode.ts';

export type FlipWire =
  | { t: 'mode-propose'; mode: GameModeId; from: string }
  | { t: 'mode-accept'; mode: GameModeId; from: string }
  | { t: 'mode-reject'; mode: GameModeId; from: string; reason?: string }
  | { t: 'chain-tip'; gameIndex: number; tip: string; from: string }
  | { t: 'flip-intent'; gameIndex: number; flipNo: number; cell: FlipCoord; from: string }
  | { t: 'chain-reveal'; gameIndex: number; flipNo: number; node: string; from: string }
  | { t: 'flip-move'; gameIndex: number; from: FlipCoord; to: FlipCoord; h: string; seat: string }
  | { t: 'flip-undo-req' | 'flip-undo-ack' | 'flip-undo-nack' | 'flip-undo-cancel';
      gameIndex: number; baseLen: number; steps: number; from: string; reason?: string }
  | { t: 'flip-public-state'; gameIndex: number; view: FlipPublicView;
      revealed: { host: string[]; guest: string[] } }
  | { t: 'flip-gameover'; gameIndex: number; winner: 'r' | 'b'; loser: 'r' | 'b';
      by: 'rout' | 'resign'; from: 'host' }
  | { t: 'flip-resign'; gameIndex: number; from: string }
  | { t: 'flip-next'; gameIndex: number; from: string };

const MAX_WIRE_GAME_INDEX = 1_000_000;
const MAX_UNDO_NUM = 4096;
const MAX_FLIP_NO = 64;
const MAX_SEAT_LEN = 64;
const MAX_REASON_LEN = 120;
const MAX_HASH_LEN = 128;
const MAX_REVEALED = 64;

const UNDO_TYPES: ReadonlySet<string> = new Set([
  'flip-undo-req', 'flip-undo-ack', 'flip-undo-nack', 'flip-undo-cancel'
]);
const MODE_TYPES: ReadonlySet<string> = new Set(['mode-propose', 'mode-accept', 'mode-reject']);
const SIMPLE_TYPES: ReadonlySet<string> = new Set(['flip-resign', 'flip-next']);

function exactKeys(
  o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(o);
  if (keys.length < required.length || keys.length > required.length + optional.length) return false;
  for (const k of required) if (!Object.prototype.hasOwnProperty.call(o, k)) return false;
  return keys.every(k => allowed.has(k));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isMode(v: unknown): v is GameModeId {
  // A5：玩法白名单由注册表导出的 SUPPORTED_MODES 判定（新玩法注册即受支持，不再硬编码两个字面量）
  return typeof v === 'string' && SUPPORTED_MODES.includes(v);
}

function isSeat(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= MAX_SEAT_LEN;
}

function isGameIndex(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_WIRE_GAME_INDEX;
}

function isFlipNo(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_FLIP_NO;
}

function isUndoNum(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_UNDO_NUM;
}

function isHex32(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v);
}

function isHash(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= MAX_HASH_LEN;
}

function isReason(v: unknown): boolean {
  return v === undefined || (typeof v === 'string' && v.length <= MAX_REASON_LEN);
}

function isCoord(v: unknown): v is FlipCoord {
  if (!isRecord(v) || !exactKeys(v, ['file', 'rank'])) return false;
  const f = v.file, r = v.rank;
  return Number.isInteger(f) && Number.isInteger(r)
    && (f as number) >= 0 && (f as number) < FLIP_FILES
    && (r as number) >= 0 && (r as number) < FLIP_RANKS;
}

function isRevealed(v: unknown): v is { host: string[]; guest: string[] } {
  if (!isRecord(v) || !exactKeys(v, ['host', 'guest'])) return false;
  const h = v.host, g = v.guest;
  return Array.isArray(h) && Array.isArray(g)
    && h.length <= MAX_REVEALED && g.length <= MAX_REVEALED
    && h.every(isHex32) && g.every(isHex32);
}

function normalizeModeWire(o: Record<string, unknown>): FlipWire | null {
  if (!isMode(o.mode) || !isSeat(o.from)) return null;
  const optional = o.t === 'mode-reject' ? ['reason'] : [];
  if (!exactKeys(o, ['t', 'mode', 'from'], optional)) return null;
  if (!isReason(o.reason)) return null;
  const base = { t: o.t as 'mode-propose' | 'mode-accept' | 'mode-reject', mode: o.mode, from: o.from };
  return o.reason === undefined ? base : { ...base, reason: o.reason as string };
}

function normalizeUndoWire(o: Record<string, unknown>): FlipWire | null {
  if (!isSeat(o.from) || !isGameIndex(o.gameIndex) || !isUndoNum(o.baseLen) || !isUndoNum(o.steps)) return null;
  if (o.steps > o.baseLen) return null;
  if (!exactKeys(o, ['t', 'gameIndex', 'baseLen', 'steps', 'from'], ['reason'])) return null;
  if (!isReason(o.reason)) return null;
  const base = {
    t: o.t as 'flip-undo-req' | 'flip-undo-ack' | 'flip-undo-nack' | 'flip-undo-cancel',
    gameIndex: o.gameIndex, baseLen: o.baseLen, steps: o.steps, from: o.from
  };
  return o.reason === undefined ? base : { ...base, reason: o.reason as string };
}

function decodeObject(o: Record<string, unknown>): FlipWire | null {
  const t = o.t;
  if (typeof t !== 'string') return null;

  if (MODE_TYPES.has(t)) return normalizeModeWire(o);
  if (UNDO_TYPES.has(t)) return normalizeUndoWire(o);

  switch (t) {
    case 'chain-tip': {
      if (!exactKeys(o, ['t', 'gameIndex', 'tip', 'from'])) return null;
      if (!isGameIndex(o.gameIndex) || !isHex32(o.tip) || !isSeat(o.from)) return null;
      return { t, gameIndex: o.gameIndex, tip: o.tip.toLowerCase(), from: o.from };
    }
    case 'flip-intent': {
      if (!exactKeys(o, ['t', 'gameIndex', 'flipNo', 'cell', 'from'])) return null;
      if (!isGameIndex(o.gameIndex) || !isFlipNo(o.flipNo) || !isCoord(o.cell) || !isSeat(o.from)) return null;
      return { t, gameIndex: o.gameIndex, flipNo: o.flipNo, cell: o.cell, from: o.from };
    }
    case 'chain-reveal': {
      if (!exactKeys(o, ['t', 'gameIndex', 'flipNo', 'node', 'from'])) return null;
      if (!isGameIndex(o.gameIndex) || !isFlipNo(o.flipNo) || !isHex32(o.node) || !isSeat(o.from)) return null;
      return { t, gameIndex: o.gameIndex, flipNo: o.flipNo, node: o.node.toLowerCase(), from: o.from };
    }
    case 'flip-move': {
      if (!exactKeys(o, ['t', 'gameIndex', 'from', 'to', 'h', 'seat'])) return null;
      if (!isGameIndex(o.gameIndex) || !isCoord(o.from) || !isCoord(o.to)
        || !isHash(o.h) || !isSeat(o.seat)) return null;
      return { t, gameIndex: o.gameIndex, from: o.from, to: o.to, h: o.h, seat: o.seat };
    }
    case 'flip-public-state': {
      if (!exactKeys(o, ['t', 'gameIndex', 'view', 'revealed'])) return null;
      if (!isGameIndex(o.gameIndex) || !isRevealed(o.revealed)) return null;
      if (!isRecord(o.view)) return null;
      // 🔴 公开视图严检：暗格身份字段 / 未知字段一律拒收，绝不入会话真源。
      try { assertPublicView(o.view); } catch (e) { return null; }
      return {
        t, gameIndex: o.gameIndex,
        view: o.view as FlipPublicView,
        revealed: {
          host: o.revealed.host.map(s => s.toLowerCase()),
          guest: o.revealed.guest.map(s => s.toLowerCase())
        }
      };
    }
    case 'flip-gameover': {
      if (!exactKeys(o, ['t', 'gameIndex', 'winner', 'loser', 'by', 'from'])) return null;
      if (!isGameIndex(o.gameIndex) || o.from !== 'host') return null;
      if ((o.winner !== 'r' && o.winner !== 'b') || (o.loser !== 'r' && o.loser !== 'b')
        || o.winner === o.loser || (o.by !== 'rout' && o.by !== 'resign')) return null;
      return { t, gameIndex: o.gameIndex, winner: o.winner as 'r' | 'b',
        loser: o.loser as 'r' | 'b', by: o.by as 'rout' | 'resign', from: 'host' };
    }
    case 'flip-resign':
    case 'flip-next': {
      if (!SIMPLE_TYPES.has(t) || !exactKeys(o, ['t', 'gameIndex', 'from'])) return null;
      if (!isGameIndex(o.gameIndex) || !isSeat(o.from)) return null;
      return { t: t as 'flip-resign' | 'flip-next', gameIndex: o.gameIndex, from: o.from };
    }
    default: return null; // 未知 t：向后兼容老对端
  }
}

export function encodeFlipWire(w: FlipWire): string {
  const text = JSON.stringify(w);
  const clean = decodeFlipWire(text);
  if (!clean) throw new TypeError('非法暗棋协议帧（拒绝编码）');
  return JSON.stringify(clean);
}

/** 坏包 / 未知类型 / 缺字段 / 多字段 / 非法类型 / 偷看视图一律 null。 */
export function decodeFlipWire(text: string): FlipWire | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > 1_000_000) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return null; }
  if (!isRecord(raw)) return null;
  return decodeObject(raw);
}

export function isFlipWireText(text: string): boolean {
  return decodeFlipWire(text) !== null;
}

/**
 * A2：取帧声明的发送方席位（唯一定义，main 入口门禁与 flipRuntime 内部绑定共用，禁再抄私有副本）。
 *  - flip-move 的 from 是坐标，席位在 seat 字段；
 *  - flip-public-state 无发送方字段（仅房主扇出、仅观众接收）返回 null；
 *  - flip-gameover 恒由房主签发；
 *  - 其余帧（mode-* / chain-* / flip-intent / chain-reveal / flip-undo-* / flip-resign / flip-next）用 from。
 */
export function flipWireSeat(w: FlipWire): string | null {
  switch (w.t) {
    case 'flip-move': return w.seat;
    case 'flip-public-state': return null;
    case 'flip-gameover': return 'host';
    default: return w.from;
  }
}
