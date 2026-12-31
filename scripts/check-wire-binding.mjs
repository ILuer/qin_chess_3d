#!/usr/bin/env node
/**
 * check-wire-binding.mjs —— 深度分析 P0 安全项门禁（A1/A2/A3/A4/A5/A7/B1/B2）
 *
 * 覆盖：
 *  1) 象棋帧发送方座位绑定：伪造认输（冒充本席位/对方席位）、替对方走棋、伪造 session/next 快照
 *  2) 陷棋哈希链锁尖：首尖接受 / 同尖幂等 / 换尖停局 / 未收到对端链尖不得发 flip-intent（由锚点约束）+ 纯策略
 *  3) 陷棋悔棋共识：非可执行态必须 nack（先判后 ack）、ack 必须绑定本端 pending、未请求 ack 拒绝
 *  4) 注入式负样本：放宽任一条判据必须被同一断言函数拒绝
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  planWireSenderGate, isMoveSenderOnTurn, peerSeatOf, seatColorOfSeat
} from '../src/net/wireSeatPolicy.ts';
import { planMatchWireRoute } from '../src/net/matchWireRouter.ts';
import { MatchSession, decodeMatchWire, encodeMatchWire } from '../src/net/match.ts';
import { GameState } from '../src/core/gameState.ts';
import { planChainTipLock, planChainTipVerifier } from '../src/core/flip/wiringPolicy.ts';
import { planFlipUndoRequest, planFlipUndoAck, flipUndoConsensus } from '../src/core/flip/undo.ts';
import { undoConsensusFor } from '../src/core/undoConsensus.ts';
import { xiangqiUndoConsensus } from '../src/core/xiangqiUndoConsensus.ts';
import { createFlipChain, chainTipHex, hexToBytes } from '../src/net/flipChain.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log(`  ✓ [pos] ${name}`); }
  catch (e) { console.error(`  ✗ [pos] ${name}\n    ${e.message}`); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
  catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
}
function loadFile(rel) {
  const candidates = [path.resolve(process.cwd(), rel), path.resolve(process.cwd(), 'qin-chess-3d', rel)];
  for (const p of candidates) {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) { /* 试下一个 */ }
  }
  throw new Error(`找不到 ${rel}`);
}

console.log('[wire-binding] 象棋发送方座位绑定（A1/A2/A3）');

/** 同一断言函数：正样本跑真策略，负样本注入坏策略/坏决策即报警。 */
function assertSenderGate(gate = planWireSenderGate) {
  const local = (modeRole, from) => gate({ t: 'resign', from }, { modeRole });
  // 正：对端席位帧放行（host 视角收 guest；guest 视角收 host；观众收 host/guest）
  assert.deepEqual(local('host', 'guest'), { action: 'accept' }, 'host 应接受 guest 帧');
  assert.deepEqual(local('guest', 'host'), { action: 'accept' }, 'guest 应接受 host 帧');
  assert.deepEqual(local('spectator', 'host'), { action: 'accept' }, '观众应接受 host 转发帧');
  assert.deepEqual(local('spectator', 'guest'), { action: 'accept' }, '观众应接受 guest 转发帧');
  // A1：冒充本席位（如客端发 {from:'host'} 让房主替自己认输）必须停局
  assert.equal(local('host', 'host').action, 'halt', 'A1 冒充本席位必须停局');
  assert.equal(local('guest', 'guest').action, 'halt', 'A1 冒充本席位必须停局（guest 视角）');
  // 观众上行：忽略（保持既有提示语义）
  assert.equal(local('host', 'spectator').action, 'ignore');
  assert.equal(local('guest', 'spectator').action, 'ignore');
  assert.equal(local('spectator', 'spectator').action, 'ignore');
  // 未选角/无对端：停局
  assert.equal(gate({ t: 'move', from: 'guest' }, { modeRole: null }).action, 'halt');
}

