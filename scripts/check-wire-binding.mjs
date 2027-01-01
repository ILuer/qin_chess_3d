#!/usr/bin/env node
/**
 * check-wire-binding.mjs —— 深度分析 P0 安全项门禁（A1/A2/A3/A4/A5/A7/B1/B2）
 *
 * 覆盖：
 *  1) 象棋帧发送方座位绑定：伪造认输（冒充本席位/对方席位）、替对方走棋、伪造 session/next 快照
 *  2) 陷棋哈希链锁尖：首尖接受 / 同尖幂等 / 换尖停局 / 未收到对端链尖不得发 flip-intent + 纯策略
 *  3) 陷棋悔棋共识：非可执行态必须 nack（先判后 ack）、ack 必须绑定本端 pending、未请求 ack 拒绝
 *  4) A9/G3 接线行为断言（取代源码正则锚点）：
 *     - 收帧入口守卫 createNetWireIngress（源自主程 onNetWire）：门禁 / 突发违规停局 / 异常隔离；
 *     - 象棋悔棋帧分派状态机 createXiangqiUndoWireHandler（源自主程 handleUndoWire）：先校验后扇出、
 *       人工确认不自动 ack、ack 绑定 pending、观众同基准见证；
 *     - 真实 FlipRuntime + 假传输：链尖 / 悔棋人工确认 / ack 绑定；main.ts 仅留 4 处装配薄锚点；
 *  5) 注入式负样本：放宽任一条判据必须被同一断言函数拒绝（含 leaky 实现注入）。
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
import { createNetWireIngress } from '../src/net/wireIngress.ts';
import { createXiangqiUndoWireHandler } from '../src/net/xiangqiUndoWire.ts';
import { FlipRuntime } from '../src/flipRuntime.ts';
import { buildFlipRuntimeDeps } from '../src/flipStageAssembly.ts';
import { encodeFlipWire, decodeFlipWire } from '../src/net/flipWire.ts';
import { animator } from '../src/render/animator.ts';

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

console.log('[wire-binding] 接线行为断言（A9/G3：真实模块行为取代 main.ts / flipRuntime.ts 源码正则锚点）');

// ── ① 收帧入口守卫 createNetWireIngress（原 main.ts onNetWire 的 B4 异常隔离 + C9 突发闸）──
function makeIngressHarness(create, over = {}) {
  const calls = [];
  const d = {
    blocked: false, burst: true, throwOnHandle: false,
    isBlocked: () => d.blocked,
    allowBurst: (now) => { calls.push(['allowBurst', now]); return d.burst; },
    handle: (text) => { calls.push(['handle', text]); if (d.throwOnHandle) throw new Error('boom:' + text); },
    onBurstViolation: () => calls.push(['burstViolation']),
    onError: (err) => calls.push(['error', err]),
    now: () => 1234567,
    ...over
  };
  return { d, calls, fn: create(d) };
}

/** 同一断言函数：正样本跑真实现；负样本注入坏实现必须被拒 */
function assertIngressBehavior(create = createNetWireIngress) {
  // 正常帧：先过闸再交处理器（注入时钟生效）
  {
    const { calls, fn } = makeIngressHarness(create);
    fn('hello');
    assert.deepEqual(calls, [['allowBurst', 1234567], ['handle', 'hello']], '正常帧须过闸后交 handle');
  }
  // 前置门禁拦下：不计突发额度、不交 handle
  {
    const { d, calls, fn } = makeIngressHarness(create);
    d.blocked = true;
    fn('x');
    assert.deepEqual(calls, [], '被门禁拦下的帧不得计突发、不得交 handle');
  }
  // C9 突发违规：触发停局回调、不处理该帧
  {
    const { d, calls, fn } = makeIngressHarness(create);
    d.burst = false;
    fn('x');
    assert.deepEqual(calls, [['allowBurst', 1234567], ['burstViolation']], '突发违规须停局且不处理该帧');
  }
  // B4 异常隔离：handle 抛错交 onError，不向外冒泡（DataChannel 监听器不得看到异常）
  {
    const { d, calls, fn } = makeIngressHarness(create);
    d.throwOnHandle = true;
    fn('bad');
    assert.equal(calls.some((c) => c[0] === 'error' && /boom:bad/.test(String(c[1] && c[1].message))), true,
      'handle 异常必须交 onError');
  }
}
ok('收帧入口守卫行为：门禁拦截 / 突发违规停局 / 异常隔离不冒泡 / 正常放行', () => assertIngressBehavior());
okNeg('neg: 入口守卫不捕获 handle 异常（异常冒泡到监听器）必须被拒', () => {
  const leaky = (d) => (text) => {
    if (d.isBlocked()) return;
    if (!d.allowBurst(d.now())) { d.onBurstViolation(); return; }
    d.handle(text);   // 故意缺 try/catch
  };
  assert.throws(() => assertIngressBehavior(leaky), /onError|boom/);
});
okNeg('neg: 入口守卫突发违规仍放行该帧必须被拒', () => {
  const leaky = (d) => (text) => {
    if (d.isBlocked()) return;
    d.allowBurst(d.now());
    d.handle(text);
  };
  assert.throws(() => assertIngressBehavior(leaky), /突发违规|burstViolation/);
});
ok('main.ts 收帧入口经 createNetWireIngress 装配（实现行为已由上一组断言覆盖）', () => {
  const main = loadFile('src/main.ts');
  assert.match(main, /const onNetWire = createNetWireIngress\(\{/, 'main 须经 createNetWireIngress 生成收帧入口');
  assert.match(main, /onMessage: onNetWire,/, 'transport 须挂载该入口');
});

// ── ② 象棋悔棋帧分派状态机 createXiangqiUndoWireHandler（原 main.ts handleUndoWire）──
function makeUndoHarness(create, over = {}) {
  const log = [];
  const st = {
    modeId: 'xiangqi', gi: 3, halted: false, role: 'host', pending: null, spectator: null,
    moveNumber: 7, basisOk: true, approve: { ok: true }, lastReq: null
  };
  const deps = {
    activeModeId: () => st.modeId,
    gameIndex: () => st.gi,
    isHalted: () => st.halted,
    modeRole: () => st.role,
    undoPending: () => st.pending,
    setUndoPending: (p) => { st.pending = p; log.push(['setPending', p]); },
    clearUndoPending: () => { st.pending = null; log.push(['clearPending']); },
    spectatorUndo: () => st.spectator,
    setSpectatorUndo: (w) => { st.spectator = w; log.push(['setSpectator', w]); },
    verifyBasis: () => st.basisOk,
    canApprove: () => st.approve,
    moveNumber: () => st.moveNumber,
    showToast: (text, kind, duration) => log.push(['toast', text, kind, duration]),
    showUndoRequest: (req) => { st.lastReq = req; log.push(['showUndoRequest', req]); },
    hideUndoRequest: () => log.push(['hideUndoRequest']),
    completeUndo: (baseLen, steps) => log.push(['completeUndo', baseLen, steps]),
    halt: (reason, code) => log.push(['halt', reason, code]),
    fanout: (text) => log.push(['fanout', text]),
    sendUndo: (t, baseLen, steps, reason) => { log.push(['sendUndo', t, baseLen, steps, reason]); return true; },
    armUndoTimer: () => log.push(['armTimer']),
    seatOwnerName: (seat) => (seat === 'host' ? '房主' : '客人'),
    otherSeat: (seat) => (seat === 'host' ? 'guest' : 'host'),
    syncControls: () => log.push(['sync']),
    ...over
  };
  const handle = create(deps);
  return { log, st, deps, handle };
}
const idxOf = (log, name, pred = () => true) => log.findIndex((c) => c[0] === name && pred(c));
const undoWireOf = (t, from, extra = {}) => ({ t, gameIndex: 3, baseLen: 4, steps: 2, from, ...extra });

/** 同一断言函数：正样本跑真状态机；负样本注入坏实现必须被拒 */
function assertUndoStateMachine(create = createXiangqiUndoWireHandler) {
  // A) 棋手收到合法 undo-req：先校验 → present → 扇出 → 挂起 → 弹人工确认（顺序：fanout 在 setPending 之前）
  {
    const { log, st, handle } = makeUndoHarness(create);
    handle(undoWireOf('undo-req', 'guest'), 'raw-req');
    assert.ok(idxOf(log, 'fanout', (c) => c[1] === 'raw-req') >= 0, '通过校验的请求须扇出给观众');
    assert.ok(idxOf(log, 'fanout') < idxOf(log, 'setPending'), 'C4：先校验通过再扇出，扇出在挂起之前');
    assert.ok(idxOf(log, 'setPending') < idxOf(log, 'showUndoRequest'), '挂起后再弹人工确认浮层');
    assert.equal(st.pending && st.pending.requester, 'guest');
    assert.equal(st.pending && st.pending.steps, 2);
    assert.equal(log.some((c) => c[0] === 'sendUndo'), false, '收到请求不得自动发 ack/nack');
    assert.ok(log.some((c) => c[0] === 'armTimer'), '须登记无应答兜底定时器');
    assert.equal(st.lastReq.requesterName, '客人');
    assert.equal(st.lastReq.turn, 7);
    // 人工同意：仅由浮层回调触发 → 发 ack + 本地回退
    st.lastReq.onAccept();
    assert.ok(log.some((c) => c[0] === 'sendUndo' && c[1] === 'undo-ack' && c[2] === 4 && c[3] === 2), '同意须发 undo-ack(基准,步数)');
    assert.ok(log.some((c) => c[0] === 'completeUndo' && c[1] === 4 && c[2] === 2), '同意后须本地回退');
  }
  // B) 人工拒绝：发 nack + 清挂起 + 提示，不本地回退
  {
    const { log, st, handle } = makeUndoHarness(create);
    handle(undoWireOf('undo-req', 'guest'), 'raw-req');
    st.lastReq.onReject();
    assert.ok(log.some((c) => c[0] === 'sendUndo' && c[1] === 'undo-nack' && c[4] === '对方拒绝'), '拒绝须发 undo-nack');
    assert.equal(st.pending, null, '拒绝后须清挂起');
    assert.equal(log.some((c) => c[0] === 'completeUndo'), false, '拒绝不得回退');
  }
  // C) 请求预检不过（basisOk=false）：回 nack、不扇出、不挂起、不弹浮层
  {
    const { log, st, handle } = makeUndoHarness(create);
    st.basisOk = false;
    handle(undoWireOf('undo-req', 'guest'), 'raw-req');
    assert.ok(log.some((c) => c[0] === 'sendUndo' && c[1] === 'undo-nack'), '基准不符须回 nack');
    assert.equal(idxOf(log, 'fanout'), -1, 'C4：被拒请求不得扇出给观众');
    assert.equal(st.pending, null, '被拒请求不得挂起');
    assert.equal(idxOf(log, 'showUndoRequest'), -1, '被拒请求不得弹确认浮层');
  }
  // D) 同意绑定本端 pending：无挂起收到 undo-ack → halt，不扇出、不回退
  {
    const { log, handle } = makeUndoHarness(create);
    handle(undoWireOf('undo-ack', 'guest'), 'raw-ack');
    assert.ok(log.some((c) => c[0] === 'halt' && /未请求的悔棋同意/.test(c[1])), '未请求的同意必须停局');
    assert.equal(idxOf(log, 'fanout'), -1, 'C4：未通过校验的 ack 不得扇出');
    assert.equal(idxOf(log, 'completeUndo'), -1, '未请求的同意不得回退');
  }
  // E) 本端是请求方时收到对端 ack：校验通过 → 先扇出后回退
  {
    const { log, st, handle } = makeUndoHarness(create);
    st.pending = { requester: 'host', baseLen: 4, steps: 2 };
    handle(undoWireOf('undo-ack', 'guest'), 'raw-ack');
    assert.ok(idxOf(log, 'fanout', (c) => c[1] === 'raw-ack') >= 0, '合法 ack 须扇出给观众');
    assert.ok(idxOf(log, 'fanout') < idxOf(log, 'completeUndo'), 'C4：校验通过后先扇出再回退');
    assert.ok(log.some((c) => c[0] === 'completeUndo' && c[1] === 4 && c[2] === 2), '合法 ack 须按 pending 基准回退');
    // 错席 ack：停局且不扇出
    const h2 = makeUndoHarness(create);
    h2.st.pending = { requester: 'host', baseLen: 4, steps: 2 };
    h2.handle(undoWireOf('undo-ack', 'host'), 'raw-ack');
    assert.ok(h2.log.some((c) => c[0] === 'halt'), '错席同意必须停局');
    assert.equal(idxOf(h2.log, 'fanout'), -1, '错席同意不得扇出');
  }
  // F) 观众：仅跟随与已见证 undo-req 同基准的 ack（C4）
  {
    const { log, st, handle } = makeUndoHarness(create);
    st.role = 'spectator';
    handle(undoWireOf('undo-ack', 'guest'), 'ack0');           // 无见证 → 忽略
    assert.equal(idxOf(log, 'completeUndo'), -1, '观众无见证的 ack 必须忽略');
    assert.ok(log.some((c) => c[0] === 'toast' && /无对应请求/.test(c[1])), '须提示无对应请求');
    handle(undoWireOf('undo-req', 'host'), 'req1');
    assert.deepEqual(st.spectator, { from: 'host', baseLen: 4, steps: 2 }, '观众须记录合法 undo-req 作为 ack 前置');
    handle(undoWireOf('undo-ack', 'host'), 'ack-self');        // 同席位伪造 → 忽略
    assert.equal(idxOf(log, 'completeUndo'), -1, '观众须拒绝与请求同席位的 ack');
    handle(undoWireOf('undo-ack', 'guest', { steps: 1 }), 'ack-badstep'); // 步数不符 → 忽略
    assert.equal(idxOf(log, 'completeUndo'), -1, '观众须比对准入基准与步数');
    handle(undoWireOf('undo-ack', 'guest'), 'ack-ok');         // 同基准对端 ack → 回退
    assert.ok(log.some((c) => c[0] === 'completeUndo' && c[1] === 4 && c[2] === 2), '同基准 ack 须把观众盘面回退');
    assert.equal(st.spectator, null, '回退后须清见证');
    handle(undoWireOf('undo-req', 'guest'), 'req2');
    handle(undoWireOf('undo-cancel', 'guest'), 'cancel2');
    assert.equal(st.spectator, null, '撤回帧须清见证');
    assert.equal(idxOf(log, 'completeUndo', (c) => c[1] === 4 && c[2] === 2) > 0, true);
  }
  // G) 上一局帧忽略；陷棋模式不消费（由 flipRuntime 自持）
  {
    const { log, handle } = makeUndoHarness(create);
    handle(undoWireOf('undo-req', 'guest', { gameIndex: 2 }), 'stale');
    assert.deepEqual(log.map((c) => c[0]), ['toast'], '上一局悔棋帧只提示忽略');
    const h2 = makeUndoHarness(create);
    h2.st.modeId = 'flip';
    h2.handle(undoWireOf('undo-req', 'guest'), 'x');
    assert.deepEqual(h2.log, [], '陷棋模式不得由象棋处理器消费');
  }
}
ok('悔棋状态机行为：先校验后扇出 / 人工确认不自动 ack / ack 绑定 pending / 观众同基准见证 / 上一局忽略', () => assertUndoStateMachine());
okNeg('neg: 悔棋被拒帧仍扇出给观众（C4 回退）必须被拒', () => {
  const leaky = (deps) => {
    const h = createXiangqiUndoWireHandler(deps);
    return (wire, text) => { if (wire.t === 'undo-req') deps.fanout(text); h(wire, text); };
  };
  assert.throws(() => assertUndoStateMachine(leaky), /扇出|setPending/);
});
okNeg('neg: 收到 undo-req 自动同意（不等人确认即发 ack）必须被拒', () => {
  const leaky = (deps) => {
    const h = createXiangqiUndoWireHandler(deps);
    return (wire, text) => {
      h(wire, text);
      if (wire.t === 'undo-req' && deps.undoPending()) {
        deps.sendUndo('undo-ack', wire.baseLen, wire.steps);
        deps.completeUndo(wire.baseLen, wire.steps);
      }
    };
  };
  assert.throws(() => assertUndoStateMachine(leaky), /不得自动发 ack|扇出/);
});
okNeg('neg: 观众不比对见证基准直接回退（C4）必须被拒', () => {
  const leaky = (deps) => {
    const h = createXiangqiUndoWireHandler(deps);
    return (wire, text) => {
      if (wire.t === 'undo-ack' && deps.modeRole() === 'spectator' && deps.undoPending() === null) {
        deps.completeUndo(wire.baseLen, wire.steps);
        return;
      }
      h(wire, text);
    };
  };
  assert.throws(() => assertUndoStateMachine(leaky), /无见证的 ack 必须忽略/);
});
ok('main.ts 悔棋分派经 createXiangqiUndoWireHandler 装配（状态机行为已由上一组断言覆盖）', () => {
  const main = loadFile('src/main.ts');
  assert.match(main, /const handleUndoWire = createXiangqiUndoWireHandler\(\{/, 'main 须经 createXiangqiUndoWireHandler 装配');
  assert.match(main, /case 'handle-undo': handleUndoWire\(plan\.wire, text\); return;/, '路由须交该处理器');
});

// ── ③ 陷棋运行时接线（真实 FlipRuntime + 假传输，替代 flipRuntime.ts 源码正则锚点）──
const fakeFlipEl = () => ({
  textContent: '', hidden: true, style: {}, attrs: {},
  classList: { add() {}, remove() {}, contains() { return false; } },
  setAttribute() {}, addEventListener() {}
});

function withFlipRuntime(fn, opts = {}) {
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevDoc = globalThis.document;
  const hadWin = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevWin = globalThis.window;
  if (!hadWin || !globalThis.window?.location) globalThis.window = { location: { search: '' } };
  const sent = [], toasts = [], hudCalls = [];
  globalThis.document = { getElementById: () => fakeFlipEl(), querySelector: () => fakeFlipEl() };
  const net = { ready: true, halted: false, disconnected: false, peer: { isOpen: true }, undoPending: false, modeRole: 'host', matchSession: { gameIndex: 1 } };
  const hooks = {
    getHud: () => ({
      renderFlipStates() {}, setRuleMode() {}, hideGameOver() {}, syncAll() {},
      showToast: (m, t, l) => { toasts.push([m, t, l]); },
      showUndoRequest: (o) => { hudCalls.push(['showUndoRequest', o]); },
      hideUndoRequest: () => { hudCalls.push(['hideUndoRequest']); }
    }),
    getEffects: () => ({ clearAllHints() {}, showLastMoveMarker() {}, setHintLayer() {} }),
    getInput: () => ({ setEnabled() {}, reset() {} }),
    getSceneSys: () => null,
    getBoardGroup: () => null,
    getNet: () => net,
    getNetModeRole: () => 'host',
    getMySeat: () => 'host',
    getSeatColor: (seat) => (seat === 'host' ? 'r' : seat === 'guest' ? 'b' : null),
    getAiEnabled: () => false,
    getHumanSide: () => 'r',
    getDifficulty: () => 2,
    isNetGameInProgress: () => true,
    sendPeer: (text) => { sent.push(decodeFlipWire(text)); return true; },
    fanoutSpectators: () => {},
    onGameReset: () => {},
    playCombatMove: (m, mesh, victim, finish) => { finish(); },
    playRoutEnd: (w, done) => { done && done(); }
  };
  const Ctor = opts.Ctor ?? FlipRuntime;
  let rt = null;
  try {
    rt = new Ctor(hooks, buildFlipRuntimeDeps());
    rt.enterFlipState();
    return fn({ rt, sent, toasts, hudCalls, net, hooks });
  } finally {
    try { rt?.cancelNegotiations?.(); } catch { /* 清挂起/看门狗 */ }
    try { animator.killAll(false); } catch { /* 全局补间清理 */ }
    try { rt?.consentDialog?.clearTimer?.(); } catch { /* 忽略 */ }
    if (hadDoc) globalThis.document = prevDoc; else delete globalThis.document;
    if (hadWin) globalThis.window = prevWin; else delete globalThis.window;
  }
}
const flipUndoReq = (from, baseLen, steps) => encodeFlipWire({ t: 'flip-undo-req', gameIndex: 1, baseLen, steps, from });
const flipUndoAck = (from, baseLen, steps) => encodeFlipWire({ t: 'flip-undo-ack', gameIndex: 1, baseLen, steps, from });

function assertFlipRuntimeWiring(opts = {}) {
  // A5：未收到对端链尖不得发起翻牌（不得发 flip-intent）
  withFlipRuntime(({ rt, sent, toasts }) => {
    assert.equal(rt.requestFlip({ file: 0, rank: 0 }), false, '未收到对端链尖时 requestFlip 必须拒绝');
    assert.equal(sent.some((w) => w && w.t === 'flip-intent'), false, '未收链尖不得发出 flip-intent');
    assert.ok(toasts.some((x) => /链尖/.test(x[0])), '须提示等待对方链尖同步');
  }, opts);
  // A7：局中换链尖 → handleWire 返回停局原因（signalHalt）
  withFlipRuntime(({ rt }) => {
    const first = chainTipHex(createFlipChain(new Uint8Array(32).fill(7)));
    const rogue = chainTipHex(createFlipChain(new Uint8Array(32).fill(9)));
    assert.notEqual(first, rogue, '构造的两条链尖须不同');
    assert.equal(rt.handleWire(encodeFlipWire({ t: 'chain-tip', gameIndex: 1, tip: first, from: 'guest' })), null,
      '对端首尖须接受');
    const reason = rt.handleWire(encodeFlipWire({ t: 'chain-tip', gameIndex: 1, tip: rogue, from: 'guest' }));
    assert.equal(typeof reason, 'string', '换链尖必须返回停局原因');
    assert.match(reason, /链尖|换/);
  }, opts);
  // A4/B1：悔棋请求预检不过 → 回 nack，不弹确认浮层
  withFlipRuntime(({ rt, sent, hudCalls }) => {
    rt.handleWire(flipUndoReq('guest', 2, 1));
    assert.ok(sent.some((w) => w && w.t === 'flip-undo-nack'), '不可执行请求须回 nack');
    assert.equal(hudCalls.some((c) => c[0] === 'showUndoRequest'), false, '预检不过不得弹确认浮层');
  }, opts);
  // A4：合法悔棋请求 → 弹人工确认浮层、不自动 ack；拒绝回调才发 nack
  withFlipRuntime(({ rt, sent, hudCalls }) => {
    rt.state.actions.push({ kind: 'flip' }, { kind: 'move' });
    rt.handleWire(flipUndoReq('guest', 2, 1));
    const reqCall = hudCalls.find((c) => c[0] === 'showUndoRequest');
    assert.ok(reqCall, '合法悔棋请求须弹人工确认浮层');
    assert.equal(sent.some((w) => w && w.t === 'flip-undo-ack'), false, '人工确认前不得自动发 ack');
    reqCall[1].onReject();
    assert.ok(sent.some((w) => w && w.t === 'flip-undo-nack' && w.reason === '对方拒绝'), '拒绝须发 flip-undo-nack');
    assert.equal(sent.some((w) => w && w.t === 'flip-undo-ack'), false, '拒绝后不得出现 ack');
  }, opts);
  // ack 绑定本端 pending：未请求的 ack 不得回退、不推进 flipNo
  withFlipRuntime(({ rt, sent, toasts }) => {
    rt.state.actions.push({ kind: 'flip' }, { kind: 'move' });
    const beforeActs = rt.state.actions.length;
    const beforeFlipNo = rt.state.flipNo;
    const r = rt.handleWire(flipUndoAck('guest', 2, 1));
    assert.equal(r, null, '未请求的 ack 不得停局');
    assert.equal(rt.state.actions.length, beforeActs, '未请求的 ack 不得回退动作历史');
    assert.equal(rt.state.flipNo, beforeFlipNo, '未请求的 ack 不得改变 flipNo');
    assert.ok(toasts.some((x) => /未请求的悔棋同意/.test(x[0])), '未请求的 ack 须提示忽略');
    assert.equal(sent.some((w) => w && w.t === 'flip-undo-ack'), false, '收到 ack 不得回发 ack');
  }, opts);
}
ok('陷棋运行时接线：未收链尖不发 intent / 换链尖停局 / 悔棋预检 nack / 人工确认不自动 ack / ack 绑定 pending', () => assertFlipRuntimeWiring());
okNeg('neg: 陷棋运行时收到悔棋请求自动回 ack（绕过人工确认）必须被拒', () => {
  class LeakyAutoAck extends FlipRuntime {
    handleWire(text) {
      const r = super.handleWire(text);
      if (text.includes('flip-undo-req') && this.hasPendingNegotiation()) {
        this.hooks.sendPeer(encodeFlipWire({ t: 'flip-undo-ack', gameIndex: 1, baseLen: 2, steps: 1, from: 'host' }));
      }
      return r;
    }
  }
  assert.throws(() => assertFlipRuntimeWiring({ Ctor: LeakyAutoAck }), /自动发 ack/);
});
okNeg('neg: 陷棋运行时未校验对端链尖就放行翻牌必须被拒', () => {
  class LeakyFlip extends FlipRuntime {
    requestFlip(cell) {
      try { this.send({ t: 'flip-intent', gameIndex: 1, flipNo: 1, cell, from: 'host' }); } catch { /* 忽略 */ }
      return true;
    }
  }
  assert.throws(() => assertFlipRuntimeWiring({ Ctor: LeakyFlip }), /requestFlip 必须拒绝|不得发出 flip-intent/);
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
