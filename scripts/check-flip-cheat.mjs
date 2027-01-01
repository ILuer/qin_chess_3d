/**
 * check-flip-cheat.mjs —— 陷棋联机防作弊二轮门禁（C1/N3 · C2/N2 · C3/N5）
 *
 * 判据独立性：期望值由本文件手写（哪一方在行棋、超时多长、重发几次），
 * 被测对象为真实 FlipRuntime（与 src 同一次 esbuild 图、同一模块实例）+ 纯策略；
 * 每条判据配「同消息不同条件必须被接受」的对照（证明拒绝确实来自目标判据，而非无关原因恒拒）。
 */
import assert from 'node:assert/strict';
import { FlipRuntime, FLIP_UNDO_REPLY_TIMEOUT_MS } from '../src/flipRuntime.ts';
import { buildFlipRuntimeDeps } from '../src/flipStageAssembly.ts';
import { planFlipIntentGate, planChainRevealGate } from '../src/core/flip/wiringPolicy.ts';
import { encodeFlipWire, decodeFlipWire } from '../src/net/flipWire.ts';
import { resolveFlipDom, browserFlipDom } from '../src/ui/flipDomView.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log(`  ✓ [pos] ${name}`); }
  catch (e) { console.error(`  ✗ [pos] ${name}\n    ${e.message}`); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
  catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const HEX64 = 'ab'.repeat(32);
const seatColorOf = (seat) => (seat === 'host' ? 'r' : seat === 'guest' ? 'b' : null);

// ── 1) 纯策略：flip-intent / chain-reveal 发送方闸门 ─────────────────────────
function assertIntentGate(gate = planFlipIntentGate) {
  const base = { sender: 'guest', sideToMove: 'r', seatColorOf, flipNo: 1, expectedFlipNo: 1 };
  // 对照正样本：guest=黑，黑方回合 → 接受
  assert.equal(gate({ ...base, sideToMove: 'b' }).action, 'accept', '行棋方席位发 flip-intent 必须接受');
  // C1/N3：guest=黑，红方回合（房主行棋）→ 拒绝
  assert.equal(gate(base).action, 'ignore', 'C1 非行棋方席位发 flip-intent 必须拒绝');
  assert.equal(gate({ ...base, sender: 'spectator', sideToMove: 'b' }).action, 'ignore', '非棋手席位必须拒绝');
  assert.equal(gate({ ...base, flipNo: 2, sideToMove: 'b' }).action, 'ignore', 'flipNo 非当前待翻必须拒绝');
}

function assertRevealGate(gate = planChainRevealGate) {
  const base = { sender: 'guest', flipNo: 1, expectedFlipNo: 1, hasPendingIntent: true };
  assert.equal(gate(base).action, 'accept', '有对应翻牌请求的链节揭示必须接受（任一棋手席位均可揭示）');
  assert.equal(gate({ ...base, hasPendingIntent: false }).action, 'ignore', 'C1 无翻牌意图的链节揭示必须拒绝');
  assert.equal(gate({ ...base, flipNo: 2 }).action, 'ignore', '非当前待翻 flipNo 的揭示必须拒绝');
  assert.equal(gate({ ...base, sender: 'spectator' }).action, 'ignore', '观众席位揭示必须拒绝');
}

ok('C1/N3 纯策略 planFlipIntentGate：行棋方席位接受；非行棋方/非棋手/flipNo 不符一律忽略', () => assertIntentGate());
ok('C1/N3 纯策略 planChainRevealGate：有意图的当前 flipNo 接受；无意图/抢跑/观众一律忽略', () => assertRevealGate());
okNeg('neg: 放宽 flip-intent 闸门（只看 flipNo 不校验行棋方）必须被拒', () => {
  const leaky = (i) => (i.flipNo === i.expectedFlipNo && (i.sender === 'host' || i.sender === 'guest'))
    ? { action: 'accept' } : { action: 'ignore' };
  assert.throws(() => assertIntentGate(leaky), /C1 非行棋方席位发 flip-intent 必须拒绝/);
});
okNeg('neg: 放宽 chain-reveal 闸门（忽略 hasPendingIntent）必须被拒', () => {
  const leaky = (i) => (i.sender === 'host' || i.sender === 'guest') && i.flipNo === i.expectedFlipNo
    ? { action: 'accept' } : { action: 'ignore' };
  assert.throws(() => assertRevealGate(leaky), /无翻牌意图的链节揭示必须拒绝/);
});

// ── 2) 真实 FlipRuntime 桩 ────────────────────────────────────────────────────
function withRuntime(fn, opts = {}) {
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevDoc = globalThis.document;
  const sent = [];
  const toasts = [];
  const hudCalls = [];
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) {
      const classes = new Set();
      els.set(id, {
        id, textContent: '', hidden: true, style: {}, attrs: {},
        classList: { add: (k) => classes.add(k), remove: (k) => classes.delete(k), contains: (k) => classes.has(k) },
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener() {}
      });
    }
    return els.get(id);
  };
  globalThis.document = opts.documentOverride ?? { getElementById: getEl, querySelector: () => null };

  const net = {
    ready: true, halted: false, disconnected: false, peer: { isOpen: true },
    undoPending: false, modeRole: 'host', matchSession: { gameIndex: 1 }
  };
  const hooks = {
    getHud: () => ({
      renderFlipStates() {}, setRuleMode() {}, hideGameOver() {}, syncAll() {},
      showToast: (m, t, l) => { toasts.push([m, t, l]); },
      showUndoRequest: (o) => { hudCalls.push(['showUndoRequest', o]); },
      hideUndoRequest: () => { hudCalls.push(['hideUndoRequest']); }
    }),
    getEffects: () => ({ clearAllHints() {}, showLastMoveMarker() {}, setHintLayer() {} }),
    getInput: () => ({ setEnabled() {}, reset() {} }),
    getSceneSys: () => null,
    getBoardGroup: () => null,
    getNet: () => net,
    getNetModeRole: () => 'host',
    getMySeat: () => 'host',
    getSeatColor: seatColorOf,
    getAiEnabled: () => false,
    getHumanSide: () => 'r',
    getDifficulty: () => 2,
    isNetGameInProgress: () => true,
    sendPeer: (text) => { sent.push(decodeFlipWire(text)); return true; },
    fanoutSpectators: () => {},
    onGameReset: () => {},
    playCombatMove: (m, mesh, victim, finish) => { finish(); },
    playRoutEnd: (w, done) => { done && done(); },
    ...opts.hookOverrides
  };
  let rt = null;
  const baseDeps = buildFlipRuntimeDeps();
  const deps = opts.makeDeps ? opts.makeDeps(baseDeps) : baseDeps;
  const Ctor = opts.Ctor ?? FlipRuntime;
  try {
    rt = new Ctor(hooks, deps);
    rt.enterFlipState();
    return fn({ rt, sent, toasts, hudCalls, net });
  } finally {
    try { rt?.consentDialog?.clearTimer?.(); } catch { /* 忽略 */ }
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
  }
}

