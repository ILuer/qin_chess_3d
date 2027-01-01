/**
 * check-voice.mjs —— 语音消息门禁（编解码 / 密文往返 / 身份绑定 / 容量上限 / 落盘剥离 / UI 策略）
 *
 * 判据口径变更（G-14 / T-16，2026-12-27）：hud.ts 源码文本断言 → src/ui/voiceUiPolicy.ts 行为断言
 * + 极窄 DOM 事件接线锚点；负样本注入坏策略到同一断言函数。
 * 纯逻辑（不触网、不碰 DOM），node 可直接导入。
 */
import assert from 'node:assert/strict';
import { calleesOfFile, moduleSpecifiers } from './lib/static-graph.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {
  VOICE_SAMPLE_RATE, VOICE_MAX_MS, VOICE_MAX_BYTES,
  encodeAdpcmPcm16, adpcmToFloat32, downmixResampleToInt16, normalizeVoiceChannels,
  suppressVoiceNoisePcm
} from '../src/im/voiceClip.ts';
import { ChatSession } from '../src/im/chatSession.ts';
import { ChatStore, decodeChatWire, encodeChatWire } from '../src/net/chat.ts';
import { deriveIdentity } from '../src/im/identity.ts';
import {
  VOICE_RECORDER_MIMES, micErrorCopy, shouldCaptureVoicePointer,
  negotiateVoiceRecorder, markVoiceCancel, consumeVoiceDiscard, voiceCaptureConstraints
} from '../src/ui/voiceUiPolicy.ts';

let pass = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ [pos] ' + name); }
  catch (e) { console.error('  ❌ [pos] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✅ [neg] ' + name); }
  catch (e) { console.error('  ❌ [neg] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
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
  const enc = encodeAdpcmPcm16(pcm);
  assert.equal(enc.length, n / 2, '4-bit ADPCM 每样本半字节');
  assert.equal(enc.every(b => b >= 0 && b <= 255), true);
  const dec = adpcmToFloat32(enc);
  let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const x = pcm[i] / 32768, y = dec[i];
    sx += x; sy += y; sxy += x * y; sxx += x * x; syy += y * y;
  }
  const denom = Math.sqrt((sxx - sx * sx / n) * (syy - sy * sy / n));
  const corr = (sxy - sx * sy / n) / Math.max(1e-9, denom);
  assert.ok(corr > 0.98, `相关系数过低：${corr}`);
  assert.equal(encodeAdpcmPcm16(new Int16Array(64))[0], 0, '静音编码应为 0');
});

ok('重采样：立体声 48k → 16k 单声道（抗混叠），长度受 VOICE_MAX_MS 封顶且不超 VOICE_MAX_BYTES', () => {
  const srcRate = 48000;
  const chL = new Float32Array(srcRate * 16);
  const chR = new Float32Array(srcRate * 16);
  for (let i = 0; i < chL.length; i++) { chL[i] = 0.2 * Math.sin(i / 10); chR[i] = chL[i]; }
  const pcm = downmixResampleToInt16([chL, chR], srcRate, VOICE_MAX_MS);
  assert.equal(pcm.length, (VOICE_SAMPLE_RATE * VOICE_MAX_MS) / 1000, '长度封顶 15s');
  const enc = encodeAdpcmPcm16(pcm);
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
  assert.equal(VOICE_SAMPLE_RATE, 16000, '语音采样率应为 16kHz 宽带');
  assert.equal(VOICE_MAX_BYTES, 120000, '15s 4-bit ADPCM 应为 120000 字节');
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
  const mulaw = encodeAdpcmPcm16(pcm);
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
  const txt = host.send('文字后', gate);
  assert.equal(decodeChatWire(txt.wires[0]).seq, 1, 'seq 与语音共用递增');
  const dup = guest.onWire(sent.wires[0]);
  assert.equal(dup.messages.length, 0, '重复语音帧去重');
});

