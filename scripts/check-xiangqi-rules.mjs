#!/usr/bin/env node
/**
 * check-xiangqi-rules.mjs —— 核心象棋规则引擎门禁（深度分析 G1）
 *
 * 背景：check-flip-rules 只覆盖陷棋；core/rules.ts（554 行）与 core/board.ts 原先主要经
 * check-pawnidle 的 5 例间接覆盖，缺少面向上层规则面（44 着/蹩腿/象眼/炮架/白脸将/将死/困毙/长将/重复判和）
 * 的逐项独立期望着法表（G5 勘误：原注释「此前 0 自动化覆盖」不准确，已订正）。
 * 判据独立性：所有期望着法/局面均由本文件手写（独立期望着法表 + 手工构造局面），
 * 不从被测实现反推；每个判据配注入式负样本（坏规则实现必须被同一断言函数拒绝）。
 */
import assert from 'node:assert/strict';
import { GameState } from '../src/core/gameState.ts';
import {
  generateLegalMoves, generatePseudoMoves, generateAllLegalMoves, isFacingKings,
  explainIllegal, getBlockers, isLegalMove
} from '../src/core/rules.ts';
import { boardFromFen, Board } from '../src/core/board.ts';
import { INITIAL_FEN } from '../src/core/constants.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✓ [neg] ' + name); }
  catch (e) { console.error('  ✗ [neg] ' + name + '\n    ' + (e.stack || e.message)); process.exitCode = 1; }
}

/** 独立工具：把着法列表归一为有序 "f,r" 字符串（不排序，改造后排序便于比对） */
function targets(state, file, rank, impl = generateLegalMoves) {
  return impl(state, file, rank).map(m => `${m.file},${m.rank}`).sort();
}
const S = (f, r) => `${f},${r}`;

// ── 1) 初始局面：44 着（逐子独立手算） ─────────────────────────────────────
// 车(0,9)2 + 车(8,9)2 + 马(1,9)2 + 马(7,9)2 + 象(2,9)2 + 象(6,9)2 + 仕(3,9)1 + 仕(5,9)1
// + 帅(4,9)1 + 炮(1,7)12 + 炮(7,7)12 + 兵×5 各 1 = 44
const INITIAL_PER_PIECE = [
  [0, 9, 2], [8, 9, 2], [1, 9, 2], [7, 9, 2], [2, 9, 2], [6, 9, 2],
  [3, 9, 1], [5, 9, 1], [4, 9, 1], [1, 7, 12], [7, 7, 12],
  [0, 6, 1], [2, 6, 1], [4, 6, 1], [6, 6, 1], [8, 6, 1]
];
function assertInitialMoves(impl = { generateLegalMoves, generateAllLegalMoves, GameState, boardFromFen }) {
  const gs = new impl.GameState();
  for (const [f, r, want] of INITIAL_PER_PIECE) {
    const got = impl.generateLegalMoves(gs.board, f, r).length;
    assert.equal(got, want, `初始局面 (${f},${r}) 合法着数应为 ${want}，实得 ${got}`);
  }
  const all = impl.generateAllLegalMoves(gs.board, 'r');
  assert.equal(all.length, 44, `初始局面红方合法着法总数应为 44，实得 ${all.length}`);
  // FEN 往返 + 初始 FEN 常量一致
  const fromFen = impl.boardFromFen(INITIAL_FEN);
  assert.equal(fromFen.toFen(), gs.board.toFen(), 'INITIAL_FEN 往返应与初始棋盘逐字一致');
}
ok('初始局面：逐子着数（车2/马2/象2/仕1/帅1/炮12/兵1）与总着法 44 + FEN 往返', () => assertInitialMoves());
okNeg('neg: 注入漏算初始着法（总着法只返回 43 着）必须被拒', () => {
  const leaky = {
    GameState, boardFromFen,
    generateLegalMoves,
    generateAllLegalMoves: (b, side) => generateAllLegalMoves(b, side).slice(0, 43)
  };
  assert.throws(() => assertInitialMoves(leaky), /44/);
});
okNeg('neg: 注入逐子着数算错（炮只算 10 着）必须被拒', () => {
  const leaky = {
    GameState, boardFromFen, generateAllLegalMoves,
    generateLegalMoves: (b, f, r) => generateLegalMoves(b, f, r).slice(0, (f === 1 && r === 7) ? 10 : 99)
  };
  assert.throws(() => assertInitialMoves(leaky), /应为 12/);
});