const intentText = (from, flipNo = 1, cell = { file: 0, rank: 0 }) =>
  encodeFlipWire({ t: 'flip-intent', gameIndex: 1, flipNo, cell, from });
const revealText = (from, flipNo = 1, node = HEX64) =>
  encodeFlipWire({ t: 'chain-reveal', gameIndex: 1, flipNo, node, from });
const undoReqText = (from, baseLen, steps) =>
  encodeFlipWire({ t: 'flip-undo-req', gameIndex: 1, baseLen, steps, from });

/** 用假定时器捕获 FlipRuntime 的看门狗 setTimeout（仅拦截 20s 悔棋超时）；返回触发函数 */
function withFakeUndoTimer(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = [];
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (ms === FLIP_UNDO_REPLY_TIMEOUT_MS) {
      const t = { cb, ms, cleared: false };
      timers.push(t);
      return { __fakeUndoTimer: t };
    }
    return realSetTimeout(cb, ms, ...args);
  };
  globalThis.clearTimeout = (id) => {
    if (id && id.__fakeUndoTimer) { id.__fakeUndoTimer.cleared = true; return; }
    return realClearTimeout(id);
  };
  try {
    return fn({ timers });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

// ── 3) N3/C1：跨回合 flip-intent 必须被拒；行棋方回合同样消息必须被接受（对照） ──
ok('N3/C1：对手在你的回合强发 flip-intent 必须被拒（无 reveal、无 pending 意图）', () => {
  withRuntime(({ rt, sent }) => {
    // host=红，初始 sideToMove=红（房主行棋）；guest=黑越权发翻牌请求
    assert.equal(rt.state.sideToMove, 'r', '初始行棋方应为红（房主）');
    const before = sent.filter((w) => w && w.t === 'chain-reveal').length;
    rt.handleWire(intentText('guest', 1));
    const after = sent.filter((w) => w && w.t === 'chain-reveal').length;
    assert.equal(after, before, 'N3 越权 flip-intent 不得触发本端 revealLocal');
    assert.equal(rt.debugSnapshot().flipNo, 0, 'N3 越权 flip-intent 不得推进 flipNo');
  });
});

ok('N3/C1 对照：同一 flip-intent 在对方行棋时被接受（拒绝确实来自行棋方判据）', () => {
  withRuntime(({ rt, sent }) => {
    rt.state.sideToMove = 'b';   // 轮到客方（黑）
    const before = sent.filter((w) => w && w.t === 'chain-reveal').length;
    rt.handleWire(intentText('guest', 1));
    const after = sent.filter((w) => w && w.t === 'chain-reveal').length;
    assert.equal(after, before + 1, '行棋方 flip-intent 必须被接受并回发本端 chain-reveal');
    assert.ok(sent.some((w) => w && w.t === 'chain-reveal' && w.from === 'host' && w.flipNo === 1));
  });
});

ok('N3/C1：无翻牌意图时抢跑的 chain-reveal 不改变状态（不提前 reveal）', () => {
  withRuntime(({ rt }) => {
    const before = JSON.stringify(rt.debugSnapshot());
    rt.handleWire(revealText('guest', 1));
    assert.equal(JSON.stringify(rt.debugSnapshot()), before, '抢跑 chain-reveal 不得改变局面快照');
  });
});

// ── 4) N2/C2：陷棋悔棋协商 20s 超时自动撤回/解除 ────────────────────────────
ok('N2/C2：应答方超时 20s 自动收起浮层并解除 pending（不再永久锁盘）', () => {
  withFakeUndoTimer(({ timers }) => withRuntime(({ rt, hudCalls, toasts }) => {
    rt.state.actions.push({ kind: 'flip' }, { kind: 'move' });
    rt.handleWire(undoReqText('guest', 2, 1));
    assert.ok(hudCalls.some((c) => c[0] === 'showUndoRequest'), '收到合法悔棋请求须弹确认浮层');
    assert.equal(rt.hasPendingNegotiation(), true, '等待答复期间应挂起');
    const t = timers.find((x) => x.ms === FLIP_UNDO_REPLY_TIMEOUT_MS);
    assert.ok(t, '须登记 20s 看门狗定时器');
    t.cb();
    assert.ok(hudCalls.some((c) => c[0] === 'hideUndoRequest'), '超时须收起悔棋确认浮层');
    assert.equal(rt.hasPendingNegotiation(), false, 'N2 超时后不得残留 pending');
    assert.ok(toasts.some((x) => /超时/.test(x[0])), '超时须提示玩家');
  }));
});

ok('N2/C2：发起方超时 20s 自动发 flip-undo-cancel 并撤回（不再永久挂起）', () => {
  withFakeUndoTimer(({ timers }) => withRuntime(({ rt, sent, toasts }) => {
    rt.state.actions.push({ kind: 'flip' }, { kind: 'move' }, { kind: 'move' });
    assert.equal(rt.requestNetUndo(), true, '合法悔棋请求应发出');
    assert.equal(rt.hasPendingNegotiation(), true);
    const t = timers.find((x) => x.ms === FLIP_UNDO_REPLY_TIMEOUT_MS);
    assert.ok(t, '须登记 20s 看门狗定时器');
    t.cb();
    assert.ok(sent.some((w) => w && w.t === 'flip-undo-cancel' && w.from === 'host'),
      'N2 发起方超时须自动发 flip-undo-cancel');
    assert.equal(rt.hasPendingNegotiation(), false, 'N2 超时后不得残留 pending');
    assert.ok(toasts.some((x) => /未应答/.test(x[0])), '超时须提示「对方未应答」');
  }));
});

ok('N2/C2 对照：未超时前收到 ack 正常回退并清除看门狗（不误触发超时）', () => {
  withFakeUndoTimer(({ timers }) => withRuntime(({ rt, sent }) => {
    rt.state.actions.push({ kind: 'flip' }, { kind: 'move' }, { kind: 'move' });
    assert.equal(rt.requestNetUndo(), true);
    const t = timers.find((x) => x.ms === FLIP_UNDO_REPLY_TIMEOUT_MS);
    rt.handleWire(encodeFlipWire({ t: 'flip-undo-ack', gameIndex: 1, baseLen: 3, steps: 2, from: 'guest' }));
    assert.equal(t.cleared, true, '收到 ack 后须清除看门狗');
    const n = sent.length;
    t.cb();   // 即便回调被误触，也不得再动作
    assert.equal(rt.hasPendingNegotiation(), false);
    assert.equal(sent.filter((w) => w && w.t === 'flip-undo-cancel').length, 0, '超时回调不得误发 cancel');
    void n;
  }));
});

// ── 5) N5/C3：resyncNetChain(true) 必须真正重发本机链尖 ─────────────────────
ok('N5/C3：resyncNetChain(true) 真正重发 chain-tip；非 force 仍幂等', () => {
  withRuntime(({ rt, sent }) => {
    const tips = () => sent.filter((w) => w && w.t === 'chain-tip' && w.from === 'host').length;
    assert.equal(tips(), 1, 'enterFlipState(联机) 应发布一次链尖');
    rt.resyncNetChain();
    assert.equal(tips(), 1, '非 force 同 tip 幂等');
    rt.resyncNetChain(true);
    assert.equal(tips(), 2, 'N5 force 重发必须真正发出第二次 chain-tip');
  });
});

// ── 6) A4：flipRuntime 零直连 DOM —— DOM 只在 ui/flipDomView（注入端口优先），运行时只经端口访问 ──
ok('A4：resolveFlipDom 行为（注入优先 / 注入抛错回退 / 缺省浏览器实现按 id·选择器查询）', () => {
  const port = { getBtnMode: () => 'btn', getFlipStatus: () => 'st', getRemainRow: () => 'rw', getTurnLabel: () => 'tl', getTurnMeta: () => 'tm' };
  assert.equal(resolveFlipDom(() => port), port, '注入端口优先');
  assert.equal(resolveFlipDom(() => { throw new Error('boom'); }), browserFlipDom, '注入抛错须静默回退浏览器实现');
  assert.equal(resolveFlipDom(null), browserFlipDom, '缺省回退浏览器实现');
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevDoc = globalThis.document;
  const seen = [];
  globalThis.document = {
    getElementById: (id) => { seen.push('#' + id); return { id }; },
    querySelector: (sel) => { seen.push(sel); return { sel }; }
  };
  try {
    assert.equal(browserFlipDom.getBtnMode().id, 'btn-mode');
    assert.equal(browserFlipDom.getFlipStatus().id, 'flip-status');
    assert.equal(browserFlipDom.getRemainRow().id, 'flip-remain-row');
    assert.equal(browserFlipDom.getTurnLabel().sel, '#hud .turn-label');
    assert.equal(browserFlipDom.getTurnMeta().sel, '#hud .turn-meta');
  } finally { if (hadDoc) globalThis.document = prevDoc; else delete globalThis.document; }
});

/** document 陷阱：任何直接属性访问都抛错（运行时若直连 DOM 必炸） */
const makeTrapDocument = () => new Proxy({}, {
  get(_t, prop) { throw new Error('A4 直连 document.' + String(prop)); }
});
const makeFakeFlipUi = () => ({
  createConsentDialog: () => ({ init() {}, show() {}, hide() {}, isVisible: () => false, clearTimer() {} }),
  attachTransitionSkip: () => () => {}
});

function assertFlipRuntimeUsesPortOnly(opts = {}) {
  const fake = {
    btnMode: { textContent: '', hidden: false }, flipStatus: { textContent: '', hidden: false },
    remainRow: { hidden: false }, turnLabel: { textContent: '' }, turnMeta: { textContent: '' }
  };
  const dom = {
    getBtnMode: () => fake.btnMode, getFlipStatus: () => fake.flipStatus, getRemainRow: () => fake.remainRow,
    getTurnLabel: () => fake.turnLabel, getTurnMeta: () => fake.turnMeta
  };
  withRuntime(({ rt }) => {
    assert.match(fake.flipStatus.textContent, /陷棋/, 'updateHud 须把状态写进注入的 flipStatus（不依赖全局 document）');
    assert.match(fake.turnLabel.textContent, /行动/, 'updateHud 须把回合写进注入的 turnLabel');
    rt.setRequestedMode('flip', false);
    assert.match(fake.btnMode.textContent, /玩法：陷棋/, 'setRequestedMode 须更新注入的 btnMode');
  }, {
    hookOverrides: { getFlipDom: () => dom },
    documentOverride: makeTrapDocument(),
    makeDeps: (base) => ({ ...base, ui: { ...base.ui, ...makeFakeFlipUi() } }),
    ...opts
  });
}

ok('A4：document 被陷阱代理时（任何直连访问即抛错）flipRuntime 仅经注入端口完成 enterFlipState/updateHud/setRequestedMode', () => {
  assertFlipRuntimeUsesPortOnly();
});
okNeg('A4 负样本（注入）：运行时若直连 document 取元素必须被同一断言拒绝', () => {
  class LeakyDomRuntime extends FlipRuntime {
    enterFlipState() {
      const el = document.getElementById('flip-status');   // 违规：直连 DOM
      void el;
      return super.enterFlipState();
    }
  }
  assert.throws(() => assertFlipRuntimeUsesPortOnly({ Ctor: LeakyDomRuntime }), /A4 直连 document/);
});

console.log(`\n[flip-cheat] PASS pos=${pos} neg=${neg}`);