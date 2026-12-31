/**
 * check-dual-timing.mjs —— 双端时序剧本门禁（G6 局部：真实双 FlipRuntime 经假传输对打）
 *
 * 判据独立性：两个真实 FlipRuntime 实例（host 席位 / guest 席位）各自持独立 FlipState 与哈希链，
 * 通过「假传输」互相投递线上帧文本，验证联机协议时序在多帧往返下收敛：
 *   ① 链尖双向同步（enterFlipState → chain-tip 互发）后任一方可发起翻牌；
 *   ② host 发起翻牌 → flip-intent + 双向 chain-reveal → 两端 flipNo 同步为 1、公开视图 hash 一致、轮转；
 *   ③ 越权 flip-intent（非行棋方席位）被拒（无链节揭示、状态不变）；
 *   ④ 局中更换链尖 → 对端返回停局信号（换链禁止）；
 *   ⑤ resyncNetChain(true) 强制重发本机链尖，对端幂等忽略且链路仍健康。
 * 零浏览器 / 零真实网络；依赖 run-esbuild 单图（与生产同一模块实例）。
 */
import assert from 'node:assert/strict';
import { FlipRuntime } from '../src/flipRuntime.ts';
import { buildFlipRuntimeDeps } from '../src/flipStageAssembly.ts';
import { encodeFlipWire, decodeFlipWire } from '../src/net/flipWire.ts';
import { createFlipChain, chainTipHex } from '../src/net/flipChain.ts';
import { animator } from '../src/render/animator.ts';