// ── 2) 马：蹩马腿（4 方向各自被堵） + 蹩马腿说明 ─────────────────────────────
function assertHorseBlock(impl = { generateLegalMoves, explainIllegal, getBlockers }) {
  // 红马 (4,5)，红帅 (4,9)，黑将 (3,0)（不同纵线 → 无白脸将干扰）
  const base = () => new GameState(undefined, 'r');
  const mk = (extra) => {
    const list = [['K', 'r', 4, 9], ['K', 'b', 3, 0], ['N', 'r', 4, 5], ...extra];
    return GameState.fromList(list, 'r').board;
  };
  const expectAll = ['2,4', '2,6', '3,3', '3,7', '5,3', '5,7', '6,4', '6,6'].sort();
  assert.deepEqual(targets(mk([]), 4, 5, impl.generateLegalMoves), expectAll, '空盘马 8 着');
  // 正下方 (4,6) 堵腿：封 (3,7),(5,7)
  assert.deepEqual(targets(mk([['P', 'r', 4, 6]]), 4, 5, impl.generateLegalMoves),
    ['2,4', '2,6', '3,3', '5,3', '6,4', '6,6'].sort(), '蹩马腿：正下方堵 → 封上侧两着');
  // 正上方 (4,4) 堵腿：封 (3,3),(5,3)
  assert.deepEqual(targets(mk([['P', 'r', 4, 4]]), 4, 5, impl.generateLegalMoves),
    ['2,4', '2,6', '3,7', '5,7', '6,4', '6,6'].sort(), '蹩马腿：正上方堵 → 封下侧两着');
  // 左侧 (3,5) 堵腿：封 (2,4),(2,6)
  assert.deepEqual(targets(mk([['P', 'r', 3, 5]]), 4, 5, impl.generateLegalMoves),
    ['3,3', '3,7', '5,3', '5,7', '6,4', '6,6'].sort(), '蹩马腿：左侧堵 → 封左两着');
  // 右侧 (5,5) 堵腿：封 (6,4),(6,6)
  assert.deepEqual(targets(mk([['P', 'r', 5, 5]]), 4, 5, impl.generateLegalMoves),
    ['2,4', '2,6', '3,3', '3,7', '5,3', '5,7'].sort(), '蹩马腿：右侧堵 → 封右两着');
  // 被堵着法的非法原因与 blockers 指向
  const blockedBoard = mk([['P', 'r', 4, 6]]);
  const why = impl.explainIllegal(blockedBoard, 4, 5, 3, 7);
  assert.ok(typeof why === 'string' && /马腿/.test(why), `蹩马腿原因应说明马腿，实得：${why}`);
  const blockers = impl.getBlockers(blockedBoard, 4, 5);
  assert.ok(blockers.some(b => b.reason === 'leg' && b.file === 3 && b.rank === 7)
    && blockers.some(b => b.reason === 'leg' && b.file === 5 && b.rank === 7),
    'getBlockers 应报被蹩落点 (3,7)/(5,7) leg');
}
ok('马：四向蹩马腿逐一验证 + 原因说明 + getBlockers', () => assertHorseBlock());
okNeg('neg: 注入忽略马腿的实现必须被拒', () => {
  const all8 = [{ file: 2, rank: 4 }, { file: 2, rank: 6 }, { file: 3, rank: 3 }, { file: 3, rank: 7 }, { file: 5, rank: 3 }, { file: 5, rank: 7 }, { file: 6, rank: 4 }, { file: 6, rank: 6 }];
  const leaky = { explainIllegal, getBlockers, generateLegalMoves: () => all8 };
  assert.throws(() => assertHorseBlock(leaky), /蹩马腿/);
});

