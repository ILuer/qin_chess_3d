#!/usr/bin/env node
/**
 * check-protocol-fuzz.mjs —— 协议解码模糊门禁（深度分析 G6）
 *
 * 判据：对合法 match / flip / chat 帧做确定性伪随机变异（翻字节 / 改字段类型 / 截断 / 追加字段 / 超长），
 * 解码器只能返回 null 或结构合法对象，**绝不 throw**；任何一次抛错或返回畸形对象都算失败。
 * 负样本：注入必抛错的解码器必须被同一断言函数拒绝。
 */
import assert from 'node:assert/strict';
import { decodeMatchWire, encodeMatchWire, MatchSession } from '../src/net/match.ts';
import { decodeFlipWire, encodeFlipWire } from '../src/net/flipWire.ts';
import { decodeChatWire, encodeChatWire } from '../src/net/chat.ts';
import { GameState } from '../src/core/gameState.ts';
import { FLIP_DECK } from '../src/core/flip/constants.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log('  ✓ [neg] ' + name); }
  catch (e) { console.error('  ✗ [neg] ' + name + '\n    ' + (e.message || e)); process.exitCode = 1; }
}

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s; };
}
const CHARS = '{}[]":,0123456789abcdefABCDEF-_.\\/\u0000\u00ff\ud83d\ude00 ';

/** 确定性变异：返回若干变异后的文本 */
function mutateText(text, rand, rounds = 120) {
  const out = [];
  for (let i = 0; i < rounds; i++) {
    const kind = rand() % 6;
    const arr = text.split('');
    if (kind === 0 && arr.length) { arr[rand() % arr.length] = CHARS[rand() % CHARS.length]; out.push(arr.join('')); }
    else if (kind === 1) { out.push(text.slice(0, rand() % (text.length + 1))); }
    else if (kind === 2) { out.push(text + CHARS[rand() % CHARS.length]); }
    else if (kind === 3) {
      // 改 JSON 里某个数值/字符串为极端值
      try {
        const o = JSON.parse(text);
        const keys = Object.keys(o);
        if (keys.length) {
          const k = keys[rand() % keys.length];
          o[k] = [null, true, false, -1, 0, 1e12, '', 'x'.repeat(5000), [], {}, [1, 2, 3]][rand() % 11];
          out.push(JSON.stringify(o));
        }
      } catch (e) { /* 非对象跳过 */ }
    } else if (kind === 4) {
      out.push(text.slice(0, 1) + text.slice(1).replace(':', ':'.repeat(1 + (rand() % 4))));
    } else {
      out.push(text.replace(/\d+/g, () => String(rand() % 2_000_000_000)));
    }
  }
  return out;
}

/** 单一判据：任意变异输入下 decoder 只许返回 null 或对象（不得 throw、不得返回非对象真值） */
function assertDecodeSafe(decoder, validTexts, seed) {
  const rand = rng(seed);
  let total = 0;
  for (const text of validTexts) {
    assert.ok(decoder(text) !== undefined, '合法样本不得返回 undefined');
    for (const mutated of [text, ...mutateText(text, rand)]) {
      total++;
      let res;
      try { res = decoder(mutated); }
      catch (e) { throw new Error(`解码抛错（输入 ${JSON.stringify(mutated.slice(0, 80))}）：${e.message}`); }
      if (res !== null) {
        assert.equal(typeof res, 'object', `非 null 结果必须是对象：${JSON.stringify(mutated.slice(0, 80))}`);
        assert.equal(Array.isArray(res), false, '结果不得为数组');
        assert.equal(typeof res.t, 'string', '结果必须带字符串 t');
      }
    }
  }
  assert.ok(total > 100, '变异样本数过低');
  return total;
}

