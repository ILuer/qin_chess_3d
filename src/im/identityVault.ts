/**
 * identityVault.ts —— 身份保险箱（本机快速解锁 / 静默恢复路径）
 *
 * 目标：把 12 词恢复码用「设备派生的密钥」加密后落本机，
 *      下次启动不必重输助记词——生物识别轻触一次（WebAuthn PRF）或输一次 PIN 即可恢复。
 *
 * 宪法对齐（docs/.team/state.md §7 C1/C3）：
 *  - 落盘的是【密文】；明文助记词 / 主种子 / 私钥永不落盘，解密后仅在内存派生身份。
 *  - 解密密钥（KEK）只在本机派生：WebAuthn PRF(hmac-secret) 硬件绑定 > PIN→PBKDF2。
 *    两者都不经过任何服务器；项目不采集、不上传，仍属「用户自持」。
 *  - 加密用 AES-256-GCM（后量子对称强度足够）；PRF 输出再经 HKDF 域分离，避免直接当 KEK。
 *
 * 能力降级链（对应 UX 决策「生物识别优先，无硬件再 PIN」）：
 *   平台认证器 + PRF 扩展可用 → kdf='prf'（Touch ID / 人脸 / Windows Hello 轻触）
 *   PRF 不可用 / 无平台认证器 → kdf='pin'（PBKDF2-SHA256 310k 轮）
 *   两者都不愿用              → 不落盘，退回手动输助记词（老路径，永远保留）
 *
 * 纪律：不 import three、不碰 DOM（WebAuthn/Storage 经注入端口）；node 可直接断言 PIN 模式。
 * 🔴 限制（诚实告知）：WebAuthn 凭据绑定 origin（rpId），换域名 / 清站点数据后无法解锁，
 *    此时必须用 12 词助记词重新绑定——这正是助记词作为终极恢复根的意义。
 */

import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToBase64Url, base64UrlToBytes, concatBytes, utf8Encode, utf8Decode } from '../net/bin.ts';
import { isValidMnemonic, normalizeMnemonic } from './identity.ts';

import { STORAGE_KEYS } from '../core/storageKeys.ts';

export const VAULT_STORAGE_KEY = STORAGE_KEYS.vault;
export const VAULT_VERSION = 1;
// C8：新设 PIN 策略 —— ≥8 位且不能为纯数字（旧 6 位纯数字 PIN 仍可解锁既有保险箱，走 isLegacyUnlockPin 兼容）
export const PIN_MIN_LEN = 8;
export const PIN_MAX_LEN = 32;
/** C8：PIN 失败退避（持久化计数）：连续失败达 PIN_MAX_ATTEMPTS 起按 2^n 退避锁定，上限 PIN_LOCK_MAX_MS */
export const VAULT_PIN_GUARD_KEY = 'qin-vault-pin-guard-v1';
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_BASE_MS = 30_000;
export const PIN_LOCK_MAX_MS = 15 * 60_000;

const PBKDF2_ITERATIONS = 310_000;
const SALT_BYTES = 32;
const NONCE_BYTES = 12;
const PRF_EVAL_DOMAIN = 'qin-vault/v1/prf-eval';
const KEK_DOMAIN = 'qin-vault/v1/kek';

export type VaultKdf = 'prf' | 'pin';

/** 落盘记录：uid/uidShort 是公开标识（H(pk)），非秘密；ct 才是加密的助记词。 */
export interface VaultRecord {
  v: number;
  kdf: VaultKdf;
  uid: string;
  uidShort: string;
  salt: string;        // base64url，32B：PBKDF2 salt / PRF eval 输入盐
  nonce: string;       // base64url，12B：AES-GCM nonce
  ct: string;          // base64url：AES-GCM(助记词 UTF-8)
  credId?: string;     // base64url：PRF 模式的 WebAuthn credential id
  /** PIN 备份：PRF 凭据失效/换浏览器_profile 时可用 PIN 解锁，避免被 12 词恢复码卡死 */
  pinBackup?: { nonce: string; ct: string };
  createdAt: number;
}

/** 可注入 Storage（与 ChatStorage 同形，避免循环依赖）。 */
export interface VaultStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * WebAuthn 端口：默认走浏览器原生 API；node 测试注入 PRF 桩即可覆盖硬件路径。
 * create/get 返回 null 表示「用户取消 / 不支持 PRF / 无平台认证器」，调用方降级 PIN。
 */
export interface WebAuthnPort {
  available(): Promise<boolean>;
  create(salt: Uint8Array): Promise<{ credId: Uint8Array; prf: Uint8Array } | null>;
  get(credId: Uint8Array, salt: Uint8Array): Promise<Uint8Array | null>;
}

