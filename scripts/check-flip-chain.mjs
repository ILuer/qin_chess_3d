#!/usr/bin/env node
/**
 * scripts/check-flip-chain.mjs —— L1 门禁：哈希链揭示 / 验证 / 防弃权 + 暗棋协议白名单
 *
 * 判据与被判对象不同源：链实现用 @noble/hashes/sha2.js，门禁以 node:crypto 的
 * createHash('sha256') 独立复核每一节原像关系。
 *
 * 运行：node scripts/run-esbuild.mjs scripts/check-flip-chain.mjs
 */
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  createFlipChain, restoreFlipChain, chainTipHex, bytesToHex, hexToBytes, ChainVerifier
} from '../src/net/flipChain.ts';
import { clamp, clampLoose, clamp01 } from '../src/shared/math.ts';
import {
  bytesToHex as sharedBytesToHex, hexToBytes as sharedHexToBytes, hexToBytesStrict
} from '../src/shared/bytes.ts';
import { bytesToHex as binBytesToHex, hexToBytes as binHexToBytes } from '../src/net/bin.ts';
import { drawIndexChain } from '../src/core/flip/draw.ts';
import { encodeFlipWire, decodeFlipWire, isFlipWireText } from '../src/net/flipWire.ts';
import { FLIP_CHAIN_LEN, FLIP_DECK } from '../src/core/flip/constants.ts';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail++;
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function throws(name, fn) {
  let threw = false;
  try { fn(); } catch (e) { threw = true; }
  ok(name, threw, threw ? '按预期抛错' : '未抛错');
}
function sha256Node(buf) {
  return createHash('sha256').update(buf).digest();
}

console.log('=== L1 哈希链（正样本）===');
const seedA = randomBytes(32);
const seedB = randomBytes(32);
const chainA = createFlipChain(seedA, FLIP_CHAIN_LEN);
const chainB = createFlipChain(seedB, FLIP_CHAIN_LEN);
const tipA = chainTipHex(chainA);
const tipB = chainTipHex(chainB);
ok('链尖为 64 位十六进制（256-bit）', /^[0-9a-f]{64}$/.test(tipA) && /^[0-9a-f]{64}$/.test(tipB));
ok('两份独立链种子不同 ⇒ 链尖不同', tipA !== tipB);
ok('bytesToHex / hexToBytes 往返一致', bytesToHex(hexToBytes(tipA)) === tipA);
ok('hexToBytes 拒绝非法十六进制', hexToBytes('zz') === null && hexToBytes('abc') === null);

const restoredA = restoreFlipChain(hexToBytes(bytesToHex(seedA)), FLIP_CHAIN_LEN);
const restoredB = restoreFlipChain(hexToBytes(bytesToHex(seedB)), FLIP_CHAIN_LEN);
ok('restoreFlipChain 由种子复原同一链尖', chainTipHex(restoredA) === tipA && chainTipHex(restoredB) === tipB);

const guestVerifier = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN); // 验证 A 链
const hostVerifier = new ChainVerifier(hexToBytes(tipB), FLIP_CHAIN_LEN);  // 验证 B 链
let revealAllOk = true;
let dualSourceOk = true;
let prevA = hexToBytes(tipA);
let prevB = hexToBytes(tipB);
const gameIndex = 7;
const poolSize = 32;
const cell = { file: 2, rank: 5 };
for (let k = 1; k <= 32; k++) {
  const nodeA = chainA.nodeAt(k);
  const nodeB = chainB.nodeAt(k);
  // 不同源复核：node:crypto 计算 H(node) === 上一已知节（k=1 为 tip）
  const hashOk = bytesToHex(sha256Node(nodeA)) === bytesToHex(prevA)
    && bytesToHex(sha256Node(nodeB)) === bytesToHex(prevB);
  const verifyOk = guestVerifier.verify(k, nodeA) && hostVerifier.verify(k, nodeB);
  if (!hashOk || !verifyOk) revealAllOk = false;
  // 双源：双方各自用「自身链节 + 对方链节」独立算 drawIndexChain
  const idxHost = drawIndexChain(restoredA.nodeAt(k), restoredB.nodeAt(k), gameIndex, k, cell, poolSize);
  const idxGuest = drawIndexChain(nodeA, nodeB, gameIndex, k, cell, poolSize);
  if (idxHost !== idxGuest || idxGuest < 0 || idxGuest >= poolSize) {
    dualSourceOk = false;
  }
  prevA = nodeA;
  prevB = nodeB;
}
ok('发布 tip → 反向逐节揭示 1..32（每节 H(node)===上一已知节）', revealAllOk, '32/32 全通过');
ok('双源独立计算 drawIndexChain 结果一致', dualSourceOk, 'k=1..32 全一致');
ok('lastRevealed 等于第 32 节', bytesToHex(guestVerifier.lastRevealed) === bytesToHex(chainA.nodeAt(32)));
ok('已揭示节仅能正向核对已公开节，无法反推下一待揭示节（SHA-256 原像）',
  bytesToHex(sha256Node(chainA.nodeAt(32))) === bytesToHex(chainA.nodeAt(31))
  && bytesToHex(sha256Node(chainA.nodeAt(32))) !== bytesToHex(chainA.nodeAt(33))
  && bytesToHex(sha256Node(chainA.nodeAt(33))) === bytesToHex(chainA.nodeAt(32)));

