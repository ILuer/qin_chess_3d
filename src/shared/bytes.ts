/**
 * bytes.ts —— 十六进制字节编解码单一真源（T-52，阶段 4 工具卫生第一批）
 *
 * 纯函数、零依赖；严格校验与抛错语义显式区分，禁止放宽链哈希安全门禁：
 *   - hexToBytesStrict：严格解析，空串 / 奇数长度 / 非 hex 字符 / 非字符串一律返回 null；
 *   - hexToBytes      ：抛错式严格解析，非法输入 throw Error('hex 非法')（net/bin.ts 原语义）。
 */
/** 字节转小写十六进制；非 Uint8Array 显式抛 TypeError（与 flipChain 历史一致）。 */
export function bytesToHex(b: Uint8Array): string {
  if (!(b instanceof Uint8Array)) throw new TypeError('bytesToHex 需要 Uint8Array');
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
}

/** 严格十六进制解析；非法字符 / 空串 / 奇数长度 / 非字符串返回 null（链哈希安全门禁）。 */
export function hexToBytesStrict(s: string): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || (s.length & 1) !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(s)) return null;
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** 抛错式严格十六进制解析；空串允许（返回空数组），非法字符 / 奇数长度抛 Error。 */
export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error('hex 非法');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
