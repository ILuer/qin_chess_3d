/**
 * signalSignature.ts —— 信令握手帧签名（ML-DSA-65；后量子，防冒充/篡改/重放）
 *
 * 背景（S6 / 深度分析三）：公共 broker 上的信令帧原本只对 payload 做 AES-GCM 对称加密，
 * 发送方身份（uid/role）不被认证 —— 拿到房间链接的人可伪造/替换握手帧。
 * 本模块为 offer/answer/join/join-answer 增加：
 *   1) 发送方签名：canonical = qin-sig/v2|kind|role|gameIndex|sessionId|roomId|uid|ts|seq|sha256(sdp)；
 *   2) uid 与签名公钥绑定：uid = H("qin-chat/v1/uid" || signPk)[:16]（与身份层 verifyUid 同式）；
 *   3) 时间窗（默认 ±10 分钟）+ 每会话/每发送方 seq 递增 + 同帧幂等/异签拒绝（防重放）。
 * 无身份用户使用一次性房间/会话密钥对（ML-DSA-65 keygen 热 ~2.4ms），不要求先建身份。
 *
 * 性能口径（Node 22 本机实测 ML-DSA-65 noble）：sign 热 p50 ~8ms / verify p50 ~2ms；
 * 每场连接仅 2–4 个握手帧 → 算力压力可忽略；每帧 +4.4KB（sig 3309B→base64url 4412）。
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { utf8Encode, bytesToBase64Url, base64UrlToBytes, bytesToHex, concatBytes } from './bin.ts';

const SIG_UID_DOMAIN = 'qin-chat/v1/uid';
const SIG_DOMAIN = 'qin-sig/v2';
export const SIG_MAX_SKEW_MS = 10 * 60 * 1000;
export const SIG_MAX_FIELD_LEN = 8192;

/** 由签名公钥派生 UID（与 im/identity.verifyUid 同式：sha256(域||pk) 前 16B hex） */
export function uidFromSignPk(signPk: Uint8Array): string {
  return bytesToHex(sha256(concatBytes(utf8Encode(SIG_UID_DOMAIN), signPk)).subarray(0, 16));
}

export interface SignalSigner {
  readonly uid: string;
  readonly signPk: Uint8Array;
  sign(msg: Uint8Array): Uint8Array;
}

/** 无身份/临时会话签名者：一次性 ML-DSA-65 密钥对（可注入种子用于测试确定性） */
export function createEphemeralSigner(seed?: Uint8Array): SignalSigner {
  let s = seed;
  if (!s) {
    s = new Uint8Array(32);
    (globalThis.crypto as Crypto).getRandomValues(s);
  }
  const kp = ml_dsa65.keygen(s);
  const uid = uidFromSignPk(kp.publicKey);
  return { uid, signPk: kp.publicKey, sign: (m) => ml_dsa65.sign(m, kp.secretKey) };
}

/** 已有身份签名者（长期身份密钥；uid 即身份 uid） */
export function createIdentitySigner(keys: { uid: string; signPk: Uint8Array; signSk: Uint8Array }): SignalSigner {
  return { uid: keys.uid, signPk: keys.signPk, sign: (m) => ml_dsa65.sign(m, keys.signSk) };
}

/** 握手帧 canonical 字段（签名 + 房间绑定共用同一规范化串） */
export interface SignalCanonicalFields {
  kind: string; role: string; gameIndex: number; sessionId: string;
  roomId?: string; uid?: string; ts?: number; seq?: number; sdp?: string;
}

/** 待签 canonical 消息（字段顺序冻结；sdp 只签摘要避免 canonical 过长） */
export function canonicalSignalPayload(m: SignalCanonicalFields): Uint8Array {
  const sdpHash = bytesToHex(sha256(utf8Encode(String(m.sdp ?? ''))));
  return utf8Encode([
    SIG_DOMAIN, m.kind, m.role, String(m.gameIndex), m.sessionId,
    m.roomId ?? '', m.uid ?? '', String(m.ts ?? 0), String(m.seq ?? 0), sdpHash
  ].join('|'));
}

const ROOM_BIND_DOMAIN = 'qin-sig/v2/room-bind';

/**
 * B-N1：由房间临时密钥（roomSecret）派生的握手绑定密钥（与帧加密 key 域分离）。
 */
export function deriveSignalBindKey(roomSecret: string): Uint8Array {
  const seed = base64UrlToBytes(roomSecret);
  if (seed.length < 16) throw new Error('房间密钥长度不足');
  return hkdf(sha256, seed, utf8Encode(ROOM_BIND_DOMAIN), undefined, 32);
}

/**
 * B-N1：握手帧的房间密钥绑定 MAC。
 * 目的：签名只证明「帧未被改」且 uid 与帧内自带 signPk 自洽——恶意中继可整体替换
 * offer/answer 为自己的 SDP+自己的签名。此 MAC 需持有链接里的 roomSecret 才能计算，
 * 把帧绑定到房间密钥，阻断持链接之外（如公共 broker）的握手替换/中间人。
 */
