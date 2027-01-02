/**
 * check-flip-defaultscene.mjs —— 默认场景契约门禁（G-02 迁移，2026-12-27）
 * 行为断言取代 main.ts 源码文本扫描：判据为默认玩法契约 + 默认象棋初始态。
 */
import assert from 'node:assert/strict';
import { DEFAULT_MODE_ID, SUPPORTED_MODES, normalizeMode, isDefaultMode, isFlipMode, registerSupportedMode } from '../src/core/defaultMode.ts';
import { GameState } from '../src/core/gameState.ts';
import { FILES, RANKS, RED, INITIAL_FEN } from '../src/core/constants.ts';

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  OK [pos] ' + name); }
  catch (e) { console.error('  FAIL [pos] ' + name + ' :: ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  OK [neg] ' + name); }
  catch (e) { console.error('  FAIL [neg] ' + name + ' :: ' + (e.stack || e.message)); process.exitCode = 1; }
}

/** 独立判据：默认玩法必须是象棋，未知值不得落入陷棋 */
function assertDefaultModeXiangqi(normalize) {
  assert.equal(DEFAULT_MODE_ID, 'xiangqi', '默认玩法必须是象棋');
  assert.ok(SUPPORTED_MODES.includes('xiangqi') && SUPPORTED_MODES.includes('flip'), '支持玩法应含象棋/陷棋');
  assert.equal(normalize(undefined), 'xiangqi', '缺省 mode 必须回象棋');
  assert.equal(normalize(null), 'xiangqi', 'null mode 必须回象棋');
  assert.equal(normalize(''), 'xiangqi', '空串 mode 必须回象棋');
  assert.equal(normalize('xiangqi'), 'xiangqi', '显式象棋保持不变');
  assert.equal(normalize('not-a-mode'), 'xiangqi', '未知 mode 必须回象棋');
  assert.notEqual(normalize('not-a-mode'), 'flip', '未知 mode 绝不能落入陷棋');
}

/** 独立判据：默认局面必须是 9x10 象棋初始态（32 子 / 红先 / 初始 FEN） */
function assertDefaultXiangqiState(gs) {
  assert.equal(FILES, 9, '象棋棋盘 9 列');
  assert.equal(RANKS, 10, '象棋棋盘 10 行');
  assert.equal(gs.sideToMove, RED, '默认红先');
  let count = 0;
  for (let i = 0; i < gs.board.cells.length; i++) if (gs.board.cells[i]) count++;
  assert.equal(count, 32, '默认局面 32 枚棋子');
  assert.equal(gs.board.toFen(), INITIAL_FEN.split(' ')[0], '默认局面布局 FEN 必须等于象棋初始布局');
  assert.equal(gs.startFen, INITIAL_FEN, '默认 startFen 必须等于象棋初始 FEN');
}

console.log('G-02 default scene contract gate');

okPositive('default mode is xiangqi; default/null/empty/unknown normalize to xiangqi', () => {
  assertDefaultModeXiangqi(normalizeMode);
});

okPositive('only explicit flip enters flip mode; predicates agree', () => {
  assert.equal(normalizeMode('flip'), 'flip', 'explicit flip enters flip');
  assert.equal(isFlipMode('flip'), true, 'isFlipMode(flip) true');
  assert.equal(isFlipMode('xiangqi'), false, 'isFlipMode(xiangqi) false');
  assert.equal(isDefaultMode(undefined), true, 'undefined is default mode');
  assert.equal(isDefaultMode('flip'), false, 'flip is not default mode');
  assert.equal(normalizeMode('FLIP'), 'xiangqi', 'case mismatch falls back to xiangqi');
});

okPositive('default state is xiangqi initial position (9x10 / 32 pieces / red first)', () => {
  assertDefaultXiangqiState(new GameState());
});

okNegative('neg: default mode wrongly set to flip must be rejected', () => {
  const broken = (m) => (m === 'xiangqi' ? 'xiangqi' : 'flip');
  assert.throws(() => assertDefaultModeXiangqi(broken), /缺省|默认/);
});

okNegative('neg: unknown mode leaking into flip must be rejected', () => {
  const leaky = (m) => (m === 'flip' || m === 'not-a-mode' ? 'flip' : 'xiangqi');
  assert.throws(() => assertDefaultModeXiangqi(leaky), /未知|绝不/);
});

okNegative('neg: default state with black-to-move or empty board must be rejected', () => {
  const bad = new GameState();
  bad.sideToMove = 'b';
  assert.throws(() => assertDefaultXiangqiState(bad), /红先/);
  const empty = new GameState();
  empty.board.cells.fill(null);
  assert.throws(() => assertDefaultXiangqiState(empty), /32/);
});

okPositive('SUPPORTED_MODES 注册表驱动 normalizeMode（北极星①：新玩法不被压回默认）', () => {
  registerSupportedMode('test-variant');
  try {
    assert.equal(normalizeMode('test-variant'), 'test-variant', '已注册玩法必须原样保留');
    assert.equal(isDefaultMode('test-variant'), false);
    assert.equal(isFlipMode('test-variant'), false);
  } finally {
    const i = SUPPORTED_MODES.indexOf('test-variant');
    if (i >= 0) SUPPORTED_MODES.splice(i, 1);
  }
});

okNegative('neg: normalizeMode 写死只认 flip（新玩法被压回默认）必须被拒', () => {
  const closed = (m) => (m === 'flip' ? 'flip' : DEFAULT_MODE_ID);
  registerSupportedMode('test-variant');
  try {
    assert.throws(() => assert.equal(closed('test-variant'), 'test-variant'), '闭集归一函数拒绝受支持的新玩法');
  } finally {
    const i = SUPPORTED_MODES.indexOf('test-variant');
    if (i >= 0) SUPPORTED_MODES.splice(i, 1);
  }
});

console.log('G-02 gate PASS pos=' + pos + ' neg=' + neg);