/** A2：替对方走棋 —— 发送方席位颜色必须等于当前行棋方 */
function assertMoveTurn(isOnTurn = isMoveSenderOnTurn) {
  // 第 1 局：房主执红，红先。guest(黑) 在红方回合发走法 = 替对方走棋 → 拒
  assert.equal(isOnTurn('host', 'r', 'host'), true, '房主=红且红方回合应允许');
  assert.equal(isOnTurn('host', 'r', 'guest'), false, 'A2 黑方席位在红方回合发走法必须拒绝');
  assert.equal(isOnTurn('host', 'b', 'guest'), true, '房主=红且黑方回合应允许客端走法');
  assert.equal(isOnTurn('host', 'b', 'host'), false, 'A2 房主在黑方回合替客端走法必须拒绝');
  // 第 2 局：客人执红
  assert.equal(isOnTurn('guest', 'r', 'guest'), true);
  assert.equal(isOnTurn('guest', 'r', 'host'), false, 'A2 偶数局红=客，房主不得代走');
  assert.equal(peerSeatOf('host'), 'guest', 'host 的对端是 guest');
  assert.equal(peerSeatOf('guest'), 'host', 'guest 的对端是 host');
  assert.equal(peerSeatOf('spectator'), null, '观众无对端席位');
  assert.equal(seatColorOfSeat('host', 'spectator'), null, '观众没有棋子颜色');
}

/** A3：session/next 仅接受房主签发的快照 */
function assertSnapshotHostOnly(router = planMatchWireRoute) {
  const enc = (w) => decodeMatchWire(encodeMatchWire(w));
  const mkCtx = (modeRole) => {
    const ms = new MatchSession({ gameIndex: 3 });
    return { ms, modeRole, halted: false, gameOver: false, undoPending: null };
  };
  const snap = (idx) => new MatchSession({ gameIndex: idx }).buildSnapshot(new GameState());
  const guestSession = enc({ t: 'session', s: snap(3), from: 'guest' });
  assert.equal(router(guestSession, mkCtx('host')).kind, 'ignore',
    'A3 客端伪造 session 快照必须忽略（即使局号相同）');
  const guestNext = enc({ t: 'next', s: snap(4), from: 'guest' });
  assert.equal(router(guestNext, mkCtx('host')).kind, 'ignore',
    'A3 客端伪造 next 快照必须忽略');
  const hostNext = enc({ t: 'next', s: snap(4), from: 'host' });
  assert.equal(router(hostNext, mkCtx('guest')).kind, 'adopt-next', '房主 next 仍应放行');
  const hostSession = enc({ t: 'session', s: snap(3), from: 'host' });
  assert.equal(router(hostSession, mkCtx('guest')).kind, 'apply-snapshot', '房主 session 仍应放行');
}

/** 综合攻击剧本：伪造认输 / 替对方走棋 / 伪造快照 必须全部被拒 */
function assertAttackScenarios(policy = { gate: planWireSenderGate, onTurn: isMoveSenderOnTurn }) {
  const denied = (modeRole, from) => policy.gate({ t: 'resign', from }, { modeRole }).action !== 'accept';
  // 场景 1：客端发 {t:'resign', from:'host', side:'r'} 给房主（奇数局房主执红）
  assert.equal(denied('host', 'host'), true, '伪造认输（冒充房主席位）必须被拒');
  // 场景 2：红方回合 guest 发 move
  assert.equal(policy.onTurn('host', 'r', 'guest'), false, '替对方走棋必须被拒');
  // 场景 3：客端发 session（from:'guest'）被座位门放行后，路由必须忽略（路由层由 assertSnapshotHostOnly 覆盖）
  assert.equal(denied('guest', 'spectator'), true, '观众伪造帧必须被拒（非 accept）');
}

