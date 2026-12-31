/**
 * chatCrypto.ts —— 会话密钥协商与聊天加解密（T-IM-A2 / 契约 §7）
 *
 * 信任边界：用户间交互（我↔陌生人）是公证私钥使用的两处之一（公理 A0）。
 *  - 会话密钥：A 用 B 的 ML-KEM-768 公钥封装 → sharedSecret(32B) → HKDF → AES key。
 *  - KEM 不自带认证（noble README 明示）→ 必须靠 SAS 带外比对 + 签名公钥验 UID。
 *  - 文本用 AES-256-GCM（对称天然抗量子，A0：本地同类信任域不用非对称）。
 *
 * nonce 生成可注入（node 测试确定性）；GCM  ciphertext 含 16B tag，篡改必失败。
 * 纪律：不 import three、不碰 DOM。
 */

import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { gcm } from '@noble/ciphers/aes.js';
import { bytesToBase64Url, base64UrlToBytes, concatBytes, bytesToHex } from '../net/bin.ts';

const INFO_SESSION = 'qin-chat/v1/session';
const SAS_BLOCKS = 4;
const SAS_CHARS_PER_BLOCK = 4;
const SAS_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混 I/O/0/1

type RandomSource = (len: number) => Uint8Array;
const defaultRandom: RandomSource = (len) => {
  const b = new Uint8Array(len);
  crypto.getRandomValues(b);
  return b;
};

/**
 * C7：SAS 身份绑定摘要 —— 把双方 (uid, 签名公钥) 摘要按字典序排序后散列（与顺序无关，两侧独立算得同一值）。
 * 绑进 SAS 后，MITM 即使替换 KEM 公钥（换出不同 sharedSecret），SAS 也同时绑定「谁和谁在聊」，
 * 人眼比对即可同时验证密钥与身份（此前 SAS 只绑 sharedSecret，对双方身份公钥无感知）。
 */
export function sasBindingDigest(identities: ReadonlyArray<{ uid: string; signPk: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const items = identities.map(p => bytesToHex(sha256(concatBytes(enc.encode(p.uid), p.signPk)))).sort();
  return sha256(concatBytes(enc.encode('qin-chat/v1/sas-bind'), enc.encode(items.join(':'))));
}

/** A 用对方封装公钥建立会话：返回要发给对方的密文 + 本端会话 key + SAS（可带身份绑定摘要）。 */
export function establishSession(peerKemPk: Uint8Array, binding?: Uint8Array): {
  kemCt: Uint8Array; sessionKey: Uint8Array; sas: string;
} {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(peerKemPk);
  return { kemCt: cipherText, sessionKey: deriveSessionKey(sharedSecret), sas: deriveSas(sharedSecret, binding) };
}

/** B 用自己的封装私钥解出会话：返回 session key + SAS（与发起方同一 binding 才得到同一 SAS）。 */
export function acceptSession(kemCt: Uint8Array, kemSk: Uint8Array, binding?: Uint8Array): {
  sessionKey: Uint8Array; sas: string;
} {
  const sharedSecret = ml_kem768.decapsulate(kemCt, kemSk);
  return { sessionKey: deriveSessionKey(sharedSecret), sas: deriveSas(sharedSecret, binding) };
}

function deriveSessionKey(sharedSecret: Uint8Array): Uint8Array {
  return hkdf(sha256, sharedSecret, undefined, new TextEncoder().encode(INFO_SESSION), 32);
}

/**
 * SAS：4 组 × 4 字符（等宽分组，防误读）。由 sharedSecret 派生，不依赖算法假设，
 * 人眼带外比对即可挡 MITM（量子计算无法加速"人比字符串"）。
 */
/** C7：binding 可选（C7 会话传 sasBindingDigest；不传则退化为仅绑 sharedSecret，兼容旧单测）。 */
export function deriveSas(sharedSecret: Uint8Array, binding?: Uint8Array): string {
  const parts = [new TextEncoder().encode('qin-chat/v1/sas'), sharedSecret];
  if (binding && binding.length) parts.push(binding);
  const digest = sha256(concatBytes(...parts));
  const total = SAS_BLOCKS * SAS_CHARS_PER_BLOCK;
  const blocks: string[] = [];
  for (let g = 0; g < SAS_BLOCKS; g++) {
    let s = '';
    for (let i = 0; i < SAS_CHARS_PER_BLOCK; i++) {
      const idx = (g * SAS_CHARS_PER_BLOCK + i) % total;
      s += SAS_ALPHABET[digest[idx]! % SAS_ALPHABET.length];
    }
    blocks.push(s);
  }
  return blocks.join('-');
}

/** 会话 key 加密文本：返回 base64url(nonce||ciphertext)，nonce 12B 随机。 */
export function sealChat(sessionKey: Uint8Array, plaintext: string, rnd: RandomSource = defaultRandom): string {
  const nonce = rnd(12);
  const pt = new TextEncoder().encode(plaintext);
  const ct = gcm(sessionKey, nonce).encrypt(pt);
  return bytesToBase64Url(concatBytes(nonce, ct));
}

/** 解密 base64url 载荷；篡改/nonce 缺失/坏 key 一律抛错（GCM tag 校验）。 */
export function openChat(sessionKey: Uint8Array, payloadB64: string): string {
  const raw = base64UrlToBytes(payloadB64);
  if (raw.length < 12 + 16) throw new Error('聊天密文过短');
  const nonce = raw.subarray(0, 12);
  const ct = raw.subarray(12);
  const pt = gcm(sessionKey, nonce).decrypt(ct);
  return new TextDecoder().decode(pt);
}

/** 二进制载荷加密（语音消息）：返回 base64url(nonce||ciphertext)，避免 JSON 字符串二次膨胀。 */
export function sealBytes(key: Uint8Array, data: Uint8Array, rnd: RandomSource = defaultRandom): string {
  const nonce = rnd(12);
  const ct = gcm(key, nonce).encrypt(data);
  return bytesToBase64Url(concatBytes(nonce, ct));
}

/** 二进制载荷解密；篡改/nonce 缺失/坏 key 一律抛错。 */
export function openBytes(key: Uint8Array, payloadB64: string): Uint8Array {
  const raw = base64UrlToBytes(payloadB64);
  if (raw.length < 12 + 16) throw new Error('语音密文过短');
  return gcm(key, raw.subarray(0, 12)).decrypt(raw.subarray(12));
}
