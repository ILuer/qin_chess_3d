#!/usr/bin/env node
/**
 * scripts/check-flip-ai-blind.mjs —— L1 门禁：AI 盲性与确定性（§3）
 *
 * 判据与被判对象不同源：
 *   - 被判对象：decideFlipAction({ view: projectPublicView(state) })（只收公开视图）
 *   - 判据输入：门禁侧独立构造的「真实暗格身份假设」hiddenTruth（不入 AI 输入）
 * 正样本：同一公开视图 + 两种不同暗格身份假设 ⇒ 固定 seed 下 AI 输出逐字相同。
 * 负样本：把真实暗格身份 / 真实牌池塞进 view ⇒ 必须抛错。
 *
 * 运行：node scripts/run-esbuild.mjs scripts/check-flip-ai-blind.mjs
 */
import { FlipState } from '../src/core/flip/state.ts';
import { projectPublicView, serializePublicView } from '../src/core/flip/publicView.ts';
import { FLIP_DECK, FLIP_CELLS } from '../src/core/flip/constants.ts';
import { generateFlipMoves } from '../src/core/flip/rules.ts';
import { decideFlipAction } from '../src/ai/flipEngine.ts';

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
function mustThrow(name, fn) {
  let threw = false;
  let msg = '';
  try { fn(); } catch (e) { threw = true; msg = String(e?.message ?? e); }
  ok(name, threw, threw ? `按预期抛错：${msg.slice(0, 70)}` : '未抛错（偷看成功 = 严重故障）');
}
function byId(id) {
  const p = FLIP_DECK.find(x => x.id === id);
  if (!p) throw new Error(`未知牌面 id=${id}`);
  return p;
}

/**
 * 构造一个完整世界：FlipState（公开真源）+ 门禁侧暗格身份假设（不同源）。
 * 注：lazy draw 下 FlipState 结构上不携带暗棋身份，故「不同暗格身份假设」
 * 由判据侧以 pool 的不同排列表示，绝不会写入 AI 输入。
 */
function buildWorld({ flips, moves = [], shift = 0 }) {
  const state = new FlipState({ gameIndex: 3 });
  for (const f of flips) {
    if (!state.applyFlip(f.cell, byId(f.pieceId))) {
      throw new Error(`构造失败：flip (${f.cell.file},${f.cell.rank}) id=${f.pieceId}`);
    }
  }
  for (const m of moves) {
    if (!state.applyMove(m)) throw new Error(`构造失败：move (${m.from.file},${m.from.rank})`);
  }
  const view = projectPublicView(state);
  const pool = view.pool.slice();
  const n = pool.length;
  const rotated = pool.slice(shift % n).concat(pool.slice(0, shift % n));
  const hiddenTruth = new Map();
  let k = 0;
  for (let i = 0; i < FLIP_CELLS; i++) {
    const c = view.cells[i];
    if (c.k === 'dark' || (c.k === 'open' && c.pressed)) hiddenTruth.set(i, rotated[k++]);
  }
  if (hiddenTruth.size !== n) throw new Error('暗格数与牌池数不符');
  return { state, view, hiddenTruth };
}

function sameHidden(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, p] of a) {
    const q = b.get(k);
    if (!q || q.id !== p.id || q.type !== p.type || q.side !== p.side) return false;
  }
  return true;
}

function cloneView(v) { return JSON.parse(JSON.stringify(v)); }

console.log('=== L1 AI 盲性（正样本：两种暗格假设 ⇒ 输出逐字相同）===');

// 场景 1：翻棋公开视图（仅 1 次翻棋，b 方无明棋 ⇒ 必为 flip）
const flipFlips = [{ cell: { file: 0, rank: 0 }, pieceId: 0 }]; // r K
const worldF1 = buildWorld({ flips: flipFlips, shift: 0 });
const worldF2 = buildWorld({ flips: flipFlips, shift: 13 });
ok('场景1 公开视图逐字相同', serializePublicView(worldF1.view) === serializePublicView(worldF2.view));
ok('场景1 两种真实暗格身份假设不同', !sameHidden(worldF1.hiddenTruth, worldF2.hiddenTruth));
const seed = 0x51a7c0de;
const decF1 = decideFlipAction({ view: worldF1.view, side: worldF1.state.sideToMove, seed });
const decF2 = decideFlipAction({ view: worldF2.view, side: worldF2.state.sideToMove, seed });
ok('场景1 翻棋视图下 AI 输出逐字相同',
  !!decF1 && JSON.stringify(decF1) === JSON.stringify(decF2),
  decF1 ? `${decF1.kind} score=${decF1.score.toFixed(1)} nodes=${decF1.nodes}` : 'null');
ok('场景1 输出确为翻棋动作', decF1?.kind === 'flip');

