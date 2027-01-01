/**
 * check-dual-xiangqi.mjs —— G6：象棋双端时序剧本（两个真实对端对象经内存传输对打）
 *
 * 与陷棋版 check-dual-timing.mjs 同构：不依赖浏览器/DOM/WebRTC/GPU，起「房主 + 客端 + 观众」
 * 三份真实 MatchSession/GameState，用可控内存传输把协议帧按剧本在两端投递并逐步断言：
 *   ① 开局走子双端收敛（同一走法 → 两端 FEN 一致、行棋方交换）
 *   ② 座位门禁：观众上行忽略、冒充本席位停局、非行棋方席位走法被拒（不走棋不推进）
 *   ③ 悔棋共识（xiangqiUndoConsensus）：请求预检→同意应用→错步数 halt
 *   ④ 下一局：ms.nextGame() → 执红轮换 → 房主快照被客端 adopt → 双方 digest/局号一致
 *   ⑤ 观战同步：观众只收 host 快照并 adopt；guest 伪造 session/next 被路由忽略
 * 判据独立性：期望值（合法着法/FEN/局号/决策 kind）由本文件用真实规则引擎与手写剧本给出；
 * 每条判据配注入式负样本（坏实现必须被同一断言函数拒绝）。
 */
import assert from 'node:assert/strict';
import { GameState } from '../src/core/gameState.ts';
import { generateLegalMoves } from '../src/core/rules.ts';
import {
  MatchSession, encodeMatchWire, decodeMatchWire, normalizeSnapshot
} from '../src/net/match.ts';
import { planWireSenderGate, isMoveSenderOnTurn, peerSeatOf } from '../src/net/wireSeatPolicy.ts';
import { planMatchWireRoute } from '../src/net/matchWireRouter.ts';
import { xiangqiUndoConsensus } from '../src/core/xiangqiUndoConsensus.ts';
import { shouldFanoutGuestWire } from '../src/net/spectatorSync.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

/** 一个对端：真实 MatchSession + GameState + 角色（host/guest/spectator） */
function makeEnd(role, gameIndex = 1) {
  const ms = new MatchSession({ gameIndex, hostName: '房主', guestName: '客人' });
  const gs = new GameState();
  return { role, ms, gs, inbox: [] };
}

/** 内存传输 + 路由：把 frame 文本投递给 receiver，严格走座位门禁→路由→行棋方判定→落子 */
function deliver(receiver, frame, opts = {}) {
  receiver.inbox.push(frame);
  const wire = decodeMatchWire(frame);
  if (!wire) return { action: 'bad-frame' };
  const gate = planWireSenderGate(wire, { modeRole: receiver.role });
  if (gate.action === 'ignore') return { action: 'ignore' };
  if (gate.action === 'halt') return { action: 'halt', reason: gate.reason };
  const route = opts.router
    ? opts.router(wire, { ms: receiver.ms, modeRole: receiver.role, halted: false, gameOver: false, undoPending: null })
    : planMatchWireRoute(wire, { ms: receiver.ms, modeRole: receiver.role, halted: false, gameOver: false, undoPending: null });
  if (route.kind === 'ignore') return { action: 'ignore' };
  if (route.kind === 'halt') return { action: 'halt', reason: route.reason };
  if (route.kind !== 'handle-move') return { action: route.kind, route };
  const senderSeat = opts.senderSeat ?? peerSeatOf(receiver.role);
  if (!senderSeat || !isMoveSenderOnTurn(receiver.ms.redSeat(), receiver.gs.sideToMove, senderSeat)) {
    return { action: 'off-turn' };
  }
  const res = receiver.gs.move(route.m.from, route.m.to);
  if (!res.ok) return { action: 'illegal', res };
  return { action: 'applied', res, route };
}

