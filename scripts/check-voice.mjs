/**
 * check-voice.mjs —— 语音消息门禁（编解码 / 密文往返 / 身份绑定 / 容量上限 / 落盘剥离）
 * 纯逻辑（不触网、不碰 DOM），node 可直接导入。
 */
import assert from 'node:assert/strict';
import {
  VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES,
  encodeMuLawPcm, muLawToFloat32, downmixResampleToInt16, linearToMuLaw, muLawToLinear
} from '../src/voiceClip.ts';
import { ChatSession } from '../src/chatSession.ts';
import { ChatStore, decodeChatWire, encodeChatWire } from '../src/net/chat.ts';
import { deriveIdentity } from '../src/identity.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
class MemStore {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, v); }
  removeItem(k) { this.m.delete(k); }
}
const idHost = deriveIdentity('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
const idGuest = deriveIdentity('legal winner thank year wave sausage worth useful legal winner thank yellow');
const idSpec = deriveIdentity('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong');
const gate = { connected: true, halted: false, ready: true, inInterGame: true };

console.log('── 语音消息门禁 ──');

ok('μ-law 编解码：正弦波往返失真在可接受范围（相关系数 > 0.98）', () => {
  const n = VOICE_SAMPLE_RATE;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / VOICE_SAMPLE_RATE) * 20000);
  const enc = encodeMuLawPcm(pcm);
  assert.equal(enc.length, n);
  assert.equal(enc.every(b => b >= 0 && b <= 255), true);
  const dec = muLawToFloat32(enc);
  // 相关系数
  let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const x = pcm[i] / 32768, y = dec[i];
    sx += x; sy += y; sxy += x * y; sxx += x * x; syy += y * y;
  }
  const denom = Math.sqrt((sxx - sx * sx / n) * (syy - sy * sy / n));
  const corr = (sxy - sx * sy / n) / Math.max(1e-9, denom);
  assert.ok(corr > 0.98, `相关系数过低：${corr}`);
  assert.equal(muLawToLinear(linearToMuLaw(0)), 0, '零点往返应为 0');
});

ok('重采样：立体声 48k → 8k 单声道，长度受 VOICE_MAX_MS 封顶且不超 VOICE_MAX_BYTES', () => {
  const srcRate = 48000;
  const chL = new Float32Array(srcRate * 16);  // 16 秒 > 15 秒上限
  const chR = new Float32Array(srcRate * 16);
  for (let i = 0; i < chL.length; i++) { chL[i] = 0.2 * Math.sin(i / 10); chR[i] = chL[i]; }
  const pcm = downmixResampleToInt16([chL, chR], srcRate, VOICE_MAX_MS);
  assert.equal(pcm.length, (VOICE_SAMPLE_RATE * VOICE_MAX_MS) / 1000, '长度封顶 15s');
  const enc = encodeMuLawPcm(pcm);
  assert.ok(enc.length <= VOICE_MAX_BYTES, '不得超过单条字节上限');
});

ok('ChatWire voice 帧校验：合法往返；非法 durMs/超长 ct 拒绝', () => {
  const w = { v: 1, t: 'voice', from: 'guest', uid: 'a'.repeat(32), nick: '棋友',
    seq: 2, gameIndex: 1, ts: 123, durMs: 1200, ct: 'AQID' };
  assert.deepEqual(decodeChatWire(encodeChatWire(w)), w);
  assert.equal(decodeChatWire(JSON.stringify({ ...w, durMs: 0 })), null, 'durMs<=0');
  assert.equal(decodeChatWire(JSON.stringify({ ...w, durMs: VOICE_MAX_MS + 1 })), null, 'durMs 超上限');
  assert.equal(decodeChatWire(JSON.stringify({ ...w, ct: 'A'.repeat(200000) })), null, 'ct 超长');
  assert.equal(decodeChatWire(JSON.stringify({ ...w, t: 'voice', ct: 'bad+ct' })), null, '非法 base64url');
});

