/**
 * identity.ts —— 用户主权身份根（T-IM-A1 / 契约 §7）
 *
 * 宪法（docs/.team/state.md §7，唯一生效）：
 *  - C1 私钥唯一且自持：用户持 12 词 BIP-39 恢复码，项目不落盘【明文私钥】、不采集。
 *    🔓 澄清（本机保险箱）：用户可选把恢复码用「设备派生密钥」加密后落本机密文
 *    （WebAuthn PRF 硬件绑定 > PIN→PBKDF2），密钥永不离开设备、服务器零接触——
 *    仍属用户自持；明文恢复码/主种子/私钥依旧只在内存、用完即弃（见 identityVault.ts）。
 *  - C3 后量子：通信签名 ML-DSA-65、封装 ML-KEM-768；存储对称 AES-256-GCM。
 *  - C4 零第三方、零费、默认离线；公共信令为可选快捷模式（URL #fragment 显式启用），
 *    只搬运加密后的握手帧，不传身份/聊天内容；A0 公私钥只跨信任边界，本地存储用对称。
 *
 * 派生链（确定性，同一恢复码必得同一身份，无需注册/查重）：
 *   12 词助记词 → BIP-39 PBKDF2 → 主种子(64B，仅内存)
 *     └─ HKDF 域分离 → 存储对称 key(32B) / 签名 key seed(32B) / 封装 key seed(64B)
 *          └─ ml_dsa65.keygen / ml_kem768.keygen → 公钥 → UID = H(域 || signPk)
 *
 * 纪律：不 import three、不碰 DOM；纯函数 + 可注入随机源，node 可直接断言。
 * 🔴 主种子 / 私钥仅在内存，用完即弃；本模块永不把它们写入任何持久化。
 */

import { validateMnemonic, mnemonicToSeedSync, entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, bytesToHex } from '../net/bin.js';

export const IDENTITY_VERSION = 1;
export const MNEMONIC_WORDS = 12;          // 128 bit 熵，链强度取 min(128,192)=128
export const UID_BYTES = 16;               // 完整 UID 内部 128 bit；短码只是显示别名
export const UID_SHORT_CHARS = 8;          // 显示层截断，禁当身份判据

// 域分离常量：公开字符串做 HKDF salt（salt 非秘密，见契约 §7.1 术语澄清）
const SALT_STORAGE = 'qin-chat/v1/storage';
const SALT_SIGN = 'qin-chat/v1/sign';
const SALT_KEM = 'qin-chat/v1/kem';
const UID_DOMAIN = 'qin-chat/v1/uid';

/** 身份密钥材料；仅在内存持有，禁止序列化落盘。 */
export interface IdentityKeys {
  readonly version: number;
  /** 完整 UID（16B hex，32 字符）——身份本体，配对/归属一律用它。 */
  readonly uid: string;
  /** 显示短码（8 字符）——只做列表展示/辨识，禁当判据。 */
  readonly uidShort: string;
  /** 长期签名公钥（ML-DSA-65, 1952B）——UID 绑定对象，可对外。 */
  readonly signPk: Uint8Array;
  /** 长期签名私钥（ML-DSA-65, 4032B）——仅内存，签名用。 */
  readonly signSk: Uint8Array;
  /** 封装公钥（ML-KEM-768, 1184B）——可对外，用于对方建立会话密钥。 */
  readonly kemPk: Uint8Array;
  /** 封装私钥（ML-KEM-768, 2400B）——仅内存，解封装用。 */
  readonly kemSk: Uint8Array;
  /** 本地存储对称 key（AES-256, 32B）——只加密本机历史，不对外。 */
  readonly storageKey: Uint8Array;
}

/** 可注入随机源，便于 node 测试确定性；默认用浏览器/Node 的 CSPRNG。 */
export type RandomSource = (len: number) => Uint8Array;
const defaultRandom: RandomSource = (len) => {
  const b = new Uint8Array(len);
  crypto.getRandomValues(b);
  return b;
};

