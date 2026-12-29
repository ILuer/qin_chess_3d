/**
 * bin.ts —— 浏览器 / node 同构的字节编码工具（T-IM-A1）
 *
 * 只依赖 TextEncoder/TextDecoder + btoa/atob，浏览器与 node 22 均原生可用。
 * 与 signaling.ts 里的私有实现保持同一套 base64url 口径，这里是共享副本，
 * 供 identity / chatCrypto / chat 使用，避免改动既有信令代码（零回归）。
 *
 * 纪律：不 import three、不碰 DOM、纯函数，可被 node 直接断言。
 */

export function utf8Encode(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(text: string): Uint8Array {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new Error('base64url 含非法字符');
  }
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (b64.length % 4)) % 4;
  const bin = atob(b64 + '='.repeat(pad));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// T-52：hex 单一真源迁至 src/shared/bytes.ts，保留本模块导出口径（零行为变化）
import { bytesToHex, hexToBytes } from '../shared/bytes.ts';
export { bytesToHex, hexToBytes };

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/** 定长比较（防时序侧信道）；长度不等直接 false。 */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
