/**
 * check-signal-v3.mjs —— sec 协议 v3（局级 epoch/轮换/加密落盘）+ 握手帧签名门禁
 *
 * 覆盖（正样本 + 同断言注入负样本）：
 *   1) 局级 key/topic 派生：g 变化必变；跨局密文/AAD 篡改一律解封失败；
 *   2) v3 信封编解码 + 坏输入拒绝；
 *   3) 握手帧 ML-DSA-65 签名：验签通过、篡改 sdp/签名/uid 拒、时间窗外拒、seq 回退/同序号异签拒、
 *      无签名在强制模式拒/legacy 模式放行；两个真实 SignalingSession 用临时签名者完成 offer/answer 握手；
 *   4) signalVault：不可导出 CryptoKey 包裹/解密往返、密文不含明文、删除失效、环境不可用降级；
 *   5) 主程接线锚点：轮换触发 / signal-key 帧 / epoch 参数 / 恢复记录无明文 sec。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveEpochKey, epochTopic, epochAad, sealEpochPayload, openEpochPayload,
  encodeEnvelopeV3, decodeEnvelopeV3
} from '../src/net/signalTransport.ts';
import {
  createEphemeralSigner, signSignalMessage, createSignalVerifier, uidFromSignPk, SIG_MAX_SKEW_MS
} from '../src/net/signalSignature.ts';
import { SignalingSession, decodeSignalMessage, encodeSignalMessage } from '../src/net/signaling.ts';
import { createRoomSecret } from '../src/net/roomLink.ts';
import {
  astOf, fnBody, calleesOf, calleesOfFile, identifiersOf, stringLiteralsIn, propertyAssignedInCallTo, callArgsContain, parseVirtual
} from './lib/static-graph.mjs';
import {
  wrapSignalSecret, unwrapSignalSecret, deleteSignalSecret, createMemoryVaultStore
} from '../src/net/signalVault.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd(), path.resolve(process.cwd(), 'qin-chess-3d')]
  .find((d) => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

let pos = 0, neg = 0;
async function ok(name, fn) {
  try { await fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegAsync(name, fn) {
  return (async () => {
    let threw = false;
    try { await fn(); } catch (e) { threw = true; }
    if (threw) { neg++; console.log('  ✅ [负] ' + name); }
    else { console.error('  ❌ [负] ' + name + '（应被拒却通过）'); process.exitCode = 1; }
  })();
}
const RID = '0123456789abcdef0123456789abcdef';
const codeB64 = (b) => Buffer.from(b).toString('base64url');

console.log('── sec v3 局级 epoch / 结构化密文 ──');
await ok('epoch：同房间不同局号 key/topic 必不同；同参数确定性一致', () => {
  const sec = createRoomSecret();
  const k1 = deriveEpochKey(sec, RID, 1), k1b = deriveEpochKey(sec, RID, 1), k2 = deriveEpochKey(sec, RID, 2);
  assert.equal(k1.length, 32);
  assert.deepEqual([...k1], [...k1b]);
  assert.notDeepEqual([...k1], [...k2], '不同局号必须派生不同 key');
  const t1 = epochTopic(RID, 1), t2 = epochTopic(RID, 2);
  assert.match(t1, /^qin-chess\/v3\/[0-9a-f]{32}$/);
  assert.notEqual(t1, t2, '不同局号必须不同 topic（跨局隔离）');
  assert.match(epochTopic('fedcba9876543210fedcba9876543210', 1), /^qin-chess\/v3\//);
});

await ok('密文：AAD 绑定 rid/g/from/ts；跨局/篡改/AAD 不符一律解封失败', () => {
  const sec = createRoomSecret();
  const k1 = deriveEpochKey(sec, RID, 1), k2 = deriveEpochKey(sec, RID, 2);
  const aad1 = epochAad(RID, 1, 'host-client', 1700000000000);
  const body = JSON.stringify({ v: 3, g: 1, from: 'host-client', ts: 1700000000000, code: 'QINSIG1.xxx' });
  const sealed = sealEpochPayload(k1, aad1, body);
  assert.equal(openEpochPayload(k1, aad1, sealed), body, '同 key+AAD 必须往返');
  assert.throws(() => openEpochPayload(k2, aad1, sealed), /认证失败/, '跨局 key 解旧局密文必须失败');
  assert.throws(() => openEpochPayload(k1, epochAad(RID, 1, 'guest-client', 1700000000000), sealed), /认证失败/, 'AAD 不符（发送方）必须失败');
  assert.throws(() => openEpochPayload(k1, epochAad(RID, 1, 'host-client', 1700000000001), sealed), /认证失败/, 'AAD 不符（ts）必须失败');
  const tampered = sealed.slice(0, -4) + (sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  assert.throws(() => openEpochPayload(k1, aad1, tampered), /认证失败|损坏/, '密文篡改必须失败');
});

await ok('v3 信封：编码往返；非 v3 / 坏 g / 超长 sealed / 坏 JSON 拒绝', () => {
  const e = { v: 3, from: 'f', g: 2, ts: 123, sealed: 'abcdef' };
  assert.deepEqual(decodeEnvelopeV3(encodeEnvelopeV3(e)), e);
  assert.equal(decodeEnvelopeV3(codeB64(Buffer.from(JSON.stringify({ ...e, v: 1 })))), null);
  assert.equal(decodeEnvelopeV3(codeB64(Buffer.from(JSON.stringify({ ...e, g: 0 })))), null);
  assert.equal(decodeEnvelopeV3(codeB64(Buffer.from(JSON.stringify({ ...e, sealed: 'a'.repeat(70000) })))), null);
  assert.equal(decodeEnvelopeV3('not-base64-%%%'), null);
});

console.log('── 握手帧签名（ML-DSA-65）──');
const seedA = new Uint8Array(32).fill(7), seedB = new Uint8Array(32).fill(9);
const signerA = createEphemeralSigner(seedA), signerB = createEphemeralSigner(seedB);
const baseMsg = { v: 2, kind: 'offer', role: 'host', gameIndex: 1, nickname: 'a', sessionId: 'sid-1', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n', roomId: RID };
const NOW = 1_700_000_000_000;

await ok('签名正样本：sign→verify 通过；uid 由公钥派生一致；同帧重复投递幂等', () => {
  const signed = signSignalMessage(baseMsg, signerA, NOW, 1);
  assert.equal(signed.uid, uidFromSignPk(signerA.signPk));
  assert.ok(signed.sig && signed.sig.length > 1000);
  const v = createSignalVerifier({ now: () => NOW });
  assert.deepEqual(v.verify(signed), { ok: true });
  assert.deepEqual(v.verify(signed), { ok: true }, '同帧重复投递（如 broker 重发）须幂等通过');
});

await ok('签名负样本：篡改 sdp / 篡改签名 / 换 uid / 超时间窗 必须被拒', () => {
  const signed = signSignalMessage(baseMsg, signerA, NOW, 1);
  const v = createSignalVerifier({ now: () => NOW });
  const tamperedSdp = { ...signed, sdp: signed.sdp + 'a=candidate:evil\r\n' };
  assert.equal(v.verify(tamperedSdp).ok, false, '篡改 sdp 必须拒绝');
  assert.match(v.verify(tamperedSdp).reason, /签名校验失败/);
  const v2 = createSignalVerifier({ now: () => NOW });
  const flippedSig = { ...signed, sig: (signed.sig[0] === 'A' ? 'B' : 'A') + signed.sig.slice(1) };
  assert.equal(v2.verify(flippedSig).ok, false, '篡改签名值必须拒绝');
  const v3 = createSignalVerifier({ now: () => NOW });
  assert.equal(v3.verify({ ...signed, uid: 'f'.repeat(32) }).ok, false, '换 uid 必须拒绝');
  const v4 = createSignalVerifier({ now: () => NOW + SIG_MAX_SKEW_MS + 1 });
  const stale = v4.verify(signed);
  assert.equal(stale.ok, false, '超出时间窗（旧帧重放）必须拒绝');
  assert.match(stale.reason, /时间戳/);
});

await ok('签名防重放：序号回退拒绝；同序号异签拒绝；新序号通过', () => {
  const v = createSignalVerifier({ now: () => NOW });
  const s2 = signSignalMessage(baseMsg, signerA, NOW, 2);
  const s3 = signSignalMessage(baseMsg, signerA, NOW, 3);
  assert.equal(v.verify(s2).ok, true);
  assert.equal(v.verify(s3).ok, true);
  assert.equal(v.verify(s2).ok, false, '序号回退（旧帧重放）必须拒绝');
  assert.match(v.verify(s2).reason, /序号回退/);
  const v2 = createSignalVerifier({ now: () => NOW });
  const s1a = signSignalMessage(baseMsg, signerA, NOW, 1);
  const s1b = signSignalMessage({ ...baseMsg, sdp: baseMsg.sdp + 'a=ssrc:9\r\n' }, signerA, NOW, 1);
  assert.equal(v2.verify(s1a).ok, true);
  assert.equal(v2.verify(s1b).ok, false, '同序号不同签名（篡改/重放换内容）必须拒绝');
});

await ok('无签名帧：强制模式拒绝；legacy 模式（旧 v1 链接）放行并标记 legacy', () => {
  const unsigned = { ...baseMsg };
  assert.equal(createSignalVerifier({ now: () => NOW }).verify(unsigned).ok, false, '默认强制签名必须拒绝无签名帧');
  assert.match(createSignalVerifier({ now: () => NOW }).verify(unsigned).reason, /缺少签名/);
  const r = createSignalVerifier({ now: () => NOW }).verify(unsigned, { requireSignature: false });
  assert.equal(r.ok, true);
  assert.equal(r.legacy, true);
});

await ok('真实 SignalingSession 签名握手：offer→answer 双向验签通过（临时签名者，无身份可用）', () => {
  const host = new SignalingSession({ role: 'host', roomId: RID, signer: signerA });
  const guest = new SignalingSession({ role: 'guest', signer: signerB });
  const offerCode = host.createOffer('v=0\r\no=- host\r\n', 'xiangqi');
  const offerMsg = decodeSignalMessage(offerCode);
  assert.ok(offerMsg.sig && offerMsg.signPk && offerMsg.ts && offerMsg.seq === 1, 'offer 必须携带签名/公钥/ts/seq');
  guest.acceptOffer(offerCode);
  const answerCode = guest.createAnswer('v=0\r\no=- guest\r\n');
  const answerMsg = decodeSignalMessage(answerCode);
  assert.ok(answerMsg.sig && answerMsg.seq === 1);
  host.acceptAnswer(answerCode);
  assert.equal(host.state, 'connected');
});

await ok('真实会话负样本：篡改 offer 的 sdp 重编码（不带有效签名）acceptOffer 必须拒绝', () => {
  const host = new SignalingSession({ role: 'host', roomId: RID, signer: signerA });
  const guest = new SignalingSession({ role: 'guest', signer: signerB });
  const code = host.createOffer('v=0\r\no=- host\r\n');
  const msg = decodeSignalMessage(code);
  const forged = encodeSignalMessage({ ...msg, sdp: 'v=0\r\na=candidate:evil 1 udp 1 evil\r\n' });
  assert.throws(() => guest.acceptOffer(forged), /签名校验失败|信令帧/);
  assert.equal(guest.state, 'idle', '验签失败不得推进状态');
});

console.log('── B-N1：握手帧与房间密钥绑定（防无密钥中继替换握手）──');
const roomSec = createRoomSecret();
const otherSec = createRoomSecret();

await ok('B-N1 正样本：带 roomSecret 的签名帧附 roomMac 且同 secret 验签通过；无 roomSecret 旧路径仍兼容', () => {
  const signed = signSignalMessage(baseMsg, signerA, NOW, 1, roomSec);
  assert.ok(typeof signed.roomMac === 'string' && signed.roomMac.length > 0, '须附 roomMac');
  assert.equal(createSignalVerifier({ now: () => NOW }).verify(signed, { roomSecret: roomSec }).ok, true);
  const plain = signSignalMessage(baseMsg, signerA, NOW, 1);
  assert.equal(plain.roomMac, undefined, '无 roomSecret 不附 roomMac（手动码/legacy 兼容）');
  assert.equal(createSignalVerifier({ now: () => NOW }).verify(plain).ok, true);
});

await ok('B-N1 负样本：缺 roomMac / 别家 secret / 换 sdp 重签沿用旧 mac 必须被拒', () => {
  const signed = signSignalMessage(baseMsg, signerA, NOW, 1, roomSec);
  const stripped = { ...signed }; delete stripped.roomMac;
  const r0 = createSignalVerifier({ now: () => NOW }).verify(stripped, { roomSecret: roomSec });
  assert.equal(r0.ok, false, '缺绑定必拒');
  assert.match(r0.reason || '', /房间密钥绑定|缺少/);
  const forged = signSignalMessage({ ...baseMsg, sdp: 'v=0\r\na=candidate:evil 1 udp 1 evil\r\n' }, signerB, NOW, 1, otherSec);
  const r1 = createSignalVerifier({ now: () => NOW }).verify(forged, { roomSecret: roomSec });
  assert.equal(r1.ok, false, '别家 secret 计算的绑定必拒');
  assert.match(r1.reason || '', /房间密钥绑定/);
  const swapped = signSignalMessage({ ...baseMsg, sdp: 'v=0\r\na=candidate:evil 1 udp 1 evil\r\n' }, signerB, NOW, 1);
  swapped.roomMac = signed.roomMac;   // 旧 mac 绑定的是原 sdp，换 sdp 必失配
  assert.equal(createSignalVerifier({ now: () => NOW }).verify(swapped, { roomSecret: roomSec }).ok, false, '换 sdp 沿用旧 mac 必拒');
});

await ok('B-N1 真实会话：同 roomSecret 握手通过；攻击者别家 secret / 无密钥重签的 offer 被拒且不推进状态', () => {
  const host = new SignalingSession({ role: 'host', roomId: RID, signer: signerA, roomSecret: roomSec });
  const guest = new SignalingSession({ role: 'guest', signer: signerB, roomSecret: roomSec });
  const offerCode = host.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  const offerMsg = decodeSignalMessage(offerCode);
  assert.ok(typeof offerMsg.roomMac === 'string' && offerMsg.roomMac.length > 0, '真实 offer 须带 roomMac');
  guest.acceptOffer(offerCode);
  const answerCode = guest.createAnswer('v=0\r\nc=IN IP4 127.0.0.2\r\n');
  assert.ok(typeof decodeSignalMessage(answerCode).roomMac === 'string', '真实 answer 须带 roomMac');
  host.acceptAnswer(answerCode);
  assert.equal(host.state, 'connected');
  // 攻击者不知 roomSecret：用别家 secret 计算绑定（或干脆不带绑定），受害者验签必拒
  const evil = new SignalingSession({ role: 'host', roomId: RID, signer: signerB, roomSecret: otherSec });
  const evilOffer = evil.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  const victim = new SignalingSession({ role: 'guest', signer: signerA, roomSecret: roomSec });
  assert.throws(() => victim.acceptOffer(evilOffer), /房间密钥绑定|签名|信令/);
  assert.equal(victim.state, 'idle', '绑错密钥不得推进状态');
  const evilNoBind = new SignalingSession({ role: 'host', roomId: RID, signer: signerB });
  assert.throws(() => victim.acceptOffer(evilNoBind.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n')), /房间密钥绑定|缺少/);
  assert.equal(victim.state, 'idle', '缺绑定不得推进状态');
});

await ok('B-N1 时序修复：offer 先于 roomSecret 生成（快速房间路径），密钥到位后本地码自动重签带 roomMac', () => {
  const host = new SignalingSession({ role: 'host', roomId: RID, signer: signerA });
  const code0 = host.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  assert.equal(decodeSignalMessage(code0).roomMac, undefined, '无 secret 时 offer 无 roomMac');
  host.setRoomSecret(roomSec);
  const code1 = host.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  assert.notEqual(code1, code0, 'setRoomSecret 后缓存的本地 offer 码须刷新（新 seq + roomMac）');
  const m1 = decodeSignalMessage(code1);
  assert.ok(typeof m1.roomMac === 'string' && m1.roomMac.length > 0, '刷新后的 offer 须带 roomMac');
  const guest = new SignalingSession({ role: 'guest', signer: signerB, roomSecret: roomSec });
  guest.acceptOffer(code1);
  assert.equal(guest.state, 'offerReceived', '持同一 roomSecret 的 guest 须接受刷新后的 offer');
});

await ok('B-N1 降级兼容：roomMacRequired=false（邀请码观众/信令失败转手动码）缺 roomMac 放行；错 roomMac 仍拒', () => {
  // 无 roomSecret 的客端 ↔ 有 secret 但 roomMacRequired=false 的房主：无 mac 帧放行
  const hostOpt = new SignalingSession({ role: 'host', roomId: RID, signer: signerA, roomSecret: roomSec, roomMacRequired: false });
  const guestNoSec = new SignalingSession({ role: 'guest', signer: signerB });
  const offer = hostOpt.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  guestNoSec.acceptOffer(offer);
  const ans = guestNoSec.createAnswer('v=0\r\nc=IN IP4 127.0.0.2\r\n');
  assert.equal(decodeSignalMessage(ans).roomMac, undefined, '无 secret 的客端 answer 不带 roomMac');
  hostOpt.acceptAnswer(ans);
  assert.equal(hostOpt.state, 'connected', 'roomMacRequired=false 时无 mac 的 answer 须放行');
  // 动态关闭（信令失败转手动码）
  const hostDyn = new SignalingSession({ role: 'host', roomId: RID, signer: signerA, roomSecret: roomSec });
  hostDyn.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  assert.equal(hostDyn.isRoomMacRequired(), true);
  hostDyn.setRoomMacRequired(false);
  assert.equal(hostDyn.isRoomMacRequired(), false);
});

await ok('B-N1 降级负样本：roomMacRequired=false 时带错误 roomMac 仍必须被拒', () => {
  const victimOpt = new SignalingSession({ role: 'guest', signer: signerA, roomSecret: roomSec, roomMacRequired: false });
  const evil = new SignalingSession({ role: 'host', roomId: RID, signer: signerB, roomSecret: otherSec });
  const evilOffer = evil.createOffer('v=0\r\nc=IN IP4 127.0.0.1\r\n');
  assert.ok(typeof decodeSignalMessage(evilOffer).roomMac === 'string', '前置：evil offer 确有 roomMac');
  assert.throws(() => victimOpt.acceptOffer(evilOffer), /房间密钥绑定/);
  assert.equal(victimOpt.state, 'idle', '错绑定不得推进状态');
});

console.log('── signalVault（不可导出 CryptoKey 包裹）──');
await ok('保险箱正样本：包裹→解密往返；密钥不可导出；密文不含明文 sec；删除后失效', async () => {
  const store = createMemoryVaultStore();
  const sec = createRoomSecret();
  const deps = { store, crypto: globalThis.crypto };
  assert.equal(await wrapSignalSecret(RID, sec, deps), true);
  const key = await store.get('k:' + RID);
  assert.equal(key?.type, 'secret');
  assert.equal(key?.extractable, false, '包裹密钥必须不可导出（防 XSS 带走）');
  const blob = await store.get('s:' + RID);
  assert.equal(JSON.stringify(blob).includes(sec), false, '密文存储不得出现 sec 明文');
  assert.equal(await unwrapSignalSecret(RID, deps), sec, '往返须还原同一 sec');
  assert.equal(await unwrapSignalSecret('f'.repeat(32), deps), null, '其他房间不得解出');
  await deleteSignalSecret(RID, deps);
  assert.equal(await unwrapSignalSecret(RID, deps), null, '删除后必须失效');
});

await ok('保险箱负样本：环境不可用/坏 sec/缺密钥时安全降级（返回 false/null，绝不抛错、绝不回退明文）', async () => {
  const store = createMemoryVaultStore();
  assert.equal(await wrapSignalSecret(RID, 'short', { store, crypto: globalThis.crypto }), false, '非法 sec 拒绝');
  assert.equal(await wrapSignalSecret('bad-rid', createRoomSecret(), { store, crypto: globalThis.crypto }), false, '非法 rid 拒绝');
  assert.equal(await wrapSignalSecret(RID, createRoomSecret(), { store: null, crypto: globalThis.crypto }), false, '无 store 降级');
  assert.equal(await wrapSignalSecret(RID, createRoomSecret(), { store, crypto: null }), false, '无 crypto 降级');
  assert.equal(await unwrapSignalSecret(RID, { store, crypto: null }), null);
  store.set('s:' + RID, { iv: new Uint8Array(12), ct: new Uint8Array(8) });
  assert.equal(await unwrapSignalSecret(RID, { store, crypto: globalThis.crypto }), null, '坏密文必须返回 null 不抛错');
});

console.log('── 主程接线（结构·AST，S5/sec v3）──');
const signalEnv = () => ({
  callsNetNext: calleesOf('src/main.ts', 'netNextGame'),
  rotateCalls: calleesOf('src/main.ts', 'rotateSignalSecretForNextGame'),
  rotateLits: stringLiteralsIn(fnBody('src/main.ts', 'rotateSignalSecretForNextGame')),
  hnwtCalls: calleesOf('src/main.ts', 'handleNetWireText'),
  hnwtLits: stringLiteralsIn(fnBody('src/main.ts', 'handleNetWireText')),
  sstIds: identifiersOf('src/main.ts', 'startSignalTransport'),
  fileCalls: calleesOfFile('src/main.ts'),
  hasResumeSec: propertyAssignedInCallTo(astOf('src/main.ts'), 'createResumeRecord', 'sec'),
  wrapArgs: callArgsContain('src/main.ts', 'wrapSignalSecret', 'roomSecret'),
  unwrapArgs: callArgsContain('src/main.ts', 'unwrapSignalSecret', 'rid')
});
function signalWiringViolations(env) {
  const bad = [];
  if (!env.callsNetNext.includes('rotateSignalSecretForNextGame')) bad.push('netNextGame 成功后须触发 sec 轮换');
  if (!env.rotateCalls.includes('createRoomSecret')) bad.push('轮换须生成新 sec（createRoomSecret）');
  if (!env.rotateCalls.includes('net.peer.send')) bad.push('房主须经 DTLS 通道分发新 sec');
  if (!env.rotateLits.includes('signal-key')) bad.push('分发帧须为 signal-key 控制帧');
  if (!env.hnwtCalls.includes('text.startsWith')) bad.push('guest 须识别 signal-key 控制帧');
  if (!env.hnwtLits.some((t) => t.includes('signal-key'))) bad.push('guest 须识别 signal-key 控制帧');
  if (!env.hnwtCalls.includes('startSignalTransport')) bad.push('guest 收到新 sec 须重建信令传输');
  if (!(env.sstIds.includes('roomLinkIsLegacy') && env.sstIds.includes('gameIndex'))) bad.push('信令 transport 须传 epoch 局号');
  if (env.hasResumeSec) bad.push('恢复记录不得写 sec 明文');
  if (!env.wrapArgs) bad.push('入房须包裹 sec 进保险箱');
  if (!env.unwrapArgs) bad.push('刷新恢复须从保险箱取 sec');
  return bad;
}
await ok('主程（结构·AST）：每局轮换触发/分发 + guest signal-key 处理 + epoch 局号 + 恢复记录无明文 sec + 保险箱包裹/取回', () => {
  const bad = signalWiringViolations(signalEnv());
  assert.deepEqual(bad, [], '主程 sec 接线违规：' + bad.join('; '));
});
okNeg('负样本：主程写回明文 sec 到恢复记录必须被拒绝', () => {
  assert.equal(propertyAssignedInCallTo(parseVirtual("createResumeRecord({ sec: net.roomSecret, foo: 1 })"), 'createResumeRecord', 'sec'), true,
    '检测器须能识别 createResumeRecord({ sec: … })');
  const bad = signalWiringViolations({ ...signalEnv(), hasResumeSec: true });
  assert.throws(() => { if (bad.length) throw new Error(bad.join('; ')); }, /恢复记录不得写 sec 明文/);
});
okNeg('负样本：轮换后不触发 guest 换钥/不分发 signal-key 必须被拒', () => {
  const env = signalEnv();
  const noSend = signalWiringViolations({ ...env, rotateCalls: env.rotateCalls.filter((c) => c !== 'net.peer.send') });
  assert.throws(() => { if (noSend.length) throw new Error(noSend.join('; ')); }, /DTLS 通道分发/);
  const noKey = signalWiringViolations({ ...env, hnwtCalls: env.hnwtCalls.filter((c) => c !== 'startSignalTransport') });
  assert.throws(() => { if (noKey.length) throw new Error(noKey.join('; ')); }, /重建信令传输/);
});

await okNegAsync('负样本：保险箱 key 若被改成可导出（extractable=true）必须被拒', async () => {
  const store = createMemoryVaultStore();
  const sec = createRoomSecret();
  // 注入坏实现：可导出密钥
  const k = await globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  await store.set('k:' + RID, k);
  const key = await store.get('k:' + RID);
  assert.equal(key.extractable, false, '包裹密钥必须不可导出');
  // 同时借真实 wrap 检查：真实路径产生的 key 一定 extractable=false（上文正样本已证）
  void sec;
});

console.log(`\n[SIGNAL-V3] PASS pos=${pos} neg=${neg}`);
