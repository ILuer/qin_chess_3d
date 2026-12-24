/**
 * src/core/flip/draw.ts —— 翻牌抽取（lazy draw）
 *
 * 契约：docs/flip/01-模块契约.md §5
 * - 联机：SHA-256(nodeA‖nodeB‖utf8(`${gameIndex}|${flipNo}|${cell.file}|${cell.rank}`))
 *   前 4 字节大端 % poolSize
 * - 单机：CSPRNG（globalThis.crypto.getRandomValues）→ uint32 % poolSize
 * 依赖红线：仅本文件允许 import '@noble/hashes/sha2.js'。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import type { FlipCoord } from './constants.ts';

const encoder = new TextEncoder();

function assertPoolSize(poolSize: number): void {
  if (!Number.isInteger(poolSize) || poolSize <= 0) {
    throw new RangeError(`poolSize 必须为正整数，实际 ${poolSize}`);
  }
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function firstUint32BE(digest: Uint8Array): number {
  return (((digest[0] ?? 0) << 24) | ((digest[1] ?? 0) << 16) |
    ((digest[2] ?? 0) << 8) | (digest[3] ?? 0)) >>> 0;
}

function contextBytes(gameIndex: number, flipNo: number, cell: FlipCoord): Uint8Array {
  return encoder.encode(`${gameIndex}|${flipNo}|${cell.file}|${cell.rank}`);
}

/** 联机哈希链抽取下标 */
export function drawIndexChain(
  nodeA: Uint8Array,
  nodeB: Uint8Array,
  gameIndex: number,
  flipNo: number,
  cell: FlipCoord,
  poolSize: number
): number {
  assertPoolSize(poolSize);
  const digest = sha256(concatBytes(nodeA, nodeB, contextBytes(gameIndex, flipNo, cell)));
  return firstUint32BE(digest) % poolSize;
}

/** 单机 CSPRNG 抽取下标（绑定上下文以便审计，随机源仍为 crypto.getRandomValues） */
export function drawIndexLocal(
  gameIndex: number,
  flipNo: number,
  cell: FlipCoord,
  poolSize: number
): number {
  assertPoolSize(poolSize);
  const rand = new Uint8Array(4);
  globalThis.crypto.getRandomValues(rand);
  const digest = sha256(concatBytes(rand, contextBytes(gameIndex, flipNo, cell)));
  return firstUint32BE(digest) % poolSize;
}

/** sha256 hex（供 publicViewHash 复用，避免其它模块直接依赖 sha2.js） */
export function sha256Hex(bytes: Uint8Array | string): string {
  const input = typeof bytes === 'string' ? encoder.encode(bytes) : bytes;
  const digest = sha256(input);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += (digest[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}