ok('语音上限放宽至 15 秒：15s 合法帧通过、15s+1ms 拒绝，容量与 DataChannel 单帧口径一致', () => {
  assert.equal(VOICE_MAX_MS, 15000, '语音上限应为 15 秒');
  assert.equal(VOICE_MAX_BYTES, 120000, '15s μ-law 应为 120000 字节');
  const w = { v: 1, t: 'voice', from: 'guest', uid: 'a'.repeat(32), nick: '棋友',
    seq: 3, gameIndex: 1, ts: 123, durMs: 15000, ct: 'A'.repeat(Math.ceil((VOICE_MAX_BYTES + 28) * 4 / 3)) };
  assert.equal(decodeChatWire(JSON.stringify(w))?.durMs, 15000, '15s 合法帧应通过');
  assert.equal(decodeChatWire(JSON.stringify({ ...w, durMs: 15001 })), null, '超 15s 拒绝');
});

function makePair(storage) {
  const storeA = new ChatStore(storage, idHost.storageKey, idHost.uid);
  const storeB = new ChatStore(storage, idGuest.storageKey, idGuest.uid);
  const host = new ChatSession({ role: 'host', identity: idHost, nick: '甲', gameIndex: 1, initiator: true, trustedUids: new Set(), store: storeA });
  const guest = new ChatSession({ role: 'guest', identity: idGuest, nick: '乙', gameIndex: 1, initiator: false, trustedUids: new Set(), store: storeB });
  // 握手：host hello → guest 回 hello+kem → host 收
  const h = host.kick();
  const g = guest.onWire(h.wires[0]);
  for (const w of g.wires) host.onWire(w);
  const h2 = host.kick();
  if (h2.wires.length) guest.onWire(h2.wires[0]);
  return { host, guest, storeA, storeB };
}

ok('语音发送/接收：E2EE 往返、弹幕消息带 voiceMs/voiceData、seq 与文字共用序列', () => {
  const storage = new MemStore();
  const { host, guest, storeA, storeB } = makePair(storage);
  assert.equal(host.isReady && guest.isReady, true);
  const pcm = new Int16Array(8000).fill(0).map((_, i) => Math.round(Math.sin(i / 8) * 12000));
  const mulaw = encodeMuLawPcm(pcm);
  const sent = host.sendVoice(mulaw, 1000, gate);
  assert.equal(sent.wires.length, 1, '产出 voice wire');
  assert.equal(sent.messages.length, 1, '本地回显 1 条');
  assert.equal(sent.messages[0].voiceMs, 1000);
  assert.ok(sent.messages[0].voiceData, '本地消息含可播放数据');
  assert.equal(storeA.list().length, 1, '本地语音入 store（内存态）');
  assert.equal(decodeChatWire(sent.wires[0]).t, 'voice');
  assert.notEqual(sent.wires[0].includes('128,128'), true, '明文样本不上线');
  const recv = guest.onWire(sent.wires[0]);
  assert.equal(recv.messages.length, 1, 'guest 收到语音');
  const vm = recv.messages[0];
  assert.equal(vm.voiceMs, 1000);
  assert.equal(vm.text, '[语音]');
  assert.deepEqual(Array.from(Buffer.from(vm.voiceData, 'base64url')), Array.from(mulaw), '音频字节往返一致');
  assert.equal(storeB.list().length, 1, 'guest 落库');
  // 文字与语音共用 seq：文字随后的 seq 继续递增，重投被去重
  const txt = host.send('文字后', gate);
  assert.equal(decodeChatWire(txt.wires[0]).seq, 1, 'seq 与语音共用递增');
  const dup = guest.onWire(sent.wires[0]);
  assert.equal(dup.messages.length, 0, '重复语音帧去重');
});

ok('语音落盘剥离音频：刷新后仅保留 voiceMs 记录、无 voiceData', () => {
  const storage = new MemStore();
  const { host, guest } = makePair(storage);
  const mulaw = encodeMuLawPcm(new Int16Array(1600).fill(1000));
  const sent = guest.sendVoice(mulaw, 200, gate);
  host.onWire(sent.wires[0]);
  // host 的 store 持久化后重载
  const hostStore = new ChatStore(storage, idHost.storageKey, idHost.uid);
  const list = hostStore.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].voiceMs, 200, '保留语音时长记录');
  assert.equal(list[0].voiceData, undefined, '音频不落盘');
  assert.equal(list[0].text, '[语音]');
});

