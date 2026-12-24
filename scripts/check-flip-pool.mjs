/**
 * check-flip-pool.mjs —— L1 牌池推导与规范顺序门禁（含正 / 负样本）
 *
 * 判据与被判对象不同源：期望牌池由「动作历史（翻出的 id + 吃掉的 id）」
 * 独立反推全集差集，被判对象为 derivePool(board, captured) 与 poolHash。
 */
import assert from 'node:assert/strict';
import { FlipBoard } from '../src/core/flip/board.ts';
import { FLIP_DECK } from '../src/core/flip/constants.ts';
import { derivePool, poolHash } from '../src/core/flip/pool.ts';
import { applyFlipMove } from '../src/core/flip/rules.ts';
import { FlipState } from '../src/core/flip/state.ts';

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

console.log('── T2/L1 · 牌池推导门禁 ──');

okPositive('初始牌池＝32 枚全集，规范升序，poolHash 与 id 列表一致', () => {
  const b = FlipBoard.createInitial();
  const pool = derivePool(b, []);
  assert.equal(pool.length, 32);
  assert.deepEqual(pool.map(p => p.id), Array.from({ length: 32 }, (_, i) => i));
  assert.deepEqual(pool, FLIP_DECK.map(p => ({ ...p })));
  assert.equal(poolHash(pool), Array.from({ length: 32 }, (_, i) => i).join(','));
});

okPositive('翻牌 + 吃子后：derivePool = 32 − 当前明棋 − 已吃，且与动作历史独立推导一致', () => {
  const redR = FLIP_DECK.find(p => p.side === 'r' && p.type === 'R');
  const redP = FLIP_DECK.find(p => p.side === 'r' && p.type === 'P');
  const blackC = FLIP_DECK.find(p => p.side === 'b' && p.type === 'C');
  const t = new FlipState();
  // 翻 2 枚后轮到红方：红车 (0,0) 吃黑炮 (1,0)；再由黑方翻第 3 枚红兵
  assert.equal(t.applyFlip({ file: 0, rank: 0 }, redR), true);
  assert.equal(t.applyFlip({ file: 1, rank: 0 }, blackC), true);
  assert.equal(t.sideToMove, 'r');
  assert.equal(t.applyMove({ from: { file: 0, rank: 0 }, to: { file: 1, rank: 0 }, kind: 'capture' }), true);
  assert.equal(t.applyFlip({ file: 3, rank: 7 }, redP), true);

  // 独立判据：从动作历史收集已翻 id 与已吃 id（不用 derivePool / board）
  const flippedIds = new Set(t.actions.filter(a => a.kind === 'flip').map(a => a.piece.id));
  const eatenIds = new Set(t.captured.map(p => p.id));
  assert.equal(flippedIds.size, 3);
  assert.equal(eatenIds.size, 1);
  const expectedIds = FLIP_DECK.filter(p => !flippedIds.has(p.id)).map(p => p.id);
  const derived = derivePool(t.board, t.captured);
  assert.deepEqual(derived.map(p => p.id), expectedIds, '牌池＝全集 − 累计翻牌');
  assert.equal(derived.length, 32 - t.flipNo);
  assert.equal(poolHash(derived), expectedIds.join(','));
  assert.deepEqual(t.pool().map(p => p.id), expectedIds);
});

okPositive('压暗不改变牌池（暗棋身份不存在，仅翻牌才减牌池）', () => {
  const b = new FlipBoard();
  const redP = FLIP_DECK.find(p => p.side === 'r' && p.type === 'P');
  b.set(0, 0, { k: 'open', p: redP });
  const before = derivePool(b, []);
  applyFlipMove(b, { from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 }, kind: 'stack' });
  assert.equal(b.get(0, 1).k, 'stack');
  assert.deepEqual(derivePool(b, []), before);
});

okNegative('负样本：captured 中含重复 id 必须被拒', () => {
  const b = FlipBoard.createInitial();
  const p = FLIP_DECK[0];
  assert.throws(() => derivePool(b, [p, { ...p }]), /重复 id/);
  assert.throws(() => poolHash([p, { ...p }]), /重复 id/);
});

okNegative('负样本：脏 id（越界 id / type 与 id 不符）必须被拒', () => {
  const b = FlipBoard.createInitial();
  const p = FLIP_DECK[0];
  assert.throws(() => derivePool(b, [{ ...p, id: 99 }]), /非法/);
  assert.throws(() => derivePool(b, [{ ...p, id: -1 }]), /非法/);
  assert.throws(() => derivePool(b, [{ ...p, type: p.type === 'K' ? 'P' : 'K' }]), /非法/);
  assert.throws(() => poolHash([{ ...p, id: 99 }]), /非法/);
});

okNegative('负样本：同一 id 同时出现在明棋与已吃中必须被拒', () => {
  const b = FlipBoard.createInitial();
  const p = FLIP_DECK[0];
  b.set(1, 1, { k: 'open', p: { ...p } });
  assert.throws(() => derivePool(b, [{ ...p }]), /同时出现/);
});

console.log(`── 牌池门禁：正样本 ${pos} / 负样本 ${neg} ──`);