// 场景 2：走子/吃子公开视图（r R 邻格可吃 b K ⇒ 必为 move）
const moveFlips = [
  { cell: { file: 0, rank: 0 }, pieceId: 7 },   // r R
  { cell: { file: 0, rank: 1 }, pieceId: 16 },  // b K
  { cell: { file: 3, rank: 0 }, pieceId: 27 },  // b P
  { cell: { file: 3, rank: 1 }, pieceId: 11 },  // r P
  { cell: { file: 2, rank: 7 }, pieceId: 23 },  // b R
  { cell: { file: 1, rank: 7 }, pieceId: 9 }    // r C
];
const worldM1 = buildWorld({ flips: moveFlips, shift: 0 });
const worldM2 = buildWorld({ flips: moveFlips, shift: 11 });
ok('场景2 公开视图逐字相同', serializePublicView(worldM1.view) === serializePublicView(worldM2.view));
ok('场景2 两种真实暗格身份假设不同', !sameHidden(worldM1.hiddenTruth, worldM2.hiddenTruth));
const decM1 = decideFlipAction({ view: worldM1.view, side: worldM1.state.sideToMove, seed });
const decM2 = decideFlipAction({ view: worldM2.view, side: worldM2.state.sideToMove, seed });
ok('场景2 走子视图下 AI 输出逐字相同',
  !!decM1 && JSON.stringify(decM1) === JSON.stringify(decM2),
  decM1 ? `${decM1.kind} ${decM1.move?.kind ?? ''} score=${decM1.score.toFixed(1)} nodes=${decM1.nodes}` : 'null');
ok('场景2 输出确为走/吃动作', decM1?.kind === 'move');

// 场景 3：含叠放（被压暗格）的公开视图
const stackMove = generateFlipMoves(worldM1.state.board, { file: 3, rank: 1 }, 'r')
  .find(m => m.kind === 'stack');
if (!stackMove) throw new Error('场景3 无法构造压暗棋');
const worldS1 = buildWorld({ flips: moveFlips, moves: [stackMove], shift: 3 });
const worldS2 = buildWorld({ flips: moveFlips, moves: [stackMove], shift: 17 });
ok('场景3 叠放公开视图逐字相同且含 pressed 明棋',
  serializePublicView(worldS1.view) === serializePublicView(worldS2.view)
  && worldS1.view.cells.some(c => c.k === 'open' && c.pressed));
const decS1 = decideFlipAction({ view: worldS1.view, side: worldS1.state.sideToMove, seed });
const decS2 = decideFlipAction({ view: worldS2.view, side: worldS2.state.sideToMove, seed });
ok('场景3 叠放视图下 AI 输出逐字相同',
  !!decS1 && JSON.stringify(decS1) === JSON.stringify(decS2));

console.log('=== L1 AI 确定性（同 view + 同 seed 重复调用）===');
const repeatFlip = decideFlipAction({ view: worldF1.view, side: worldF1.state.sideToMove, seed });
const repeatMove = decideFlipAction({ view: worldM1.view, side: worldM1.state.sideToMove, seed });
ok('翻棋视图重复调用完全一致', JSON.stringify(decF1) === JSON.stringify(repeatFlip));
ok('走子视图重复调用完全一致', JSON.stringify(decM1) === JSON.stringify(repeatMove));

console.log('=== L1 AI 盲性（负样本：偷看必须抛错）===');
{
  const v = cloneView(worldM1.view);
  const idx = v.cells.findIndex(c => c.k === 'dark');
  const truth = worldM1.hiddenTruth.get(idx);
  v.cells[idx] = { ...v.cells[idx], type: truth.type, side: truth.side, id: truth.id };
  mustThrow('暗格塞入真实 type/side/id', () => decideFlipAction({ view: v, side: 'r', seed }));
}
{
  const v = cloneView(worldM1.view);
  const idx = v.cells.findIndex(c => c.k === 'dark');
  v.cells[idx] = { ...v.cells[idx], d: worldM1.hiddenTruth.get(idx) };
  mustThrow('暗格塞入真实暗棋 d 字段', () => decideFlipAction({ view: v, side: 'r', seed }));
}
{
  const v = cloneView(worldM1.view);
  v.cells[0] = { k: 'dark', p: worldM1.hiddenTruth.get(0) };
  mustThrow('暗格塞入 p 字段', () => decideFlipAction({ view: v, side: 'r', seed }));
}
{
  const v = cloneView(worldM1.view);
  v.truePool = FLIP_DECK.map(p => ({ ...p }));
  mustThrow('视图顶层塞入真实全牌池 truePool', () => decideFlipAction({ view: v, side: 'r', seed }));
}
{
  const v = cloneView(worldM1.view);
  v.hidden = Object.fromEntries(worldM1.hiddenTruth);
  mustThrow('视图顶层塞入暗格身份映射 hidden', () => decideFlipAction({ view: v, side: 'r', seed }));
}
{
  const v = cloneView(worldM1.view);
  v.pool = FLIP_DECK.map(p => ({ ...p }));
  mustThrow('直接把真实全牌池覆盖 view.pool', () => decideFlipAction({ view: v, side: 'r', seed }));
}
{
  const v = cloneView(worldF1.view);
  const idx = v.cells.findIndex(c => c.k === 'dark');
  v.cells[idx] = { ...v.cells[idx], id: worldF1.hiddenTruth.get(idx).id };
  mustThrow('翻棋视图暗格塞入真实 id', () => decideFlipAction({ view: v, side: 'b', seed }));
}

console.log(`\n[check-flip-ai-blind] PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