/** 生成 12 词（128bit）英文标准词表恢复码。 */
export function generateMnemonic(rnd: RandomSource = defaultRandom): string {
  // 走 entropy 入口而非库自带 generateMnemonic，为的是可注入随机源（node 测试确定性）。
  return mnemonicFromEntropy(rnd(16)); // 128 bit
}

/** 由 16B 熵生成助记词（生成/测试共用一条路径）。 */
export function mnemonicFromEntropy(entropy: Uint8Array): string {
  if (entropy.length !== 16) throw new Error('恢复码熵必须为 16 字节(128bit)');
  return entropyToMnemonic(entropy, wordlist);
}

/** 恢复码规范化：合并空白、小写、去首尾；不做词序重排。 */
export function normalizeMnemonic(raw: unknown): string {
  return (typeof raw === 'string' ? raw : '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 校验恢复码：BIP-39 校验和 + 必须是 12 词。 */
export function isValidMnemonic(raw: unknown): boolean {
  const m = normalizeMnemonic(raw);
  if (m.split(' ').length !== MNEMONIC_WORDS) return false;
  return validateMnemonic(m, wordlist);
}

/**
 * 从恢复码确定性派生全部身份密钥材料。
 * 🔴 主种子仅在函数栈内存在，返回后即被 GC；绝不写入 localStorage/sessionStorage。
 */
export function deriveIdentity(mnemonicRaw: unknown): IdentityKeys {
  const mnemonic = normalizeMnemonic(mnemonicRaw);
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new Error('恢复码无效：词表或校验和不匹配');
  }
  const master = mnemonicToSeedSync(mnemonic); // 64B，BIP-39 PBKDF2-HMAC-SHA512
  try {
    const storageKey = hkdf(sha256, master, utf8Const(SALT_STORAGE), undefined, 32);
    const signSeed = hkdf(sha256, master, utf8Const(SALT_SIGN), undefined, ml_dsa65.lengths.seed!);
    const kemSeed = hkdf(sha256, master, utf8Const(SALT_KEM), undefined, ml_kem768.lengths.seed!);

    const sign = ml_dsa65.keygen(signSeed);
    const kem = ml_kem768.keygen(kemSeed);

    const uidBytes = sha256(concatBytes(utf8Const(UID_DOMAIN), sign.publicKey)).subarray(0, UID_BYTES);
    const uid = bytesToHex(uidBytes);

    return {
      version: IDENTITY_VERSION,
      uid,
      uidShort: uid.slice(0, UID_SHORT_CHARS),
      signPk: sign.publicKey,
      signSk: sign.secretKey,
      kemPk: kem.publicKey,
      kemSk: kem.secretKey,
      storageKey
    };
  } finally {
    master.fill(0); // 主种子用完立即清零，缩小内存驻留窗口
  }
}

/** 由对方签名公钥当场复核 UID（钱包地址同构：H(域||pk) 可验证）。 */
export function verifyUid(uid: string, signPk: Uint8Array): boolean {
  if (typeof uid !== 'string' || !/^[0-9a-f]{32}$/.test(uid)) return false;
  const expect = bytesToHex(sha256(concatBytes(utf8Const(UID_DOMAIN), signPk)).subarray(0, UID_BYTES));
  return timingSafeHex(uid, expect);
}

/** ML-DSA 签名（确定性可关；默认 hedged 更安全）。 */
export function signMessage(keys: IdentityKeys, msg: Uint8Array): Uint8Array {
  return ml_dsa65.sign(msg, keys.signSk);
}

/** ML-DSA 验签 + UID 绑定校验：返回 false 一律拒收（不报错、不静默）。 */
export function verifySignature(uid: string, signPk: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (!verifyUid(uid, signPk)) return false;
  try {
    return ml_dsa65.verify(sig, msg, signPk);
  } catch (e) {
    return false;
  }
}

// —— 内部小工具 ——
const utf8Cache = new Map<string, Uint8Array>();
function utf8Const(s: string): Uint8Array {
  let b = utf8Cache.get(s);
  if (!b) { b = new TextEncoder().encode(s); utf8Cache.set(s, b); }
  return b;
}
function timingSafeHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
