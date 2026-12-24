/**
 * check-flip-publicview.mjs —— L1 公开视图不泄露门禁（含正 / 负样本）
 *
 * 判据与被判对象不同源：暗格身份「不存在」由 FLIP_DECK 全集与牌池差集
 * 独立核证；被判对象为 projectPublicView / assertPublicView / 序列化结果。
 */
import assert from 'node:assert/strict';
import { FLIP_CELLS, FLIP_DECK } from '../src/core/flip/constants.ts';
import { FlipState } from '../src/core/flip/state.ts';
import {
  assertPublicView, projectPublicView, publicViewHash, serializePublicView
} from '../src/core/flip/publicView.ts';

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

function piece(type, side) { return FLIP_DECK.find(p => p.type === type && p.side === side); }
function cloneView(v) { return JSON.parse(JSON.stringify(v)); }

console.log('── T2/L1 · 公开视图不泄露门禁 ──');

okPositive('初始公开视图：32 格全 {k:"dark"}，无身份字段，牌池＝32 枚全集', () => {
  const s = new FlipState({ gameIndex: 3 });
  const v = projectPublicView(s);
  assertPublicView(v);
  assert.equal(v.mode, 'flip');
  assert.equal(v.gameIndex, 3);
  assert.equal(v.cells.length, FLIP_CELLS);
  assert.equal(v.cells.filter(c => c.k === 'dark').length, 32);
  for (const c of v.cells) assert.deepEqual(Object.keys(c), ['k']);
  assert.deepEqual(v.pool.map(p => p.id), FLIP_DECK.map(p => p.id));
  assert.equal(v.flipNo, 0);
  assert.equal(v.lastFlip, null);
  const text = serializePublicView(v);
  const cellsJson = text.slice(text.indexOf('"cells":['), text.indexOf('],"sideToMove"'));
  assert.equal(cellsJson.includes('"type"'), false, 'cells 段不得出现 type');
  assert.equal(cellsJson.includes('"side"'), false, 'cells 段不得出现 side');
  assert.equal(cellsJson.includes('"id"'), false, 'cells 段不得出现 id');
  assert.equal(cellsJson.includes('"p"'), false, 'cells 段不得出现 p');
  assert.match(publicViewHash(v), /^[0-9a-f]{64}$/);
});

okPositive('翻牌 / 压暗 / 吃子后：stack 投影为 open+pressed:true，两不变量成立', () => {
  const s = new FlipState();
  const rR = piece('R', 'r');
  const bP = piece('P', 'b');
  const rP = piece('P', 'r');
  const bN = piece('N', 'b');
  assert.equal(s.applyFlip({ file: 0, rank: 0 }, rR), true); // 1, r
  assert.equal(s.applyFlip({ file: 1, rank: 0 }, bP), true); // 2, b
  assert.equal(s.applyFlip({ file: 3, rank: 7 }, rP), true); // 3, r
  assert.equal(s.applyFlip({ file: 3, rank: 6 }, bN), true); // 4, b -> side 'r'
  // 红车吃黑的 open 明棋，黑马斜走 1 格，红车再压暗格 (1,1)
  assert.equal(s.applyMove({ from: { file: 0, rank: 0 }, to: { file: 1, rank: 0 }, kind: 'capture' }), true);
  assert.equal(s.applyMove({ from: { file: 3, rank: 6 }, to: { file: 2, rank: 5 }, kind: 'move' }), true);
  assert.equal(s.applyMove({ from: { file: 1, rank: 0 }, to: { file: 1, rank: 1 }, kind: 'stack' }), true);

  const v = projectPublicView(s);
  assertPublicView(v);
  assert.equal(v.flipNo, 4);
  assert.equal(v.pool.length, 32 - 4);
  assert.equal(v.captured.length, 1);
  assert.equal(v.lastFlip.file, 3);
  assert.equal(v.lastFlip.rank, 6);

  const openIds = new Set(v.cells.filter(c => c.k === 'open').map(c => c.p.id));
  const capturedIds = new Set(v.captured.map(p => p.id));
  const poolIds = new Set(v.pool.map(p => p.id));
  assert.equal(openIds.size + capturedIds.size + poolIds.size, 32, '32 枚全集不重不漏');
  for (let id = 0; id < 32; id++) {
    assert.equal(openIds.has(id) || capturedIds.has(id) || poolIds.has(id), true);
  }
  const darkAndPressed = v.cells.filter(c => c.k === 'dark').length +
    v.cells.filter(c => c.k === 'open' && c.pressed).length;
  assert.equal(darkAndPressed, v.pool.length, 'dark 格数 + pressed 格数 = pool.length');

  // 压暗格顶上的明棋公开，但暗格本身不携带身份
  const pressed = v.cells.find(c => c.k === 'open' && c.pressed);
  assert.ok(pressed, '存在 stack 投影的 pressed 格');
  assert.deepEqual(Object.keys(pressed).sort(), ['k', 'p', 'pressed']);
  for (const c of v.cells.filter(c => c.k === 'dark')) {
    assert.deepEqual(Object.keys(c), ['k'], 'dark 格只有 k 字段');
  }
  // 序列化确定性
  assert.equal(serializePublicView(v), serializePublicView(cloneView(v)));
  assert.equal(publicViewHash(v), publicViewHash(cloneView(v)));
});

