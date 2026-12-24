/**
 * check-flip-rules.mjs —— L1 规则门禁（含正 / 负样本）
 *
 * 判据与被判对象不同源：期望着法集合由独立手写的规则表给出，
 * 被判对象为 src/core/flip/rules.ts 生成的着法与落子结果。
 * 运行：node scripts/check-flip-rules.mjs 或 node scripts/run-esbuild.mjs scripts/check-flip-rules.mjs
 */
import assert from 'node:assert/strict';
import { FlipBoard } from '../src/core/flip/board.ts';
import { FLIP_DECK, flipCoordKey } from '../src/core/flip/constants.ts';
import {
  applyFlipMove, canFlipDarkCell, explainIllegalFlip, generateFlipMoves, isLegalFlipMove
} from '../src/core/flip/rules.ts';
import { derivePool } from '../src/core/flip/pool.ts';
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

function findPiece(type, side, ordinal = 0) {
  const hits = FLIP_DECK.filter(p => p.type === type && p.side === side);
  return { ...hits[ordinal] };
}
function cell(spec) {
  if (spec === 'dark') return { k: 'dark' };
  if (spec === 'empty') return { k: 'empty' };
  const [, side, type, ord] = spec.split(':');
  return { k: spec.startsWith('stack') ? 'stack' : 'open', p: findPiece(type, side, Number(ord || 0)) };
}
function boardOf(map) {
  const board = FlipBoard.createInitial();
  for (let f = 0; f < 4; f++) for (let r = 0; r < 8; r++) board.set(f, r, { k: 'empty' });
  for (const [key, spec] of Object.entries(map)) {
    const [f, r] = key.split(',').map(Number);
    board.set(f, r, cell(spec));
  }
  return board;
}
function keySet(moves) {
  return new Set(moves.map(m => `${flipCoordKey(m.from)}->${flipCoordKey(m.to)}:${m.kind}`));
}
function expectTargets(moves, from, expected) {
  const actual = new Set(moves.map(m => flipCoordKey(m.to)));
  assert.deepEqual([...actual].sort(), [...expected].sort(),
    `起点 ${flipCoordKey(from)} 的目标集合不符：实际 ${[...actual].join(' ')}，期望 ${[...expected].join(' ')}`);
}
function coveredCount(board) {
  return board.cells.filter(c => c.k === 'dark' || c.k === 'stack').length;
}

console.log('── T2/L1 · 暗棋规则门禁（v4.1） ──');

// ---------------- 正样本 ----------------

okPositive('压暗：P 横竖 1 格可压暗格，落子后 stack 且暗棋身份仍不可见', () => {
  const b = boardOf({ '1,1': 'open:r:P', '1,2': 'dark', '2,1': 'dark' });
  const moves = generateFlipMoves(b, { file: 1, rank: 1 }, 'r');
  expectTargets(moves, { file: 1, rank: 1 }, ['1,2', '2,1', '0,1', '1,0']);
  assert.equal(keySet(moves).has('1,1->1,2:stack'), true);
  assert.equal(keySet(moves).has('1,1->2,1:stack'), true);
  assert.equal(derivePool(b, []).length, 31);
  const cap = applyFlipMove(b, { from: { file: 1, rank: 1 }, to: { file: 1, rank: 2 }, kind: 'stack' });
  assert.equal(cap, null);
  assert.deepEqual(b.get(1, 1), { k: 'empty' });
  assert.deepEqual(Object.keys(b.get(1, 2)).sort(), ['k', 'p']);
  assert.equal(b.get(1, 2).k, 'stack');
  assert.equal(b.get(1, 2).p.type, 'P');
  assert.equal(canFlipDarkCell(b.get(1, 2)), false);
});

okPositive('吃子进位后暗棋仍在：车越过暗棋吃 stack 顶，保留下层暗棋', () => {
  const b = boardOf({
    '0,0': 'open:r:R', '0,1': 'dark', '0,2': 'dark',
    '0,3': 'stack:b:P', '3,7': 'dark'
  });
  const moves = generateFlipMoves(b, { file: 0, rank: 0 }, 'r');
  assert.equal(keySet(moves).has('0,0->0,3:capture'), true);
  const captured = applyFlipMove(b, { from: { file: 0, rank: 0 }, to: { file: 0, rank: 3 }, kind: 'capture' });
  assert.equal(captured?.side, 'b');
  assert.equal(captured?.type, 'P');
  assert.deepEqual(b.get(0, 0), { k: 'empty' });
  assert.equal(b.get(0, 3).k, 'stack', '被吃方格仍为 stack，下层暗棋保留');
  assert.equal(b.get(0, 3).p.side, 'r');
  assert.equal(canFlipDarkCell(b.get(0, 3)), false);
  assert.equal(coveredCount(b), 4, '暗棋总数不变（吃子不消灭暗棋）');
  // 吃子方离开后原暗棋恢复可翻
  applyFlipMove(b, { from: { file: 0, rank: 3 }, to: { file: 1, rank: 3 }, kind: 'stack' });
  assert.deepEqual(b.get(0, 3), { k: 'dark' });
  assert.equal(canFlipDarkCell(b.get(0, 3)), true);
});

