/**
 * check-voice-queue.mjs —— 语音消息顺序播放队列与手动抢占门禁
 *
 * 判据：实时语音按到达时序 FIFO 串行播放（绝不并发叠播）；手动播放聊天记录/弹幕喇叭
 * 优先级最高，中断正在播放的实时语音并清空待播队列。负样本注入「新消息立即叠播」验证灵敏度。
 */
import assert from 'node:assert/strict';
import { createVoicePlayer } from '../src/ui/voice/voicePlayer.ts';

let pos = 0, neg = 0;
async function ok(name, fn) {
  try { await fn(); pos++; console.log('  ✅ [pos] ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
async function okNeg(name, fn) {
  try { await fn(); neg++; console.log('  ✅ [neg] ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

const tick = () => new Promise(r => setTimeout(r, 0));
const msg = (n) => ({ uidShort: 'u' + n, seq: n, voiceData: 'AAAA' });

function harness(badImmediate = false) {
  const started = [], stopped = [], events = [];
  const ac = {
    state: 'running',
    resume: async () => {},
    createBuffer: () => ({ copyToChannel() {} }),
    createGain: () => ({ gain: { value: 0 }, connect() {} }),
    createBufferSource: () => {
      const src = {
        onended: null,
        connect() {},
        start() { started.push(src); },
        stop() { stopped.push(src); }
      };
      return src;
    },
    destination: {}
  };
  const player = createVoicePlayer({
    toast() {},
    keyOf: (m) => `${m.uidShort}:${m.seq}`,
    onSpeakingChange: (key, on) => events.push(`${key}:${on ? 'on' : 'off'}`),
    getVoiceVolume: () => 0.8,
    createContext: () => ac
  });
  return { player, started, stopped, events };
}

/** 同一断言函数用于正样本与坏实现注入 */
async function assertQueueContract(make = harness) {
  const h = make();
  void h.player.play(msg(1), 'auto');
  await tick();
  assert.equal(h.started.length, 1, '首条实时语音立即播放');
  void h.player.play(msg(2), 'auto');
  void h.player.play(msg(3), 'auto');
  void h.player.play(msg(2), 'auto');   // 同条去重
  await tick();
  assert.equal(h.started.length, 1, '后续实时语音必须排队，绝不并发叠播');

  h.started[0].onended();
  await tick();
  assert.equal(h.started.length, 2, '第 1 条播完才播第 2 条');
  h.started[1].onended();
  await tick();
  assert.equal(h.started.length, 3, '第 2 条播完才播第 3 条');

  // 手动点击聊天记录：中断当前实时播放并清空待播队列
  void h.player.play(msg(4), 'auto');
  void h.player.play(msg(5), 'auto');
  await tick();
  const before = h.started.length;
  void h.player.play(msg(9), 'manual');
  await tick();
  assert.ok(h.stopped.length >= 1, '手动播放须中断当前实时语音');
  assert.equal(h.started.length, before + 1, '手动播放立即启动且待播队列被清空');
  for (let i = 0; i < 10 && h.events.filter(e => e === 'u9:on').length === 0; i++) await tick();
  h.started[h.started.length - 1].onended();
  await tick();
  assert.equal(h.started.length, before + 1, '手动播完后不得再蹦出旧实时队列');
  assert.ok(h.events.includes('u9:9:on') && h.events.includes('u9:9:off'));
  h.player.stop();
}

await ok('顺序播放队列：实时 FIFO 串行、同条去重、手动播放抢占并清队', () => assertQueueContract());

await okNeg('neg: 实时消息退化为抢占式叠播必须被拒', async () => {
  // 注入旧缺陷：auto 也走 manual 抢占路径，用同一断言函数验证灵敏度
  const badPlayerFactory = () => {
    const h = harness();
    const orig = h.player.play;
    h.player.play = (m, mode) => orig(m, mode === 'manual' ? 'manual' : 'manual');
    return h;
  };
  await assert.rejects(() => assertQueueContract(badPlayerFactory), /后续实时语音必须排队/);
});

async function assertPauseResumeContract(make = harness) {
  const h = make();
  void h.player.play(msg(1), 'auto');
  await tick();
  assert.equal(h.started.length, 1, '首条实时语音播放中');
  void h.player.play(msg(2), 'auto');
  void h.player.play(msg(3), 'auto');
  await tick();

  h.player.pause();
  await tick();
  assert.ok(h.stopped.length >= 1, '录音开始须暂停当前播放');
  assert.equal(h.started.length, 1, '暂停期间队列不得继续播');

  h.player.resume();
  await tick();
  assert.equal(h.started.length, 2, '录音结束须从当前条目续播（不丢当前条）');
  for (let i = 0; i < 10 && h.events.filter(e => e === 'u1:1:on').length < 2; i++) await tick();
  assert.ok(h.events.filter(e => e === 'u1:1:on').length >= 2, '续播应重播被暂停的条目');
  h.started[1].onended();
  await tick();
  assert.equal(h.started.length, 3, '续播完成后按序播队列');
  h.started[2].onended();
  await tick();
  assert.equal(h.started.length, 4, '队列末条播完');
  h.player.stop();
}

await ok('录音暂停/续播：pause 停当前且队列等待，resume 从当前条目续播不丢消息', () => assertPauseResumeContract());
await okNeg('neg: pause 清空队列或停止不续播必须被拒', async () => {
  const badFactory = () => {
    const h = harness();
    const origPause = h.player.pause;
    h.player.pause = () => { origPause(); h.player.stop(); };  // 注入旧缺陷：暂停即清空队列
    return h;
  };
  await assert.rejects(() => assertPauseResumeContract(badFactory), /录音结束须从当前条目续播/);
});

console.log(`\nVOICE-QUEUE: ${pos} passed / ${neg} neg passed`);