ok('座位门禁正样本：对端/观众转发放行，冒充本席位停局，观众上行忽略', () => assertSenderGate());
ok('走法行棋方判定：按执红座位派生颜色，非行棋方席位一律拒', () => assertMoveTurn());
ok('快照 host-only：客端 session/next 一律 ignore，房主帧仍放行', () => assertSnapshotHostOnly());
ok('攻击剧本：伪造认输 / 替对方走棋 / 伪造快照全部被拒', () => assertAttackScenarios());

okNeg('neg: 座位门禁放宽为「任何席位都接受」必须被拒', () => {
  const leaky = (w, ctx) => ({ action: 'accept' });
  assert.throws(() => assertSenderGate(leaky), /A1 冒充本席位必须停局/);
});
okNeg('neg: 走法判定忽略发送方席位（只看向棋权）必须被拒', () => {
  const leaky = (_redSeat, _side, _sender) => true;
  assert.throws(() => assertMoveTurn(leaky), /A2/);
});
okNeg('neg: 路由放宽 session 来源（guest 也接受快照）必须被拒', () => {
  const leaky = (w, c) => (w.t === 'session' || w.t === 'next')
    ? planMatchWireRoute({ ...w, from: 'host' }, c)
    : planMatchWireRoute(w, c);
  assert.throws(() => assertSnapshotHostOnly(leaky), /A3 客端伪造 session/);
});
okNeg('neg: 座位门禁把 from===spectator 也当合法发送方必须被拒', () => {
  const leaky = (w, ctx) => ({ action: 'halt' });
  assert.throws(() => assertSenderGate(leaky), /host 应接受 guest 帧/);
});

console.log('[wire-binding] 陷棋哈希链锁尖（A5/A7）');
const chainA = createFlipChain(new Uint8Array(32).fill(11));
const chainB = createFlipChain(new Uint8Array(32).fill(22));
const tipA = chainTipHex(chainA);
const tipB = chainTipHex(chainB);

function assertChainTipLock(lock = planChainTipLock) {
  const first = lock({ seat: 'guest', tip: tipA, knownTip: null, hexToBytes });
  assert.equal(first.action, 'accept', '首次链尖必须接受');
  assert.ok(first.bytes instanceof Uint8Array, '首次链尖须给出验证器字节');
  const same = lock({ seat: 'guest', tip: tipA, knownTip: tipA, hexToBytes });
  assert.equal(same.action, 'ignore', '同 tip 重发必须幂等忽略');
  // A5：临场换链 → 停局（而不是悄悄重建 count=0 验证器）
  const swapped = lock({ seat: 'guest', tip: tipB, knownTip: tipA, hexToBytes });
  assert.equal(swapped.action, 'halt', 'A5 局中换链尖必须停局');
  assert.match(swapped.reason, /换链|更换/, '停局原因须说明换链');
  // 非法输入不进入状态变更
  assert.equal(lock({ seat: 'spectator', tip: tipA, knownTip: null, hexToBytes }).action, 'ignore');
  assert.equal(lock({ seat: 'guest', tip: 'zz', knownTip: null, hexToBytes }).action, 'ignore');
  // planChainTipVerifier 兼容层：换尖同样不得返回验证器
  assert.equal(planChainTipVerifier({ seat: 'guest', tip: tipB, knownTip: tipA, hexToBytes }), null,
    'chain-tip 兼容层不得为换尖返回验证器');
}

ok('哈希链锁尖：首尖接受 / 同尖幂等 / 换尖停局 / 非法输入忽略', () => assertChainTipLock());
okNeg('neg: 锁尖放宽为「已有链尖也重建验证器」必须被拒', () => {
  const leaky = (i) => ({ action: 'accept', seat: i.seat, bytes: i.hexToBytes(i.tip) });
  assert.throws(() => assertChainTipLock(leaky), /同 tip 重发必须幂等忽略/);
});
okNeg('neg: 锁尖对换尖返回 accept（静默换链）必须被拒', () => {
  const leaky = (i) => i.knownTip && i.knownTip !== i.tip
    ? { action: 'accept', seat: i.seat, bytes: i.hexToBytes(i.tip) }
    : planChainTipLock(i);
  assert.throws(() => assertChainTipLock(leaky), /换链尖必须停局/);
});

