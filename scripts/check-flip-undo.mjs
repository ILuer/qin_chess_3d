/**
 * check-flip-undo.mjs —— L1 悔棋下限门禁（含正 / 负样本）
 *
 * 判据与被判对象不同源：期望下限由独立纯字符串数组（'F'/'M'）反推，
 * 被判对象为 undo.ts 的 lastFlipIndex / maxUndoSteps / checkUndoFloor 与 FlipState。
 */
import assert from 'node:assert/strict';
import { FLIP_DECK } from '../src/core/flip/constants.ts';
import { FlipState } from '../src/core/flip/state.ts';
import { checkUndoFloor, lastFlipIndex, maxUndoSteps } from '../src/core/flip/undo.ts';

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

/** 独立判据：从 kind 序列反推最近翻棋下标与可悔步数 */
function oracleFloor(kinds) {
  let last = -1;
  for (let i = kinds.length - 1; i >= 0; i--) if (kinds[i] === 'F') { last = i; break; }
  return { last, max: kinds.length - (last + 1) };
}

const piece = (type, side) => FLIP_DECK.find(p => p.type === type && p.side === side);

function makeActions(kinds) {
  const acts = [];
  let flipNo = 0;
  for (const k of kinds) {
    if (k === 'F') {
      flipNo++;
      acts.push({ kind: 'flip', cell: { file: 0, rank: 0 }, piece: piece('P', 'r'), flipNo, by: 'r' });
    } else {
      acts.push({ kind: 'move', move: { from: { file: 0, rank: 0 }, to: { file: 1, rank: 0 }, kind: 'move' }, by: 'r' });
    }
  }
  return acts;
}

console.log('── T2/L1 · 悔棋下限门禁 ──');

const cases = [
  [],
  ['M', 'M', 'M'],
  ['F'],
  ['F', 'M'],
  ['F', 'M', 'M', 'M'],
  ['F', 'M', 'F', 'M', 'M'],
  ['M', 'F', 'M', 'F'],
  ['F', 'M', 'F']
];

okPositive('下限＝最近翻棋之后：8 组动作序列与独立判据逐项一致', () => {
  for (const kinds of cases) {
    const acts = makeActions(kinds);
    const exp = oracleFloor(kinds);
    assert.equal(lastFlipIndex(acts), exp.last, `lastFlipIndex ${kinds.join('')}`);
    assert.equal(maxUndoSteps(acts), exp.max, `maxUndoSteps ${kinds.join('')}`);
    assert.equal(checkUndoFloor(acts, exp.max).ok, true, `steps=max(${exp.max}) 应允许`);
    assert.equal(checkUndoFloor(acts, 0).ok, true, 'steps=0 应允许');
  }
});

okPositive('最近一步是翻棋 ⇒ maxSteps=0，不允许悔棋', () => {
  const acts = makeActions(['F', 'M', 'M', 'F']);
  assert.equal(maxUndoSteps(acts), 0);
  assert.equal(checkUndoFloor(acts, 0).ok, true);
  assert.equal(checkUndoFloor(acts, 1).ok, false);
});

okPositive('翻棋后 flipNo 单调不回退：悔棋后再翻继续 k+1，牌池不变', () => {
  const s = new FlipState({ gameIndex: 7 });
  const rR = piece('R', 'r');
  const bP = piece('P', 'b');
  const rP = piece('P', 'r');
  const bN = piece('N', 'b');
  assert.equal(s.applyFlip({ file: 0, rank: 0 }, rR), true); // 1, r
  assert.equal(s.applyFlip({ file: 3, rank: 7 }, bP), true); // 2, b
  assert.equal(s.applyFlip({ file: 0, rank: 3 }, rP), true); // 3, r
  assert.equal(s.applyFlip({ file: 3, rank: 6 }, bN), true); // 4, b -> side 'r'
  const poolAfterFlip = s.pool().map(p => p.id);
  assert.equal(s.applyMove({ from: { file: 0, rank: 0 }, to: { file: 1, rank: 0 }, kind: 'move' }), true); // r
  assert.equal(s.applyMove({ from: { file: 3, rank: 6 }, to: { file: 2, rank: 5 }, kind: 'move' }), true); // b
  assert.equal(s.flipNo, 4);
  assert.equal(maxUndoSteps(s.actions), 2);
  assert.equal(checkUndoFloor(s.actions, 2).ok, true);

  // 模拟悔到最近翻棋后（截掉 2 步战术动作），flipNo 与牌池均不回退
  const restored = s.clone();
  restored.actions = restored.actions.slice(0, lastFlipIndex(restored.actions) + 1);
  restored.sideToMove = restored.actions[restored.actions.length - 1].by === 'r' ? 'b' : 'r';
  assert.equal(restored.flipNo, 4, 'flipNo 不因悔棋回退');
  assert.deepEqual(restored.pool().map(p => p.id), poolAfterFlip, '牌池不因悔棋改变');
  assert.equal(restored.applyFlip({ file: 0, rank: 7 }, piece('C', 'b')), true);
  assert.equal(restored.flipNo, 5, '新翻棋继续 k+1，绝不复用已消耗链节');
  assert.equal(restored.actions[restored.actions.length - 1].kind, 'flip');
  assert.equal(restored.actions[restored.actions.length - 1].flipNo, 5);
});

okNegative('负样本：跨越最近翻棋的 steps 必须被拒（含所有越界步数）', () => {
  const kinds = ['F', 'M', 'M', 'F', 'M', 'M', 'M'];
  const acts = makeActions(kinds);
  const exp = oracleFloor(kinds);
  assert.equal(exp.max, 3);
  for (const steps of [exp.max + 1, exp.max + 2, acts.length]) {
    const r = checkUndoFloor(acts, steps);
    assert.equal(r.ok, false, `steps=${steps} 必须拒绝`);
    assert.equal(r.maxSteps, 3);
    assert.match(r.reason || '', /翻棋|不可撤回/);
  }
});

okNegative('负样本：翻棋后立刻悔棋（steps=1）必须被拒', () => {
  const acts = makeActions(['F', 'M', 'F']);
  const r = checkUndoFloor(acts, 1);
  assert.equal(r.ok, false);
  assert.equal(r.maxSteps, 0);
});

okNegative('负样本：负数 / 非整数 steps 被拒', () => {
  const acts = makeActions(['F', 'M', 'M']);
  assert.equal(checkUndoFloor(acts, -1).ok, false);
  assert.equal(checkUndoFloor(acts, 1.5).ok, false);
  assert.equal(checkUndoFloor(acts, NaN).ok, false);
});

console.log(`── 悔棋门禁：正样本 ${pos} / 负样本 ${neg} ──`);