// —— 浏览器原生端口（懒构造，node 下 available() 返回 false）——

function realWebAuthnPort(): WebAuthnPort {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const pk = () => (typeof PublicKeyCredential !== 'undefined' ? PublicKeyCredential : null);
  const random = (n: number): Uint8Array => {
    const b = new Uint8Array(n);
    (globalThis.crypto as Crypto).getRandomValues(b);
    return b;
  };
  const toBytes = (v: unknown): Uint8Array | null => {
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (v && typeof (v as { buffer?: unknown }).buffer === 'object') {
      const av = v as ArrayBufferView;
      return new Uint8Array(av.buffer as ArrayBuffer, av.byteOffset, av.byteLength);
    }
    return null;
  };
  return {
    async available(): Promise<boolean> {
      if (!nav?.credentials || !pk()) return false;
      try {
        const C = pk()!;
        const probe = (C as unknown as {
          isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
        }).isUserVerifyingPlatformAuthenticatorAvailable;
        return typeof probe === 'function' ? await probe.call(C) : false;
      } catch (e) { return false; }
    },
    async create(salt: Uint8Array): Promise<{ credId: Uint8Array; prf: Uint8Array } | null> {
      if (!nav?.credentials) return null;
      const evalInput = hkdf(sha256, salt, utf8Encode(PRF_EVAL_DOMAIN), undefined, 32);
      try {
        const cred = await nav.credentials.create({
          publicKey: {
            challenge: random(32),
            rp: { name: '象棋 3D · 本机身份', id: (globalThis.location?.hostname || undefined) as string | undefined },
            user: { id: random(16), name: 'qin-local-identity', displayName: '本机身份' },
            // ES256 + RS256：Chromium 要求至少包含默认算法之一，避免注册兼容性告警
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            authenticatorSelection: {
              authenticatorAttachment: 'platform',
              userVerification: 'required',
              residentKey: 'discouraged'
            },
            attestation: 'none',
            timeout: 60_000,
            // PRF 扩展：部分实现在 create 阶段就接受 eval，省一次手势；否则下面 get 补。
            extensions: { prf: { eval: { first: evalInput } } } as Record<string, unknown>
          }
        } as CredentialCreationOptions) as PublicKeyCredential | null;
        if (!cred) return null;
        const ext = cred.getClientExtensionResults() as unknown as {
          prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
        };
        const credId = new Uint8Array(cred.rawId);
        const first = ext?.prf?.results?.first ? toBytes(ext.prf.results.first) : null;
        if (first && first.length === 32) return { credId, prf: first };
        if (!ext?.prf?.enabled) return null;           // 认证器不支持 PRF → 调用方降级 PIN
        const prf = await this.get(credId, salt);      // create 未给输出：再取一次（需手势）
        return prf ? { credId, prf } : null;
      } catch (e) { return null; }
    },
    async get(credId: Uint8Array, salt: Uint8Array): Promise<Uint8Array | null> {
      if (!nav?.credentials) return null;
      const evalInput = hkdf(sha256, salt, utf8Encode(PRF_EVAL_DOMAIN), undefined, 32);
      try {
        const assertion = await nav.credentials.get({
          publicKey: {
            challenge: random(32),
            allowCredentials: [{ id: credId, type: 'public-key' }],
            userVerification: 'required',
            timeout: 60_000,
            extensions: { prf: { eval: { first: evalInput } } } as Record<string, unknown>
          }
        } as CredentialRequestOptions) as PublicKeyCredential | null;
        if (!assertion) return null;
        const ext = assertion.getClientExtensionResults() as unknown as {
          prf?: { results?: { first?: ArrayBuffer } };
        };
        const first = ext?.prf?.results?.first ? toBytes(ext.prf.results.first) : null;
        return first && first.length === 32 ? first : null;
      } catch (e) { return null; }
    }
  };
}

// —— 纯逻辑：密钥派生 / 加封 / 解封（node 可断言）——

export function normalizePin(pin: unknown): string {
  return typeof pin === 'string' ? pin.trim() : '';
}

/** C8：新设 PIN 合法性 —— 长度 8–32、含非空白、且不能为纯数字 */
export function isValidPin(pin: unknown): boolean {
  const p = normalizePin(pin);
  if (p.length < PIN_MIN_LEN || p.length > PIN_MAX_LEN) return false;
  if (!/\S/.test(p)) return false;
  if (/^\d+$/.test(p)) return false;
  return true;
}

