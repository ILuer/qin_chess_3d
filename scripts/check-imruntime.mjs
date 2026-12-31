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

/** 1) 静态隔离断言（同一判据函数：正样本跑真源码，负样本注入违规 import 必须被拒） */
function assertImIsolation(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bfrom\s+['"][^'"]*main\.ts['"]/.test(code), false, 'ImRuntime 不得 import main.ts');
  assert.equal(/\bfrom\s+['"][^'"]*gameState/.test(code), false, 'ImRuntime 不得 import gameState');
  assert.equal(/\bfrom\s+['"][^'"]*flipRuntime/.test(code), false, 'ImRuntime 不得 import flipRuntime');
  assert.equal(/\bfrom\s+['"]three/.test(code), false, 'ImRuntime 不得 import three');
  assert.equal(/\b(document|window)\./.test(code), false, 'ImRuntime 不得碰 DOM（document/window）');
  assert.equal(/\bgetGameOver\b/.test(code), false, 'IM 不得自行读取游戏终局态（须经 canSpeak 注入）');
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

ok('A6 静态隔离：ImRuntime 不 import main/gameState/flipRuntime/three，不碰 DOM，不读 gameOver', () => {
  assertImIsolation(read('src/im/imRuntime.ts'));
});
ok('A6 会话工厂：createMainSession/createSpectatorSession 唯一入口，身份注入续接主会话', assertFactoryAndIdentity);
ok('A6 sendWires：经注入 transport 发送；失败 chat 帧入 outbox，握手帧不入；无 transport 安全', assertSendAndOutbox);
ok('A6 canSpeak 注入：chatGateCtx().inInterGame 由游戏侧回调驱动（IM 不读 gameOver）', assertCanSpeakInjection);
ok('A6 迁移：main.ts 零 new ChatSession、零 net.identity/chatStore/chatSession/trustedUids', () => {
  const main = read('src/main.ts');
  assert.equal(/new ChatSession\(/.test(main), false, 'main.ts 不得再直接 new ChatSession（须经 ImRuntime 工厂）');
  assert.equal(/net\.(identity|chatStore|chatSession|trustedUids)\b/.test(main), false, 'IM 字段不得再挂在 net 上');
  assert.match(main, /const im = new ImRuntime\(/, 'main.ts 须装配 ImRuntime');
  assert.match(main, /im\.registerCanSpeak\(\(\) => /, 'main.ts 须注入 canSpeak 回调');
  assert.match(main, /im\.attachTransport\(\{/, 'main.ts 须注入 ImTransport 适配器');
});

okNeg('负样本（注入）：ImRuntime 引入 main.ts/gameState 必须被静态隔离判据拒绝', () => {
  const bad = read('src/im/imRuntime.ts') + "\nimport { gs } from '../core/gameState.ts';\nimport { netMode } from '../main.ts';\n";
  assert.throws(() => assertImIsolation(bad), /不得 import main\.ts/);
  const bad2 = "import { gs } from '../core/gameState.ts';\n";
  assert.throws(() => assertImIsolation(bad2), /不得 import gameState/);
});
okNeg('负样本（注入）：main.ts 回流 new ChatSession 必须被拒绝', () => {
  const bad = read('src/main.ts') + '\nconst x = new ChatSession({});\n';
  assert.throws(() => assert.equal(/new ChatSession\(/.test(bad), false, 'main.ts 不得再直接 new ChatSession（须经 ImRuntime 工厂）'), /不得再直接 new ChatSession/);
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