console.log('=== L1 哈希链（负样本：必须被拒）===');
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  ok('伪造节点（k=1 随机 32 字节）被拒', !v.verify(1, randomBytes(32)));
}
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  const tampered = chainA.nodeAt(1);
  tampered[0] ^= 0xff;
  ok('篡改节点（翻转 1 bit）被拒', !v.verify(1, tampered));
}
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  ok('跳节（跳过 k=1 直接揭示 k=2）被拒', !v.verify(2, chainA.nodeAt(2)));
}
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  ok('连续揭示后跳节（1 → 3）被拒', v.verify(1, chainA.nodeAt(1)) && !v.verify(3, chainA.nodeAt(3)));
}
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  ok('重放已揭示节（k=1 后重放 k=1）被拒', v.verify(1, chainA.nodeAt(1)) && !v.verify(1, chainA.nodeAt(1)));
}
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  ok('重放旧节当作下一节（k=1 后以 nodeAt(1) 充 k=2）被拒',
    v.verify(1, chainA.nodeAt(1)) && !v.verify(2, chainA.nodeAt(1)));
}
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  ok('非法 flipNo / 非法节点长度 / 非法类型被拒',
    !v.verify(0, chainA.nodeAt(1)) && !v.verify(1, new Uint8Array(16)) && !v.verify(1, 'fake'));
  throws('restoreFlipChain 拒绝非 32 字节种子', () => restoreFlipChain(new Uint8Array(8)));
}

console.log('=== L1 暗棋协议 flipWire（正样本）===');
const baseView = {
  mode: 'flip', gameIndex: 1,
  cells: Array.from({ length: 32 }, () => ({ k: 'dark' })),
  sideToMove: 'r', pool: FLIP_DECK.map(p => ({ ...p })), captured: [],
  flipNo: 0, actionCount: 0, lastFlip: null
};
const wireSamples = [
  { t: 'mode-propose', mode: 'flip', from: 'host' },
  { t: 'mode-accept', mode: 'xiangqi', from: 'guest' },
  { t: 'mode-reject', mode: 'flip', from: 'guest', reason: '对局中' },
  { t: 'chain-tip', gameIndex: 1, tip: tipA, from: 'host' },
  { t: 'flip-intent', gameIndex: 1, flipNo: 1, cell: { file: 2, rank: 3 }, from: 'guest' },
  { t: 'chain-reveal', gameIndex: 1, flipNo: 1, node: bytesToHex(chainA.nodeAt(1)), from: 'host' },
  { t: 'flip-move', gameIndex: 1, from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 }, h: 'ab'.repeat(32), seat: 'host' },
  { t: 'flip-undo-req', gameIndex: 1, baseLen: 5, steps: 2, from: 'guest' },
  { t: 'flip-undo-ack', gameIndex: 1, baseLen: 5, steps: 2, from: 'host' },
  { t: 'flip-undo-nack', gameIndex: 1, baseLen: 5, steps: 2, from: 'host', reason: '跨越翻棋' },
  { t: 'flip-undo-cancel', gameIndex: 1, baseLen: 5, steps: 2, from: 'guest' },
  { t: 'flip-public-state', gameIndex: 1, view: baseView, revealed: { host: [], guest: [] } },
  { t: 'flip-resign', gameIndex: 1, from: 'guest' },
  { t: 'flip-next', gameIndex: 1, from: 'host' }
];
let wireOk = true;
for (const w of wireSamples) {
  const text = encodeFlipWire(w);
  const decoded = decodeFlipWire(text);
  if (!decoded || decoded.t !== w.t || !isFlipWireText(text)) {
    wireOk = false;
    console.error(`    wire 往返失败：${w.t}`);
  }
}
ok('14 类暗棋帧 encode/decode 往返 + isFlipWireText', wireOk);