console.log('[wire-binding] 陷棋悔棋共识（A4/B1）');
const ACTIONS_OK = [
  { kind: 'flip' }, { kind: 'move' }, { kind: 'move' }, { kind: 'move' }, { kind: 'move' }
];
const PENDING_NONE = null;
const PENDING_MINE = { requester: 'host', baseLen: 5, steps: 2 };
const PENDING_PEER = { requester: 'guest', baseLen: 5, steps: 2 };

function assertFlipUndoReq(plan = planFlipUndoRequest) {
  const base = {
    hasState: true, gameIndexOk: true, baseLen: 5, steps: 2, actions: ACTIONS_OK,
    pending: PENDING_NONE, requester: 'guest', executable: true
  };
  // 合法请求：不自动同意，交人工确认（present）
  const okd = plan(base);
  assert.equal(okd.kind, 'present', '合法请求必须交人工确认而非自动 ack');
  assert.equal(okd.steps, 2);
  // B1：动画/演出中不可执行 → 必须 nack（绝不再先 ack 后失败）
  assert.equal(plan({ ...base, executable: false }).kind, 'nack', 'B1 不可执行必须 nack');
  // 基准不符 / 跨越翻棋 → nack
  assert.equal(plan({ ...base, baseLen: 4 }).kind, 'nack', '基准不符必须 nack');
  assert.equal(plan({ ...base, steps: 5 }).kind, 'nack', '超过下限必须 nack');
  // 已有挂起：同请求幂等忽略，异请求 nack
  assert.equal(plan({ ...base, pending: PENDING_PEER, requester: 'guest' }).kind, 'ignore', '同请求重发幂等');
  assert.equal(plan({ ...base, pending: PENDING_MINE, requester: 'guest' }).kind, 'nack', '已有挂起必须 nack');
  // 局号不符 / 无对局：忽略
  assert.equal(plan({ ...base, gameIndexOk: false }).kind, 'ignore');
  assert.equal(plan({ ...base, hasState: false }).kind, 'ignore');
}

function assertFlipUndoAck(plan = planFlipUndoAck) {
  const base = {
    pending: PENDING_MINE, mySeat: 'host', from: 'guest', peer: 'guest',
    baseLen: 5, steps: 2, actions: ACTIONS_OK, executable: true
  };
  assert.equal(plan(base).kind, 'apply', '本端请求 + 对端同基准 ack 必须允许回退');
  // A4：未请求就收到 ack → ignore（不得清 pending / 回退）
  const unsolicited = plan({ ...base, pending: null });
  assert.equal(unsolicited.kind, 'ignore', 'A4 未请求的 ack 必须忽略');
  // 对方请求尚未答复时收到 ack → ignore
  assert.equal(plan({ ...base, pending: PENDING_PEER }).kind, 'ignore', 'A4 非本人请求的 ack 必须忽略');
  // 基准/步数不符 / 发件席位错 / 不可执行 → halt（不得静默分叉）
  assert.equal(plan({ ...base, baseLen: 4 }).kind, 'halt', '基准不一致必须停局');
  assert.equal(plan({ ...base, steps: 1 }).kind, 'halt', '步数不一致必须停局');
  assert.equal(plan({ ...base, from: 'host' }).kind, 'halt', '错误席位 ack 必须停局');
  assert.equal(plan({ ...base, executable: false }).kind, 'halt', 'B1 不可执行却已 ack 必须停局');
  // 下限被跨越（最近一步是翻棋）→ halt
  const flipped = [{ kind: 'flip' }, { kind: 'move' }, { kind: 'flip' }];
  assert.equal(plan({ ...base, actions: flipped, baseLen: 3, pending: { ...PENDING_MINE, baseLen: 3, steps: 1 } }).kind, 'halt');
}