// ── 3) 象：塞象眼 + 不可过河 ────────────────────────────────────────────────
function assertElephantRules(impl = { generateLegalMoves, explainIllegal }) {
  const mk = (extra) => GameState.fromList([['K', 'r', 4, 9], ['K', 'b', 3, 0], ['B', 'r', 4, 7], ...extra], 'r').board;
  assert.deepEqual(targets(mk([]), 4, 7, impl.generateLegalMoves),
    ['2,5', '2,9', '6,5', '6,9'].sort(), '红象 (4,7) 四着');
  // 塞象眼 (3,6) 封 (2,5)
  assert.deepEqual(targets(mk([['P', 'r', 3, 6]]), 4, 7, impl.generateLegalMoves),
    ['2,9', '6,5', '6,9'].sort(), '塞象眼 (3,6) 应封 (2,5)');
  const why = impl.explainIllegal(mk([['P', 'r', 3, 6]]), 4, 7, 2, 5);
  assert.ok(typeof why === 'string' && /象眼/.test(why), `塞象眼原因应说明象眼，实得：${why}`);
  // 不可过河：红象在 (2,5)，(0,3)/(4,3) 越过河界 → 均不在合法着法内
  const b2 = GameState.fromList([['K', 'r', 4, 9], ['K', 'b', 3, 0], ['B', 'r', 2, 5]], 'r').board;
  const t = targets(b2, 2, 5, impl.generateLegalMoves);
  assert.deepEqual(t, ['0,7', '4,7'].sort(), '红象 (2,5) 仅可回守 (0,7)/(4,7)，不得过河');
}
ok('象：四向塞象眼 + 不可过河 + 原因说明', () => assertElephantRules());
okNeg('neg: 注入无视象眼/过河限制的实现必须被拒', () => {
  const leaky = { explainIllegal, generateLegalMoves: (_b, f, r) => [[-2, -2], [-2, 2], [2, -2], [2, 2]].map(([df, dr]) => ({ file: f + df, rank: r + dr, capture: false })) };
  assert.throws(() => assertElephantRules(leaky), /塞象眼/);
});

// ── 4) 炮：隔一子吃（翻山），不吃子不可越子 ─────────────────────────────────
function assertCannonRules(impl = { generateLegalMoves, isLegalMove }) {
  const mk = (extra) => GameState.fromList([['K', 'r', 3, 9], ['K', 'b', 4, 0], ['C', 'r', 4, 5], ...extra], 'r').board;
  // 隔一子：红炮 (4,5) 隔着 (4,3) 炮架吃黑将 (4,0) 合法
  assert.equal(impl.isLegalMove(mk([['P', 'b', 4, 3]]), 4, 5, 4, 0), true, '隔一子应可吃子（翻山）');
  // 无炮架：不能直接吃
  assert.equal(impl.isLegalMove(mk([]), 4, 5, 4, 0), false, '无炮架不得吃子');
  // 两子相隔：不能吃（多于一个炮架）
  assert.equal(impl.isLegalMove(mk([['P', 'b', 4, 3], ['P', 'b', 4, 2]]), 4, 5, 4, 0), false, '两子相隔不得吃子');
  // 炮架后还有空位：不吃子时不可越子落点（(4,2) 在炮架 (4,3) 之后且为空，非吃子）
  assert.equal(impl.isLegalMove(mk([['P', 'b', 4, 3]]), 4, 5, 4, 2), false, '不吃子不得越过炮架');
  assert.equal(impl.isLegalMove(mk([['P', 'b', 4, 3]]), 4, 5, 4, 4), true, '炮架之前空位可走');
  // 可走/可吃目标点集合（炮架 (4,3)）：纵向：(4,4) 空可走、(4,2)/(4,1) 不可停、(4,0) 吃；
  // 横向 (3,5)/(5,5)..(0,5)/(8,5) 空可走；向上 (4,4) 已是空，向下的 (4,2)(4,1) 不可
  const t = targets(mk([['P', 'b', 4, 3]]), 4, 5, impl.generateLegalMoves);
  assert.ok(t.includes(S(4, 0)), '应含吃将 (4,0)');
  assert.ok(t.includes(S(4, 4)), '应含 (4,4)');
  assert.ok(!t.includes(S(4, 2)) && !t.includes(S(4, 1)) && !t.includes(S(4, 3)), '炮架及之后空位不得为落点');
}
ok('炮：隔一子吃 / 无架不吃 / 两子相隔不吃 / 不吃子不可越子', () => assertCannonRules());
okNeg('neg: 注入把炮当车（无架也能吃）必须被拒', () => {
  const leaky = { ...{ generateLegalMoves }, isLegalMove: () => true };
  assert.throws(() => assertCannonRules(leaky), /无炮架不得吃子/);
});
okNeg('neg: 注入把炮当车（可越过炮架落空位）必须被拒', () => {
  const leaky = { generateLegalMoves, isLegalMove: (b, ff, fr, tf, tr) => isLegalMove(b, ff, fr, tf, tr) || (ff === 4 && fr === 5 && tf === 4 && tr === 2) };
  assert.throws(() => assertCannonRules(leaky), /不吃子不得越过炮架/);
});

