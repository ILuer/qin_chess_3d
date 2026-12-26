/**
 * check-flip-move-hash.mjs —— 联机陷棋走子/吃子「落子前哈希」口径门禁（2026-12-27 G-04 迁移：文本→行为）
 *
 * 判据口径变更：原第 3 项读 `src/flipRuntime.ts` 源码切片断言（preHash 在 applyMove 之前 /
 * sendFlipMove 用 preHash / 接收端在 commitMove 之前算 expectedHash）→ 改为 import
 * `src/core/flip/moveHash.ts` 的导出纯函数行为断言（computePreMoveHash / matchesPreMoveHash）。
 * 运行时 flipRuntime 的发送/接收两处已改走同一对函数（单一口径）。
 *
 * 背景：发送端 commitMove 曾在 state.applyMove 之后算 publicViewHash，
 * 接收端 handleWire('flip-move') 在 commitMove 之前算 expectedHash，
 * 导致每次走子/吃子必报「陷棋局面哈希分叉」并卡死。
 */
import assert from 'node:assert/strict';
import { FLIP_CELLS, FLIP_DECK } from '../src/core/flip/constants.ts';
import { FlipState } from '../src/core/flip/state.ts';
import { generateFlipMoves } from '../src/core/flip/rules.ts';
import { computePreMoveHash, matchesPreMoveHash } from '../src/core/flip/moveHash.ts';

const deckPiece = (type, side) => {
  const p = FLIP_DECK.find(x => x.type === type && x.side === side);
  assert.ok(p, `FLIP_DECK 缺少 ${side}${type}`);
  return p;
};

/** 构造双端同源、待走子的公开局面 */
function makePair(setup, flipNo) {
  const cells = Array.from({ length: FLIP_CELLS }, () => ({ k: 'dark' }));
  setup(cells);
  const sender = new FlipState({ gameIndex: 1 });
  sender.flipNo = flipNo;
  sender.board = new (sender.board.constructor)(cells);
  let n = 0;
  for (let i = 0; i < FLIP_CELLS && n < flipNo; i++) {
    const c = cells[i];
    if (c.k === 'open') {
      sender.actions.push({ kind: 'flip', cell: { file: i % 4, rank: Math.floor(i / 4) },
        piece: c.p, flipNo: ++n, by: c.p.side });
    }
  }
  assert.equal(n, flipNo, '明棋数须与 flipNo 一致');
  const receiver = sender.clone();
  return { sender, receiver };
}

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ❌ [负] ' + name + '（应被拒却通过）'); process.exitCode = 1; }
  catch { pos++; console.log('  ✅ [负] ' + name); }
}

function verifyProtocol(label, setup, from, flipNo) {
  const { sender, receiver } = makePair(setup, flipNo);
  const preHash = computePreMoveHash(sender);              // 发送端：落子前
  const moves = generateFlipMoves(sender.board, from, sender.sideToMove);
  assert.ok(moves.length, `${label} 应存在合法走法`);
  const move = label === '吃子' ? (moves.find(m => m.kind === 'capture') ?? moves[0]) : moves[0];
  assert.equal(sender.applyMove(move), true, `${label} applyMove 应成功`);
  const postHash = computePreMoveHash(sender);             // 落子后
  assert.notEqual(preHash, postHash, `${label} 落子前后哈希必须不同（否则测试无意义）`);
  assert.equal(matchesPreMoveHash(receiver, preHash), true, `${label} 接收端必须接受落子前哈希`);
  assert.equal(matchesPreMoveHash(receiver, postHash), false, `${label} 接收端必须拒绝落子后哈希`);
  return { move, preHash, postHash };
}

const R = deckPiece('R', 'r');
const P = deckPiece('P', 'b');
const K = deckPiece('K', 'r');
const put = (cells, f, r, p) => { cells[r * 4 + f] = { k: 'open', p }; };

okPositive('吃子：发送端落子前哈希 === 接收端校验哈希（车射线吃兵）', () => {
  const { move } = verifyProtocol('吃子', c => { put(c, 0, 0, R); put(c, 2, 0, P); }, { file: 0, rank: 0 }, 2);
  assert.equal(move.kind, 'capture', '应命中吃子走法');
});

okPositive('普通走子：发送端落子前哈希 === 接收端校验哈希（帅横竖 1 格）', () => {
  verifyProtocol('走子', c => put(c, 0, 0, K), { file: 0, rank: 0 }, 1);
});

okPositive('口径：computePreMoveHash 反映落子前状态、matchesPreMoveHash 对落子后状态/异状态必拒', () => {
  const { sender, receiver } = makePair(c => put(c, 0, 0, K), 1);
  const pre = computePreMoveHash(sender);
  assert.ok(matchesPreMoveHash(receiver, pre), '双端未落子时必须同哈希');
  const move = generateFlipMoves(sender.board, { file: 0, rank: 0 }, 'r')[0];
  assert.equal(sender.applyMove(move), true);
  assert.equal(computePreMoveHash(sender) === pre, false, '落子后发送端哈希必变');
  assert.equal(matchesPreMoveHash(sender, pre), false, '发送端落子后旧哈希不再匹配（校验必须在落子前）');
});

okNegative('负样本：发送端误用落子后哈希（接收端必拒，旧实现即此处分叉）', () => {
  const { sender, receiver } = makePair(c => { put(c, 0, 0, R); put(c, 2, 0, P); }, 2);
  const move = generateFlipMoves(sender.board, { file: 0, rank: 0 }, 'r')[0];
  assert.equal(sender.applyMove(move), true);
  assert.ok(matchesPreMoveHash(receiver, computePreMoveHash(sender)), '落子后哈希应被接收端拒绝');
});

okNegative('负样本：来帧哈希被篡改（多一字节）必须被接收端拒绝', () => {
  const { receiver } = makePair(c => put(c, 0, 0, K), 1);
  const tampered = computePreMoveHash(receiver) + 'x';
  assert.ok(matchesPreMoveHash(receiver, tampered), '篡改哈希应被拒');
});

console.log(`\n[check-flip-move-hash] PASS ${pos} / FAIL ${neg}`);