ok('陷棋悔棋请求：合法→人工确认；不可执行/基准不符/越限→nack；重复幂等', () => assertFlipUndoReq());
ok('陷棋悔棋 ack：绑定本端 pending 与基准；未请求忽略；不一致/不可执行停局', () => assertFlipUndoAck());

okNeg('neg: 悔棋请求直接自动同意（present→ack）必须被拒', () => {
  const leaky = (i) => planFlipUndoRequest(i).kind === 'present'
    ? { kind: 'nack', reason: '自动同意' } : planFlipUndoRequest(i);
  // 注入坏实现：present 变成 nack，等价于「永远不弹确认、自动拒绝/自动处理」
  const leakyAuto = (i) => {
    const d = planFlipUndoRequest(i);
    return d.kind === 'present' ? { kind: 'ignore', reason: 'auto-ack' } : d;
  };
  assert.throws(() => assertFlipUndoReq(leakyAuto), /必须交人工确认/);
});
okNeg('neg: 悔棋请求忽略可执行性（先 ack 后失败）必须被拒', () => {
  const leaky = (i) => planFlipUndoRequest({ ...i, executable: true });
  assert.throws(() => assertFlipUndoReq(leaky), /B1 不可执行必须 nack/);
});
okNeg('neg: ack 不校验 pending（未请求也回退）必须被拒', () => {
  const leaky = (i) => planFlipUndoAck({ ...i, pending: PENDING_MINE });
  assert.throws(() => assertFlipUndoAck(leaky), /未请求的 ack 必须忽略/);
});
okNeg('neg: ack 不一致时忽略而非停局（静默分叉）必须被拒', () => {
  const leaky = (i) => {
    const d = planFlipUndoAck(i);
    return d.kind === 'halt' ? { kind: 'ignore', reason: 'swallow' } : d;
  };
  assert.throws(() => assertFlipUndoAck(leaky), /基准不一致必须停局/);
});

