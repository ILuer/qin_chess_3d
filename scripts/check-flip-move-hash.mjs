/**
 * check-flip-move-hash.mjs —— 联机陷棋走子/吃子「落子前哈希」口径门禁
 *
 * 背景：发送端 commitMove 在 state.applyMove 之后算 publicViewHash，
 * 接收端 handleWire('flip-move') 在 commitMove 之前算 expectedHash，
 * 导致每次走子/吃子必报「陷棋局面哈希分叉」并卡死。
 * 本门禁用真实 FlipState + publicViewHash 做双端协议仿真并静态守住代码口径。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLIP_CELLS, FLIP_DECK } from '../src/core/flip/constants.ts';
import { FlipState } from '../src/core/flip/state.ts';
import { projectPublicView, publicViewHash } from '../src/core/flip/publicView.ts';
import { generateFlipMoves } from '../src/core/flip/rules.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'flipRuntime.ts'))) ?? process.cwd();
const RT = fs.readFileSync(path.join(root, 'src', 'flipRuntime.ts'), 'utf8');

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
  const preHash = publicViewHash(projectPublicView(sender));
  const moves = generateFlipMoves(sender.board, from, sender.sideToMove);
  assert.ok(moves.length, `${label} 应存在合法走法`);
  const move = label === '吃子' ? (moves.find(m => m.kind === 'capture') ?? moves[0]) : moves[0];
  assert.equal(sender.applyMove(move), true, `${label} applyMove 应成功`);
  const postHash = publicViewHash(projectPublicView(sender));
  const receiverExpected = publicViewHash(projectPublicView(receiver));
  assert.notEqual(preHash, postHash, `${label} 落子前后哈希必须不同（否则测试无意义）`);
  assert.equal(preHash, receiverExpected, `${label} 发送端落子前哈希须等于接收端校验哈希`);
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

okPositive('代码口径：preHash 在 applyMove 之前计算，sendFlipMove 使用 preHash', () => {
  const commit = RT.slice(RT.indexOf('commitMove(move: FlipMove'), RT.indexOf('private sendFlipMove'));
  const preAt = commit.indexOf('const preHash = !fromRemote && this.isNet()');
  const applyAt = commit.indexOf('this.state.applyMove(move)');
  assert.ok(preAt >= 0 && applyAt > preAt, 'preHash 必须在 applyMove 之前计算');
  assert.ok(commit.includes('this.sendFlipMove(move, preHash)'), '必须把 preHash 传给 sendFlipMove');
  const send = RT.slice(RT.indexOf('private sendFlipMove'), RT.indexOf('private requestChainFlip'));
  assert.ok(!send.includes('projectPublicView'), 'sendFlipMove 不得再自行算落子后视图哈希');
  const wire = RT.slice(RT.indexOf("case 'flip-move'"));
  const expectAt = wire.indexOf('const expectedHash = publicViewHash(projectPublicView(this.state))');
  const commitRemoteAt = wire.indexOf('this.commitMove(move, true)');
  assert.ok(expectAt >= 0 && commitRemoteAt > expectAt, '接收端须在 commitMove 之前算 expectedHash');
});

okNegative('负样本：发送端误用落子后哈希（接收端必报局面分叉）必须被拒', () => {
  const { sender, receiver } = makePair(c => { put(c, 0, 0, R); put(c, 2, 0, P); }, 2);
  const move = generateFlipMoves(sender.board, { file: 0, rank: 0 }, 'r')[0];
  assert.equal(sender.applyMove(move), true);
  const wrongPostHash = publicViewHash(projectPublicView(sender));
  const receiverExpected = publicViewHash(projectPublicView(receiver));
  assert.equal(wrongPostHash, receiverExpected, '旧实现用落子后哈希必与接收端期望不等（分叉）');
});

console.log(`\n[check-flip-move-hash] PASS ${pos} / FAIL ${neg}`);