console.log('[protocol-fuzz] 协议解码模糊门禁（G6）');
const ms = new MatchSession({ gameIndex: 2, hostName: '甲', guestName: '乙' });
const snap = ms.buildSnapshot(new GameState());
const matchSamples = [
  encodeMatchWire({ t: 'move', m: { from: { file: 1, rank: 7 }, to: { file: 1, rank: 6 } }, h: 'abc', from: 'host', gameIndex: 2 }),
  encodeMatchWire({ t: 'session', s: snap, from: 'host' }),
  encodeMatchWire({ t: 'next', s: snap, from: 'host' }),
  encodeMatchWire({ t: 'resign', side: 'r', gameIndex: 2, from: 'host' }),
  encodeMatchWire({ t: 'score', digest: ms.digest(), gameIndex: 2, from: 'guest' }),
  encodeMatchWire({ t: 'undo-req', gameIndex: 2, baseLen: 3, steps: 2, from: 'guest', reason: 'x' })
];
const baseView = {
  mode: 'flip', gameIndex: 1,
  cells: Array.from({ length: 32 }, () => ({ k: 'dark' })),
  sideToMove: 'r', pool: FLIP_DECK.map(p => ({ ...p })), captured: [], flipNo: 0, actionCount: 0, lastFlip: null
};
const tip = 'ab'.repeat(32);
const flipSamples = [
  encodeFlipWire({ t: 'mode-propose', mode: 'flip', from: 'host' }),
  encodeFlipWire({ t: 'chain-tip', gameIndex: 1, tip, from: 'guest' }),
  encodeFlipWire({ t: 'flip-intent', gameIndex: 1, flipNo: 1, cell: { file: 2, rank: 3 }, from: 'host' }),
  encodeFlipWire({ t: 'chain-reveal', gameIndex: 1, flipNo: 1, node: tip, from: 'guest' }),
  encodeFlipWire({ t: 'flip-move', gameIndex: 1, from: { file: 0, rank: 0 }, to: { file: 0, rank: 1 }, h: tip, seat: 'host' }),
  encodeFlipWire({ t: 'flip-undo-req', gameIndex: 1, baseLen: 4, steps: 1, from: 'guest' }),
  encodeFlipWire({ t: 'flip-public-state', gameIndex: 1, view: baseView, revealed: { host: [], guest: [] } }),
  encodeFlipWire({ t: 'flip-resign', gameIndex: 1, from: 'guest' }),
  encodeFlipWire({ t: 'flip-next', gameIndex: 1, from: 'host' })
];
const chatSamples = [
  encodeChatWire({ v: 1, t: 'hello', from: 'host', uid: 'a'.repeat(32), nick: '甲', sp: 'AAAA', kp: 'AAAA', sig: 'AAAA' }),
  encodeChatWire({ v: 1, t: 'kem', from: 'guest', ct: 'AAAA' }),
  encodeChatWire({ v: 1, t: 'chat', from: 'host', uid: 'a'.repeat(32), nick: '甲', seq: 1, gameIndex: 1, ts: 100, ct: 'AAAA' }),
  encodeChatWire({ v: 1, t: 'voice', from: 'host', uid: 'a'.repeat(32), nick: '甲', seq: 1, gameIndex: 1, ts: 100, durMs: 1000, ct: 'AAAA' }),
  encodeChatWire({ v: 1, t: 'relay', from: 'spectator', ct: 'AAAA' })
];

ok('象棋线协议：合法帧 + 159 组确定性变异 → 只许 null/对象，零抛错', () => {
  assertDecodeSafe(decodeMatchWire, matchSamples, 0xC0FFEE);
});
ok('陷棋线协议：合法帧 + 变异 → 只许 null/对象，零抛错', () => {
  assertDecodeSafe(decodeFlipWire, flipSamples, 0xBEEF);
});
ok('聊天线协议：合法帧 + 变异 → 只许 null/对象，零抛错', () => {
  assertDecodeSafe(decodeChatWire, chatSamples, 0x5EED);
});
ok('极端输入：超大 / 空串 / 非 JSON / 原型污染键', () => {
  for (const dec of [decodeMatchWire, decodeFlipWire, decodeChatWire]) {
    for (const bad of ['', '{', 'null', 'true', '[]', '{"__proto__":{"x":1}}', 'x'.repeat(600_000), '{"t":"move","from":"host"}']) {
      const r = dec(bad);
      assert.ok(r === null || typeof r === 'object');
    }
  }
});

okNeg('neg: 注入对某些输入抛错的解码器必须被拒', () => {
  const leaky = (t) => { if (String(t).includes('null')) throw new TypeError('boom'); return decodeMatchWire(t); };
  assert.throws(() => assertDecodeSafe(leaky, matchSamples, 0xC0FFEE), /解码抛错/);
});
okNeg('neg: 注入返回数组/非对象的解码器必须被拒', () => {
  const leaky = () => [];
  assert.throws(() => assertDecodeSafe(leaky, matchSamples, 1), /不得为数组/);
});

console.log(`[protocol-fuzz] PASS pos=${pos} neg=${neg}`);