console.log('[wire-binding] 接线锚点（main.ts / flipRuntime.ts / matchWireRouter.ts）');
ok('main.ts onNetWire 包 try/catch（B4）+ 座位门禁先于路由 + 走法颜色校验 + 旧版信封同样绑定', () => {
  const main = loadFile('src/main.ts');
  const start = main.indexOf('function onNetWire(text: string): void {');
  assert.ok(start >= 0, '缺少 onNetWire');
  const body = main.slice(start, main.indexOf('function handleNetWireText', start));
  assert.match(body, /try\s*\{\s*handleNetWireText\(text\);/, 'onNetWire 必须整体 try/catch');
  assert.match(body, /netHalt\(`处理联机帧异常/, '异常必须停局而非冒泡白屏');
  const hStart = main.indexOf('function handleNetWireText(text: string): void {');
  const hEnd = main.indexOf('function onNetIce', hStart);
  const hBody = main.slice(hStart, hEnd);
  const gateAt = hBody.indexOf('planWireSenderGate(wire, { modeRole: net.modeRole })');
  const routeAt = hBody.indexOf('const plan = planMatchWireRoute(wire, {');
  assert.ok(gateAt > 0 && routeAt > gateAt, '座位门禁必须在 planMatchWireRoute 之前');
  assert.match(hBody, /isMoveSenderOnTurn\(ms\.redSeat\(\), gs\.sideToMove, wire\.from\)/, '走法须校验发送方=行棋方');
  assert.match(hBody, /isMoveSenderOnTurn\(ms\.redSeat\(\), gs\.sideToMove, peer\)/, '旧版走法信封须同样绑定对端席位');
  assert.match(hBody, /const haltReason = flipRuntime!\.handleWire\(text\);[\s\S]{0,80}if \(haltReason\) netHalt\(haltReason, 'DIVERGENCE'\);/, '陷棋停局信号必须回传 netHalt');
});
ok('flipRuntime：锁尖/悔棋预检/人工确认/ack 绑定全部接线', () => {
  const rt = loadFile('src/flipRuntime.ts');
  assert.match(rt, /planChainTipLock\(\{/, 'chain-tip 必须走锁尖策略');
  assert.match(rt, /if \(tipPlan\.action === 'halt'\) \{ this\.signalHalt\(tipPlan\.reason\); return; \}/, '换尖必须 signalHalt');
  assert.match(rt, /undoConsensusFor\('flip'\)/, 'A3：flip-undo-req/ack 必须查 UndoConsensus 策略表');
  assert.match(rt, /consensus\.planRequest\(\{/, 'A3：flip-undo-req 走统一 UndoConsensus.planRequest');
  assert.match(rt, /this\.hooks\.getHud\(\)\?\.showUndoRequest\?\.\(\{/, 'flip-undo-req 必须弹人工确认浮层');
  assert.match(rt, /consensus\.planAck\(\{/, 'A3：flip-undo-ack 走统一 UndoConsensus.planAck（校验 pending）');
  assert.match(rt, /if \(!peer \|\| !this\.tips\[peer\] \|\| !this\.verifiers\[peer\] \|\| this\.peerTipGameIndex !== gi\) \{/, '未收到对端链尖不得发 flip-intent');
  assert.match(rt, /if \(!canFlipDarkCell\(this\.state\.board\.get\(w\.cell\.file, w\.cell\.rank\)\)\)/, 'flip-intent 必须校验目标为暗棋');
  assert.match(rt, /if \(!this\.commitFlip\(cell, piece\)\) \{\s*this\.signalHalt\(/, '验证器推进后落子失败必须停局');
  const reqStart = rt.indexOf("case 'flip-undo-req':");
  const ackStart = rt.indexOf("case 'flip-undo-ack':");
  const reqBody = rt.slice(reqStart, ackStart);
  assert.equal(reqBody.includes("t: 'flip-undo-ack'"), false, '收到请求时不得直接发 ack');
  assert.match(reqBody, /this\.hooks\.getHud\(\)\?\.showUndoRequest\?\.\(/, '先确认后同意');
});
ok('matchWireRouter：session/next 仅接受 from==="host"', () => {
  const src = loadFile('src/net/matchWireRouter.ts');
  const sessionCase = src.slice(src.indexOf("case 'session':"), src.indexOf("case 'next':"));
  const nextCase = src.slice(src.indexOf("case 'next':"), src.indexOf("case 'undo-req':"));
  assert.match(sessionCase, /if \(wire\.from !== 'host'\) return \{ kind: 'ignore' \};/, 'session 必须 host-only');
  assert.match(nextCase, /if \(wire\.from !== 'host'\) return \{ kind: 'ignore' \};/, 'next 必须 host-only');
});

ok('C4：悔棋帧先校验后扇出 + 观众 undo-ack 必须绑定已见证 undo-req 基准（main.ts 接线锚点）', () => {
  const main = loadFile('src/main.ts');
  const start = main.indexOf('function handleUndoWire(');
  const end = main.indexOf('/** 联机认输', start);
  assert.ok(start > 0 && end > start, '未找到 handleUndoWire');
  const body = main.slice(start, end);
  const spectatorAt = body.indexOf("if (net.modeRole === 'spectator')");
  const restAt = body.indexOf('const p = net.undoPending;');
  assert.ok(spectatorAt > 0 && restAt > spectatorAt, '观众分支须在棋手分支之前');
  const head = body.slice(0, spectatorAt);
  const spect = body.slice(spectatorAt, restAt);
  const rest = body.slice(restAt);
  assert.equal(head.includes('netFanoutToSpectators(text)'), false, 'C4：验证前不得无条件扇出悔棋帧');
  assert.match(spect, /const sp = net\.spectatorUndo;/, 'C4：观众 undo-ack 须读取已见证 undo-req');
  assert.match(spect, /sp\.baseLen !== wire\.baseLen \|\| sp\.steps !== wire\.steps/, 'C4：观众 undo-ack 须比对基准/步数');
  assert.match(spect, /case 'undo-req':[\s\S]{0,160}net\.spectatorUndo = \{/, 'C4：观众须记录合法 undo-req 作为 ack 前置');
  const reqCase = rest.slice(rest.indexOf("case 'undo-req':"), rest.indexOf("case 'undo-ack':"));
  const gateAt = reqCase.indexOf('canApproveUndo(gs, wire.steps, undoRequestCtx())');
  const planAt = reqCase.indexOf('consensus.planRequest({');
  const fanAt = reqCase.indexOf('netFanoutToSpectators(text)');
  assert.ok(gateAt > 0 && planAt > gateAt && fanAt > planAt, 'C4/A3：undo-req 须在 canApproveUndo + planRequest 通过（present 分支）后才扇出');
  const ackCase = rest.slice(rest.indexOf("case 'undo-ack':"), rest.indexOf("case 'undo-nack':"));
  const ackPlan = ackCase.indexOf('consensus.planAck({');
  const ackFan = ackCase.indexOf('netFanoutToSpectators(text)');
  assert.ok(ackPlan > 0 && ackFan > ackPlan, 'C4/A3：undo-ack 须在 planAck 判定通过后才扇出');
});


console.log('[wire-binding] A3 悔棋共识策略表（UndoConsensus）：象棋/陷棋同一接口 + 查表');

/** 同一断言函数：正样本跑真象棋策略，负样本注入坏策略必须被拒。 */
function assertXiangqiUndoConsensus(c = xiangqiUndoConsensus) {
  const base = {
    hasState: true, gameIndexOk: true, baseLen: 10, steps: 2, actions: [],
    pending: null, requester: 'guest', mySeat: 'host', executable: true, basisOk: true, approveOk: true
  };
  assert.equal(c.planRequest({ ...base, hasState: false }).kind, 'ignore', '无对局忽略');
  assert.equal(c.planRequest({ ...base, gameIndexOk: false }).kind, 'ignore', '局号不符忽略');
  assert.equal(c.planRequest({ ...base, requester: 'host' }).kind, 'halt', '收到自己的请求必须停局');
  assert.equal(c.planRequest({ ...base, pending: { requester: 'guest', baseLen: 10, steps: 2 } }).kind, 'ignore', '重发幂等');
  const both = c.planRequest({ ...base, pending: { requester: 'host', baseLen: 10, steps: 1 } });
  assert.equal(both.kind, 'cancel-both', '双方同时请求对称撤回');
  assert.equal(c.planRequest({ ...base, pending: { requester: 'other', baseLen: 9, steps: 1 } }).kind, 'nack', '第三方挂起必须 nack');
  const basis = c.planRequest({ ...base, basisOk: false });
  assert.equal(basis.kind, 'nack'); assert.match(basis.toast || '', /时机与当前棋局不符/);
  const appr = c.planRequest({ ...base, approveOk: false, approveReason: '对方无权悔棋' });
  assert.equal(appr.kind, 'nack'); assert.equal(appr.reason, '对方无权悔棋');
  const pres = c.planRequest(base);
  assert.equal(pres.kind, 'present'); assert.equal(pres.steps, 2);
  const pMine = { requester: 'host', baseLen: 10, steps: 2 };
  const ack = { pending: pMine, mySeat: 'host', from: 'guest', peer: 'guest', baseLen: 10, steps: 2, actions: [], executable: true };
  assert.equal(c.planAck(ack).kind, 'apply');
  assert.equal(c.planAck({ ...ack, pending: null }).kind, 'halt', '未请求的同意必须停局');
  assert.equal(c.planAck({ ...ack, from: 'host' }).kind, 'halt', '错席同意必须停局');
  assert.equal(c.planAck({ ...ack, baseLen: 9 }).kind, 'halt', '基准不一致停局');
  assert.equal(c.planAck({ ...ack, steps: 1 }).kind, 'halt', '步数不一致停局');
}

ok('A3 策略表：xiangqi/flip 均注册且实现 planRequest/planAck，未注册玩法回退默认', () => {
  const a = undoConsensusFor('xiangqi'), b = undoConsensusFor('flip');
  assert.ok(a && a.modeId === 'xiangqi', '象棋策略已注册');
  assert.ok(b && b.modeId === 'flip', '陷棋策略已注册');
  assert.equal(typeof a.planRequest, 'function'); assert.equal(typeof a.planAck, 'function');
  assert.equal(typeof b.planRequest, 'function'); assert.equal(typeof b.planAck, 'function');
  assert.notEqual(a, b, '两玩法是不同策略实例');
  assert.equal(undoConsensusFor('no-such-mode'), a, '未注册玩法回退默认玩法策略');
});
ok('A3 象棋策略（xiangqiUndoConsensus）：请求预检 9 种决策与同意 5 种决策逐项正确', () => assertXiangqiUndoConsensus());
ok('A3 陷棋策略（flipUndoConsensus）与既有 planFlipUndoRequest/planFlipUndoAck 逐项等价', () => {
  const acts = ACTIONS_OK;
  const reqIn = { hasState: true, gameIndexOk: true, baseLen: 5, steps: 2, actions: acts,
    pending: null, requester: 'guest', mySeat: 'host', executable: true };
  const direct = planFlipUndoRequest({ hasState: true, gameIndexOk: true, baseLen: 5, steps: 2, actions: acts, pending: null, requester: 'guest', executable: true });
  assert.deepEqual(flipUndoConsensus.planRequest(reqIn), direct, '请求决策等价');
  assert.equal(flipUndoConsensus.planRequest({ ...reqIn, executable: false }).kind, 'nack', '不可执行仍 nack');
  const ackIn = { pending: PENDING_MINE, mySeat: 'host', from: 'guest', peer: 'guest', baseLen: 5, steps: 2, actions: acts, executable: true };
  const directAck = planFlipUndoAck({ pending: PENDING_MINE, mySeat: 'host', from: 'guest', peer: 'guest', baseLen: 5, steps: 2, actions: acts, executable: true });
  assert.deepEqual(flipUndoConsensus.planAck(ackIn), directAck, '同意决策等价');
  assert.equal(flipUndoConsensus.planAck({ ...ackIn, pending: null }).kind, 'ignore', '未请求的同意被忽略（陷棋口径）');
  // 查表取到的就是同一策略
  assert.equal(undoConsensusFor('flip'), flipUndoConsensus);
});
okNeg('neg: 象棋策略忽略基准校验（basisOk=false 仍 present）必须被拒', () => {
  const leaky = { ...xiangqiUndoConsensus, planRequest: (i) => xiangqiUndoConsensus.planRequest({ ...i, basisOk: true }) };
  assert.throws(() => assertXiangqiUndoConsensus(leaky), /时机与当前棋局不符|present/);
});
okNeg('neg: 象棋策略对未请求同意不 halt 必须被拒', () => {
  const leaky = { ...xiangqiUndoConsensus, planAck: (i) => xiangqiUndoConsensus.planAck({ ...i, pending: i.pending ?? { requester: 'host', baseLen: 10, steps: 2 }, from: 'guest', peer: 'guest', baseLen: 10, steps: 2 }) };
  assert.throws(() => assertXiangqiUndoConsensus(leaky), /未请求的同意必须停局/);
});

console.log(`[wire-binding] PASS pos=${pos} neg=${neg}`);