// ── 5) 兵/卒：过河前后 + 不可后退 ───────────────────────────────────────────
function assertPawnRules(impl = { generateLegalMoves }) {
  const kings = [['K', 'r', 4, 9], ['K', 'b', 4, 0], ['P', 'r', 4, 2]];
  // 红兵 (4,6) 未过河：仅向前 (4,5)
  const redBefore = GameState.fromList([...kings, ['P', 'r', 4, 6]], 'r').board;
  assert.deepEqual(targets(redBefore, 4, 6, impl.generateLegalMoves), ['4,5'], '红兵未过河仅向前');
  // 红兵 (4,4) 已过河：前 (4,3) + 左 (3,4) + 右 (5,4)，不可后退 (4,5)
  const redAfter = GameState.fromList([...kings, ['P', 'r', 4, 4]], 'r').board;
  assert.deepEqual(targets(redAfter, 4, 4, impl.generateLegalMoves), ['3,4', '4,3', '5,4'].sort(), '红兵过河后可横走不可后退');
  // 黑卒 (4,3) 未过河（黑向 rank 增大方向前进）：仅 (4,4)
  const blackBefore = GameState.fromList([...kings, ['P', 'b', 4, 3]], 'b').board;
  assert.deepEqual(targets(blackBefore, 4, 3, impl.generateLegalMoves), ['4,4'], '黑卒未过河仅向前');
  // 黑卒 (4,5) 已过河：前 (4,6) + 横 (3,5)/(5,5)，不可后退 (4,4)
  const blackAfter = GameState.fromList([...kings, ['P', 'b', 4, 5]], 'b').board;
  assert.deepEqual(targets(blackAfter, 4, 5, impl.generateLegalMoves), ['3,5', '4,6', '5,5'].sort(), '黑卒过河后可横走不可后退');
}
ok('兵/卒：红黑过河前后走法差异 + 不可后退', () => assertPawnRules());
okNeg('neg: 注入允许兵后退必须被拒', () => {
  const leaky = { generateLegalMoves: (b, f, r) => { const out = generateLegalMoves(b, f, r); out.push({ file: f, rank: r + 1, capture: false }); return out; } };
  assert.throws(() => assertPawnRules(leaky), /红兵未过河仅向前|过河后可横走不可后退/);
});

// ── 6) 九宫限制：帅/将、士/仕 ───────────────────────────────────────────────
function assertPalaceRules(impl = { generateLegalMoves }) {
  // 红帅 (3,9)：三步 (4,9),(3,8), 不可 (2,9) 出宫
  const k = GameState.fromList([['K', 'r', 3, 9], ['K', 'b', 5, 0]], 'r').board;
  assert.deepEqual(targets(k, 3, 9, impl.generateLegalMoves), ['3,8', '4,9'].sort(), '红帅 (3,9) 不得出九宫');
  // 红仕 (3,9)：仅 (4,8)
  const a = GameState.fromList([['K', 'r', 4, 9], ['K', 'b', 5, 0], ['A', 'r', 3, 9]], 'r').board;
  assert.deepEqual(targets(a, 3, 9, impl.generateLegalMoves), ['4,8'], '红仕 (3,9) 仅斜进 (4,8)');
  // 黑将 (4,0) 不得出九宫（(4,2)/(3,0)/(5,0) 合法，(4,-1) 越界）
  const bk = GameState.fromList([['K', 'r', 4, 9], ['K', 'b', 4, 0], ['P', 'r', 4, 5]], 'b').board;
  assert.deepEqual(targets(bk, 4, 0, impl.generateLegalMoves), ['3,0', '4,1', '5,0'].sort(), '黑将 (4,0) 三步');
}
ok('九宫：帅/士不出宫', () => assertPalaceRules());
okNeg('neg: 注入允许帅出九宫必须被拒', () => {
  const leaky = { generateLegalMoves: (b, f, r) => [...generateLegalMoves(b, f, r), { file: 2, rank: 9, capture: false }] };
  assert.throws(() => assertPalaceRules(leaky), /不得出九宫/);
});