export function computeSignalRoomMac(roomSecret: string, msg: SignalCanonicalFields): string {
  return bytesToBase64Url(hmac(sha256, deriveSignalBindKey(roomSecret), canonicalSignalPayload(msg)));
}

/** 给握手帧附加 uid/signPk/ts/seq/sig（有 roomSecret 时另附 roomMac 绑定）；返回新对象，不改原对象 */
export function signSignalMessage<T extends Record<string, any>>(
  msg: T, signer: SignalSigner, ts: number, seq: number, roomSecret?: string | null
): T {
  const base: Record<string, any> = { ...msg, uid: signer.uid, ts, seq };
  const sig = signer.sign(canonicalSignalPayload(base as SignalCanonicalFields));
  base.signPk = bytesToBase64Url(signer.signPk);
  base.sig = bytesToBase64Url(sig);
  if (roomSecret) base.roomMac = computeSignalRoomMac(roomSecret, base as SignalCanonicalFields);
  else delete base.roomMac;   // 重签时清掉旧 roomMac，避免残留过期绑定
  return base as T;
}

export interface SignalVerifyResult { ok: boolean; reason?: string; legacy?: boolean; }

/**
 * 校验器（有状态：记录每 (room,kind,session,role,uid) 的最大 seq 与末次签名以实现防重放/幂等）。
 * 函数式可注入 now/maxSkew 便于门禁用假时钟测试时间窗。
 */
export function createSignalVerifier(opts?: { now?: () => number; maxSkewMs?: number }) {
  const now = opts?.now ?? (() => Date.now());
  const maxSkew = opts?.maxSkewMs ?? SIG_MAX_SKEW_MS;
  const lastByKey = new Map<string, { seq: number; sig: string }>();

  function verify(msg: any, o?: { requireSignature?: boolean; roomSecret?: string | null; roomMacRequired?: boolean }): SignalVerifyResult {
    const requireSig = o?.requireSignature !== false;
    const hasSig = typeof msg?.sig === 'string' && msg.sig.length > 0;
    if (!hasSig) {
      return requireSig ? { ok: false, reason: '信令帧缺少签名' } : { ok: true, legacy: true };
    }
    if (typeof msg.uid !== 'string' || typeof msg.signPk !== 'string'
      || typeof msg.ts !== 'number' || !Number.isFinite(msg.ts)
      || typeof msg.seq !== 'number' || !Number.isInteger(msg.seq) || msg.seq < 0) {
      return { ok: false, reason: '签名帧字段不全' };
    }
    if (msg.sig.length > SIG_MAX_FIELD_LEN || msg.signPk.length > SIG_MAX_FIELD_LEN) {
      return { ok: false, reason: '签名/公钥过长' };
    }
    let pk: Uint8Array, sig: Uint8Array;
    try {
      pk = base64UrlToBytes(msg.signPk);
      sig = base64UrlToBytes(msg.sig);
    } catch (e) { return { ok: false, reason: '签名编码非法' }; }
    if (uidFromSignPk(pk) !== msg.uid) return { ok: false, reason: '公钥与 uid 不匹配' };
    if (Math.abs(now() - msg.ts) > maxSkew) return { ok: false, reason: '签名帧时间戳超出窗口' };
    let valid = false;
    try {
      valid = ml_dsa65.verify(sig, canonicalSignalPayload(msg), pk);
    } catch (e) { valid = false; }
    if (!valid) return { ok: false, reason: '签名校验失败' };
    // B-N1：持有房间密钥时校验绑定 MAC。roomMacRequired=false（邀请码观众 / 信令失败转手动码）允许缺省；
    // 但只要帧带了 roomMac 就必须校验通过（错误绑定一律拒）。
    if (o?.roomSecret) {
      const hasMac = typeof msg.roomMac === 'string' && msg.roomMac.length > 0;
      if (hasMac) {
        if (msg.roomMac.length > 256) return { ok: false, reason: '房间密钥绑定校验失败' };
        let want: string;
        try { want = computeSignalRoomMac(o.roomSecret, msg as SignalCanonicalFields); }
        catch (e) { return { ok: false, reason: '房间密钥绑定校验失败' }; }
        if (msg.roomMac !== want) return { ok: false, reason: '房间密钥绑定校验失败' };
      } else if (o.roomMacRequired !== false) {
        return { ok: false, reason: '缺少房间密钥绑定（B-N1）' };
      }
    }
    const key = `${msg.roomId ?? ''}|${msg.kind}|${msg.sessionId}|${msg.role}|${msg.uid}`;
    const prev = lastByKey.get(key);
    if (prev) {
      if (msg.seq === prev.seq) {
        if (prev.sig !== msg.sig) return { ok: false, reason: '同序号不同签名（重放/篡改）' };
        return { ok: true }; // 同一帧重复投递幂等
      }
      if (msg.seq < prev.seq) return { ok: false, reason: '序号回退（重放）' };
    }
    lastByKey.set(key, { seq: msg.seq, sig: msg.sig });
    return { ok: true };
  }

  return { verify };
}