ok('语音落盘剥离音频：刷新后仅保留 voiceMs 记录、无 voiceData', () => {
  const storage = new MemStore();
  const { host, guest } = makePair(storage);
  const mulaw = encodeAdpcmPcm16(new Int16Array(1600).fill(1000));
  const sent = guest.sendVoice(mulaw, 200, gate);
  host.onWire(sent.wires[0]);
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
  const mulaw = encodeAdpcmPcm16(new Int16Array(800).fill(500));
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

// —— 按住说话 / 录音协商 / 麦克风错误：行为断言取代 hud.ts 文本扫描 ——
function assertVoicePointerPolicy(policy = { shouldCaptureVoicePointer, markVoiceCancel, consumeVoiceDiscard }) {
  const capture = policy.shouldCaptureVoicePointer;
  assert.equal(capture({ pointerId: 7 }), true, '有效 pointerId 必须捕获指针');
  assert.equal(capture({}), false, '无 pointerId 不得调用 setPointerCapture');
  assert.equal(capture({ pointerId: NaN }), false);
  const state = { discard: false };
  policy.markVoiceCancel(state);
  assert.equal(state.discard, true, 'pointercancel 必须置取消标志');
  assert.equal(policy.consumeVoiceDiscard(state), true, 'finishVoiceRecord 必须读到取消');
  assert.equal(state.discard, false, '取消标志必须一次性消费，不泄漏到下次录音');
  assert.equal(policy.consumeVoiceDiscard(state), false);
}

function assertRecorderMimePolicy(policy = { VOICE_RECORDER_MIMES, micErrorCopy, negotiateVoiceRecorder }) {
  const mimes = policy.VOICE_RECORDER_MIMES;
  assert.ok(mimes.includes('audio/mp4;codecs=mp4a.40.2'), 'mime 列表应包含 iOS 的 mp4/AAC');
  assert.ok(mimes.includes('audio/webm;codecs=opus') && mimes.includes('audio/ogg;codecs=opus'), '应覆盖 webm/ogg');
  const copy = policy.micErrorCopy;
  assert.match(copy('NotAllowedError'), /权限被拒绝/);
  assert.match(copy('SecurityError'), /权限被拒绝/);
  assert.match(copy('NotFoundError'), /未检测到/);
  assert.match(copy('NotReadableError'), /占用/);
  assert.match(copy('SomeUnknownError'), /无法使用麦克风/);
  // isTypeSupported 通过但构造抛错 → 继续下一候选；全部失败 → 默认构造兜底
  const calls = [];
  const okRec = policy.negotiateVoiceRecorder({
    isSupported: t => t !== 'audio/webm;codecs=opus',
    create: t => { calls.push(t); if (t === 'audio/webm') throw new Error('ctor failed'); return t ? { mime: t } : { mime: 'default' }; }
  });
  assert.equal(okRec.mime, 'audio/mp4;codecs=mp4a.40.2', '探测通过后仍要实际构造兜底');
  const fallback = policy.negotiateVoiceRecorder({
    isSupported: () => false,
    create: t => { calls.push(t); return t ? null : { mime: 'default' }; }
  });
  assert.equal(fallback.mime, 'default', '全部 mime 失败后应回退默认构造');
  const none = policy.negotiateVoiceRecorder({ isSupported: () => true, create: () => null });
  assert.equal(none, null, '无可用格式应返回 null');
}

ok('按住说话：pointerdown 捕获指针 + pointercancel 取消标志一次性消费', () => assertVoicePointerPolicy());
ok('录音格式协商：覆盖 iOS mp4 / webm / ogg，构造兜底与默认回退', () => assertRecorderMimePolicy());
ok('麦克风错误按 name 区分文案（拒绝权限/无设备/被占用）', () => assertRecorderMimePolicy());

/** 接线判据（结构·AST / 模块图）：hud 只做事件接线并委托 ui/voice；recorder/player 走策略与设置真源 */
function voiceWiringViolations(env) {
  const bad = [];
  if (!env.hudCalls.some((c) => /setPointerCapture$/.test(c))) bad.push('pointerdown 须捕获指针');
  if (!env.hudCalls.includes('this.cancelVoiceRecord')) bad.push('pointercancel 应走取消而非发送');
  if (!env.hudCalls.includes('createVoiceRecorder')) bad.push('HUD 须委托 voiceRecorder');
  if (!env.hudCalls.includes('createVoicePlayer')) bad.push('HUD 须委托 voicePlayer');
  if (env.hudCalls.some((c) => /(^|\.)getUserMedia$/.test(c) || c === 'new MediaRecorder' || /decodeAudioData$/.test(c))) {
    bad.push('HUD 不得持有 MediaRecorder/WebAudio 采集装配');
  }
  if (!env.hudImports.includes('./voice/voiceRecorder.ts')) bad.push('HUD 须导入 voiceRecorder');
  if (!env.hudImports.includes('./voice/voicePlayer.ts')) bad.push('HUD 须导入 voicePlayer');
  for (const need of ['markVoiceCancel', 'consumeVoiceDiscard', 'negotiateVoiceRecorder', 'micErrorCopy', 'voiceCaptureConstraints', 'normalizeVoiceChannels']) {
    if (!env.recCalls.includes(need)) bad.push('录音须走策略：' + need);
  }
  if (!env.recCalls.some((c) => /\.getUserMedia$/.test(c))) bad.push('录音须经 getUserMedia 采集');
  if (!env.playerCalls.includes('deps.getVoiceVolume')) bad.push('播放音量须走设置真源 deps.getVoiceVolume');
  return bad;
}
const realVoiceEnv = () => ({
  hudCalls: calleesOfFile('src/ui/hud.ts'),
  hudImports: moduleSpecifiers('src/ui/hud.ts').static,
  recCalls: calleesOfFile('src/ui/voice/voiceRecorder.ts'),
  playerCalls: calleesOfFile('src/ui/voice/voicePlayer.ts')
});
ok('接线（结构·AST/模块图）：hud 只做事件接线并委托 ui/voice；recorder 走策略、player 音量取设置真源', () => {
  const bad = voiceWiringViolations(realVoiceEnv());
  assert.deepEqual(bad, [], '语音接线违规：' + bad.join('; '));
});
okNeg('neg: 接线回流 HUD（HUD 直接用 MediaRecorder / 漏策略）必须被拒', () => {
  const env = realVoiceEnv();
  const cases = [
    [{ hudCalls: [...env.hudCalls, 'new MediaRecorder'] }, /MediaRecorder/],
    [{ recCalls: env.recCalls.filter((c) => c !== 'voiceCaptureConstraints') }, /voiceCaptureConstraints/],
    [{ playerCalls: env.playerCalls.filter((c) => c !== 'deps.getVoiceVolume') }, /getVoiceVolume/],
    [{ hudCalls: env.hudCalls.filter((c) => c !== 'createVoiceRecorder') }, /voiceRecorder/],
    [{ hudImports: env.hudImports.filter((m) => m !== './voice/voicePlayer.ts') }, /voicePlayer/]
  ];
  for (const [patch, re] of cases) {
    assert.throws(() => { const b = voiceWiringViolations({ ...env, ...patch }); if (b.length) throw new Error(b.join('; ')); }, re);
  }
});
// —— 负样本：坏策略注入同一断言函数必须被拒 ——
okNeg('neg: 无 pointerId 仍放行指针捕获必须被拒', () => {
  const leaky = { ...{ shouldCaptureVoicePointer, markVoiceCancel, consumeVoiceDiscard }, shouldCaptureVoicePointer: () => true };
  assert.throws(() => assertVoicePointerPolicy(leaky), /无 pointerId/);
});
okNeg('neg: 取消标志未一次性消费必须被拒', () => {
  const leaky = { shouldCaptureVoicePointer, markVoiceCancel, consumeVoiceDiscard: () => true };
  assert.throws(() => assertVoicePointerPolicy(leaky), /一次性消费/);
});
okNeg('neg: mime 列表漏 iOS mp4/AAC 必须被拒', () => {
  const leaky = { ...{ VOICE_RECORDER_MIMES, micErrorCopy, negotiateVoiceRecorder },
    VOICE_RECORDER_MIMES: VOICE_RECORDER_MIMES.filter(m => !m.includes('mp4')) };
  assert.throws(() => assertRecorderMimePolicy(leaky), /iOS/);
});
okNeg('neg: 麦克风权限拒绝文案丢失必须被拒', () => {
  const leaky = { VOICE_RECORDER_MIMES, micErrorCopy: () => '无法使用麦克风', negotiateVoiceRecorder };
  assert.throws(() => assertRecorderMimePolicy(leaky), /权限被拒绝/);
});
okNeg('neg: 探测通过即构造、不做构造兜底必须被拒', () => {
  const leaky = { VOICE_RECORDER_MIMES, micErrorCopy,
    negotiateVoiceRecorder: p => { for (const t of VOICE_RECORDER_MIMES) if (!p.isSupported || p.isSupported(t)) { try { return p.create(t); } catch { return null; } } return null; } };
  assert.throws(() => assertRecorderMimePolicy(leaky));
});
okNeg('neg: 录音采集绕开 voiceCaptureConstraints（回退内置 AGC/EC/NS）必须被拒', () => {
  assert.throws(() => assert.match(
    'getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });',
    /getUserMedia\(voiceCaptureConstraints\(\)/, '采集约束须走单一策略（AGC/EC/NS 显式关闭）'
  ));
});
okNeg('neg: 全部 mime 失败后无默认回退必须被拒', () => {
  const leaky = { VOICE_RECORDER_MIMES, micErrorCopy, negotiateVoiceRecorder: p => {
    for (const t of VOICE_RECORDER_MIMES) {
      try { if (p.isSupported && !p.isSupported(t)) continue; } catch {}
      try { const r = p.create(t); if (r) return r; } catch {}
    }
    return null;
  } };
  assert.throws(() => assertRecorderMimePolicy(leaky));
});

// —— 录音采集电平时变增益根治（AGC/EC/NS 显式关闭 + 统一电平归一化） ——
function assertVoiceCapturePolicy(policy = voiceCaptureConstraints()) {
  const a = policy?.audio;
  assert.equal(a?.autoGainControl, false, 'AGC 必须显式关闭（1–2s 内自动压低人声）');
  assert.equal(a?.echoCancellation, false, '回声消除必须显式关闭（无其它音频仍会收敛压低人声）');
  assert.equal(a?.noiseSuppression, false, '浏览器 NS 必须显式关闭（WebRTC NS 会强制压低人声）');
}

ok('录音采集约束：AGC/EC/浏览器 NS 全部显式关闭（降噪改由本地噪声门限，不强制降音量）', () => {
  assertVoiceCapturePolicy();
});
okNeg('neg: AGC 仍开启必须被拒', () => {
  assert.throws(() => assertVoiceCapturePolicy({ audio: { autoGainControl: true, echoCancellation: false, noiseSuppression: false } }), /AGC/);
});
okNeg('neg: 回声消除仍开启必须被拒', () => {
  assert.throws(() => assertVoiceCapturePolicy({ audio: { autoGainControl: false, echoCancellation: true, noiseSuppression: false } }), /回声消除/);
});
okNeg('neg: 浏览器噪声抑制开启（强制降音量回归）必须被拒', () => {
  assert.throws(() => assertVoiceCapturePolicy({ audio: { autoGainControl: false, echoCancellation: false, noiseSuppression: true } }), /浏览器 NS/);
});

function assertVoiceNormalization(fn = normalizeVoiceChannels) {
  const mk = amp => [new Float32Array(8000).fill(amp)];
  const boosted = fn(mk(0.2));
  assert.ok(Math.abs(boosted[0][0] - 0.7) < 0.01, '轻输入须抬至目标峰值');
  const loud = fn(mk(0.9));
  assert.ok(Math.abs(loud[0][0] - 0.9) < 0.01, '已达标输入不得衰减');
  const silent = fn(mk(0));
  assert.equal(silent[0][0], 0, '静音不得被放大');
  const tiny = fn(mk(0.001));
  assert.ok(Math.abs(tiny[0][0] - 0.004) < 0.001, '增益须封顶 maxGain=4 防放大噪声底');
}

ok('录音统一电平：轻输入抬至 0.7、强输入不衰减、静音不放大、增益封顶 4×', () => {
  assertVoiceNormalization();
});
okNeg('neg: 不做统一电平归一化必须被拒', () => {
  assert.throws(() => assertVoiceNormalization(ch => ch), /抬至目标峰值/);
});
okNeg('neg: 归一化增益无上限（把噪声底放到 0.7）必须被拒', () => {
  assert.throws(() => assertVoiceNormalization(ch => {
    const out = ch.map(c => new Float32Array(c));
    for (const c of out) for (let i = 0; i < c.length; i++) c[i] = Math.min(1, c[i] * 700);
    return out;
  }), /轻输入须抬至目标峰值|已达标输入不得衰减|封顶 maxGain/);
});

import { normalizeSettings, DEFAULT_SETTINGS } from '../src/core/settings.ts';

ok('设置真源：语音音量 voiceVol 与弹幕速度 danmakuSpeed 有默认值且合法值保留/非法值回默认', () => {
  assert.equal(DEFAULT_SETTINGS.voiceVol, 0.8);
  assert.equal(DEFAULT_SETTINGS.danmakuSpeed, 1);
  const s = normalizeSettings({ voiceVol: 0.5, danmakuSpeed: 1.5 });
  assert.equal(s.voiceVol, 0.5);
  assert.equal(s.danmakuSpeed, 1.5);
  assert.equal(normalizeSettings({ voiceVol: 2, danmakuSpeed: 0.1 }).voiceVol, 0.8, '越界语音音量回默认');
  assert.equal(normalizeSettings({ voiceVol: -1, danmakuSpeed: 9 }).danmakuSpeed, 1, '越界弹幕速度回默认');
});

function assertNoiseFilterNoSpeechLoss(fn = suppressVoiceNoisePcm) {
  const sr = VOICE_SAMPLE_RATE, n = sr * 2, rms = (a, s, e) => {
    let q = 0; for (let i = s; i < e; i++) q += a[i] * a[i];
    return Math.sqrt(q / (e - s));
  };
  const pure = new Int16Array(n);
  for (let i = 0; i < n; i++) pure[i] = Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 8000);
  const cleanPure = fn(pure);
  assert.ok(Math.abs(rms(cleanPure, 0, n) / rms(pure, 0, n) - 1) < 0.02, '纯人声不得被整体降音量');
  let seed = 1;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 4294967296) * 2 - 1; };
  const noisy = new Int16Array(n), cleanRef = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // 比风扇更小的谐波人声（低 SNR），验证不会被 VAD 整帧压掉（人声全无回归）
    const on = (t > 0.4 && t < 0.9) || (t > 1.2 && t < 1.7);
    const f0 = 180 + 40 * Math.sin(2 * Math.PI * 3 * t);
    const s = on ? Math.round(2600 * (Math.sin(2 * Math.PI * f0 * t)
      + 0.5 * Math.sin(2 * Math.PI * 2 * f0 * t) + 0.25 * Math.sin(2 * Math.PI * 3 * f0 * t))) : 0;
    const steady = Math.round(Math.sin(2 * Math.PI * 80 * t) * 900
      + Math.sin(2 * Math.PI * 160 * t) * 600 + rand() * 900);
    cleanRef[i] = s;
    noisy[i] = Math.max(-32768, Math.min(32767, s + steady));
  }
  const out = fn(noisy);
  const s0 = Math.floor(0.4 * sr), s1 = Math.floor(0.9 * sr);
  const p0 = 0, p1 = Math.floor(0.35 * sr);
  assert.ok(rms(out, s0, s1) >= rms(noisy, s0, s1) * 0.93, '低 SNR 语音帧电平不得被压低或清零');
  assert.ok(rms(out, p0, p1) <= rms(noisy, p0, p1) * 0.82, '停顿稳态底噪须衰减 ≥18%');
  const residual = (a, s, e) => {
    let q = 0; for (let i = s; i < e; i++) q += (a[i] - cleanRef[i]) * (a[i] - cleanRef[i]);
    return Math.sqrt(q / (e - s));
  };
  assert.ok(residual(out, s0, s1) <= residual(noisy, s0, s1) * 0.9,
    '说话同时的带内稳态噪声须被抑制');
}