/** 共享断言函数：重放整部双端剧本（可注入坏路由/坏门禁做负样本） */
function runScenario(impl = { deliver }) {
  const host = makeEnd('host'), guest = makeEnd('guest'), spec = makeEnd('spectator');
  const send = (receiver, frame) => impl.deliver(receiver, frame, impl.router ? { router: impl.router } : undefined);
  // ① 红方（房主，第 1 局执红）走炮二平五式：取炮(7,7)任意合法着
  const cands = generateLegalMoves(host.gs.board, 7, 7);
  assert.ok(cands.length > 0, '初始红炮须有合法着法');
  const mv = cands[0];
  const resHost = send(guest, encodeMatchWire({
    t: 'move', m: { from: { file: 7, rank: 7 }, to: { file: mv.file, rank: mv.rank } }, h: 'h1', from: 'host', gameIndex: 1
  }));
  assert.equal(resHost.action, 'applied', '房主红方合法走法须被客端接受并落子');
  const appliedHost = host.gs.move({ file: 7, rank: 7 }, { file: mv.file, rank: mv.rank });
  assert.equal(appliedHost.ok, true, '房主本端同一步须合法');
  assert.equal(guest.gs.board.toFen(), host.gs.board.toFen(), '走子后双端棋盘 FEN 必须一致');
  assert.equal(guest.gs.sideToMove, host.gs.sideToMove, '走子后双端行棋方必须一致（黑方）');
  assert.equal(guest.gs.history.length, host.gs.history.length, '双端历史步数一致');

  // ② 门禁：观众上行 → ignore；冒充本席位 → halt；非行棋方席位（房主黑方回合前）→ off-turn
  const fakeFromSpec = send(guest, encodeMatchWire({ t: 'resign', side: 'r', gameIndex: 1, from: 'spectator' }));
  assert.equal(fakeFromSpec.action, 'ignore', '观众上行帧必须忽略');
  const impersonate = send(guest, encodeMatchWire({ t: 'resign', side: 'r', gameIndex: 1, from: 'guest' }));
  assert.equal(impersonate.action, 'halt', '客端冒充本席位发帧必须停局');
  const offTurn = send(guest, encodeMatchWire({
    t: 'move', m: { from: { file: 0, rank: 6 }, to: { file: 0, rank: 5 } }, h: 'h2', from: 'host', gameIndex: 1
  }));
  assert.equal(offTurn.action, 'off-turn', '红方席位在黑方回合发走法必须被拒（不推进棋局）');
  assert.equal(guest.gs.history.length, 1, '被拒帧不得改动棋盘历史');

  // ③ 悔棋共识（xiangqiUndoConsensus）：房主(host)在红方回合请求悔棋、客端批准
  const req = xiangqiUndoConsensus.planRequest({
    hasState: true, gameIndexOk: true, baseLen: host.gs.history.length, steps: 1,
    actions: [], pending: null, requester: 'host', mySeat: 'guest',
    executable: true, basisOk: true, approveOk: true, approveReason: ''
  });
  assert.equal(req.kind, 'present', '合法悔棋请求应进入 present 等待批准');
  const ack = xiangqiUndoConsensus.planAck({
    pending: { requester: 'host', baseLen: host.gs.history.length, steps: 1 },
    mySeat: 'host', from: 'guest', peer: 'guest', baseLen: host.gs.history.length, steps: 1,
    actions: [], executable: true
  });
  assert.equal(ack.kind, 'apply', '正确席位的同意应 apply');
  const badAck = xiangqiUndoConsensus.planAck({
    pending: { requester: 'host', baseLen: host.gs.history.length, steps: 1 },
    mySeat: 'host', from: 'guest', peer: 'guest', baseLen: host.gs.history.length, steps: 2,
    actions: [], executable: true
  });
  assert.equal(badAck.kind, 'halt', '步数不一致的同意必须 halt');

  // ③-b 悔棋落地：双端按共识各退 1 步 → 历史清空、FEN/行棋方重新收敛；再重放原步恢复后续场景前提
  const fenAfterMove = host.gs.board.toFen();
  host.gs.undo(1); guest.gs.undo(1);
  assert.equal(host.gs.history.length, 0, '悔棋后房主历史回到 0 步');
  assert.equal(guest.gs.history.length, 0, '悔棋后客端历史回到 0 步');
  assert.equal(host.gs.board.toFen(), guest.gs.board.toFen(), '悔棋后双端棋盘 FEN 一致');
  assert.equal(host.gs.sideToMove, 'r', '悔棋后行棋方回到红');
  assert.equal(guest.gs.sideToMove, 'r', '悔棋后客端行棋方回到红');
  assert.equal(host.gs.move({ file: 7, rank: 7 }, { file: mv.file, rank: mv.rank }).ok, true, '重放原步须合法（房主）');
  assert.equal(guest.gs.move({ file: 7, rank: 7 }, { file: mv.file, rank: mv.rank }).ok, true, '重放原步须合法（客端）');
  assert.equal(host.gs.board.toFen(), fenAfterMove, '重放后回到原局面（房主）');
  assert.equal(guest.gs.board.toFen(), fenAfterMove, '重放后回到原局面（客端）');

  // ④ 下一局：双方 nextGame → 执红轮换；房主快照被客端 adopt 后 digest/局号一致
  // 下一局由房主发起：房主先 nextGame，客端/观众由 next/session 快照 adopt（路由要求 s.gameIndex === ms.gameIndex + 1）
  host.ms.nextGame();
  host.gs = new GameState(); guest.gs = new GameState();
  const snapCode = encodeMatchWire({ t: 'next', s: host.ms.buildSnapshot(host.gs), from: 'host' });
  const r = send(guest, snapCode);
  assert.equal(r.action, 'adopt-next', '房主 next 快照应被客端路由为 adopt-next');
  guest.ms.adoptSnapshot(r.route.snapshot);
  spec.ms.adoptSnapshot(host.ms.buildSnapshot(host.gs));
  assert.equal(guest.ms.gameIndex, 2, '下一局双方局号须为 2');
  assert.equal(guest.ms.gameIndex, host.ms.gameIndex, '双端局号一致');
  assert.equal(guest.ms.digest(), host.ms.digest(), '双端战绩摘要一致');
  assert.equal(guest.ms.redSeat(), 'guest', '第 2 局执红轮换到客端');
  assert.equal(spec.ms.gameIndex, 2, '观众经快照 adopt 后局号同步为 2');
  assert.equal(spec.ms.digest(), host.ms.digest(), '观众摘要与房主一致');

  // ⑤ 观战同步：观众只认 host 快照；guest 伪造 session/next 必须被路由忽略
  const guestFakeSnap = send(spec, encodeMatchWire({ t: 'session', s: guest.ms.buildSnapshot(guest.gs), from: 'guest' }));
  assert.equal(guestFakeSnap.action, 'ignore', 'guest 伪造快照必须被忽略（host-only）');
  assert.equal(shouldFanoutGuestWire('move', false), true, '未停局时客端走法须扇出给观众');
  assert.equal(shouldFanoutGuestWire('session', false), false, '客端快照不得扇出（仅 host 权威）');

  // ⑥ 连续多局轮红：第 3 局执红回到房主（奇偶轮换），第 4 局回到客端
  host.ms.nextGame();
  assert.equal(host.ms.gameIndex, 3, '第 3 局局号 3');
  assert.equal(host.ms.redSeat(), 'host', '第 3 局执红轮换回房主');
  host.ms.nextGame();
  assert.equal(host.ms.redSeat(), 'guest', '第 4 局执红轮到客端');
  return { host, guest, spec };
}