okPositive('只有明棋阻挡车：暗棋不挡车，敌方明棋可越暗被吃', () => {
  const b = boardOf({ '0,0': 'open:r:R', '0,1': 'dark', '0,2': 'dark', '0,3': 'open:b:P' });
  const caps = generateFlipMoves(b, { file: 0, rank: 0 }, 'r').filter(m => m.kind === 'capture');
  assert.equal(caps.length, 1);
  assert.equal(flipCoordKey(caps[0].to), '0,3');
  assert.equal(caps[0].captured?.id, findPiece('P', 'b').id);
});

okPositive('只有明棋阻挡车：己方明棋挡住射线，其后敌方明棋不可吃', () => {
  const b = boardOf({
    '0,0': 'open:r:R', '0,1': 'dark', '0,2': 'open:r:P', '0,3': 'open:b:P'
  });
  const moves = generateFlipMoves(b, { file: 0, rank: 0 }, 'r');
  assert.equal(moves.filter(m => m.kind === 'capture').length, 0);
  assert.equal(keySet(moves).has('0,0->0,1:stack'), true, '可压相邻暗棋');
});

okPositive('炮架须明棋：己方 / 敌方明棋均可作炮架，暗棋不阻挡也不作炮架', () => {
  const b = boardOf({
    '0,0': 'open:r:C', '0,1': 'dark', '0,2': 'open:r:P', '0,3': 'dark', '0,4': 'open:b:N'
  });
  const caps = generateFlipMoves(b, { file: 0, rank: 0 }, 'r').filter(m => m.kind === 'capture');
  assert.equal(caps.length, 1);
  assert.equal(flipCoordKey(caps[0].to), '0,4');
  // 敌方炮架同样有效
  const b2 = boardOf({ '0,0': 'open:r:C', '0,1': 'open:b:P', '0,2': 'dark', '0,3': 'open:b:N' });
  assert.equal(flipCoordKey(generateFlipMoves(b2, { file: 0, rank: 0 }, 'r').find(m => m.kind === 'capture').to), '0,3');
});

okPositive('被压不可翻：stack 暗棋 canFlipDarkCell=false 且 applyFlip 拒绝', () => {
  const b = boardOf({ '2,3': 'stack:r:P' });
  assert.equal(canFlipDarkCell(b.get(2, 3)), false);
  const s = new FlipState();
  s.board = b;
  assert.equal(s.applyFlip({ file: 2, rank: 3 }, findPiece('K', 'r')), false);
  assert.equal(s.flipNo, 0);
});

okPositive('将/帅只横竖 1 格走空/暗，但 8 邻敌明棋均可吃', () => {
  const b = boardOf({
    '1,3': 'open:r:K', '1,4': 'dark', '2,3': 'empty',
    '0,3': 'open:b:P', '2,4': 'open:b:P', '0,2': 'open:b:P', '2,2': 'open:b:P', '1,2': 'open:b:P'
  });
  const moves = generateFlipMoves(b, { file: 1, rank: 3 }, 'r');
  const kinds = keySet(moves);
  assert.equal(kinds.has('1,3->1,4:stack'), true, '横竖 1 格压暗');
  assert.equal(kinds.has('1,3->2,3:move'), true, '横竖 1 格走空');
  for (const to of ['0,3', '2,4', '0,2', '2,2', '1,2']) {
    assert.equal(kinds.has(`1,3->${to}:capture`), true, `8 邻可吃 ${to}`);
  }
  assert.equal(moves.some(m => m.kind === 'move' || m.kind === 'stack'), true);
  assert.equal(moves.filter(m => m.kind !== 'capture').length, 2, '仅 2 个非吃子目标（不能斜走空/暗）');
});

okPositive('车/炮非吃子仅横竖 1 格，吃子按射线（含 v4.1 车越暗吃、炮隔明吃）', () => {
  const rb = boardOf({ '0,0': 'open:r:R', '0,1': 'empty', '0,2': 'dark', '0,3': 'open:b:P' });
  const rm = generateFlipMoves(rb, { file: 0, rank: 0 }, 'r');
  const rk = keySet(rm);
  assert.equal(rm.filter(m => m.kind !== 'capture').length, 2, '车仅 1 格非吃子（+rank 暗格压、+file 空格走）');
  assert.equal(rk.has('0,0->0,3:capture'), true);
  assert.equal(rk.has('0,0->0,2:stack'), false, '非吃子不可跨 1 格到暗格');
  const cb = boardOf({ '0,0': 'open:r:C', '0,1': 'empty', '0,2': 'open:b:P', '0,3': 'dark', '0,4': 'open:b:N' });
  const cm = generateFlipMoves(cb, { file: 0, rank: 0 }, 'r');
  assert.equal(cm.filter(m => m.kind !== 'capture').length, 2, '炮仅 1 格非吃子');
  assert.equal(keySet(cm).has('0,0->0,4:capture'), true);
});