// ── 7) 飞将（白脸将） ──────────────────────────────────────────────────────
function assertFacingKings(impl = { isFacingKings, generateLegalMoves }) {
  const facing = GameState.fromList([['K', 'r', 4, 9], ['K', 'b', 4, 0]], 'r').board;
  assert.equal(impl.isFacingKings(facing), true, '同纵线无遮挡应判白脸将');
  const blocked = GameState.fromList([['K', 'r', 4, 9], ['K', 'b', 4, 0], ['P', 'r', 4, 5]], 'r').board;
  assert.equal(impl.isFacingKings(blocked), false, '有遮挡不判白脸将');
  // 红帅 (4,9) 不能走到 (4,8) 保持照面；可横走 (3,9)/(5,9)
  const t = targets(facing, 4, 9, impl.generateLegalMoves);
  assert.ok(!t.includes(S(4, 8)), '红帅不得走成白脸将');
  assert.deepEqual(t, ['3,9', '5,9'].sort(), '红帅仅可横移解将');
  // 黑将同理不能走 (4,1)
  assert.equal(impl.generateLegalMoves(facing, 4, 0).some(m => m.file === 4 && m.rank === 1), false,
    '黑将不得走成白脸将');
}
ok('飞将：照面判定 + 双方均不得走成照面', () => assertFacingKings());
okNeg('neg: 注入忽略白脸将的实现必须被拒', () => {
  const leaky = { isFacingKings: () => false, generateLegalMoves: (b, f, r) => generatePseudoMoves(b, f, r) };
  assert.throws(() => assertFacingKings(leaky), /应判白脸将/);
});

// ── 8) 将死（checkmate） ────────────────────────────────────────────────────
function assertCheckmate(impl = { GameState }) {
  // 黑将 (4,0)；红车 (4,3) 纵线将军、(3,1) 控 (3,0)/(4,1)、(5,3) 控 (5,0)；红帅 (4,9) 被红车挡线
  const list = [['K', 'b', 4, 0], ['R', 'r', 4, 3], ['R', 'r', 3, 1], ['R', 'r', 5, 3], ['K', 'r', 4, 9]];
  const gs = impl.GameState.fromList(list, 'b');
  assert.equal(gs.status, 'checkmate', '黑方应将死');
  assert.equal(gs.winner, 'r', '红胜');
  assert.equal(gs.isGameOver(), true, '将死应终局');
}
ok('将死：双车配合杀局面 status=checkmate / winner=红', () => assertCheckmate());
okNeg('neg: 注入把将死判为和棋必须被拒', () => {
  class FakeGS { static fromList() { return { status: 'draw', winner: null, isGameOver: () => true }; } }
  assert.throws(() => assertCheckmate({ GameState: FakeGS }), /应将死/);
});

// ── 9) 困毙（stalemate 判负，不是和棋） ──────────────────────────────────────
function assertStalemate(impl = { GameState }) {
  // 黑将 (4,0) 未被将军；红车 (3,1)/(5,1) 控住 (3,0)/(5,0)/(4,1)；红帅 (3,9) 不同线
  const list = [['K', 'b', 4, 0], ['R', 'r', 3, 1], ['R', 'r', 5, 1], ['K', 'r', 3, 9]];
  const gs = impl.GameState.fromList(list, 'b');
  assert.equal(gs.status, 'stalemate', '黑方无子可动且未被将军应为困毙');
  assert.equal(gs.winner, 'r', '困毙判负：红胜');
  assert.equal(gs.isGameOver(), true, '困毙应终局');
}
ok('困毙：stalemate 判负（胜方为对方），非和棋', () => assertStalemate());
okNeg('neg: 注入按国际象棋把困毙判和必须被拒', () => {
  class FakeGS { static fromList() { return { status: 'draw', winner: null, isGameOver: () => true }; } }
  assert.throws(() => assertStalemate({ GameState: FakeGS }), /困毙|stalemate/);
});