ok('象棋双端剧本正样本：走子收敛 / 座位门禁 / 悔棋共识 / 下一局轮红 / 观战同步', () => {
  runScenario();
});

okNeg('负样本：路由放宽 session 来源（guest 快照也接受）必须被拒', () => {
  const leaky = (w, c) => (w.t === 'session' || w.t === 'next')
    ? planMatchWireRoute({ ...w, from: 'host' }, c)
    : planMatchWireRoute(w, c);
  assert.throws(() => runScenario({
    router: leaky,
    deliver: (receiver, frame, opts) => deliver(receiver, frame, opts)
  }), /伪造快照必须被忽略|观众上行帧必须忽略|冒充本席位发帧必须停局/);
});

okNeg('负样本：传送层跳过座位门禁（任何帧都当对端）必须被拒', () => {
  const lenientDeliver = (receiver, frame) => {
    const wire = decodeMatchWire(frame);
    const route = planMatchWireRoute(wire, { ms: receiver.ms, modeRole: receiver.role, halted: false, gameOver: false, undoPending: null });
    if (route.kind === 'handle-move') {
      const r = receiver.gs.move(route.m.from, route.m.to);
      return { action: r.ok ? 'applied' : 'illegal' };
    }
    return { action: route.kind };
  };
  assert.throws(() => runScenario({ deliver: lenientDeliver }), /伪造快照必须被忽略|观众上行帧必须忽略|冒充本席位发帧必须停局/);
});

