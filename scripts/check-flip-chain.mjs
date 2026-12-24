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
import {
  createFlipChain, restoreFlipChain, chainTipHex, bytesToHex, hexToBytes, ChainVerifier
} from '../src/net/flipChain.ts';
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

console.log(`\n[check-flip-chain] PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
