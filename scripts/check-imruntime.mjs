/**
 * check-imruntime.mjs —— A6 / 北极星 ② 第一步门禁：ImRuntime 隔离与行为断言
 *
 * 覆盖：
 *   1) 静态隔离：src/im/imRuntime.ts 不得 import main.ts / gameState / flipRuntime / three，不得碰 DOM；
 *   2) 会话工厂：createMainSession / createSpectatorSession 是唯一 new ChatSession 入口（main.ts 零 new ChatSession）；
 *   3) 身份注入：installIdentity 写身份根 + 按 uid 分片 + 续接已存在主会话；clearIdentity 清空；
 *   4) canSpeak() 注入：游戏侧回调驱动 chatGateCtx().inInterGame（IM 不读 gameOver）；
 *   5) conversationId 与 gameIndex 解耦（direct:<peerUid>）；
 *   6) sendWires：经注入 transport 发送；失败的非握手 chat 帧入 outbox，握手帧不入；
 *   7) 注入式负样本：坏 transport（抛错）/ 坏隔离文件 / main 回流 net.identity 必须被同一判据拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImRuntime } from '../src/im/imRuntime.ts';
import { moduleSpecifiers, identifiersOfFile, calleesOfFile, memberAccessesOfFile, varInitCallee } from './lib/static-graph.mjs';
import { createChatBridge } from '../src/im/chatBridge.ts';
import { encodeChatWire } from '../src/net/chat.ts';
import { directConversationId } from '../src/im/conversationModel.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd()].find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log(`  ✓ [pos] ${name}`); }
  catch (e) { console.error(`  ✗ [pos] ${name}\n    ${e.message}`); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
  catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const HEXA = 'a'.repeat(32);
const HEXB = 'b'.repeat(32);
const chatWire = (over = {}) => encodeChatWire({
  v: 1, t: 'chat', from: 'host', uid: HEXA, nick: '房主', seq: 3, gameIndex: 1, ts: 1700000000000, ct: 'AQID', ...over
});

/** 1) 静态隔离判据（结构·AST）：输入模块说明符 + 标识符集合，输出违规项（可注入负样本） */
function isolationViolations(spec, idents) {
  const bad = [];
  for (const s of [...(spec.static || []), ...(spec.dynamic || [])]) {
    if (/(^|\/)main\.ts$/.test(s)) bad.push('import main.ts');
    if (/gameState/.test(s)) bad.push('import gameState');
    if (/flipRuntime/.test(s)) bad.push('import flipRuntime');
    if (/^three(\/|$)/.test(s)) bad.push('import three');
  }
  for (const name of ['document', 'window']) if (idents.includes(name)) bad.push('DOM ' + name);
  if (idents.includes('getGameOver')) bad.push('read getGameOver');
  return bad;
}
function assertImIsolation(spec, idents) {
  const bad = isolationViolations(spec, idents);
  assert.deepEqual(bad, [], 'A6 ImRuntime 隔离违规：' + bad.join(', '));
}

/** 1-b) main 装配判据（结构·AST）：输入 main 的被调/成员访问/初始化表，输出违规项 */
function mainImWiringViolations(calls, members, imInit) {
  const bad = [];
  if (calls.includes('new ChatSession')) bad.push('main.ts 不得再直接 new ChatSession（须经 ImRuntime 工厂）');
  for (const m of ['net.identity', 'net.chatStore', 'net.chatSession', 'net.trustedUids']) {
    if (members.includes(m)) bad.push('IM 字段不得再挂在 net 上：' + m);
  }
  if (imInit !== 'new ImRuntime') bad.push('main.ts 须装配 ImRuntime（const im = new ImRuntime(...)）');
  if (!calls.includes('im.registerCanSpeak')) bad.push('main.ts 须注入 canSpeak 回调（im.registerCanSpeak(...)）');
  if (!calls.includes('im.attachTransport')) bad.push('main.ts 须注入 ImTransport 适配器（im.attachTransport(...)）');
  return bad;
}
function assertMainImWiring(env) {
  const bad = mainImWiringViolations(env.calls, env.members, env.imInit);
  assert.deepEqual(bad, [], 'A6 main 装配违规：' + bad.join('; '));
}

/** 2) 会话工厂 + 身份注入 + conversationId + 发送/outbox（全部用真实 ImRuntime 与假 transport） */
function makeRuntime(storage = null) {
  return new ImRuntime({ storage, loadTrusted: () => new Set(), persistTrusted: () => {} });
}

