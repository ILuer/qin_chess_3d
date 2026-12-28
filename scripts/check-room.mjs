/**
 * check-room.mjs —— 房间邀请码链路门禁（L1）
 *
 * 覆盖：邀请码往返 / 默认建议 10 席但不限人数 / 关系域扩展位 /
 *       邀请码 → 加入请求 → 房主回执 → 双方 connected / 错房间拒绝。
 */
import assert from 'node:assert/strict';
import {
  createRoomInvite, decodeRoomInvite, createRoomId, roomIdOf,
  DEFAULT_ROOM_CAPACITY
} from '../src/net/room.ts';
import { SignalingSession, decodeSignalMessage, encodeSignalMessage, shouldHandleAutoFrame } from '../src/net/signaling.ts';
import { computeNetPhaseView } from '../src/ui/hud/netPhaseView.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

const HOST_UID = 'a'.repeat(32);
const SPEC_UID = 'b'.repeat(32);
const roomId = createRoomId(() => new Uint8Array(16).fill(7));
const invite = createRoomInvite({
  roomId,
  host: { uid: HOST_UID, uidShort: HOST_UID.slice(0, 8), nickname: '房主' },
  gameIndex: 1
});

console.log('── T-IM/ROOM · 房间邀请码门禁 ──');

ok('host createOffer 幂等：建局已生成 offer 后点快速房间重复调用返回同码、不抛 ILLEGAL_TRANSITION', () => {
  const host = new SignalingSession({ role: 'host', gameIndex: 1, nickname: '房主' });
  const first = host.createOffer('v=0 first');
  assert.equal(host.state, 'offerReady');
  // 用不同 sdp 重复请求：必须返回第一次的码，状态不迁移、不抛
  const second = host.createOffer('v=0 second-different-sdp');
  assert.equal(second, first, '重复 createOffer 返回同一份已缓存码');
  assert.equal(host.state, 'offerReady', '状态保持 offerReady');
  assert.equal(decodeSignalMessage(first).sdp, 'v=0 first', 'sdp 未被第二次覆盖');
});

ok('并发 createOffer：两次几乎同时调用仍只有一次真实 transition，返回同码', () => {
  const host = new SignalingSession({ role: 'host', gameIndex: 1 });
  const codes = [];
  let transitionEvents = 0;
  host.on('net:signaling-state', () => { transitionEvents++; });
  // 同步两次调用模拟并发（真实路径是两次 async netOffer 都 await 完 ICE 后进入）
  codes.push(host.createOffer('sdp-A'));
  codes.push(host.createOffer('sdp-B'));
  assert.equal(codes[0], codes[1]);
  assert.equal(transitionEvents, 1, '只发生一次状态迁移');
});

ok('负样本：guest 角色重复 createOffer 不被幂等掩盖（仍按各自状态机拒绝），证明幂等只针对 host offerReady', () => {
  const guest = new SignalingSession({ role: 'guest', gameIndex: 1 });
  // guest 没有 createOffer 的合法迁移；幂等守卫只在 host+offerReady 生效，这里不应误放行
  assert.throws(() => guest.createOffer('x'), /非法信令迁移/);
});

ok('无身份房主：host uid 缺省时生成临时 32hex uid，邀请码仍有效', () => {
  const code = createRoomInvite({
    roomId, host: { nickname: '无身份房主' }, gameIndex: 1
  });
  const v = decodeRoomInvite(code);
  assert.equal(v.roomId, roomId);
  assert.equal(/^[0-9a-f]{32}$/.test(v.host.uid), true, '临时 uid 是合法 32hex');
  assert.equal(v.host.uidShort, v.host.uid.slice(0, 8));
  assert.equal(v.host.nickname, '无身份房主');
});

ok('非法非空 uid 仍被拒（脏值不静默兜底）', () => {
  assert.throws(
    () => createRoomInvite({ roomId, host: { uid: 'not-a-uid' }, gameIndex: 1 }),
    /UID 非法/
  );
});