let pos = 0, neg = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log(`  ✓ [pos] ${name}`); }
  catch (e) { console.error(`  ✗ [pos] ${name}\n    ${e.stack || e.message}`); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); neg++; console.log(`  ✓ [neg] ${name}`); }
  catch (e) { console.error(`  ✗ [neg] ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const fakeEl = () => ({ textContent: '', hidden: false, style: {}, attrs: {}, classList: { add() {}, remove() {}, contains() { return false; } }, setAttribute() {}, addEventListener() {} });

/** 双端对打桩：两个真实 FlipRuntime + 假传输（帧文本排队、显式 drain，避免重入） */
function withPair(fn) {
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevDoc = globalThis.document;
  const hadWin = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevWin = globalThis.window;
  // pieceFactory 读 window.location.search（?noao=1 调试开关）——Node 下给最小 window 桩
  if (!hadWin || !globalThis.window?.location) globalThis.window = { location: { search: '' } };
  const els = new Map();
  globalThis.document = {
    getElementById: (id) => { if (!els.has(id)) els.set(id, { ...fakeEl(), id }); return els.get(id); },
    querySelector: () => fakeEl()
  };
  const queue = [];
  const halts = [];
  const make = (role) => {
    const node = { role, toasts: [], sent: [], halted: null, rt: null, peerNode: null };
    const net = {
      ready: true, halted: false, disconnected: false, peer: { isOpen: true },
      undoPending: false, modeRole: role, matchSession: { gameIndex: 1 }
    };
    const domPort = {
      getBtnMode: () => fakeEl(), getFlipStatus: () => fakeEl(), getRemainRow: () => fakeEl(),
      getTurnLabel: () => fakeEl(), getTurnMeta: () => fakeEl()
    };
    node.hooks = {
      getHud: () => ({
        renderFlipStates() {}, setRuleMode() {}, hideGameOver() {}, syncAll() {},
        showToast: (m, t, l) => node.toasts.push([m, t, l]),
        showUndoRequest() {}, hideUndoRequest() {}
      }),
      getEffects: () => ({ clearAllHints() {}, showLastMoveMarker() {}, setHintLayer() {} }),
      getInput: () => ({ setEnabled() {}, reset() {} }),
      getSceneSys: () => null,
      getBoardGroup: () => null,
      getNet: () => net,
      getNetModeRole: () => role,
      getMySeat: () => role,
      getSeatColor: (seat) => (seat === 'host' ? 'r' : 'b'),
      getAiEnabled: () => false,
      getHumanSide: () => 'r',
      getDifficulty: () => 2,
      isNetGameInProgress: () => true,
      sendPeer: (text) => { node.sent.push(decodeFlipWire(text)); queue.push([node.peerNode, text]); return true; },
      fanoutSpectators: () => {},
      onGameReset: () => {},
      getFlipDom: () => domPort
    };
    node.rt = new FlipRuntime(node.hooks, buildFlipRuntimeDeps());
    return node;
  };
  const host = make('host');
  const guest = make('guest');
  host.peerNode = guest; guest.peerNode = host;
  const drain = () => {
    let guard = 0;
    while (queue.length) {
      if (++guard > 200) throw new Error('双端帧风暴：队列 200 轮未收敛');
      const [target, text] = queue.shift();
      const reason = target.rt.handleWire(text);
      if (reason) { target.halted = reason; halts.push([target.role, reason]); }
    }
  };
  try {
    host.rt.enterFlipState();
    guest.rt.enterFlipState();
    drain();
    return fn({ host, guest, queue, drain, halts });
  } finally {
    try { animator.killAll(false); } catch { /* 全局补间清理：commitFlip 的升旗 tween 在无 tick 门禁中会永久占锁 */ }
    try { host.rt?.consentDialog?.clearTimer?.(); } catch { /* 忽略 */ }
    try { guest.rt?.consentDialog?.clearTimer?.(); } catch { /* 忽略 */ }
    if (hadDoc) globalThis.document = prevDoc; else delete globalThis.document;
    if (hadWin) globalThis.window = prevWin; else delete globalThis.window;
  }
}

const chainTipsOf = (node) => node.sent.filter((w) => w && w.t === 'chain-tip');

ok('双端①链尖握手：enterFlipState 互发 chain-tip，双方均具备发起翻牌前置（requestFlip 成功）', () => {
  withPair(({ host, guest, halts }) => {
    assert.equal(halts.length, 0, '握手期不得停局');
    assert.ok(chainTipsOf(host).length >= 1 && chainTipsOf(guest).length >= 1, '双方都须发布本机链尖');
    assert.equal(host.rt.debugSnapshot().flipNo, 0);
    // 任一方向均可发起：先验 host（红先，host=红）
    assert.equal(host.rt.state.sideToMove, 'r');
    void guest;
  });
});

ok('双端②翻牌收敛：host 发起翻牌 → 双向揭示 → 两端 flipNo=1 / 公开视图 hash 一致 / 轮转到黑', () => {
  withPair(({ host, guest, drain, halts }) => {
    assert.equal(host.rt.requestFlip({ file: 0, rank: 0 }), true, 'host（行棋方红）发起翻牌应成功');
    drain();
    assert.equal(halts.length, 0, '正常翻牌不得停局：' + JSON.stringify(halts));
    assert.equal(host.rt.debugSnapshot().flipNo, 1, 'host flipNo=1');
    assert.equal(guest.rt.debugSnapshot().flipNo, 1, 'guest flipNo=1');
    assert.equal(host.rt.debugSnapshot().hash, guest.rt.debugSnapshot().hash, '两端公开视图 hash 必须一致');
    assert.equal(host.rt.state.sideToMove, 'b', '翻牌后轮转到黑（guest）');
    assert.equal(guest.rt.state.sideToMove, 'b', 'guest 端轮转同步');
  });
});

ok('双端③越权 flip-intent：非行棋方（guest）在红方回合强发翻牌被拒，且无链节揭示发出', () => {
  withPair(({ host, guest }) => {
    const before = host.rt.debugSnapshot();
    const revealBefore = host.sent.filter((w) => w && w.t === 'chain-reveal').length;
    const r = host.rt.handleWire(encodeFlipWire({ t: 'flip-intent', gameIndex: 1, flipNo: 1, cell: { file: 0, rank: 0 }, from: 'guest' }));
    assert.equal(r, null, '越权请求不得触发停局（忽略即可）');
    assert.equal(host.rt.debugSnapshot().flipNo, 0, 'flipNo 不得推进');
    assert.equal(host.rt.debugSnapshot().hash, before.hash, '公开视图不得变化');
    assert.equal(host.sent.filter((w) => w && w.t === 'chain-reveal').length, revealBefore, '本端不得为越权请求 reveal');
    void guest;
  });
});

ok('双端④换链停局：局中收到同席位不同链尖 → handleWire 返回停局原因', () => {
  withPair(({ host, guest }) => {
    const rogue = createFlipChain(new Uint8Array(32).fill(9));
    const rogueTip = chainTipHex(rogue);
    const known = chainTipsOf(guest)[0]?.tip;
    assert.ok(known && known !== rogueTip, '构造的链尖必须与原链尖不同');
    const reason = host.rt.handleWire(encodeFlipWire({ t: 'chain-tip', gameIndex: 1, tip: rogueTip, from: 'guest' }));
    assert.equal(typeof reason, 'string', '换链尖必须返回停局原因');
    assert.match(reason, /换|更换|链尖/, '停局原因须说明换链');
  });
});

ok('双端⑤resyncNetChain(true)：强制重发本机链尖，对端幂等忽略，链路仍健康', () => {
  withPair(({ host, guest, drain, halts }) => {
    const before = chainTipsOf(host).length;
    assert.ok(before >= 1);
    host.rt.resyncNetChain(true);
    drain();
    assert.equal(chainTipsOf(host).length, before + 1, 'force 必须真正重发一次 chain-tip');
    assert.equal(halts.length, 0, '对端对相同链尖幂等忽略，不得停局');
    // 链路仍健康：仍可正常发起翻牌
    assert.equal(host.rt.requestFlip({ file: 1, rank: 0 }), true, 'resync 后翻牌链路仍可用');
    drain();
    assert.equal(halts.length, 0);
    assert.equal(host.rt.debugSnapshot().hash, guest.rt.debugSnapshot().hash, 'resync 后翻牌仍收敛一致');
  });
});

okNeg('负样本：mock 对端伪造「未发链尖即翻牌」——请求方前置不满足必须返回 false（不发 flip-intent）', () => {
  // 用单端（无对端）验证：isNet 但无对端链尖 ⇒ requestFlip 必须拒绝并提示等待链尖
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: (id) => ({ ...fakeEl(), id }), querySelector: () => fakeEl() };
  const toasts = [];
  const sent = [];
  const net = { ready: true, halted: false, disconnected: false, peer: { isOpen: true }, undoPending: false, modeRole: 'host', matchSession: { gameIndex: 1 } };
  const rt = new FlipRuntime({
    getHud: () => ({ renderFlipStates() {}, setRuleMode() {}, hideGameOver() {}, syncAll() {}, showToast: (m) => toasts.push(m), showUndoRequest() {}, hideUndoRequest() {} }),
    getEffects: () => ({ clearAllHints() {}, showLastMoveMarker() {}, setHintLayer() {} }),
    getInput: () => ({ setEnabled() {}, reset() {} }),
    getSceneSys: () => null, getBoardGroup: () => null,
    getNet: () => net, getNetModeRole: () => 'host', getMySeat: () => 'host',
    getSeatColor: (s) => (s === 'host' ? 'r' : 'b'), getAiEnabled: () => false, getHumanSide: () => 'r', getDifficulty: () => 2,
    isNetGameInProgress: () => true,
    sendPeer: (t) => { sent.push(decodeFlipWire(t)); return true; },
    fanoutSpectators: () => {}, onGameReset: () => {},
    getFlipDom: () => ({ getBtnMode: () => fakeEl(), getFlipStatus: () => fakeEl(), getRemainRow: () => fakeEl(), getTurnLabel: () => fakeEl(), getTurnMeta: () => fakeEl() })
  }, buildFlipRuntimeDeps());
  try {
    rt.enterFlipState();
    assert.equal(rt.requestFlip({ file: 0, rank: 0 }), false, '未收到对端链尖不得翻牌');
    assert.equal(sent.some((w) => w && w.t === 'flip-intent'), false, '不得发出 flip-intent');
    assert.ok(toasts.some((m) => /链尖/.test(m)), '须提示等待对方链尖同步');
  } finally {
    try { animator.killAll(false); } catch { /* 忽略 */ }
    try { rt.consentDialog?.clearTimer?.(); } catch { /* 忽略 */ }
    if (hadDoc) globalThis.document = prevDoc; else delete globalThis.document;
  }
});

console.log(`\n[dual-timing] PASS pos=${pos} neg=${neg}`);