function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
    _map: m
  };
}

function assertFactoryAndIdentity() {
  const im = makeRuntime();
  let injected = null;
  im.chatSession = { setIdentity(k) { injected = k; }, peerUid: null };
  const keys = { uid: HEXA, uidShort: HEXA.slice(0, 8), storageKey: new Uint8Array(32), signPk: new Uint8Array(1), kemPk: new Uint8Array(1), signSk: new Uint8Array(1), kemSk: new Uint8Array(1) };
  // 真实工厂：主会话 + 观战会话
  im.chatSession = null;
  const main = im.createMainSession({ role: 'host', nick: '房主', gameIndex: 2, initiator: true });
  assert.equal(main.isReady, false, '新建主会话未握手');
  assert.equal(im.chatSession, main, 'createMainSession 必须成为当前主会话');
  const spA = im.createSpectatorSession({ nick: '观众甲', gameIndex: 2 });
  const spB = im.createSpectatorSession({ nick: '观众乙' });
  assert.notEqual(spA, spB, '每个观战链路独立会话');
  assert.notEqual(spA, main, '观战会话不得替换主会话');
  assert.equal(im.chatSession, main, '观战会话不改主会话');
  // 身份注入：写身份根 + 续接主会话
  let mainSet = null;
  main.setIdentity = (k) => { mainSet = k; };
  im.installIdentity(keys);
  assert.equal(im.identity, keys, 'installIdentity 写身份根');
  assert.equal(mainSet, keys, 'installIdentity 续接已存在主会话');
  im.clearIdentity();
  assert.equal(im.identity, null, 'clearIdentity 清空身份根');
  void injected;
  // conversationId 与 gameIndex 解耦
  const im2 = makeRuntime();
  im2.createMainSession({ role: 'guest', nick: '客', initiator: false }); // gameIndex 省略 → 可选
  assert.equal(im2.conversationId, null, '未知对端时无会话键');
  im2.notePeer(HEXB);
  assert.equal(im2.conversationId, directConversationId(HEXB), '会话键由对端 uid 派生（direct:<uid>）');
  im2.notePeer('not-a-uid');
  assert.equal(im2.conversationId, null, '非法 uid 不得写会话键');
  im2.clearMainSession();
  assert.equal(im2.chatSession, null, 'clearMainSession 清主会话');
}

function assertSendAndOutbox() {
  const store = memStorage();
  const im = makeRuntime(store);
  im.createMainSession({ role: 'host', nick: '房主', gameIndex: 1, initiator: true });
  im.notePeer(HEXB);
  const sent = [];
  let open = true;
  im.attachTransport({ isOpen: () => open, sendRaw: (t) => { if (!open) return false; sent.push(t); return true; }, roleOf: () => 'host' });
  const w = chatWire();
  const r1 = im.sendWires([w]);
  assert.deepEqual(r1, { sent: 1, failed: 0 }, '通道打开时正常发送');
  assert.deepEqual(sent, [w]);
  // 通道关闭：chat 帧失败入 outbox；握手帧（hello）不入 outbox
  open = false;
  const hello = JSON.stringify({ v: 1, t: 'hello', from: 'host', uid: HEXA, nick: '房主', sp: 'AAAA', kp: 'AAAA', sig: 'AAAA' });
  const r2 = im.sendWires([w, hello]);
  assert.equal(r2.failed, 2, '通道关闭时全部记失败');
  assert.equal(im.outbox.size(), 1, '仅 chat 帧入 outbox（握手帧靠 ChatSession 缓存重发，不入队）');
  // 未注册 transport：不发不崩
  im.attachTransport(null);
  assert.equal(im.sendWires([w]).failed, 1);
}

function assertCanSpeakInjection() {
  const im = makeRuntime();
  let allow = false;
  im.registerCanSpeak(() => allow);
  assert.equal(im.canSpeak(), false);
  allow = true;
  assert.equal(im.canSpeak(), true);
  im.registerCanSpeak(null);
  assert.equal(im.canSpeak(), true, '未注册回调默认允许');
  // 与 chatBridge 集成：inInterGame 由注入的 canSpeak 驱动（IM 不读 gameOver）
  im.registerCanSpeak(() => false);
  const net = { modeRole: 'spectator', peer: null, ready: true, halted: false, matchSession: {}, spectators: [] };
  const bridge = createChatBridge({
    getNet: () => net,
    getIm: () => im,
    getGameOver: () => true,
    getHud: () => ({ appendChatNotice() {}, appendChatMessage() {}, pushDanmaku() {}, appendGameoverChatLine() {}, setChatSas() {}, showToast() {} }),
    refreshChatGate() {},
    persistTrustedUids() {}
  });
  assert.equal(bridge.chatGateCtx().inInterGame, false, 'canSpeak=false 时局间窗口关闭（即便 gameOver=true）');
  im.registerCanSpeak(() => true);
  assert.equal(bridge.chatGateCtx().inInterGame, true, 'canSpeak=true 时局间窗口打开');
}

