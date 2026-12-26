#!/usr/bin/env node
/**
 * check-neterror.mjs —— T-05 联机自救纯逻辑门禁（错误人话映射 + 自动重连判据/退避/活性监听）
 *
 * 覆盖：
 *   A. toUserError：8 个 SignalErrorCode 全量 → title/detail/next 非空、tech 含码、
 *      已知码 title 不得是兜底「操作未完成」、NO_IPV6 文案含 IPv6/换网络、DIVERGENCE cannot retry；
 *      未知码 raw 业务文案 → 保留为 detail（清洗空白/限长 80/去堆栈）；无输入 → 兜底完整。
 *   B. nextBackoffMs：1..4 单调不减 [1000,2000,4000,8000]，越界钳制，非法入参不抛。
 *   C. shouldAutoReconnect：正样本（disconnected / halted、次数未耗尽）+ 负样本
 *      （未联机 / ready / 重连在途 / 既不断线也未停局 / 次数耗尽）。
 *   D. attachLiveness：online 触发；visibility=visible 触发；hidden 不触发；
 *      minGap 内连发只触发一次；detach 后不再触发；回调抛错不外泄。
 *   E. 负样本：合成一个“假映射”会被断言抓住（证判据非恒真）。
 */
import assert from 'node:assert/strict';
import { toUserError } from '../src/net/errorCopy.ts';
import {
  attachLiveness, nextBackoffMs, shouldAutoReconnect, MAX_AUTO_RECONNECT_ATTEMPTS
} from '../src/net/liveness.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

const CODES = ['NO_WEBRTC', 'NO_IPV6', 'ICE_FAILED', 'SDP_FAILED', 'PEER_CLOSED', 'INVALID_MESSAGE', 'ILLEGAL_TRANSITION', 'DIVERGENCE'];

console.log('── T-05 · 联机自救纯逻辑门禁（errorCopy + liveness）──');

ok('A1 已知码全量覆盖：三元组非空、tech 含码、不退回兜底标题', () => {
  for (const code of CODES) {
    const u = toUserError({ code });
    assert.ok(u.title && u.detail && u.next, `${code} 缺少字段`);
    assert.ok(u.tech.includes(code), `${code} tech 应含码`);
    assert.notEqual(u.title, '操作未完成', `${code} 不应落入兜底文案`);
    assert.equal(typeof u.canRetry, 'boolean');
  }
});

ok('A2 NO_IPV6 文案保留原口径（提 IPv6 / 换网络），DIVERGENCE 不可重试', () => {
  const v6 = toUserError({ code: 'NO_IPV6' });
  assert.match(v6.title + v6.detail, /IPv6/);
  assert.match(v6.next, /IPv6|网络/);
  assert.equal(toUserError({ code: 'DIVERGENCE' }).canRetry, false);
  assert.equal(toUserError({ code: 'NO_WEBRTC' }).canRetry, false);
  assert.equal(toUserError({ code: 'ICE_FAILED' }).canRetry, true);
});

ok('A3 码大小写/空白兼容，别名映射生效', () => {
  assert.equal(toUserError({ code: ' ice_failed ' }).title, toUserError({ code: 'ICE_FAILED' }).title);
  assert.equal(toUserError({ code: 'TIMEOUT' }).title, toUserError({ code: 'ICE_FAILED' }).title);
});

ok('A4 未知码：清洗后原文作 detail（折叠换行/去堆栈/限长 80），next 有下一步', () => {
  const raw = '房间链接字段非法\n    at decode (roomLink.ts:12) ' + 'x'.repeat(120);
  const u = toUserError({ code: 'WEIRD_CODE', raw });
  assert.equal(u.title, '操作未完成');
  assert.ok(u.detail.length > 0 && u.detail.length <= 80);
  assert.ok(!/[\r\n]/.test(u.detail), 'detail 不得含换行');
  assert.ok(!/at decode/.test(u.detail), 'detail 不得含堆栈');
  assert.ok(u.next.length > 0);
  assert.ok(u.tech.includes('WEIRD_CODE'));
});

ok('A5 无参数/空对象返回完整兜底（不抛）', () => {
  for (const input of [undefined, {}, { raw: null }]) {
    const u = toUserError(input);
    assert.ok(u.title && u.next && typeof u.canRetry === 'boolean' && typeof u.tech === 'string');
  }
});

ok('A6 Error 对象作为 raw 也能取 message', () => {
  const u = toUserError({ code: 'SDP_FAILED', raw: new Error('bad sdp') });
  assert.equal(u.title, toUserError({ code: 'SDP_FAILED' }).title);
  assert.ok(u.tech.includes('bad sdp'));
});

ok('A7 负样本：空映射表会被“非兜底标题”断言抓住（证判据有效）', () => {
  const fake = () => ({ title: '操作未完成', detail: '', next: 'x', canRetry: true, tech: 'ICE_FAILED' });
  let caught = false;
  try {
    const u = fake();
    assert.ok(u.title && u.detail && u.next);
    assert.notEqual(u.title, '操作未完成');
  } catch (e) { caught = true; }
  assert.equal(caught, true);
});