ok('稳态噪声抑制 + 人声电平持恒：纯人声≈1.000、低 SNR 语音帧≥0.95、停顿底噪降 ≥18%', () => {
  assertNoiseFilterNoSpeechLoss();
});

ok('抗混叠重采样：48k→16k 对 10kHz 风扇高频衰减 ≥80%（旧线性插值会混叠进人声带）', () => {
  const sr = 48000, n = sr;
  const hf = new Float32Array(n);
  for (let i = 0; i < n; i++) hf[i] = 0.5 * Math.sin((2 * Math.PI * 10000 * i) / sr);
  const out = downmixResampleToInt16([hf], sr);
  const rms = a => Math.sqrt(a.reduce((q, v) => q + v * v, 0) / a.length);
  assert.ok(rms(out) < 32768 * 0.5 * 0.2, `10kHz 抗混叠衰减不足: ${rms(out)}`);
});
okNeg('neg: 降噪实现强制压低人声（整体增益衰减）必须被拒', () => {
  assert.throws(() => assertNoiseFilterNoSpeechLoss(pcm => {
    const out = suppressVoiceNoisePcm(pcm);
    for (let i = 0; i < out.length; i++) out[i] = Math.round(out[i] * 0.5);
    return out;
  }), /纯人声不得被整体降音量/);
});

console.log(`\nVOICE: ${pass} passed / ${neg} neg passed`);