/** 认输与 score 双端剧本：席位派生颜色 / 双端落账摘要一致 / score 回执 / 观众快照一致 */
function runResignScenario(router) {
  const host = makeEnd('host'), guest = makeEnd('guest'), spec = makeEnd('spectator');
  const send = (receiver, frame) => deliver(receiver, frame, router ? { router } : {});
  // 先走一步使双端历史一致（认输帧记账要带同一 startFen+moves）
  const mv = generateLegalMoves(host.gs.board, 7, 7)[0];
  assert.ok(mv, '初始红炮须有合法着法');
  assert.equal(send(guest, encodeMatchWire({
    t: 'move', m: { from: { file: 7, rank: 7 }, to: { file: mv.file, rank: mv.rank } }, h: 'h1', from: 'host', gameIndex: 1
  })).action, 'applied', '走法须先同步到客端');
  assert.equal(host.gs.move({ file: 7, rank: 7 }, { file: mv.file, rank: mv.rank }).ok, true);
  // 伪造认输：客端发 from=guest 却报 side='r'（颜色与席位不符）→ 路由忽略（C4：颜色由席位派生）
  assert.equal(send(host, encodeMatchWire({ t: 'resign', side: 'r', gameIndex: 1, from: 'guest' })).action, 'ignore',
    '伪造认输颜色必须忽略');
  // 真认输：客端（黑方席位）认输 → 房主路由 resign，side 由 redSeat 派生为 'b'
  const r = send(host, encodeMatchWire({ t: 'resign', side: 'b', gameIndex: 1, from: 'guest' }));
  assert.equal(r.action, 'resign', '合法认输须路由为 resign');
  assert.equal(r.route.side, 'b', '认输方颜色由席位派生（黑）');
  // 双端落账：gs.resign + recordGame → 胜方/摘要一致
  assert.equal(host.gs.resign(r.route.side), true, '房主端认输落盘');
  host.ms.recordGame(host.gs, 'resigned', r.route.side);
  assert.equal(guest.gs.resign('b'), true, '客端本地认输落盘');
  guest.ms.recordGame(guest.gs, 'resigned', 'b');
  assert.equal(host.gs.status, 'resigned'); assert.equal(guest.gs.status, 'resigned');
  assert.equal(host.gs.winner, guest.gs.winner, '双端胜方一致');
  assert.equal(host.ms.digest(), guest.ms.digest(), '认输后双端战绩摘要一致');
  // score 帧：摘要一致 → score-ok；摘要分叉 → halt
  assert.equal(send(guest, encodeMatchWire({ t: 'score', digest: host.ms.digest(), gameIndex: 1, from: 'host' })).action,
    'score-ok', '摘要一致须 score-ok');
  const goodDigest = host.ms.digest();
  const badDigest = goodDigest.slice(0, -1) + (goodDigest.endsWith('0') ? '1' : '0');
  const bad = send(guest, encodeMatchWire({ t: 'score', digest: badDigest, gameIndex: 1, from: 'host' }));
  assert.equal(bad.action, 'halt', '摘要分叉必须 halt');
  // 观众：收房主快照 adopt 后局号/摘要与房主一致
  const rs = send(spec, encodeMatchWire({ t: 'session', s: host.ms.buildSnapshot(host.gs), from: 'host' }));
  assert.equal(rs.action, 'apply-snapshot', '观众收房主快照须 apply-snapshot');
  spec.ms.adoptSnapshot(rs.route.snapshot);
  assert.equal(spec.ms.gameIndex, host.ms.gameIndex, '观众 adopt 后局号一致');
  assert.equal(spec.ms.digest(), host.ms.digest(), '观众 adopt 后摘要与房主一致');
}