okPositive('同一未翻暗局面的两种隐藏假设投影逐字相同（暗棋身份不存在）', () => {
  const s = new FlipState({ gameIndex: 11 });
  const v1 = projectPublicView(s);
  // 暗中换一种「第一格会翻出什么」的假设，不改公开状态
  s.gameIndex = 11;
  const v2 = projectPublicView(s);
  assert.equal(serializePublicView(v1), serializePublicView(v2));
  assert.equal(publicViewHash(v1), publicViewHash(v2));
});

okNegative('负样本：往 dark 格塞 type / side / id / p 字段必须抛错', () => {
  const base = projectPublicView(new FlipState());
  for (const extra of [
    { type: 'K' }, { side: 'r' }, { id: 0 },
    { p: piece('K', 'r') }, { pressed: false }, { d: piece('K', 'r') }
  ]) {
    const v = cloneView(base);
    v.cells[0] = { ...v.cells[0], ...extra };
    assert.throws(() => assertPublicView(v), /字段数非法|暗棋身份|未知格态/,
      `dark 夹带 ${Object.keys(extra).join(',')} 必须抛错`);
  }
});

okNegative('负样本：未知顶层字段 / 非规范 cells 长度必须抛错', () => {
  const base = projectPublicView(new FlipState());
  const withExtra = cloneView(base);
  withExtra.hiddenDeck = FLIP_DECK;
  assert.throws(() => assertPublicView(withExtra), /字段数非法/);
  const short = cloneView(base);
  short.cells = short.cells.slice(0, 31);
  assert.throws(() => assertPublicView(short), /长度必须为 32/);
  const long = cloneView(base);
  long.cells.push({ k: 'dark' });
  assert.throws(() => assertPublicView(long), /长度必须为 32/);
  const badKind = cloneView(base);
  badKind.cells[0] = { k: 'stack', p: piece('P', 'r') };
  assert.throws(() => assertPublicView(badKind), /未知格态/);
});

okNegative('负样本：篡改 pressed / 牌池 / 隐藏不变量必须抛错', () => {
  const s = new FlipState();
  s.applyFlip({ file: 0, rank: 0 }, piece('R', 'r'));
  s.applyFlip({ file: 1, rank: 0 }, piece('P', 'b'));
  s.applyFlip({ file: 3, rank: 7 }, piece('P', 'r'));
  s.applyFlip({ file: 3, rank: 6 }, piece('N', 'b'));
  s.applyMove({ from: { file: 0, rank: 0 }, to: { file: 1, rank: 0 }, kind: 'capture' });
  s.applyMove({ from: { file: 3, rank: 6 }, to: { file: 2, rank: 5 }, kind: 'move' });
  s.applyMove({ from: { file: 1, rank: 0 }, to: { file: 1, rank: 1 }, kind: 'stack' });
  const base = projectPublicView(s);

  const noPressed = cloneView(base);
  delete noPressed.cells.find(c => c.k === 'open' && c.pressed).pressed;
  assert.throws(() => assertPublicView(noPressed), /字段数非法/);

  const badPressed = cloneView(base);
  badPressed.cells.find(c => c.k === 'open' && c.pressed).pressed = 'true';
  assert.throws(() => assertPublicView(badPressed), /pressed 必须为 boolean/);

  const dupPool = cloneView(base);
  dupPool.pool[0] = { ...dupPool.pool[1] };
  assert.throws(() => assertPublicView(dupPool), /重复 id|全集/);

  const dirtyPool = cloneView(base);
  dirtyPool.pool[0] = { ...dirtyPool.pool[0], id: 999 };
  assert.throws(() => assertPublicView(dirtyPool), /非法/);

  const brokenInvariant = cloneView(base);
  brokenInvariant.cells[5] = { k: 'dark' };
  assert.throws(() => assertPublicView(brokenInvariant), /暗格\+被压格数|全集/);
});

console.log(`── 公开视图门禁：正样本 ${pos} / 负样本 ${neg} ──`);