ok('A6 静态隔离（结构·AST）：ImRuntime 不 import main/gameState/flipRuntime/three，不引用 document/window/getGameOver', () => {
  assertImIsolation(moduleSpecifiers('src/im/imRuntime.ts'), identifiersOfFile('src/im/imRuntime.ts'));
});
ok('A6 会话工厂：createMainSession/createSpectatorSession 唯一入口，身份注入续接主会话', assertFactoryAndIdentity);
ok('A6 sendWires：经注入 transport 发送；失败 chat 帧入 outbox，握手帧不入；无 transport 安全', assertSendAndOutbox);
ok('A6 canSpeak 注入：chatGateCtx().inInterGame 由游戏侧回调驱动（IM 不读 gameOver）', assertCanSpeakInjection);
ok('A6 迁移（结构·AST）：main 零 new ChatSession / 零 net IM 字段；装配 ImRuntime + canSpeak 回调 + transport 适配器', () => {
  assertMainImWiring({
    calls: calleesOfFile('src/main.ts'),
    members: memberAccessesOfFile('src/main.ts'),
    imInit: varInitCallee('src/main.ts', 'im')
  });
});
okNeg('负样本（注入）：ImRuntime 引入 main.ts/gameState/flipRuntime/three 或引用 DOM/getGameOver 必须被隔离判据拒绝', () => {
  assert.throws(() => assertImIsolation({ static: ['../main.ts'], dynamic: [] }, []), /import main\.ts/);
  assert.throws(() => assertImIsolation({ static: ['../core/gameState.ts'], dynamic: [] }, []), /import gameState/);
  assert.throws(() => assertImIsolation({ static: ['../flipRuntime.ts'], dynamic: [] }, []), /import flipRuntime/);
  assert.throws(() => assertImIsolation({ static: ['three'], dynamic: [] }, []), /import three/);
  assert.throws(() => assertImIsolation({ static: [], dynamic: ['../core/gameState.ts'] }, []), /import gameState/);
  assert.throws(() => assertImIsolation({ static: [], dynamic: [] }, ['document']), /DOM document/);
  assert.throws(() => assertImIsolation({ static: [], dynamic: [] }, ['getGameOver']), /getGameOver/);
});
okNeg('负样本（注入）：main 回流 new ChatSession / net IM 字段 / 缺 ImRuntime 装配必须被装配判据拒绝', () => {
  const base = { calls: calleesOfFile('src/main.ts'), members: memberAccessesOfFile('src/main.ts'), imInit: varInitCallee('src/main.ts', 'im') };
  assert.throws(() => assertMainImWiring({ ...base, calls: [...base.calls, 'new ChatSession'] }), /new ChatSession/);
  assert.throws(() => assertMainImWiring({ ...base, members: [...base.members, 'net.chatSession'] }), /net\.chatSession/);
  assert.throws(() => assertMainImWiring({ ...base, imInit: null }), /须装配 ImRuntime/);
  assert.throws(() => assertMainImWiring({ ...base, calls: base.calls.filter((c) => c !== 'im.registerCanSpeak') }), /registerCanSpeak/);
  assert.throws(() => assertMainImWiring({ ...base, calls: base.calls.filter((c) => c !== 'im.attachTransport') }), /attachTransport/);
});
okNeg('负样本（注入）：transport 抛错必须被吞掉并记失败（不得冒泡）', () => {
  const im = makeRuntime();
  im.createMainSession({ role: 'host', nick: '房主', initiator: true });
  im.notePeer(HEXB);
  im.attachTransport({ isOpen: () => true, sendRaw: () => { throw new Error('boom'); }, roleOf: () => 'host' });
  assert.deepEqual(im.sendWires([chatWire()]), { sent: 0, failed: 1 }, '抛错必须按失败处理');
  assert.equal(im.outbox.size(), 1, '抛错的 chat 帧同样入 outbox');
});

console.log(`\n[imruntime] PASS pos=${pos} neg=${neg}`);