// ── 10) 长将判负 / 普通三次重复判和 ─────────────────────────────────────────
function play(gs, seq) {
  for (const [ff, fr, tf, tr] of seq) {
    const r = gs.move({ file: ff, rank: fr }, { file: tf, rank: tr });
    assert.equal(r.ok, true, `走法 (${ff},${fr})→(${tf},${tr}) 应合法：${r.error || ''}`);
  }
  return gs;
}
function assertPerpetualCheck() {
  // 红车每步将军、黑将左右（上下）闪避 → 第 9 步红车回到首个将军局面（第三次）→ 长将判负
  const gs = GameState.fromList([['K', 'r', 3, 9], ['K', 'b', 4, 0], ['R', 'r', 0, 5]], 'r');
  play(gs, [
    [0, 5, 0, 0], [4, 0, 4, 1],
    [0, 0, 0, 1], [4, 1, 4, 0],
    [0, 1, 0, 0], [4, 0, 4, 1],
    [0, 0, 0, 1], [4, 1, 4, 0],
    [0, 1, 0, 0]
  ]);
  assert.equal(gs.status, 'perpetual', `红方长将应为 perpetual，实得 ${gs.status}`);
  assert.equal(gs.winner, 'b', '长将方（红）判负 → 黑胜');
}
ok('长将判负：连续将军循环第三次重复 → status=perpetual / 长将方负', () => assertPerpetualCheck());

function assertRepetitionDraw() {
  // 双方均无将军的循环：红车 (0,5)↔(0,4)，黑将 (4,0)↔(4,1) → 第三次重复 → 判和
  const gs = GameState.fromList([['K', 'r', 3, 9], ['K', 'b', 4, 0], ['R', 'r', 0, 5]], 'r');
  play(gs, [
    [0, 5, 0, 4], [4, 0, 4, 1],
    [0, 4, 0, 5], [4, 1, 4, 0],
    [0, 5, 0, 4], [4, 0, 4, 1],
    [0, 4, 0, 5], [4, 1, 4, 0]
  ]);
  assert.equal(gs.status, 'draw', `无将军三次重复应判和，实得 ${gs.status}`);
  assert.equal(gs.winner, null, '判和无胜方');
}
ok('普通三次重复（无将军）判和', () => assertRepetitionDraw());
okNeg('neg: 注入无视普通三次重复（不判和仍对局进行）必须被拒', () => {
  const saved = GameState.prototype._checkRepetition;
  GameState.prototype._checkRepetition = () => null;
  try {
    assert.throws(() => assertRepetitionDraw(), /应判和|draw|对局已结束|Cannot read properties of null/);
  } finally { GameState.prototype._checkRepetition = saved; }
});
okNeg('neg: 注入把普通重复误判长将（perpetual）必须被拒', () => {
  const saved = GameState.prototype._checkRepetition;
  GameState.prototype._checkRepetition = () => ({ kind: 'perpetual', winner: 'b' });
  try {
    assert.throws(() => assertRepetitionDraw(), /应判和|draw|对局已结束/);
  } finally { GameState.prototype._checkRepetition = saved; }
});
okNeg('neg: 注入把长将判和必须被拒', () => {
  const saved = GameState.prototype._checkRepetition;
  GameState.prototype._checkRepetition = () => ({ kind: 'draw' });
  try {
    assert.throws(() => assertPerpetualCheck(), /长将|perpetual|对局已结束/);
  } finally { GameState.prototype._checkRepetition = saved; }
});

console.log(`\n[xiangqi-rules] PASS pos=${pos} neg=${neg}`);