console.log('=== L1 暗棋协议 flipWire（负样本：必须返回 null）===');
const tipFrame = JSON.stringify(wireSamples[3]);
const stateFrame = JSON.stringify(wireSamples[11]);
ok('未知 t 返回 null（老对端安全忽略）', decodeFlipWire('{"t":"move","from":"host"}') === null);
ok('缺字段返回 null', decodeFlipWire('{"t":"chain-tip","gameIndex":1,"tip":"' + tipA + '"}') === null);
ok('多字段返回 null', decodeFlipWire(tipFrame.slice(0, -1) + ',"extra":1}') === null);
ok('非法类型返回 null（tip 长度错）',
  decodeFlipWire(tipFrame.replace(tipA, '1234')) === null);
ok('非法坐标越界返回 null',
  decodeFlipWire('{"t":"flip-intent","gameIndex":1,"flipNo":1,"cell":{"file":9,"rank":0},"from":"host"}') === null);
ok('非法 JSON 返回 null', decodeFlipWire('not-json') === null && decodeFlipWire('[]') === null);
const peekView = JSON.parse(JSON.stringify(baseView));
peekView.cells[0] = { k: 'dark', type: 'K', side: 'r', id: 0 };
ok('flip-public-state 暗格夹带身份被拒', decodeFlipWire(JSON.stringify({ ...wireSamples[11], view: peekView })) === null);
const peekTop = { ...JSON.parse(stateFrame), view: { ...baseView, truePool: FLIP_DECK } };
ok('flip-public-state 顶层夹带真实牌池被拒', decodeFlipWire(JSON.stringify(peekTop)) === null);
throws('encodeFlipWire 拒绝偷看视图', () => encodeFlipWire({ ...wireSamples[11], view: peekView }));

console.log('=== L1 哈希链（双源预检 canVerify 非破坏性）===');
{
  const v = new ChainVerifier(hexToBytes(tipA), FLIP_CHAIN_LEN);
  const n1 = chainA.nodeAt(1);
  ok('canVerify 合法节为真且不推进状态', v.canVerify(1, n1) && v.verifiedCount === 0);
  ok('canVerify 可重复调用（双源预检不漂移）', v.canVerify(1, n1) && v.canVerify(1, n1) && v.verifiedCount === 0);
  ok('canVerify 拒绝伪造/跳节', !v.canVerify(1, randomBytes(32)) && !v.canVerify(2, chainA.nodeAt(2)));
  ok('预检通过后 verify 正常推进且重放被拒', v.verify(1, n1) && v.verifiedCount === 1 && !v.verify(1, n1));
}

console.log('=== T-52 共享工具单一真源（clamp / hex）===');
/** 同一判据：正向行为契约 + 非法输入拒绝契约（注入式负样本复用同一断言体） */
function assertSharedToolContract(U) {
  // clamp 两族与 clamp01 的 NaN / 越界 lo>hi / Infinity 语义
  assert.equal(U.clamp(0.5, 0, 1), 0.5);
  assert.equal(U.clamp(-2, 0, 1), 0);
  assert.equal(U.clamp(3, 0, 1), 1);
  assert.ok(Number.isNaN(U.clamp(NaN, 0, 1)), 'clamp 比较式 NaN 传播（非 hi）');
  assert.equal(U.clamp(0.5, 5, 2), 5, 'lo>hi 比较式返回 lo');
  assert.equal(U.clampLoose(0.5, 5, 2), 5, 'lo>hi Math 式返回 lo');
  assert.equal(U.clampLoose(Infinity, 0, 1), 1);
  assert.equal(U.clampLoose(-Infinity, 0, 1), 0);
  assert.ok(Number.isNaN(U.clampLoose(NaN, 0, 1)), 'clampLoose NaN 传播');
  assert.ok(Object.is(U.clamp(-0, 0, 1), -0), 'clamp 比较式保留 -0');
  assert.ok(Object.is(U.clampLoose(-0, 0, 1), 0), 'clampLoose Math 式 -0→+0');
  assert.equal(U.clamp01(0.25), 0.25);
  assert.equal(U.clamp01(Infinity), 1);
  assert.equal(U.clamp01(-Infinity), 0);
  assert.ok(Object.is(U.clamp01(-0), 0), 'clamp01 Math 式 -0→+0');
  assert.ok(Number.isNaN(U.clamp01(NaN)), 'clamp01 NaN 传播');
  // bytesToHex / hexToBytesStrict / hexToBytes 往返与双语义
  const sample = new Uint8Array([0x00, 0x0a, 0xab, 0xff]);
  assert.equal(U.bytesToHex(sample), '000aabff');
  assert.equal(U.bytesToHex(new Uint8Array(0)), '');
  assert.deepEqual(U.hexToBytesStrict('000aABff'), sample);
  assert.deepEqual(U.hexToBytes('000aabff'), sample);
  assert.deepEqual(U.hexToBytes(''), new Uint8Array(0));
  // 严格 null 语义：空串 / 奇数长度 / 非 hex 字符 / 非字符串
  for (const bad of ['', 'a', 'abc', 'zz', '0g', '0x12', ' 00', null, undefined, 123]) {
    assert.equal(U.hexToBytesStrict(bad), null, `hexToBytesStrict 应拒绝 ${String(bad)}`);
  }
  // 抛错语义（net/bin.ts 错误路径）：非法字符 / 奇数长度必须抛 Error('hex 非法')
  for (const bad of ['a', 'abc', 'zz', '0g', '0x12', ' 00']) {
    assert.throws(() => U.hexToBytes(bad), /hex 非法/, `hexToBytes 应对 ${bad} 抛错`);
  }
  // bytesToHex 类型守卫：非 Uint8Array 显式抛 TypeError
  for (const bad of ['00', null, 123, []]) {
    assert.throws(() => U.bytesToHex(bad), TypeError, `bytesToHex 应对 ${String(bad)} 抛 TypeError`);
  }
}
const SHARED = {
  clamp, clampLoose, clamp01,
  bytesToHex: sharedBytesToHex, hexToBytes: sharedHexToBytes, hexToBytesStrict
};
function okGuard(name, fn) {
  try { fn(); ok(name, true); } catch (e) { ok(name, false, e.message); }
}
function okInjected(name, fn) {
  let threw = false;
  try { fn(); } catch (e) { threw = true; }
  ok(name, threw, threw ? '注入坏实现被同一判据拒绝' : '注入坏实现未被拒绝');
}

