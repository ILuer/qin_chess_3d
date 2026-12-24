/**
 * flipChain.ts —— 「秦风·迷阵」联机抽牌哈希链（§2.2）
 *
 * c_0 = 256-bit CSPRNG 种子；c_{i+1} = SHA-256(c_i)；tip = c_N（N = 64）。
 * 第 k 次翻牌（k 单调递增、不随悔棋回退）揭示 c_{N-k}，
 * 对方用 ChainVerifier 断言 H(c_{N-k}) === 上一已知节（k=1 为 tip）。
 *
 * 依赖红线：禁 three / DOM；仅用 @noble/hashes/sha2.js 与全局 crypto.getRandomValues。
 */
import { sha256 } from '@noble/hashes/sha2.js';

/** 默认链长 N = 64（一局最多 32 次翻牌，留余量）。 */
export const FLIP_DEFAULT_CHAIN_LEN = 64;
/** 链节长度：SHA-256 = 32 字节。 */
export const FLIP_NODE_BYTES = 32;
/** 链长上限（防御异常入参）。 */
const MAX_CHAIN_LEN = 1024;

export interface FlipChain {
  readonly tip: Uint8Array;
  readonly length: number;
  nodeAt(flipNo: number): Uint8Array;
}

function assertLength(length: number): number {
  if (!Number.isInteger(length) || length < 1 || length > MAX_CHAIN_LEN) {
    throw new RangeError(`非法哈希链长度：${length}`);
  }
  return length;
}

function assertNode(node: Uint8Array, label: string): Uint8Array {
  if (!(node instanceof Uint8Array) || node.length !== FLIP_NODE_BYTES) {
    throw new TypeError(`${label} 必须是 32 字节 Uint8Array`);
  }
  return new Uint8Array(node); // 拷贝，外部修改不得影响内部状态
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i]! ^ b[i]!);
  return diff === 0;
}

function randomSeed(): Uint8Array {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new Error('createFlipChain 需要 crypto.getRandomValues');
  }
  return c.getRandomValues(new Uint8Array(FLIP_NODE_BYTES));
}

/** 由 c_0 正向展开整条链；同 seed + 同 length 恒产生相同链。 */
function buildChain(seed: Uint8Array, length: number): FlipChain {
  const n = assertLength(length);
  const nodes: Uint8Array[] = [assertNode(seed, 'seed')];
  for (let i = 1; i <= n; i++) nodes.push(sha256(nodes[i - 1]!));
  const tip = new Uint8Array(nodes[n]!);
  return {
    tip,
    length: n,
    nodeAt(flipNo: number): Uint8Array {
      if (!Number.isInteger(flipNo) || flipNo < 1 || flipNo > n) {
        throw new RangeError(`flipNo 越界：${flipNo}（链长 ${n}）`);
      }
      return new Uint8Array(nodes[n - flipNo]!);
    }
  };
}

/** 生成新链；seed 省略时用 256-bit CSPRNG。 */
export function createFlipChain(seed?: Uint8Array, length: number = FLIP_DEFAULT_CHAIN_LEN): FlipChain {
  return buildChain(seed ?? randomSeed(), length);
}

/** 从本机保存的 c_0 种子复原同一条链（断线重连 / 双端重算）。 */
export function restoreFlipChain(seed: Uint8Array, length: number = FLIP_DEFAULT_CHAIN_LEN): FlipChain {
  if (!(seed instanceof Uint8Array)) throw new TypeError('restoreFlipChain 需要 Uint8Array 种子');
  return buildChain(seed, length);
}

export function bytesToHex(b: Uint8Array): string {
  if (!(b instanceof Uint8Array)) throw new TypeError('bytesToHex 需要 Uint8Array');
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
}

/** 严格十六进制解析；非法字符 / 奇数长度返回 null。 */
export function hexToBytes(s: string): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || (s.length & 1) !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(s)) return null;
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function chainTipHex(chain: FlipChain): string {
  return bytesToHex(chain.tip);
}

/**
 * 揭示侧验证器：只持链尖，逐节校验 H(node) === 上一已知节。
 * k 必须严格等于「上次成功验证的次数 + 1」⇒ 伪造 / 改节 / 跳节 / 重放全部被拒。
 */
export class ChainVerifier {
  private expected: Uint8Array;
  private readonly maxLength: number;
  private count = 0;
  private revealed: Uint8Array | null = null;

  constructor(tip: Uint8Array, length: number = FLIP_DEFAULT_CHAIN_LEN) {
    this.expected = assertNode(tip, 'tip');
    this.maxLength = assertLength(length);
  }

  get lastRevealed(): Uint8Array | null {
    return this.revealed ? new Uint8Array(this.revealed) : null;
  }

  /** 已成功验证的节数（= 最后一次成功的 flipNo）。 */
  get verifiedCount(): number {
    return this.count;
  }

  /** 非破坏性预检：双源都通过后才各自 verify 推进状态，避免一方通过另一方失败造成状态漂移 */
  canVerify(flipNo: number, node: Uint8Array): boolean {
    if (!Number.isInteger(flipNo) || flipNo !== this.count + 1 || flipNo > this.maxLength) return false;
    if (!(node instanceof Uint8Array) || node.length !== FLIP_NODE_BYTES) return false;
    return equalBytes(sha256(node), this.expected);
  }

  verify(flipNo: number, node: Uint8Array): boolean {
    if (!this.canVerify(flipNo, node)) return false;
    const clean = new Uint8Array(node);
    this.expected = clean;
    this.revealed = clean;
    this.count = flipNo;
    return true;
  }
}