/** 兼容旧保险箱的解锁口径（历史 6 位纯数字 PIN）：只用于 derivePinKek / PRF 备份降级解锁，不用于新设 */
export function isLegacyUnlockPin(pin: unknown): boolean {
  const p = normalizePin(pin);
  return p.length >= 6 && p.length <= PIN_MAX_LEN && /\S/.test(p);
}

export interface PinGuardState { fails: number; lockedUntil: number }

/** 读取持久化失败计数（坏数据/无存储 → 空守卫）；过期锁不再生效但保留 fails 累积退避 */
export function readPinGuard(storage: VaultStorage | null, now: number = Date.now()): PinGuardState {
  let fails = 0, lockedUntil = 0;
  try {
    const raw = storage?.getItem(VAULT_PIN_GUARD_KEY);
    if (raw) {
      const o = JSON.parse(raw);
      if (o && Number.isInteger(o.fails) && o.fails >= 0 && Number.isFinite(o.lockedUntil) && o.lockedUntil >= 0) {
        fails = o.fails; lockedUntil = o.lockedUntil;
      }
    }
  } catch { /* 坏数据 → 空守卫 */ }
  return { fails, lockedUntil: lockedUntil > now ? lockedUntil : 0 };
}

/** 记录一次 PIN 失败：达阈值后锁定，连续失败按 2^n 退避（30s 起，上限 15min） */
export function recordPinFailure(storage: VaultStorage | null, now: number = Date.now()): PinGuardState {
  const prev = readPinGuard(storage, now);
  const fails = prev.fails + 1;
  let lockedUntil = 0;
  if (fails >= PIN_MAX_ATTEMPTS) {
    const over = Math.min(fails - PIN_MAX_ATTEMPTS, 10);
    lockedUntil = now + Math.min(PIN_LOCK_MAX_MS, PIN_LOCK_BASE_MS * Math.pow(2, over));
  }
  try { storage?.setItem(VAULT_PIN_GUARD_KEY, JSON.stringify({ v: 1, fails, lockedUntil })); } catch { /* 静默 */ }
  return { fails, lockedUntil };
}

/** 解锁成功 / 重设保险箱：清空失败计数 */
export function clearPinGuard(storage: VaultStorage | null): void {
  try { storage?.removeItem(VAULT_PIN_GUARD_KEY); } catch { /* 静默 */ }
}

/** 当前锁定剩余毫秒（0=未锁） */
export function pinLockRemaining(storage: VaultStorage | null, now: number = Date.now()): number {
  const g = readPinGuard(storage, now);
  return g.lockedUntil > now ? g.lockedUntil - now : 0;
}

/** PIN 模式 KEK：PBKDF2-HMAC-SHA256(pin, salt, 310k) → 32B。 */
export function derivePinKek(pin: unknown, salt: Uint8Array): Uint8Array {
  const p = normalizePin(pin);
  // 新设走 C8 强化口径；解锁既有保险箱兼容旧口径（isLegacyUnlockPin）
  if (!isValidPin(p) && !isLegacyUnlockPin(p)) {
    throw new Error(`PIN 需 ${PIN_MIN_LEN}–${PIN_MAX_LEN} 位且不能为纯数字`);
  }
  return pbkdf2(sha256, utf8Encode(p), salt, { c: PBKDF2_ITERATIONS, dkLen: 32 });
}

/** PRF 模式 KEK：hmac-secret 输出经 HKDF 域分离，避免裸用硬件输出。 */
export function derivePrfKek(prfOutput: Uint8Array): Uint8Array {
  if (prfOutput.length < 32) throw new Error('PRF 输出长度不足');
  return hkdf(sha256, prfOutput, utf8Encode(KEK_DOMAIN), undefined, 32);
}

function randomBytes(len: number, rnd?: (n: number) => Uint8Array): Uint8Array {
  const fn = rnd || ((n: number): Uint8Array => {
    const b = new Uint8Array(n);
    (globalThis.crypto as Crypto).getRandomValues(b);
    return b;
  });
  return fn(len);
}