okGuard('T-52 正样本 1 · 共享 clamp/clampLoose/clamp01 与 hex 双语义行为契约全通过（含 NaN/Infinity/lo>hi/非法输入）',
  () => assertSharedToolContract(SHARED));
okGuard('T-52 正样本 2 · flipChain / net/bin 与共享单一真源接线一致（严格校验不放宽）', () => {
  assert.equal(hexToBytes, hexToBytesStrict, 'flipChain.hexToBytes 必须复用 hexToBytesStrict');
  assert.equal(bytesToHex, sharedBytesToHex, 'flipChain.bytesToHex 必须复用共享真源');
  assert.equal(binHexToBytes, sharedHexToBytes, 'bin.hexToBytes 必须复用共享真源');
  assert.equal(binBytesToHex, sharedBytesToHex, 'bin.bytesToHex 必须复用共享真源');
  assertSharedToolContract({ ...SHARED, bytesToHex, hexToBytes: binHexToBytes, hexToBytesStrict: hexToBytes });
});
okGuard('T-52 正样本 3 · 真实链尖/种子经单一真源往返且严格校验拒绝非法链节', () => {
  assert.equal(bytesToHex(hexToBytesStrict(tipA)), tipA);
  assert.equal(binBytesToHex(binHexToBytes(tipA)), tipA);
  assert.equal(hexToBytesStrict(''), null);
  assert.equal(hexToBytesStrict(tipA.slice(0, -1)), null);
  assert.equal(hexToBytesStrict(tipA.replace(/^[0-9a-f]/, 'g')), null);
  assert.equal(hexToBytesStrict(null), null);
});
okInjected('T-52 注入式负样本 1 · clamp 注入「NaN→hi」错误实现（NaN 语义漂移）被同一判据拒绝',
  () => assertSharedToolContract({ ...SHARED, clamp: (v, lo, hi) => (Number.isNaN(v) ? hi : (v < lo ? lo : (v > hi ? hi : v))) }));
okInjected('T-52 注入式负样本 2 · clamp01 注入比较式实现（-0 与 NaN 语义漂移）被同一判据拒绝',
  () => assertSharedToolContract({ ...SHARED, clamp01: (v) => (v < 0 ? 0 : (v > 1 ? 1 : v)) }));
okInjected('T-52 注入式负样本 3 · hexToBytesStrict 注入容错 parseInt（放宽空串/奇数/非 hex）被同一判据拒绝',
  () => assertSharedToolContract({
    ...SHARED,
    hexToBytesStrict: (s) => { try { return sharedHexToBytes(String(s)); } catch { return null; } }
  }));
okInjected('T-52 注入式负样本 4 · hexToBytes 注入返回 null 不抛错（bin 错误路径漂移）被同一判据拒绝',
  () => assertSharedToolContract({ ...SHARED, hexToBytes: hexToBytesStrict }));
okInjected('T-52 注入式负样本 5 · bytesToHex 注入去掉类型守卫（字符串静默转码）被同一判据拒绝',
  () => assertSharedToolContract({
    ...SHARED,
    bytesToHex: (b) => { let s = ''; for (const x of b) s += x.toString(16).padStart(2, '0'); return s; }
  }));

console.log(`\n[check-flip-chain] PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