ok('象棋双端剧本·认输与 score：席位派生颜色 / 双端落账摘要一致 / score 回执 / 观众快照一致', () => runResignScenario());
okNeg('负样本：认输颜色采信帧内 side（不按席位派生）必须被拒', () => {
  const leaky = (w, c) => (w.t === 'resign')
    ? { kind: 'resign', side: w.side, fanout: false, exchangeScore: true }
    : planMatchWireRoute(w, c);
  assert.throws(() => runResignScenario(leaky), /伪造认输颜色必须忽略|认输方颜色由席位派生/);
});
okNeg('负样本：score 摘要不比对（分叉仍放行）必须被拒', () => {
  const leaky = (w, c) => (w.t === 'score') ? { kind: 'score-ok' } : planMatchWireRoute(w, c);
  assert.throws(() => runResignScenario(leaky), /摘要分叉必须 halt/);
});

/**
 * 悔棋共识全分支 + 重连/迟到观众快照 + 下一局/认输边界剧本
 * （可注入坏 router / 坏 normalize / 坏 consensus 做负样本）
 */
function runReconnectScenario(router = planMatchWireRoute, normalize = normalizeSnapshot, consensus = xiangqiUndoConsensus) {
  // A. 象棋悔棋共识全决策表
  const baseReq = {
    hasState: true, gameIndexOk: true, baseLen: 1, steps: 1, actions: [], pending: null,
    requester: 'guest', mySeat: 'host', executable: true, basisOk: true, approveOk: true, approveReason: ''
  };
  assert.equal(consensus.planRequest({ ...baseReq, requester: 'host', mySeat: 'host' }).kind, 'halt', '自己发来的悔棋请求须 halt');
  assert.equal(consensus.planRequest({ ...baseReq, pending: { requester: 'guest', baseLen: 1, steps: 1 } }).kind, 'ignore', '同请求重发须幂等忽略');
  const both = consensus.planRequest({ ...baseReq, mySeat: 'host', pending: { requester: 'host', baseLen: 1, steps: 1 } });
  assert.equal(both.kind, 'cancel-both', '双方同时请求须对称撤回');
  assert.match(String(both.toast), /双方同时请求/, '双方同时请求须提示已撤回');
  assert.equal(consensus.planRequest({ ...baseReq, mySeat: 'host', pending: { requester: 'other', baseLen: 1, steps: 1 } }).kind, 'nack', '已有他人请求须 nack');
  const basisBad = consensus.planRequest({ ...baseReq, basisOk: false });
  assert.equal(basisBad.kind, 'nack', '基准不符须 nack');
  assert.match(String(basisBad.toast), /时机与当前棋局不符/, '基准不符须提示时机不符');
  const approveNo = consensus.planRequest({ ...baseReq, approveOk: false, approveReason: '步数超限' });
  assert.equal(approveNo.kind, 'nack', '不可批准须 nack');
  assert.equal(approveNo.reason, '步数超限', 'nack 须带审批原因');
  assert.equal(consensus.planRequest({ ...baseReq, hasState: false }).kind, 'ignore', '无对局须忽略请求');
  assert.equal(consensus.planRequest({ ...baseReq, gameIndexOk: false }).kind, 'ignore', '上一局悔棋请求须忽略');
  const ackBase = { pending: { requester: 'host', baseLen: 1, steps: 1 }, mySeat: 'host', from: 'guest', peer: 'guest', baseLen: 1, steps: 1, actions: [], executable: true };
  assert.equal(consensus.planAck({ ...ackBase, pending: null }).kind, 'halt', '未请求的同意须 halt');
  assert.equal(consensus.planAck({ ...ackBase, from: 'host' }).kind, 'halt', '错误席位的同意须 halt');
  assert.equal(consensus.planAck({ ...ackBase, baseLen: 2 }).kind, 'halt', '基准不一致的同意须 halt');
  assert.equal(consensus.planAck({ ...ackBase, steps: 2 }).kind, 'halt', '步数不一致的同意须 halt');
  assert.equal(consensus.planAck(ackBase).kind, 'apply', '正确基准/步数/席位须 apply');

  // B. 重连快照：悔棋帧路由 / 双端快照校验 / 篡改拒绝 / 迟到观众 / next 边界 / 悔棋挂起期认输
  const host = makeEnd('host'), guest = makeEnd('guest'), late = makeEnd('spectator');
  const mv = generateLegalMoves(host.gs.board, 7, 7)[0];
  assert.ok(mv, '初始红炮须有合法着法');
  host.gs.move({ file: 7, rank: 7 }, { file: mv.file, rank: mv.rank });
  guest.gs.move({ file: 7, rank: 7 }, { file: mv.file, rank: mv.rank });
  const ctxFor = (ms, modeRole, extra = {}) => ({ ms, modeRole, halted: false, gameOver: false, undoPending: null, ...extra });

  // B1 悔棋帧（四类）路由为 handle-undo
  for (const t of ['undo-req', 'undo-ack', 'undo-nack', 'undo-cancel']) {
    const wire = decodeMatchWire(encodeMatchWire({ t, gameIndex: 1, baseLen: 1, steps: 1, from: 'guest' }));
    assert.equal(router(wire, ctxFor(host.ms, 'host')).kind, 'handle-undo', `悔棋帧 ${t} 须交处理器`);
  }

  // B2 局号匹配快照：路由 apply-snapshot；normalize 通过；restoreSnapshot 复原 FEN/行棋方
  const snap1 = host.ms.buildSnapshot(host.gs);
  const r1 = router({ t: 'session', s: snap1, from: 'host' }, ctxFor(guest.ms, 'guest'));
  assert.equal(r1.kind, 'apply-snapshot', '局号匹配的房主快照须 apply-snapshot');
  assert.equal(normalize(snap1)?.gameIndex, 1, '合法快照 normalize 须通过');
  const restored = guest.ms.restoreSnapshot(snap1);
  assert.equal(restored.ok, true, '快照重放复原须成功');
  assert.equal(restored.gs.board.toFen(), host.gs.board.toFen(), '复原棋盘 FEN 与房主一致');
  assert.equal(restored.gs.sideToMove, host.gs.sideToMove, '复原行棋方与房主一致');

  // B3 篡改拒绝：FEN 与 save 不一致 / 摘要篡改 → normalize null；restoreSnapshot 失败
  assert.equal(normalize({ ...snap1, fen: 'XXXXXXXX' }), null, '篡改 FEN 的快照须被归一化拒绝');
  const badDigest = snap1.scoreDigest.slice(0, -1) + (snap1.scoreDigest.endsWith('0') ? '1' : '0');
  assert.equal(normalize({ ...snap1, scoreDigest: badDigest }), null, '篡改摘要的快照须被归一化拒绝');
  assert.equal(guest.ms.restoreSnapshot({ ...snap1, scoreDigest: badDigest }).ok, false, '篡改摘要复原须失败');

  // B4 迟到观众：房主已第 3 局，观众仍是第 1 局 → 观众允许任意局号快照并 adopt
  host.ms.nextGame(); host.ms.nextGame();
  host.gs = new GameState();
  const snap3 = host.ms.buildSnapshot(host.gs);
  const rLate = router({ t: 'session', s: snap3, from: 'host' }, ctxFor(late.ms, 'spectator'));
  assert.equal(rLate.kind, 'apply-snapshot', '迟到观众收任意局号房主快照须 apply-snapshot');
  late.ms.adoptSnapshot(rLate.snapshot);
  assert.equal(late.ms.gameIndex, 3, '观众 adopt 后局号同步为 3');
  assert.equal(late.ms.redSeat(), host.ms.redSeat(), '观众 adopt 后执红一致');
  assert.equal(normalize(snap3)?.redSeat, late.ms.redSeat(), '快照 redSeat 与局号一致');
  const lateRestore = late.ms.restoreSnapshot(snap3);
  assert.equal(lateRestore.ok, true, '观众新局快照复原须成功');

  // B5 非观众局号不符 → toast 忽略
  const rMismatch = router({ t: 'session', s: snap3, from: 'host' }, ctxFor(guest.ms, 'guest'));
  assert.equal(rMismatch.kind, 'toast', '非观众局号不符快照须 toast 忽略');
  assert.match(rMismatch.toast.text, /重连快照局号不符/, '局号不符提示文案须保留');

  // B6 next 边界：局号跳跃 halt / moves 非空 halt / 非房主 ignore
  const guest2 = makeEnd('guest', 2);
  assert.equal(router({ t: 'next', s: snap3, from: 'host' }, ctxFor(guest.ms, 'guest')).kind, 'halt', '下一局局号不连续须 halt');
  const dirtyNext = { ...snap3, save: { ...snap3.save, moves: [{ from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 } }] } };
  assert.equal(router({ t: 'next', s: dirtyNext, from: 'host' }, ctxFor(guest2.ms, 'guest')).kind, 'halt', '下一局快照含历史走法须 halt');
  assert.equal(router({ t: 'next', s: snap3, from: 'guest' }, ctxFor(guest2.ms, 'guest')).kind, 'ignore', '非房主 next 须忽略');

  // B7 悔棋挂起期认输 → halt
  const rResignPending = router({ t: 'resign', side: 'b', gameIndex: 3, from: 'guest' },
    ctxFor(host.ms, 'host', { undoPending: { requester: 'host', baseLen: 0, steps: 1 } }));
  assert.equal(rResignPending.kind, 'halt', '悔棋挂起期间认输必须 halt');
  assert.match(rResignPending.reason, /悔棋请求期间收到认输/, '悔棋挂起期认输原因须明确');

  // B8 adoptSnapshot 执红不符须抛校验错
  assert.throws(() => late.ms.adoptSnapshot({ ...snap3, gameIndex: 2, redSeat: 'host' }),
    /执红座位|不一致/, '快照执红座位与局号不一致须拒绝 adopt');
}