ok('邀请码往返：roomId / host uid / 默认建议 10 席 / scope=open', () => {
  const v = decodeRoomInvite(invite);
  assert.equal(v.roomId, roomId);
  assert.equal(v.host.uid, HOST_UID);
  assert.equal(v.host.uidShort, HOST_UID.slice(0, 8));
  assert.equal(v.capacity, DEFAULT_ROOM_CAPACITY);
  assert.equal(v.scope, 'open');
  assert.equal(roomIdOf(invite), roomId);
});

ok('容量只是建议：可写 99，不设硬上限', () => {
  const v = decodeRoomInvite(createRoomInvite({
    roomId, host: { uid: HOST_UID }, gameIndex: 1, capacity: 99
  }));
  assert.equal(v.capacity, 99);
});

ok('关系域扩展位保留：friends/group 可写入并读回', () => {
  const v = decodeRoomInvite(createRoomInvite({
    roomId, host: { uid: HOST_UID }, gameIndex: 1, scope: 'group',
    ext: { graph: { scope: 'group', groupId: 'grp-1', friendUids: [SPEC_UID] } }
  }));
  assert.equal(v.scope, 'group');
  assert.equal(v.ext.graph.groupId, 'grp-1');
});

ok('普通对局码不能冒充房间邀请码', () => {
  const legacy = encodeSignalMessage({
    v: 2, kind: 'offer', role: 'host', gameIndex: 1,
    nickname: '房主', sessionId: 's1', sdp: 'v=0'
  });
  assert.throws(() => decodeRoomInvite(legacy), /房间邀请码/);
});

function handshake(nth) {
  const specSid = `spec-${nth}`;
  const spectator = new SignalingSession({
    role: 'spectator', gameIndex: 1, nickname: `观众${nth}`,
    sessionId: specSid, roomId, uid: SPEC_UID
  });
  const host = new SignalingSession({
    role: 'host', gameIndex: 1, nickname: '房主',
    sessionId: specSid, roomId, uid: HOST_UID
  });
  const join = spectator.createJoinOffer('v=0 join');
  const joinMsg = decodeSignalMessage(join);
  assert.equal(joinMsg.kind, 'join');
  assert.equal(joinMsg.roomId, roomId);
  assert.equal(joinMsg.uid, SPEC_UID);

  host.acceptJoinOffer(join);
  const answer = host.createJoinAnswer('v=0 answer');
  const answerMsg = decodeSignalMessage(answer);
  assert.equal(answerMsg.kind, 'join-answer');
  assert.equal(answerMsg.roomId, roomId);
  assert.equal(answerMsg.sessionId, specSid, '回执一对一绑定到该观众');

  spectator.acceptJoinAnswer(answer);
  assert.equal(spectator.state, 'joinAnswerReceived');
  assert.equal(host.state, 'joinAnswerReady');
  spectator.markConnected();
  host.markConnected();
  assert.equal(spectator.state, 'connected');
  assert.equal(host.state, 'connected');
}

ok('三步握手：邀请码 → 加入请求 → 房主回执 → 双方 connected', () => {
  handshake(1);
});

ok('不设上限：第 11 位观众仍可完成握手（默认建议 10）', () => {
  for (let i = 0; i < 11; i++) handshake(i + 2);
});

ok('错房间加入请求被拒', () => {
  const spectator = new SignalingSession({
    role: 'spectator', gameIndex: 1, nickname: '观众',
    sessionId: 'spec-x', roomId: 'other-room', uid: SPEC_UID
  });
  const join = spectator.createJoinOffer('v=0 join');
  const host = new SignalingSession({
    role: 'host', gameIndex: 1, nickname: '房主', roomId, uid: HOST_UID
  });
  assert.throws(() => host.acceptJoinOffer(join), /房间不匹配/);
});

ok('UI 闭环：观众拿到回执有贴码框 + connect 按钮，发码区仍可复制加入请求', () => {
  const v = computeNetPhaseView('spectator-join-ready', { code: '', shareCode: 'JOIN' });
  assert.equal(v.buttonAction, 'connect', '主按钮必须走 connect 才能触发 netAcceptJoinAnswer');
  assert.equal(v.codeVisible, true, '贴码框必须可见，否则回执无处可贴');
  assert.equal(v.codeEditable, true);
  assert.equal(v.shareVisible, true, '发码区保留加入请求');
  assert.equal(v.shareCode, 'JOIN');
  assert.equal(v.copyVisible, true, '发码区复制按钮可见');
});