ok('B 退避：1..4 = 1000/2000/4000/8000 单调不减；越界/非法钳制不抛', () => {
  const seq = [1, 2, 3, 4].map(nextBackoffMs);
  assert.deepEqual(seq, [1000, 2000, 4000, 8000]);
  assert.equal(nextBackoffMs(0), 1000);
  assert.equal(nextBackoffMs(-3), 1000);
  assert.equal(nextBackoffMs(99), 8000);
  assert.equal(nextBackoffMs(NaN), 1000);
  assert.equal(MAX_AUTO_RECONNECT_ATTEMPTS, 4);
});

const base = { modeRole: 'guest', disconnected: false, halted: false, ready: true, reconnecting: false, autoAttempt: 0 };

ok('C1 正样本：已连通后断线 → 应自动重连；停局（未连通失败）→ 也应', () => {
  assert.equal(shouldAutoReconnect({ ...base, ready: false, disconnected: true }), true);
  assert.equal(shouldAutoReconnect({ ...base, ready: false, halted: true }), true);
});

ok('C2 负样本：未联机 / 已就绪 / 重连在途 / 既不断线也未停局 / 次数耗尽 → 全部 false', () => {
  assert.equal(shouldAutoReconnect({ ...base, modeRole: null, ready: false, disconnected: true }), false);
  assert.equal(shouldAutoReconnect({ ...base, ready: true, disconnected: true }), false);
  assert.equal(shouldAutoReconnect({ ...base, ready: false, disconnected: true, reconnecting: true }), false);
  assert.equal(shouldAutoReconnect({ ...base, ready: false, disconnected: false, halted: false }), false);
  assert.equal(shouldAutoReconnect({ ...base, ready: false, disconnected: true, autoAttempt: 4 }), false);
  assert.equal(shouldAutoReconnect({ ...base, ready: false, disconnected: true, autoAttempt: 3 }), true);
});

function fakeEnv() {
  const winL = new Map(), docL = new Map();
  const bus = (m) => ({
    addEventListener: (t, f) => { if (!m.has(t)) m.set(t, new Set()); m.get(t).add(f); },
    removeEventListener: (t, f) => { m.get(t)?.delete(f); }
  });
  let cur = 0;
  const doc = { ...bus(docL), visibilityState: 'hidden' };
  return {
    win: bus(winL), doc,
    now: () => cur,
    advance: (ms) => { cur += ms; },
    fireWin: (t) => { for (const f of [...(winL.get(t) || [])]) f(); },
    fireDoc: (t) => { for (const f of [...(docL.get(t) || [])]) f(); }
  };
}

ok('D1 online 触发 onOnline；visible 触发 onVisible；hidden 不触发', () => {
  const env = fakeEnv();
  let online = 0, visible = 0;
  const detach = attachLiveness({ onOnline: () => online++, onVisible: () => visible++ }, { win: env.win, doc: env.doc, now: env.now, minGapMs: 1200 });
  env.doc.visibilityState = 'hidden';
  env.fireDoc('visibilitychange');
  assert.equal(visible, 0);
  env.doc.visibilityState = 'visible';
  env.fireDoc('visibilitychange');
  assert.equal(visible, 1);
  env.advance(5000);
  env.fireWin('online');
  assert.equal(online, 1);
  detach();
});

ok('D2 minGap 内连发只触发一次（online 后紧跟 visible 不重复发起）', () => {
  const env = fakeEnv();
  let online = 0, visible = 0;
  const detach = attachLiveness({ onOnline: () => online++, onVisible: () => visible++ }, { win: env.win, doc: env.doc, now: env.now, minGapMs: 1200 });
  env.doc.visibilityState = 'visible';
  env.fireWin('online');
  env.advance(300);
  env.fireDoc('visibilitychange'); // 距上次 300ms < 1200 → 忽略
  assert.equal(online, 1);
  assert.equal(visible, 0);
  env.advance(1000);               // 距上次 1300ms → 放行
  env.fireDoc('visibilitychange');
  assert.equal(visible, 1);
  detach();
});

ok('D3 detach 后不再触发；回调抛错不外泄', () => {
  const env = fakeEnv();
  let n = 0;
  const detach = attachLiveness({ onOnline: () => { n++; throw new Error('boom'); } }, { win: env.win, doc: env.doc, now: env.now, minGapMs: 0 });
  assert.doesNotThrow(() => env.fireWin('online'));
  assert.equal(n, 1);
  detach();
  env.advance(5000);
  assert.doesNotThrow(() => env.fireWin('online'));
  assert.equal(n, 1);
});

console.log(`\nNETERROR: ${pass} passed${process.exitCode ? ' / FAIL' : ' / 0 failed'}`);