/** 用 KEK 把助记词封成落盘记录（明文助记词只在此函数栈内存活）。 */
export function sealVault(
  mnemonicRaw: unknown,
  kek: Uint8Array,
  meta: { uid: string; uidShort: string; kdf: VaultKdf; credId?: Uint8Array; createdAt?: number; salt?: Uint8Array },
  rnd?: (n: number) => Uint8Array
): VaultRecord {
  const mnemonic = normalizeMnemonic(mnemonicRaw);
  if (!isValidMnemonic(mnemonic)) throw new Error('恢复码无效，无法写入保险箱');
  if (!/^[0-9a-f]{32}$/.test(meta.uid)) throw new Error('UID 非法，无法写入保险箱');
  const salt = meta.salt && meta.salt.length === SALT_BYTES ? meta.salt : randomBytes(SALT_BYTES, rnd);
  const nonce = randomBytes(NONCE_BYTES, rnd);
  const ct = gcm(kek, nonce).encrypt(utf8Encode(mnemonic));
  return {
    v: VAULT_VERSION,
    kdf: meta.kdf,
    uid: meta.uid,
    uidShort: meta.uidShort,
    salt: bytesToBase64Url(salt),
    nonce: bytesToBase64Url(nonce),
    ct: bytesToBase64Url(ct),
    ...(meta.kdf === 'prf' && meta.credId ? { credId: bytesToBase64Url(meta.credId) } : {}),
    createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt! : Date.now()
  };
}

/** 用 KEK 解封助记词；篡改 / 错 key 一律抛错，绝不静默返回脏数据。 */
export function openVault(record: VaultRecord, kek: Uint8Array): string {
  if (!record || record.v !== VAULT_VERSION) throw new Error('保险箱版本不兼容');
  if (record.kdf !== 'prf' && record.kdf !== 'pin') throw new Error('保险箱 KDF 未知');
  const nonce = base64UrlToBytes(record.nonce);
  const ct = base64UrlToBytes(record.ct);
  if (nonce.length !== NONCE_BYTES || ct.length <= 16) throw new Error('保险箱数据损坏');
  let pt: Uint8Array;
  try { pt = gcm(kek, nonce).decrypt(ct); }
  catch (e) { throw new Error('解锁失败：密钥错误或数据被篡改'); }
  const mnemonic = utf8Decode(pt);
  if (!isValidMnemonic(mnemonic)) throw new Error('保险箱内恢复码校验失败');
  return normalizeMnemonic(mnemonic);
}

export function encodeVault(record: VaultRecord): string { return JSON.stringify(record); }

export function decodeVault(text: string | null): VaultRecord | null {
  if (!text) return null;
  let raw: unknown;
  try { raw = JSON.parse(String(text)); } catch (e) { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== VAULT_VERSION) return null;
  if (r.kdf !== 'prf' && r.kdf !== 'pin') return null;
  if (typeof r.uid !== 'string' || !/^[0-9a-f]{32}$/.test(r.uid)) return null;
  if (typeof r.uidShort !== 'string' || typeof r.salt !== 'string' ||
      typeof r.nonce !== 'string' || typeof r.ct !== 'string') return null;
  if (r.credId !== undefined && typeof r.credId !== 'string') return null;
  let pinBackup: { nonce: string; ct: string } | undefined;
  if (r.pinBackup !== undefined) {
    const pb = r.pinBackup as Record<string, unknown>;
    if (!pb || typeof pb.nonce !== 'string' || typeof pb.ct !== 'string') return null;
    pinBackup = { nonce: pb.nonce, ct: pb.ct };
  }
  return {
    v: VAULT_VERSION, kdf: r.kdf, uid: r.uid, uidShort: r.uidShort.slice(0, 8),
    salt: r.salt, nonce: r.nonce, ct: r.ct,
    ...(typeof r.credId === 'string' ? { credId: r.credId } : {}),
    ...(pinBackup ? { pinBackup } : {}),
    createdAt: Number.isFinite(r.createdAt) ? r.createdAt as number : 0
  };
}

// —— 存储层 ——

export function hasVault(storage: VaultStorage | null): boolean {
  if (!storage) return false;
  try { return !!decodeVault(storage.getItem(VAULT_STORAGE_KEY)); } catch (e) { return false; }
}

export function loadVault(storage: VaultStorage | null): VaultRecord | null {
  if (!storage) return null;
  try { return decodeVault(storage.getItem(VAULT_STORAGE_KEY)); } catch (e) { return null; }
}

export function saveVault(storage: VaultStorage | null, record: VaultRecord): boolean {
  if (!storage) return false;
  try { storage.setItem(VAULT_STORAGE_KEY, encodeVault(record)); return true; }
  catch (e) { return false; }                       // 隐私模式配额拒绝 → 静默降级
}

export function clearVault(storage: VaultStorage | null): void {
  try { storage?.removeItem(VAULT_STORAGE_KEY); } catch (e) { /* 静默降级 */ }
}

// —— 高层编排：创建 / 解锁 ——

export interface CreateVaultResult {
  record: VaultRecord;
  kdf: VaultKdf;
  /** 因 WebAuthn 不可用而降级到 PIN（UI 需提示）。 */
  downgraded: boolean;
}