ok('UI 闭环：房主回执后可继续贴下一位加入请求（多人观战）', () => {
  const v = computeNetPhaseView('host-join-answer-ready', { code: '', shareCode: 'ANSWER' });
  assert.equal(v.buttonAction, 'join', '主按钮必须走 join 才能生成下一位回执');
  assert.equal(v.codeVisible, true, '贴码框必须可见才能连续接待');
  assert.equal(v.codeEditable, true);
  assert.equal(v.shareVisible, true);
  assert.equal(v.shareCode, 'ANSWER', '回执仍在发码区可复制');
  assert.equal(v.copyVisible, true);
});

ok('UI 闭环：公共信令自动握手阶段不弹贴码框（根治空浮层）', () => {
  const v = computeNetPhaseView('signal-connecting', { code: '', shareCode: '' });
  assert.equal(v.codeVisible, false, '信令模式不该有「待输入对局码」空框');
  assert.equal(v.modalVisible, false, '信令模式不该自动弹出对局码浮层');
  assert.equal(v.buttonAction, '', '无需用户点按钮');
  assert.equal(v.status.includes('自动连接'), true, '状态文字应说明正在自动连接');
});

// —— 公共信令自动帧状态门禁（根治 role=host state=idle action=acceptAnswer）——
const FRAME_SID = 'S1';
function frame(kind, sid = FRAME_SID, g = 1) {
  return { v: 2, kind, role: kind === 'answer' ? 'guest' : 'host', gameIndex: g,
    nickname: '', sessionId: sid, sdp: '' };
}

ok('门禁负样本：host 在 idle 收到 answer 必须丢弃（用户日志的确切报错）', () => {
  assert.equal(shouldHandleAutoFrame(frame('answer'), 'host', 'idle', FRAME_SID, 1), false);
  assert.equal(shouldHandleAutoFrame(frame('answer'), 'host', 'offerReady', FRAME_SID, 1), true);
});

ok('门禁负样本：异会话 / 异局号的残留帧必须丢弃', () => {
  assert.equal(shouldHandleAutoFrame(frame('answer', 'OTHER'), 'host', 'offerReady', FRAME_SID, 1), false);
  assert.equal(shouldHandleAutoFrame(frame('answer', FRAME_SID, 2), 'host', 'offerReady', FRAME_SID, 1), false);
  assert.equal(shouldHandleAutoFrame(frame('offer', FRAME_SID, 1), 'guest', 'idle', FRAME_SID, 1), true);
});

ok('门禁负样本：guest 已收过 offer 后重复 offer 丢弃', () => {
  assert.equal(shouldHandleAutoFrame(frame('offer'), 'guest', 'offerReceived', FRAME_SID, 1), false);
  assert.equal(shouldHandleAutoFrame(frame('offer'), 'guest', 'answerReady', FRAME_SID, 1), false);
});

ok('门禁：房主不处理 offer / 客人不处理 answer（角色错配）', () => {
  assert.equal(shouldHandleAutoFrame(frame('offer'), 'host', 'idle', FRAME_SID, 1), false);
  assert.equal(shouldHandleAutoFrame(frame('answer'), 'guest', 'idle', FRAME_SID, 1), false);
});

// —— 实测回归：客人 idle 时本地 sid 是随机值，首帧 offer 必须受理 ——
ok('门禁：guest idle 收到不同 sid 的 offer 必须受理（实测丢弃根因）', () => {
  const hostOffer = frame('offer', 'b3a063fc-11d8-45db-a5ab-ecf408f6308c', 1);
  // 客人建局时自己生成随机 sid；acceptOffer 才继承房主 sid/g。
  assert.equal(shouldHandleAutoFrame(hostOffer, 'guest', 'idle', 'guest-local-random-sid', 1), true);
  // 已收过 offer 的重复帧仍要丢弃，避免 answer 二次生成打崩状态机。
  assert.equal(shouldHandleAutoFrame(hostOffer, 'guest', 'offerReceived', 'b3a063fc-11d8-45db-a5ab-ecf408f6308c', 1), false);
  // host 的 answer 仍严格配对，异会话/异局号不放松。
  assert.equal(shouldHandleAutoFrame(frame('answer', 'b3a063fc-11d8-45db-a5ab-ecf408f6308c'), 'host', 'offerReady', 'b3a063fc-11d8-45db-a5ab-ecf408f6308c', 1), true);
  assert.equal(shouldHandleAutoFrame(frame('answer', 'OTHER'), 'host', 'offerReady', FRAME_SID, 1), false);
});