okPositive('吃 open 不新增可翻暗格（暗格数 + 叠放数 = 32 − flipNo）', () => {
  const s = new FlipState();
  assert.equal(s.applyFlip({ file: 0, rank: 0 }, findPiece('R', 'r')), true);
  assert.equal(s.applyFlip({ file: 0, rank: 7 }, findPiece('P', 'b')), true);
  assert.equal(s.flipNo, 2);
  assert.equal(s.sideToMove, 'r');
  assert.equal(coveredCount(s.board), 30);
  // 红车沿 rank 吃黑的 open 明棋
  const target = { file: 0, rank: 7 };
  assert.equal(s.applyMove({ from: { file: 0, rank: 0 }, to: target, kind: 'capture' }), true);
  assert.equal(s.board.get(target.file, target.rank).k, 'open', '吃 open 后仍为 open，不凭空产生暗格');
  assert.equal(coveredCount(s.board), 30, '暗格 + 叠放数保持 32 − flipNo');
  assert.equal(s.pool().length, 32 - s.flipNo);
});

// ---------------- 负样本 ----------------

okNegative('负样本：将/帅斜走空格或斜压暗格被拒', () => {
  const b = boardOf({ '1,3': 'open:r:K', '2,4': 'empty', '0,2': 'dark' });
  assert.equal(isLegalFlipMove(b, { file: 1, rank: 3 }, { file: 2, rank: 4 }, 'r'), false);
  assert.equal(isLegalFlipMove(b, { file: 1, rank: 3 }, { file: 0, rank: 2 }, 'r'), false);
  assert.notEqual(explainIllegalFlip(b, { file: 1, rank: 3 }, { file: 2, rank: 4 }, 'r'), null);
  assert.throws(() => applyFlipMove(b, { from: { file: 1, rank: 3 }, to: { file: 2, rank: 4 }, kind: 'move' }));
});

okNegative('负样本：车非吃子横竖 2 格穿过暗棋被拒', () => {
  const b = boardOf({ '0,0': 'open:r:R', '0,1': 'dark', '0,2': 'empty' });
  assert.equal(isLegalFlipMove(b, { file: 0, rank: 0 }, { file: 0, rank: 2 }, 'r'), false);
  assert.notEqual(explainIllegalFlip(b, { file: 0, rank: 0 }, { file: 0, rank: 2 }, 'r'), null);
});

okNegative('负样本：以暗棋作炮架（无明棋炮架）吃子被拒', () => {
  const b = boardOf({ '0,0': 'open:r:C', '0,1': 'dark', '0,2': 'dark', '0,3': 'open:b:P' });
  assert.equal(isLegalFlipMove(b, { file: 0, rank: 0 }, { file: 0, rank: 3 }, 'r'), false);
  assert.equal(generateFlipMoves(b, { file: 0, rank: 0 }, 'r').filter(m => m.kind === 'capture').length, 0);
});

okNegative('负样本：吃己方明棋（含 stack 顶）被拒', () => {
  const b = boardOf({ '0,0': 'open:r:R', '0,2': 'open:r:P', '1,1': 'open:r:N', '2,2': 'open:r:A' });
  assert.equal(isLegalFlipMove(b, { file: 0, rank: 0 }, { file: 0, rank: 2 }, 'r'), false);
  assert.equal(isLegalFlipMove(b, { file: 1, rank: 1 }, { file: 2, rank: 2 }, 'r'), false);
  const b2 = boardOf({ '0,0': 'open:r:R', '0,1': 'dark', '0,2': 'stack:r:P' });
  assert.equal(generateFlipMoves(b2, { file: 0, rank: 0 }, 'r').filter(m => m.kind === 'capture').length, 0);
});

okNegative('负样本：翻被压暗棋（stack）被拒', () => {
  const b = boardOf({ '2,3': 'stack:b:K' });
  const s = new FlipState();
  s.board = b;
  assert.equal(canFlipDarkCell(b.get(2, 3)), false);
  assert.equal(s.applyFlip({ file: 2, rank: 3 }, findPiece('P', 'r')), false);
  assert.equal(s.actions.length, 0);
});

okNegative('负样本：暗棋自身不可移动', () => {
  const b = boardOf({ '0,0': 'dark' });
  assert.equal(generateFlipMoves(b, { file: 0, rank: 0 }, 'r').length, 0);
  assert.notEqual(explainIllegalFlip(b, { file: 0, rank: 0 }, { file: 1, rank: 0 }, 'r'), null);
});

console.log(`── 规则门禁：正样本 ${pos} / 负样本 ${neg} ──`);