ok('象棋双端剧本·悔棋全分支与重连快照：同时请求/基准不符/迟到观众/篡改拒绝/next 边界/挂起期认输', () => {
  runReconnectScenario();
});

okNeg('负样本：normalizeSnapshot 不校验摘要（篡改仍接受）必须被拒', () => {
  const leakyNormalize = (raw) => (raw && typeof raw === 'object' ? raw : null);
  assert.throws(() => runReconnectScenario(planMatchWireRoute, leakyNormalize), /篡改 FEN 的快照须被归一化拒绝|篡改摘要的快照须被归一化拒绝/);
});

okNeg('负样本：session 路由对非观众跳过局号校验（错局号也放行）必须被拒', () => {
  const leakyRouter = (w, c) => (w.t === 'session' && w.from === 'host')
    ? { kind: 'apply-snapshot', snapshot: w.s }
    : planMatchWireRoute(w, c);
  assert.throws(() => runReconnectScenario(leakyRouter), /非观众局号不符快照须 toast 忽略/);
});

okNeg('负样本：悔棋同意不校验基准（基准不一致仍 apply）必须被拒', () => {
  const leakyConsensus = {
    ...xiangqiUndoConsensus,
    planAck(i) {
      const p = i.pending;
      if (!p) return xiangqiUndoConsensus.planAck(i);
      return xiangqiUndoConsensus.planAck({ ...i, baseLen: p.baseLen, steps: p.steps });
    }
  };
  assert.throws(() => runReconnectScenario(planMatchWireRoute, normalizeSnapshot, leakyConsensus), /基准不一致的同意须 halt|步数不一致的同意须 halt/);
});

okNeg('负样本：悔棋请求忽略双方同时请求（不清挂起）必须被拒', () => {
  const leakyConsensus = {
    ...xiangqiUndoConsensus,
    planRequest(i) {
      if (i.pending && i.pending.requester === i.mySeat && i.requester !== i.mySeat) {
        return { kind: 'nack', reason: '已有悔棋请求' };
      }
      return xiangqiUndoConsensus.planRequest(i);
    }
  };
  assert.throws(() => runReconnectScenario(planMatchWireRoute, normalizeSnapshot, leakyConsensus), /双方同时请求须对称撤回/);
});

console.log(`\n[dual-xiangqi] PASS pos=${pos} neg=${neg}`);