/**
 * 创建保险箱：生物识别优先，无硬件 / 无 PRF 则 PIN。
 * @param preferBiometric 用户是否愿意用生物识别（false 则直接 PIN）
 * @param pin PIN 模式的 PIN（preferBiometric 成功时可省略）
 * @param port 注入的 WebAuthn 端口，默认浏览器原生
 */
export async function createIdentityVault(
  mnemonic: string,
  meta: { uid: string; uidShort: string },
  opts: { storage: VaultStorage | null; preferBiometric?: boolean; pin?: string; port?: WebAuthnPort },
  rnd?: (n: number) => Uint8Array
): Promise<CreateVaultResult> {
  const port = opts.port || realWebAuthnPort();
  const salt = randomBytes(SALT_BYTES, rnd);
  if (opts.preferBiometric !== false && await port.available()) {
    const material = await port.create(salt);
    if (material) {
      const kek = derivePrfKek(material.prf);
      // PRF eval 盐与记录盐必须同一个（unlock 时用记录 salt 重放 PRF eval）。
      const record = sealVault(mnemonic, kek, {
        uid: meta.uid, uidShort: meta.uidShort, kdf: 'prf', credId: material.credId, salt
      }, rnd);
      // 有 PIN 时同时封一份 PIN 备份：PRF 凭据失效时仍可用 PIN 解锁，不被 12 词恢复码卡死
      if (isValidPin(opts.pin)) {
        const pinNonce = randomBytes(NONCE_BYTES, rnd);
        const pinKek = derivePinKek(opts.pin, salt);
        record.pinBackup = {
          nonce: bytesToBase64Url(pinNonce),
          ct: bytesToBase64Url(gcm(pinKek, pinNonce).encrypt(utf8Encode(normalizeMnemonic(mnemonic))))
        };
      }
      saveVault(opts.storage, record);
      clearPinGuard(opts.storage);
      return { record, kdf: 'prf', downgraded: false };
    }
  }
  if (!isValidPin(opts.pin)) throw new Error(`生物识别不可用，请设置 ${PIN_MIN_LEN}–${PIN_MAX_LEN} 位且非纯数字的 PIN`);
  const kek = derivePinKek(opts.pin, salt);
  const record = sealVault(mnemonic, kek, {
    uid: meta.uid, uidShort: meta.uidShort, kdf: 'pin', salt
  }, rnd);
  saveVault(opts.storage, record);
  clearPinGuard(opts.storage);
  return { record, kdf: 'pin', downgraded: true };
}

/** 解锁保险箱：按记录 kdf 自动走 PRF（轻触）或 PIN，返回助记词由调用方 deriveIdentity。 */
export async function unlockIdentityVault(
  storage: VaultStorage | null,
  opts: { pin?: string; port?: WebAuthnPort; now?: number } = {}
): Promise<{ mnemonic: string; record: VaultRecord }> {
  const now = Number.isFinite(opts.now) ? (opts.now as number) : Date.now();
  const record = loadVault(storage);
  if (!record) throw new Error('本机没有身份保险箱');
  const salt = base64UrlToBytes(record.salt);
  // C8：PIN 尝试受持久化退避锁定约束（锁定期内即便 PIN 正确也先拒绝；PRF 生物识别路径不受影响）
  const attemptPin = (rec: VaultRecord): string => {
    const locked = pinLockRemaining(storage, now);
    if (locked > 0) throw new Error(`PIN 尝试过于频繁，请 ${Math.ceil(locked / 1000)} 秒后再试`);
    try {
      const mnemonic = openVault(rec, derivePinKek(opts.pin, salt));
      clearPinGuard(storage);
      return mnemonic;
    } catch (e) {
      recordPinFailure(storage, now);
      throw e;
    }
  };
  if (record.kdf === 'prf') {
    const credId = record.credId ? base64UrlToBytes(record.credId) : null;
    if (!credId) throw new Error('保险箱缺少凭据，请用恢复码重新绑定');
    const port = opts.port || realWebAuthnPort();
    const prf = await port.get(credId, salt);
    if (prf) return { mnemonic: openVault(record, derivePrfKek(prf)), record };
    // PRF 凭据失效 → 自动降级到创建时封存的 PIN 备份（若有）
    if (record.pinBackup && (isValidPin(opts.pin) || isLegacyUnlockPin(opts.pin))) {
      const mnemonic = attemptPin({ ...record, nonce: record.pinBackup.nonce, ct: record.pinBackup.ct });
      return { mnemonic, record };
    }
    throw new Error('生物识别未完成或凭据已失效，请用 PIN 或恢复码重新绑定');
  }
  const mnemonic = attemptPin(record);
  return { mnemonic, record };
}