ok('身份绑定：帧内 uid 与 hello 验签 peer 不符的语音被拒收', () => {
  const storage = new MemStore();
  const { host, guest } = makePair(storage);
  const mulaw = encodeMuLawPcm(new Int16Array(800).fill(500));
  const sent = guest.sendVoice(mulaw, 100, gate);
  const w = decodeChatWire(sent.wires[0]);
  const forged = encodeChatWire({ ...w, uid: idSpec.uid, nick: '冒充' });
  const out = host.onWire(forged);
  assert.equal(out.messages.length, 0, '身份不符必须丢弃');
  assert.ok(out.events.some(e => e.text.includes('身份')), '给出提示');
});

ok('容量/角色边界：超上限拒绝、空内容拒绝、观战席拒绝；语音不向观战 relay', () => {
  const storage = new MemStore();
  const { host } = makePair(storage);
  const big = new Uint8Array(VOICE_MAX_BYTES + 1);
  const r1 = host.sendVoice(big, 1000, gate);
  assert.equal(r1.wires.length, 0);
  assert.ok(r1.events.some(e => e.text.includes('过长')));
  const r2 = host.sendVoice(new Uint8Array(0), 1000, gate);
  assert.equal(r2.wires.length, 0);

  const spec = new ChatSession({ role: 'spectator', identity: idSpec, nick: '观', gameIndex: 1, initiator: false, trustedUids: new Set(), store: new ChatStore(null) });
  const r3 = spec.sendVoice(new Uint8Array(100), 500, gate);
  assert.equal(r3.wires.length, 0);
  assert.ok(r3.events.some(e => e.text.includes('观战')));

  const relay = host.relayChat({ from: 'spectator', uid: idSpec.uid, nick: '观', seq: 1, gameIndex: 1, ts: 1, text: '[语音]', voiceMs: 800 });
  assert.equal(relay, null, '语音不转成文字 relay 给观战');
});

// —— 按住说话的跨端健壮性（静态源码断言：HUD 触屏/浏览器兼容路径）——
import { readFileSync } from 'node:fs';
import path from 'node:path';
function loadHud() {
  for (const p of [path.resolve(process.cwd(), 'src/ui/hud.ts'), path.resolve(process.cwd(), 'qin-chess-3d/src/ui/hud.ts')]) {
    try { return readFileSync(p, 'utf8'); } catch (e) { /* 试下一个 */ }
  }
  throw new Error('找不到 src/ui/hud.ts');
}
const hudSrc = loadHud();

ok('按住说话：pointerdown 捕获指针（手指滑出按钮也能正确松开发送），pointercancel 取消不误发', () => {
  assert.match(hudSrc, /setPointerCapture\?\.\(ev\.pointerId\)/, '必须 setPointerCapture，避免滑出按钮后录到 15s 上限');
  assert.match(hudSrc, /pointercancel[\s\S]{0,80}cancelVoiceRecord\(\)/, 'pointercancel 应走取消而非发送');
  assert.match(hudSrc, /const discard = this\._voiceDiscard;/, '取消标志必须在 finishVoiceRecord 生效');
});

ok('录音格式协商：覆盖 iOS audio/mp4 与 webm/ogg，并逐个实际构造兜底', () => {
  assert.ok(hudSrc.includes("'audio/mp4;codecs=mp4a.40.2'"), 'mime 列表应包含 iOS 的 mp4/AAC');
  assert.match(hudSrc, /try \{ rec = new MediaRecorder\(stream, \{ mimeType: t \}\); break; \}/, 'isTypeSupported 通过后仍要 try 构造兜底');
  assert.match(hudSrc, /if \(!rec\) \{[\s\S]{0,120}new MediaRecorder\(stream\)/, '全部 mime 失败后应回退默认构造');
});

ok('麦克风错误按 name 区分文案（拒绝权限/无设备/被占用）', () => {
  assert.ok(hudSrc.includes('NotAllowedError'), '应识别权限拒绝');
  assert.ok(hudSrc.includes('NotFoundError'), '应识别无麦克风设备');
  assert.ok(hudSrc.includes('NotReadableError'), '应识别设备被占用');
});

console.log(`\nVOICE: ${pass} passed`);
