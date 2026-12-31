/**
 * signalVault.ts —— sec 安全落盘：不可导出 CryptoKey 包裹后存 IndexedDB（S5 / sec v3）
 *
 * 背景：旧 sessionResume 把房间临时密钥 sec 明文写 sessionStorage（任意脚本/扩展可读）。
 * 新模型（v2）：sessionStorage 的恢复记录只存坐标（rid/g/role/sig/mode/nick/savedAt），**无 sec**；
 * sec 用 WebCrypto AES-256-GCM 加密后存 IndexedDB，密钥为 non-extractable CryptoKey（不能导出原始字节）：
 *   - 刷新后同源页面可解密恢复 sec → 保留「刷新自动回房」体验；
 *   - XSS 无法把密钥/原始 sec 打包带走（只能用不可导出 key 在本页解密）；
 *   - 环境不支持 IndexedDB / CryptoKey 时不落盘（降级为刷新后重新扫码），绝不回退明文。
 *
 * 测试可注入内存 store 与 crypto（Node 22 自带 webcrypto 支持 CryptoKey 结构化存储）。
 */
import { base64UrlToBytes, bytesToBase64Url } from './bin.ts';

export interface SignalVaultStore {
  get(key: string): Promise<any>;
  set(key: string, value: any): Promise<void>;
  del(key: string): Promise<void>;
}

export interface SignalVaultDeps {
  store?: SignalVaultStore | null;
  crypto?: Crypto | null;
}

const DB_NAME = 'qin-signal-vault';
const DB_STORE = 'kv';
const KEY_PREFIX = 'k:';
const SEC_PREFIX = 's:';

/** IndexedDB 键值适配（懒打开；无 indexedDB 环境返回 null） */
export function createIdbVaultStore(): SignalVaultStore | null {
  if (typeof indexedDB === 'undefined') return null;
  let dbp: Promise<IDBDatabase> | null = null;
  const open = () => dbp ?? (dbp = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { try { req.result.createObjectStore(DB_STORE); } catch { /* 已存在 */ } };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
  }));
  const tx = async (mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest) => {
    const db = await open();
    return new Promise<any>((resolve, reject) => {
      const t = db.transaction(DB_STORE, mode);
      const req = fn(t.objectStore(DB_STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('indexedDB tx failed'));
    });
  };
  return {
    get: (k) => tx('readonly', (s) => s.get(k)).catch(() => undefined),
    set: (k, v) => tx('readwrite', (s) => s.put(v, k)).then(() => undefined).catch(() => undefined),
    del: (k) => tx('readwrite', (s) => s.delete(k)).then(() => undefined).catch(() => undefined)
  };
}

function resolveDeps(deps?: SignalVaultDeps): { store: SignalVaultStore | null; crypto: Crypto | null } {
  const store = deps && 'store' in deps ? (deps.store ?? null) : createIdbVaultStore();
  const c = deps && 'crypto' in deps ? (deps.crypto ?? null) : ((globalThis as any).crypto ?? null);
  return { store, crypto: c };
}

function validRid(rid: unknown): rid is string { return typeof rid === 'string' && /^[0-9a-f]{32}$/.test(rid); }
function validSec(sec: unknown): sec is string {
  if (typeof sec !== 'string' || sec.length !== 43) return false;
  try { return base64UrlToBytes(sec).length === 32; } catch { return false; }
}

/** 包裹 sec 写入保险箱（生成/复用不可导出 AES-GCM key）。成功返回 true；环境不可用返回 false。 */
export async function wrapSignalSecret(rid: string, sec: string, deps?: SignalVaultDeps): Promise<boolean> {
  if (!validRid(rid) || !validSec(sec)) return false;
  const { store, crypto: c } = resolveDeps(deps);
  if (!store || !c?.subtle) return false;
  try {
    let key = await store.get(KEY_PREFIX + rid);
    if (!key || key?.type !== 'secret') {
      key = await c.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await store.set(KEY_PREFIX + rid, key);
    }
    const iv = new Uint8Array(12);
    c.getRandomValues(iv);
    const pt = new TextEncoder().encode(sec);
    const ct = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt));
    await store.set(SEC_PREFIX + rid, { iv, ct });
    return true;
  } catch (e) {
    return false;
  }
}

/** 读取并解密 sec；无记录/坏数据/环境不可用返回 null（绝不抛到调用方） */
export async function unwrapSignalSecret(rid: string, deps?: SignalVaultDeps): Promise<string | null> {
  if (!validRid(rid)) return null;
  const { store, crypto: c } = resolveDeps(deps);
  if (!store || !c?.subtle) return null;
  try {
    const key = await store.get(KEY_PREFIX + rid);
    const blob = await store.get(SEC_PREFIX + rid);
    if (!key || !blob || !(blob.iv instanceof Uint8Array) || !(blob.ct instanceof Uint8Array)) return null;
    const pt = await c.subtle.decrypt({ name: 'AES-GCM', iv: blob.iv }, key, blob.ct);
    const sec = new TextDecoder().decode(new Uint8Array(pt));
    return validSec(sec) ? sec : null;
  } catch (e) {
    return null;
  }
}

/** 删除某房间的密钥与密文（主动离房 / 过期清理 / 轮换覆盖） */
export async function deleteSignalSecret(rid: string, deps?: SignalVaultDeps): Promise<void> {
  if (!validRid(rid)) return;
  const { store } = resolveDeps(deps);
  if (!store) return;
  try {
    await store.del(SEC_PREFIX + rid);
    await store.del(KEY_PREFIX + rid);
  } catch (e) { /* 静默 */ }
}

/** 供测试构造内存 store（Gate 使用；生产走 IndexedDB） */
export function createMemoryVaultStore(): SignalVaultStore {
  const m = new Map<string, any>();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { m.set(k, v); },
    async del(k) { m.delete(k); }
  };
}

export { bytesToBase64Url };