ok('门禁：观战 join 按房间号配对；join-answer 一对一绑定（房间 + 会话 sid + 已发加入请求）', () => {
  const join = { ...frame('join', 'spectator-random-sid', 1), role: 'spectator', roomId: 'R1' };
  const joinAnswer = { ...frame('join-answer', 'spectator-random-sid', 1), roomId: 'R1' };
  assert.equal(shouldHandleAutoFrame(join, 'host', 'connected', FRAME_SID, 1, 'R1'), true);
  assert.equal(shouldHandleAutoFrame(join, 'host', 'connected', FRAME_SID, 1, 'R2'), false);
  // 正常路径：观众已发加入请求（joinOfferReady）且回执 sid 匹配
  assert.equal(shouldHandleAutoFrame(joinAnswer, 'spectator', 'joinOfferReady', 'spectator-random-sid', 1, 'R1'), true);
  // 错房间
  assert.equal(shouldHandleAutoFrame(joinAnswer, 'spectator', 'joinOfferReady', 'spectator-random-sid', 1, 'R2'), false);
  // 多观众并存：B 收到 A 的回执（sid 不同）必须丢弃，避免误用他人 answer
  assert.equal(shouldHandleAutoFrame(joinAnswer, 'spectator', 'joinOfferReady', 'other-spectator-sid', 1, 'R1'), false);
  // 未发加入请求（idle）时的回执是旧帧/乱序帧，丢弃
  assert.equal(shouldHandleAutoFrame(joinAnswer, 'spectator', 'idle', 'spectator-random-sid', 1, 'R1'), false);
  // 已收过回执后的重复投递丢弃
  assert.equal(shouldHandleAutoFrame(joinAnswer, 'spectator', 'joinAnswerReceived', 'spectator-random-sid', 1, 'R1'), false);
});

ok('重连：guest/spectator 在 disconnected/failed 状态仍可受理新房主的 offer', () => {
  for (const st of ['disconnected', 'failed']) {
    assert.equal(shouldHandleAutoFrame(frame('offer'), 'guest', st, 'any-sid', 1), true, `guest ${st} 应受理 offer`);
    assert.equal(shouldHandleAutoFrame(frame('offer'), 'spectator', st, 'any-sid', 1), true, `spectator ${st} 应受理 offer`);
  }
  // 已进入握手后（offerReceived/answerReady/joinOfferReady）的重复 offer 仍必须丢弃
  assert.equal(shouldHandleAutoFrame(frame('offer'), 'guest', 'offerReceived', 'any-sid', 1), false);
  assert.equal(shouldHandleAutoFrame(frame('offer'), 'guest', 'answerReady', 'any-sid', 1), false);
  // 状态机层同样放行 disconnected/failed → acceptOffer（与门禁口径一致）
  const offerCode = (sid) => encodeSignalMessage({
    v: 2, kind: 'offer', role: 'host', gameIndex: 1, nickname: '房主', sessionId: sid, sdp: 'v=0'
  });
  const g = new SignalingSession({ role: 'guest', gameIndex: 1 });
  g.acceptOffer(offerCode('S1'));
  g.createAnswer('v=0 a');
  g.markConnected();
  g.drop();
  assert.equal(g.state, 'disconnected');
  assert.equal(shouldHandleAutoFrame(frame('offer', 'S2', 1), 'guest', g.state, g.sessionId, 1), true);
  g.acceptOffer(offerCode('S2'));
  assert.equal(g.state, 'offerReceived');
});

console.log(`\nROOM: ${pass} passed`);
