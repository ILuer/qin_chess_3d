/**
 * check-identityvault.mjs —— 身份保险箱门禁（本机快速解锁）
 *
 * 覆盖：PIN 加封/解封往返 / 错 PIN 拒绝 / 篡改拒绝 / 坏档拒绝 /
 *       PRF 端口桩往返 / 生物识别不可用降级 PIN / 清除 / 跨身份隔离。
 * 经 run-esbuild 加载，纯断言、不碰 DOM/three。
 */
import assert from 'node:assert/strict';
import {
  generateMnemonic, deriveIdentity, normalizeMnemonic, isValidMnemonic
} from '../src/im/identity.ts';
import {
  PIN_MIN_LEN, VAULT_STORAGE_KEY,
  isValidPin, derivePinKek, derivePrfKek, sealVault, openVault,
  encodeVault, decodeVault, hasVault, loadVault, saveVault, clearVault,
  createIdentityVault, unlockIdentityVault,
  readPinGuard, recordPinFailure, clearPinGuard, pinLockRemaining,
  VAULT_PIN_GUARD_KEY, PIN_MAX_ATTEMPTS, PIN_LOCK_BASE_MS, PIN_LOCK_MAX_MS, isLegacyUnlockPin
} from '../src/im/identityVault.ts';
import { bytesToBase64Url, base64UrlToBytes } from '../src/net/bin.ts';
import { gcm } from '@noble/ciphers/aes.js';
import { utf8Encode } from '../src/net/bin.ts';
import { createIdentityBridge } from '../src/im/identityBridge.ts';
import { ImRuntime } from '../src/im/imRuntime.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => m.has(k) ? m.get(k) : null,
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    has: (k) => m.has(k)
  };
}
const rnd = (fill) => (len) => new Uint8Array(len).fill(fill);
const mnemonic = generateMnemonic(rnd(5));
const keys = deriveIdentity(mnemonic);
const meta = { uid: keys.uid, uidShort: keys.uidShort };

console.log('── 身份保险箱门禁 ──');

ok('PIN 合法性与边界', () => {
  assert.equal(isValidPin('12345'), false);
  assert.equal(isValidPin('87654321'), false, 'C8: 纯数字 PIN 必须拒绝');
  assert.equal(isValidPin('abc12345'), true, 'C8: ≥8 位且含非数字应接受');
  assert.equal(isValidPin('  abc12345  '), true);
  assert.equal(isValidPin('a'.repeat(33)), false);
  assert.equal(PIN_MIN_LEN, 8, 'C8: PIN 最短 8 位');
});

ok('PIN KEK 确定性 + 不同 PIN 不同 key', () => {
  const salt = new Uint8Array(32).fill(9);
  const a = derivePinKek('abc12345', salt);
  const b = derivePinKek('abc12345', salt);
  const c = derivePinKek('654321', salt);
  assert.equal(a.length, 32);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

ok('PRF KEK 域分离：裸输出与派生 key 不同', () => {
  const prf = new Uint8Array(32).fill(7);
  const kek = derivePrfKek(prf);
  assert.notDeepEqual(kek, prf);
  assert.equal(kek.length, 32);
});

ok('封箱→解封往返（PIN 模式）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('abc12345', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(rec.kdf, 'pin');
  assert.equal(rec.uid, keys.uid);
  assert.equal(openVault(rec, kek), normalizeMnemonic(mnemonic));
  // 明文助记词绝不出现在记录里
  assert.equal(JSON.stringify(rec).includes(mnemonic.split(' ')[0] + ' ' + mnemonic.split(' ')[1]), false);
});

ok('错 PIN 解封被拒（GCM 认证失败）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('abc12345', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  const wrong = derivePinKek('999999', salt);
  assert.throws(() => openVault(rec, wrong), /解锁失败/);
});

ok('密文篡改被拒（改一个字节即认证失败）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('abc12345', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  const ct = base64UrlToBytes(rec.ct);
  ct[0] ^= 1;
  const bad = { ...rec, ct: bytesToBase64Url(ct) };
  assert.throws(() => openVault(bad, kek), /解锁失败/);
});

ok('坏档 / 版本不符 / 非法 UID 一律 decode 为 null', () => {
  assert.equal(decodeVault('not json'), null);
  assert.equal(decodeVault(JSON.stringify({ v: 99, kdf: 'pin' })), null);
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('abc12345', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(decodeVault(JSON.stringify({ ...rec, uid: 'bad' })), null);
  assert.equal(decodeVault(JSON.stringify({ ...rec, kdf: 'unknown' })), null);
});

ok('存储层：has/load/save/clear + 隐私模式静默降级', () => {
  const s = memStorage();
  assert.equal(hasVault(s), false);
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('abc12345', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(saveVault(s, rec), true);
  assert.equal(s.has(s ? VAULT_STORAGE_KEY : ''), true);
  assert.equal(hasVault(s), true);
  assert.equal(loadVault(s).uid, keys.uid);
  clearVault(s);
  assert.equal(hasVault(s), false);
  // 抛错的 storage 不崩
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(hasVault(throwing), false);
  assert.equal(saveVault(throwing, rec), false);
});

// PRF 端口桩：create 返回固定 32B，get 回放同一值
function prfPort() {
  const output = new Uint8Array(32).fill(11);
  return {
    async available() { return true; },
    async create() { return { credId: new Uint8Array([1, 2, 3]), prf: output }; },
    async get() { return output; }
  };
}
function noBioPort() {
  return { async available() { return false; }, async create() { return null; }, async get() { return null; } };
}

await okAsync('生物识别可用 → 创建 PRF 保险箱并解锁', async () => {
  const s = memStorage();
  const res = await createIdentityVault(mnemonic, meta, { storage: s, port: prfPort() }, rnd(6));
  assert.equal(res.kdf, 'prf');
  assert.equal(res.downgraded, false);
  assert.ok(res.record.credId);
  const unlocked = await unlockIdentityVault(s, { port: prfPort() });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(mnemonic));
});

await okAsync('生物识别不可用 → 自动降级 PIN', async () => {
  const s = memStorage();
  const res = await createIdentityVault(mnemonic, meta, {
    storage: s, port: noBioPort(), pin: 'abc12345'
  }, rnd(6));
  assert.equal(res.kdf, 'pin');
  assert.equal(res.downgraded, true);
  const unlocked = await unlockIdentityVault(s, { pin: 'abc12345', port: noBioPort() });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(mnemonic));
});

await okAsync('降级 PIN 却没有 PIN → 明确报错，不静默落盘', async () => {
  const s = memStorage();
  await assert.rejects(
    () => createIdentityVault(mnemonic, meta, { storage: s, port: noBioPort() }, rnd(6)),
    /PIN/
  );
  assert.equal(hasVault(s), false);
});

await okAsync('PRF 凭据失效（get 返回 null）→ 解锁拒绝并提示重新绑定', async () => {
  const s = memStorage();
  await createIdentityVault(mnemonic, meta, { storage: s, port: prfPort() }, rnd(6));
  await assert.rejects(
    () => unlockIdentityVault(s, { port: noBioPort() }),
    /重新绑定/
  );
});

// ── T-29 · identityBridge 胶水行为门禁（正样本 / 注入式负样本） ──
console.log('── T-29 · identityBridge 胶水行为门禁（正样本 / 注入式负样本） ──');

const t29Rnd = (fill) => (len) => new Uint8Array(len).fill(fill);
const t29Mnemonic = generateMnemonic(t29Rnd(5));
const t29Keys = deriveIdentity(t29Mnemonic);
const t29OtherMnemonic = generateMnemonic(t29Rnd(7));
const t29MessyMnemonic = () => ' \n ' + t29Mnemonic.toUpperCase().replace(/ /g, '   ') + '\t ';

function t29Harness(over = {}) {
  const storage = over.storage ?? memStorage();
  const rec = { storageKeys: [], badges: [], vaultStates: [], handshakes: 0, refreshes: 0, mainSet: [], spSet: [] };
  const spCount = over.spectatorCount ?? 2;
  const mainSession = over.nullMainSession ? null : {
    setIdentity(k) {
      if (over.mainSetIdentity) return over.mainSetIdentity(k);
      rec.mainSet.push(k);
    }
  };
  const spectators = Array.from({ length: spCount }, (_, i) => ({
    chatSession: i === 1 && over.nullSpectatorSession ? null : {
      setIdentity(k) {
        if (over.spSetIdentity) return over.spSetIdentity('sp' + i, i, k);
        rec.spSet.push(['sp' + i, k]);
      }
    }
  }));
  // A6：身份根/chatStore/主会话归真实 ImRuntime 所有（不再挂在 net 上）
  const im = new ImRuntime({ storage: null, loadTrusted: () => new Set(), persistTrusted: () => {} });
  im.chatSession = mainSession;
  const net = { spectators };
  const hud = {
    setIdentityBadge(short) {
      if (over.badge) return over.badge(short);
      rec.badges.push(short);
    },
    setVaultState(s) {
      if (over.vaultState) return over.vaultState(s);
      rec.vaultStates.push(s);
    }
  };
  const deps = {
    getNet: () => net,
    getIm: () => im,
    getHud: () => hud,
    getStorage: () => storage,
    refreshChatGate: () => {
      if (over.refreshChatGate) return over.refreshChatGate();
      rec.refreshes++;
    },
    driveChatHandshake: () => {
      if (over.driveChatHandshake) return over.driveChatHandshake();
      rec.handshakes++;
    }
  };
  return { bridge: createIdentityBridge(deps), deps, net, im, hud, storage, rec, over };
}

/** 与正/负样本共享的同一判据函数：任何一项行为被破坏都会报警。 */
async function assertBridgeContract(h) {
  const { bridge, im, rec, storage, over } = h;
  const emptyVault = { has: false, kdf: null, unlocked: false, uidShort: null };
  const input = over.mnemonicInput ?? t29MessyMnemonic();
  assert.equal(isValidMnemonic(input), true, '规范化输入仍是合法恢复码');
  assert.equal(bridge.generateMnemonic().split(' ').length, 12, 'generateMnemonic 生成 12 词');

  // ① restore：校验 + 规范化暂存 + install 注入主会话/所有观众会话 + 驱动握手 + HUD + 门禁
  assert.equal(bridge.restore(input), t29Keys.uidShort, 'restore 返回短 UID');
  assert.deepEqual(im.identity, t29Keys, 'im.identity 注入（ImRuntime 持有）');
  assert.equal(rec.badges[0], t29Keys.uidShort, 'HUD 徽章设置');
  if (over.nullMainSession) assert.equal(rec.mainSet.length, 0, '主会话为空时安全跳过');
  else assert.deepEqual(rec.mainSet[0], t29Keys, '主会话注入 keys');
  const expectSpInjects = (over.spectatorCount ?? 2) - (over.nullSpectatorSession ? 1 : 0);
  assert.equal(rec.spSet.length, expectSpInjects, '所有非空观众会话注入 keys');
  for (const [, k] of rec.spSet) assert.deepEqual(k, t29Keys, '观众注入的 keys 一致');
  assert.equal(rec.handshakes, 1, 'driveChatHandshake 被调用');
  assert.equal(rec.refreshes, 1, 'refreshChatGate 被调用');
  assert.deepEqual(rec.vaultStates[0], emptyVault, '初始保险箱快照');

  // ② remember 成功：用规范化恢复码封箱 + HUD 快照更新 + finally 清空暂存
  const r = await bridge.remember('abc12345', false);
  assert.deepEqual(r, { kdf: 'pin', downgraded: true }, 'PIN 降级返回');
  const unlocked = await unlockIdentityVault(storage, { pin: 'abc12345' });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(t29Mnemonic), '暂存的是规范化恢复码');
  assert.deepEqual(rec.vaultStates.at(-1), {
    has: true, kdf: 'pin', unlocked: true, uidShort: t29Keys.uidShort
  }, '记住后快照');
  await assert.rejects(() => bridge.remember('abc12345', false), /恢复码仅暂存在本次设置流程中/, '成功路径清空暂存');

  // ③ remember 失败：坏 PIN 抛错，finally 仍清空暂存
  bridge.restore(input);
  await assert.rejects(() => bridge.remember('1', false), /PIN/, '坏 PIN 拒绝');
  await assert.rejects(() => bridge.remember('abc12345', false), /恢复码仅暂存在本次设置流程中/, '失败路径清空暂存');

  // ④ quickUnlock：uid 校验通过后注入身份并驱动握手
  if (over.beforeQuickUnlock) over.beforeQuickUnlock(storage, rec);
  const handshakesBefore = rec.handshakes;
  assert.equal(await bridge.quickUnlock('abc12345'), t29Keys.uidShort, '快速解锁返回短 UID');
  assert.deepEqual(im.identity, t29Keys, '快速解锁注入身份');
  assert.equal(rec.handshakes, handshakesBefore + 1, '快速解锁驱动握手');

  // ⑤ forget：清保险箱 + 清身份 + 清内存恢复码 + 徽章 + 快照 + 门禁
  const refreshesBefore = rec.refreshes;
  bridge.forget();
  assert.equal(hasVault(storage), false, '保险箱已清除');
  assert.equal(im.identity, null, '内存身份已清除');
  assert.equal(rec.badges.at(-1), null, '徽章清空');
  assert.deepEqual(rec.vaultStates.at(-1), emptyVault, '快照复位');
  assert.equal(rec.refreshes, refreshesBefore + 1, 'forget 刷新门禁');
  await assert.rejects(() => bridge.remember('abc12345', false), /请先设置身份再记住本机/, 'forget 后身份为空');
}

/** 坏策略注入：保险箱记录 uid 与解出的助记词身份不一致 */
function t29SeedMismatchVault(storage) {
  const salt = new Uint8Array(32).fill(3);
  const kek = derivePinKek('abc12345', salt);
  const bad = sealVault(t29OtherMnemonic, kek, {
    uid: t29Keys.uid, uidShort: t29Keys.uidShort, kdf: 'pin', salt
  }, t29Rnd(4));
  saveVault(storage, bad);
}

await okAsync('T-29 正样本 1 · 全项契约（install 主会话+所有观众会话/握手、restore 校验与规范化暂存、remember 成功/失败均清恢复码、quickUnlock、forget）', () => {
  return assertBridgeContract(t29Harness());
});

await okAsync('T-29 正样本 2 · getter 跟随可变局部（无构造快照）：换 hud/net/storage 后同一判据仍成立', async () => {
  const h = t29Harness();
  let liveNet = h.net;
  let liveIm = new ImRuntime({ storage: null, loadTrusted: () => new Set(), persistTrusted: () => {} });
  let liveHud = h.hud;
  let liveStorage = h.storage;
  const deps = {
    getNet: () => liveNet,
    getIm: () => liveIm,
    getHud: () => liveHud,
    getStorage: () => liveStorage,
    refreshChatGate: () => h.rec.refreshes++,
    driveChatHandshake: () => h.rec.handshakes++
  };
  const bridge = createIdentityBridge(deps);
  const altStorage = memStorage();
  liveHud = { ...h.hud, setIdentityBadge: (s) => h.rec.badges.push('LIVE:' + s) };
  liveStorage = altStorage;
  bridge.restore(t29MessyMnemonic());
  assert.equal(h.rec.badges[0], 'LIVE:' + t29Keys.uidShort, '跟随新 hud');
  assert.equal(liveIm.identity.uid, t29Keys.uid, '跟随新 im（ImRuntime）');
  assert.equal(hasVault(altStorage), false, '跟随新 storage');
  const h2 = t29Harness();
  liveNet = h2.net;
  liveIm = h2.im;
  liveHud = h2.hud;
  liveStorage = h2.storage;
  const deps2 = {
    ...deps,
    refreshChatGate: () => h2.rec.refreshes++,
    driveChatHandshake: () => h2.rec.handshakes++
  };
  await assertBridgeContract({ ...h2, bridge: createIdentityBridge(deps2), deps: deps2 });
});

await okAsync('T-29 正样本 3 · 多观众 + 空主会话/空观众会话变体（可选链安全跳过）', () => {
  return assertBridgeContract(t29Harness({ spectatorCount: 3, nullMainSession: true, nullSpectatorSession: true }));
});

await okAsync('T-29 正样本 4 · 守卫边界与 install 直调（同一 keys 对象注入）', async () => {
  const h = t29Harness();
  const { bridge, im, rec } = h;
  assert.throws(() => bridge.restore('不是恢复码'), /恢复码无效/, '非法恢复码拒绝');
  assert.equal(im.identity, null, '校验失败不注入身份');
  assert.equal(rec.handshakes, 0, '校验失败不驱动握手');
  await assert.rejects(() => bridge.remember('abc12345', false), /请先设置身份再记住本机/, '无身份不可记住');
  await assert.rejects(() => bridge.quickUnlock('abc12345'), /本机没有已记住的身份/, '无保险箱不可快速解锁');
  assert.equal(bridge.install(t29Keys), t29Keys.uidShort, 'install 返回短 UID');
  assert.equal(im.identity, t29Keys, 'install 注入同一 keys 对象');
  assert.equal(rec.mainSet[0], t29Keys, '主会话收到同一 keys');
  assert.equal(rec.spSet.length, 2, '所有观众会话收到 keys');
  assert.equal(rec.handshakes, 1, 'install 驱动握手');
  assert.equal(rec.refreshes, 1, 'install 刷新门禁');
});

// 注入式负样本：把坏 deps / 坏策略喂给同一个 assertBridgeContract，证明判据会报警
await okAsync('T-29 注入式负样本 1 · 坏 deps：driveChatHandshake 空转被判据拒绝', async () => {
  await assert.rejects(
    () => assertBridgeContract(t29Harness({ driveChatHandshake: () => {} })),
    /driveChatHandshake 被调用/
  );
});

await okAsync('T-29 注入式负样本 2 · 坏策略：观众会话 setIdentity 空转（只注入主会话）被判据拒绝', async () => {
  await assert.rejects(
    () => assertBridgeContract(t29Harness({ spSetIdentity: () => {} })),
    /所有非空观众会话注入 keys/
  );
});

await okAsync('T-29 注入式负样本 3 · 坏 deps：refreshChatGate 空转被判据拒绝', async () => {
  await assert.rejects(
    () => assertBridgeContract(t29Harness({ refreshChatGate: () => {} })),
    /refreshChatGate 被调用/
  );
});

await okAsync('T-29 注入式负样本 4 · 坏策略：保险箱 uid 与解锁身份不一致在 quickUnlock 被判据拒绝', async () => {
  await assert.rejects(
    () => assertBridgeContract(t29Harness({ beforeQuickUnlock: t29SeedMismatchVault })),
    /与本机记录不一致/
  );
});

await okAsync('T-29 注入式负样本 5 · 坏输入：非法恢复码喂给同一判据被拒绝', async () => {
  await assert.rejects(
    () => assertBridgeContract(t29Harness({ mnemonicInput: '不是恢复码' })),
    /规范化输入仍是合法恢复码/
  );
});

// ── T-40 · vaultPanel 身份徽章 / 本机保险箱面板行为门禁（正样本 / 注入式负样本） ──
console.log('── T-40 · vaultPanel 身份徽章 / 本机保险箱面板行为门禁（正样本 / 注入式负样本） ──');

const { createVaultPanel } = await import('../src/ui/hud/vaultPanel.ts');

/** 极简 DOM 桩：仅暴露面板实际写入的 hidden / textContent / placeholder，零浏览器/零网络。 */
const t40El = () => ({ hidden: false, textContent: '', placeholder: '' });
const t40DomKeys = [
  'imIdentityBadge', 'imIdTitle', 'imIdDesc', 'imIdPrimaryRow',
  'imVaultBox', 'imVaultStatus', 'imVaultPinRow', 'imVaultPin',
  'imVaultUnlock', 'imVaultRemember', 'imVaultForget'
];
const t40MakeDom = () => Object.fromEntries(t40DomKeys.map(k => [k, t40El()]));

/** 可录制、可注入坏 deps 的 harness；DOM 与可变局部按 getter 实时读取（不快照）。 */
function t40Harness(over = {}) {
  const els = t40MakeDom();
  const state = { identityShort: null, vaultState: null, dockCalls: 0 };
  const live = { els, state };
  const base = {
    getIdentityShort: () => live.state.identityShort,
    setIdentityShort: (short) => { live.state.identityShort = short || null; },
    getVaultState: () => live.state.vaultState,
    setVaultState: (s) => { live.state.vaultState = s; },
    getIdentityBadgeDom: () => live.els,
    repositionDock: () => { live.state.dockCalls++; }
  };
  const deps = { ...base, ...(over.deps || {}) };
  return { els, state, live, deps, panel: createVaultPanel(deps) };
}

/**
 * 同一判据函数：正样本喂好 deps 全项通过；注入式负样本喂坏 deps / 坏策略必须报警。
 * 覆盖：未设身份/本机已记住/已就绪三态徽章与标题文案、已解锁与仅本次有效状态文案、
 *       prf 生物识别 vs pin 的 unlock 按钮文案与 PIN 输入 hidden、
 *       needUnlock/canRemember 的 pinRow 与 placeholder、repositionDock、getter 跟随可变局部。
 */
function assertVaultPanelContract(h) {
  const { panel, state, els } = h;
  const pinLocked = { has: true, kdf: 'pin', unlocked: false, uidShort: 'a1b2c3d4' };
  const prfLocked = { has: true, kdf: 'prf', unlocked: false, uidShort: 'a1b2c3d4' };
  const prfUnlocked = { has: true, kdf: 'prf', unlocked: true, uidShort: 'a1b2c3d4' };
  const pinUnlocked = { has: true, kdf: 'pin', unlocked: true, uidShort: 'a1b2c3d4' };
  const emptyVault = { has: false, kdf: null, unlocked: false, uidShort: null };

  // ① 未设身份：徽章 / 标题 / 说明 / 主操作行 / 保险箱盒
  panel.renderIdentityPanel();
  assert.equal(state.dockCalls, 1, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imIdentityBadge.textContent, '未设身份', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdTitle.textContent, '设置棋友身份', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdDesc.textContent, '用于联机聊天与弹幕的身份标识。无需注册、不上传服务器。', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdPrimaryRow.hidden, false, 'T-40 三态徽章与标题文案');
  assert.equal(els.imVaultBox.hidden, true, 'T-40 三态徽章与标题文案');

  // ② 身份已就绪、未记住本机（canRemember）：仅本次有效文案 + 记住本机按钮
  panel.setIdentityBadge('a1b2c3d4');
  assert.equal(state.identityShort, 'a1b2c3d4', 'T-40 setIdentityBadge 写可变局部');
  assert.equal(state.dockCalls, 2, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imIdentityBadge.textContent, '#a1b2c3d4', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdTitle.textContent, '身份已就绪', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdDesc.textContent, '当前身份 #a1b2c3d4，可以正常聊天与发弹幕。', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdPrimaryRow.hidden, true, 'T-40 三态徽章与标题文案');
  assert.equal(els.imVaultBox.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultStatus.textContent, '仅本次有效：刷新后需重新输入恢复码。可记住本机，下次免输。', 'T-40 已解锁与仅本次有效状态文案');
  assert.equal(els.imVaultPinRow.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultPin.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultPin.placeholder, '设置 PIN（8 位以上且非纯数字，可选）', 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultUnlock.hidden, true, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultRemember.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultRemember.textContent, '记住本机（下次免输）', 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultForget.hidden, true, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');

  // ③ 本机已记住 + PIN 待解锁（needUnlock）：PIN 输入可见、解锁按钮文案
  panel.setIdentityBadge(null);
  panel.setVaultState(pinLocked);
  assert.equal(state.dockCalls, 4, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imIdentityBadge.textContent, '本机已记住', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdTitle.textContent, '解锁本机身份', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdDesc.textContent, '本机已记住身份 #a1b2c3d4，解锁即可开始聊天。', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdPrimaryRow.hidden, false, 'T-40 三态徽章与标题文案');
  assert.equal(els.imVaultBox.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultStatus.textContent, '本机已记住（PIN）· #a1b2c3d4 · 输入 PIN 解锁', 'T-40 已解锁与仅本次有效状态文案');
  assert.equal(els.imVaultPinRow.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultPin.hidden, false, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultPin.placeholder, '输入本机 PIN（8 位以上，非纯数字）', 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultUnlock.hidden, false, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultUnlock.textContent, '输入 PIN 解锁', 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultRemember.hidden, true, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultForget.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');

  // ④ 本机已记住 + PRF 待解锁：PIN 输入 hidden、轻触解锁文案
  panel.setVaultState(prfLocked);
  assert.equal(state.dockCalls, 5, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imVaultStatus.textContent, '本机已记住（生物识别）· #a1b2c3d4 · 轻触下方按钮解锁', 'T-40 已解锁与仅本次有效状态文案');
  assert.equal(els.imVaultPinRow.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultPin.hidden, true, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultPin.placeholder, '输入本机 PIN（8 位以上，非纯数字）', 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultUnlock.hidden, false, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultUnlock.textContent, '轻触解锁', 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultRemember.hidden, true, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultForget.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');

  // ⑤ 已解锁（PRF）：pinRow 隐藏、已记住本机文案、忘记本机可见
  panel.setIdentityBadge('a1b2c3d4');
  panel.setVaultState(prfUnlocked);
  assert.equal(state.dockCalls, 7, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imIdentityBadge.textContent, '#a1b2c3d4', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdTitle.textContent, '身份已就绪', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdPrimaryRow.hidden, true, 'T-40 三态徽章与标题文案');
  assert.equal(els.imVaultBox.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultStatus.textContent, '已记住本机（生物识别）· #a1b2c3d4 · 已解锁', 'T-40 已解锁与仅本次有效状态文案');
  assert.equal(els.imVaultPinRow.hidden, true, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultPin.hidden, false, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultPin.placeholder, '设置 PIN（8 位以上且非纯数字，可选）', 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultUnlock.hidden, true, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultUnlock.textContent, '轻触解锁', 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultRemember.hidden, true, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultRemember.textContent, '记住本机（下次免输）', 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(els.imVaultForget.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');

  // ⑥ 已解锁（PIN）：how 与按钮文案随 kdf 切换
  panel.setVaultState(pinUnlocked);
  assert.equal(state.vaultState, pinUnlocked, 'T-40 setVaultState 写可变局部');
  assert.equal(state.dockCalls, 8, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imVaultStatus.textContent, '已记住本机（PIN）· #a1b2c3d4 · 已解锁', 'T-40 已解锁与仅本次有效状态文案');
  assert.equal(els.imVaultUnlock.hidden, true, 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultUnlock.textContent, '输入 PIN 解锁', 'T-40 prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden');
  assert.equal(els.imVaultPinRow.hidden, true, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');

  // ⑦ 复位：空短码归一为 null，空保险箱隐藏面板
  panel.setIdentityBadge('');
  panel.setVaultState(emptyVault);
  assert.equal(state.identityShort, null, 'T-40 setIdentityBadge 空短码归一为 null');
  assert.equal(state.dockCalls, 10, 'T-40 repositionDock 每次渲染调用');
  assert.equal(els.imIdentityBadge.textContent, '未设身份', 'T-40 三态徽章与标题文案');
  assert.equal(els.imIdTitle.textContent, '设置棋友身份', 'T-40 三态徽章与标题文案');
  assert.equal(els.imVaultBox.hidden, true, 'T-40 三态徽章与标题文案');

  // ⑧ getter 跟随可变局部（无构造快照）：换 DOM 结构与局部状态后写入新对象
  const liveEls = t40MakeDom();
  const before = els.imIdentityBadge.textContent;
  h.live.els = liveEls;
  state.identityShort = 'live9876';
  state.vaultState = emptyVault;
  panel.renderIdentityPanel();
  assert.equal(state.dockCalls, 11, 'T-40 repositionDock 每次渲染调用');
  assert.equal(liveEls.imIdentityBadge.textContent, '#live9876', 'T-40 deps getter 跟随可变局部（无构造快照）');
  assert.equal(liveEls.imIdDesc.textContent, '当前身份 #live9876，可以正常聊天与发弹幕。', 'T-40 deps getter 跟随可变局部（无构造快照）');
  assert.equal(els.imIdentityBadge.textContent, before, 'T-40 deps getter 跟随可变局部（无构造快照）');
  h.live.els = els;
}

ok('T-40 正样本 1 · 全项契约通过（三态徽章/标题/文案、prf vs pin、needUnlock/canRemember、pinRow/placeholder、repositionDock、getter）', () => {
  assertVaultPanelContract(t40Harness());
});

ok('T-40 正样本 2 · 11 个 DOM 节点全缺失时 no-op 降级，状态与 repositionDock 照常更新', () => {
  const h = t40Harness();
  h.live.els = Object.fromEntries(t40DomKeys.map(k => [k, null]));
  h.panel.setIdentityBadge('ab12cd34');
  h.panel.setVaultState({ has: true, kdf: 'pin', unlocked: true, uidShort: 'ab12cd34' });
  assert.equal(h.state.identityShort, 'ab12cd34', 'T-40 空 DOM 仍更新短码状态');
  assert.equal(h.state.vaultState.kdf, 'pin', 'T-40 空 DOM 仍更新保险箱状态');
  assert.equal(h.state.dockCalls, 2, 'T-40 repositionDock 每次渲染调用');
});

ok('T-40 正样本 3 · 空短码/vaultState=null 与部分 DOM 缺失边界', () => {
  const h = t40Harness();
  h.panel.setIdentityBadge('');
  h.panel.setVaultState(null);
  assert.equal(h.state.identityShort, null, 'T-40 setIdentityBadge 空短码归一为 null');
  assert.equal(h.els.imIdentityBadge.textContent, '未设身份', 'T-40 三态徽章与标题文案');
  assert.equal(h.els.imVaultBox.hidden, true, 'T-40 三态徽章与标题文案');
  assert.equal(h.state.dockCalls, 2, 'T-40 repositionDock 每次渲染调用');
  const partial = t40MakeDom();
  partial.imVaultPin = null;
  partial.imVaultUnlock = null;
  partial.imVaultRemember = null;
  partial.imVaultForget = null;
  h.live.els = partial;
  h.panel.setIdentityBadge(null);
  h.panel.setVaultState({ has: true, kdf: 'prf', unlocked: false, uidShort: 'xy12' });
  assert.equal(partial.imVaultStatus.textContent, '本机已记住（生物识别）· #xy12 · 轻触下方按钮解锁', 'T-40 已解锁与仅本次有效状态文案');
  assert.equal(partial.imVaultPinRow.hidden, false, 'T-40 needUnlock/canRemember、pinRow 与 placeholder');
  assert.equal(h.els.imVaultStatus.textContent, '', 'T-40 deps getter 跟随可变局部（无构造快照）');
  assert.equal(h.state.dockCalls, 4, 'T-40 repositionDock 每次渲染调用');
});

ok('T-40 正样本 4 · getter 跟随可变局部（无构造快照）：换 DOM 结构与状态局部后同一判据仍成立', () => {
  const h1 = t40Harness();
  const h2 = t40Harness();
  let liveEls = h1.els;
  let liveState = h1.state;
  const deps = {
    getIdentityShort: () => liveState.identityShort,
    setIdentityShort: (short) => { liveState.identityShort = short || null; },
    getVaultState: () => liveState.vaultState,
    setVaultState: (s) => { liveState.vaultState = s; },
    getIdentityBadgeDom: () => h2.live.els,
    repositionDock: () => { liveState.dockCalls++; }
  };
  const panel = createVaultPanel(deps);
  liveEls = h2.els;
  liveState = h2.state;
  assertVaultPanelContract({ ...h2, panel, deps });
  assert.equal(h1.state.dockCalls, 0, 'T-40 deps getter 跟随可变局部（无构造快照）');
  assert.equal(h1.els.imIdentityBadge.textContent, '', 'T-40 deps getter 跟随可变局部（无构造快照）');
});

// 注入式负样本：坏 deps / 坏策略注入同一个 assertVaultPanelContract，证明判据会报警
ok('T-40 注入式负样本 1 · 坏 setIdentityShort（空转）被三态徽章判据拒绝', () => {
  assert.throws(
    () => assertVaultPanelContract(t40Harness({ deps: { setIdentityShort: () => {} } })),
    /T-40 (setIdentityBadge 写可变局部|三态徽章与标题文案)/
  );
});

ok('T-40 注入式负样本 2 · 快照式坏 getIdentityBadgeDom 被 getter 判据拒绝', () => {
  const h = t40Harness();
  const snapshot = h.els;
  h.deps.getIdentityBadgeDom = () => snapshot; // 构造时快照，后续换 DOM 结构不跟随
  assert.throws(
    () => assertVaultPanelContract(h),
    /T-40 deps getter 跟随可变局部（无构造快照）/
  );
});

ok('T-40 注入式负样本 3 · 坏 repositionDock（空转）被停靠判据拒绝', () => {
  assert.throws(
    () => assertVaultPanelContract(t40Harness({ deps: { repositionDock: () => {} } })),
    /T-40 repositionDock 每次渲染调用/
  );
});

ok('T-40 注入式负样本 4 · 坏 setVaultState（空转）被状态文案判据拒绝', () => {
  assert.throws(
    () => assertVaultPanelContract(t40Harness({ deps: { setVaultState: () => {} } })),
    /T-40 (三态徽章与标题文案|已解锁与仅本次有效状态文案|needUnlock\/canRemember、pinRow 与 placeholder)/
  );
});

ok('T-40 注入式负样本 5 · 坏策略 getVaultState（恒空保险箱）被 needUnlock/canRemember 判据拒绝', () => {
  assert.throws(
    () => assertVaultPanelContract(t40Harness({
      deps: { getVaultState: () => ({ has: false, kdf: null, unlocked: false, uidShort: null }) }
    })),
    /T-40 (三态徽章与标题文案|needUnlock\/canRemember、pinRow 与 placeholder|已解锁与仅本次有效状态文案)/
  );
});

ok('T-40 注入式负样本 6 · 坏策略 getVaultState（恒 PIN）被 prf 生物识别文案与 PIN hidden 判据拒绝', () => {
  assert.throws(
    () => assertVaultPanelContract(t40Harness({
      deps: { getVaultState: () => ({ has: true, kdf: 'pin', unlocked: false, uidShort: 'a1b2c3d4' }) }
    })),
    /T-40 (三态徽章与标题文案|已解锁与仅本次有效状态文案|prf 生物识别 vs pin 的 unlock 按钮文案与 PIN hidden)/
  );
});

await okAsync('PRF 凭据失效时自动降级 PIN 备份（双 KDF，解锁不再被 12 词恢复码卡死）', async () => {
  const mnemonic = generateMnemonic();
  const keys = deriveIdentity(mnemonic);
  const storage = memStorage();
  const salt = new Uint8Array(32).fill(7);
  const prf = new Uint8Array(32).fill(9);
  const port = {
    available: async () => true,
    create: async () => ({ credId: new Uint8Array([1, 2, 3]), prf }),
    get: async () => null       // 模拟生物识别凭据失效 / 换 profile
  };
  const created = await createIdentityVault(mnemonic,
    { uid: keys.uid, uidShort: keys.uidShort },
    { storage, preferBiometric: true, pin: 'abcd1234', port });
  assert.equal(created.kdf, 'prf');
  assert.ok(created.record.pinBackup && created.record.pinBackup.ct, 'PRF 创建时须同时封存 PIN 备份');
  // 落盘往返须保留 pinBackup
  const reloaded = decodeVault(storage.getItem(VAULT_STORAGE_KEY));
  assert.ok(reloaded.pinBackup, 'decodeVault 须保留 PIN 备份');
  const unlocked = await unlockIdentityVault(storage, { pin: 'abcd1234', port });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(mnemonic), 'PRF 失效后须用 PIN 备份解锁');
});

await okAsync('PRF 失效且无 PIN 备份时明确报错；错 PIN 不得解开', async () => {
  const mnemonic = generateMnemonic();
  const keys = deriveIdentity(mnemonic);
  const storage = memStorage();
  const port = {
    available: async () => true,
    create: async () => ({ credId: new Uint8Array([4, 5]), prf: new Uint8Array(32).fill(3) }),
    get: async () => null
  };
  await createIdentityVault(mnemonic, { uid: keys.uid, uidShort: keys.uidShort },
    { storage, preferBiometric: true, port });
  await assert.rejects(() => unlockIdentityVault(storage, { pin: 'abcd1234', port }), /PIN 或恢复码/);
  // 有备份但错 PIN 必须拒绝
  const storage2 = memStorage();
  await createIdentityVault(mnemonic, { uid: keys.uid, uidShort: keys.uidShort },
    { storage: storage2, preferBiometric: true, pin: 'abcd1234', port });
  await assert.rejects(() => unlockIdentityVault(storage2, { pin: 'wrongpin', port }), /PIN 或恢复码|密钥错误/);
});


// ── C8：PIN 策略强化（≥8 位且非纯数字）+ 失败退避锁定（持久化计数） ──
await okAsync('C8 正样本 · PIN 策略：纯数字/短 PIN 拒收；新设保险箱拒纯数字 PIN', async () => {
  assert.equal(isValidPin('12345678'), false, '纯数字 8 位拒绝');
  assert.equal(isValidPin('abc1234'), false, '7 位拒绝（<8）');
  assert.equal(isValidPin('abc12345'), true, '≥8 且含字母接受');
  const storage = memStorage();
  await assert.rejects(() => createIdentityVault(t29Mnemonic, { uid: t29Keys.uid, uidShort: t29Keys.uidShort },
    { storage, preferBiometric: false, pin: '12345678' }), /PIN/, '纯数字 PIN 不得创建保险箱');
});

await okAsync('C8 正样本 · 失败退避锁定：连续失败 5 次后锁定，锁定期内正确 PIN 也拒，过期后可解锁并清空计数', async () => {
  const storage = memStorage();
  const pin = 'abc12345';
  await createIdentityVault(t29Mnemonic, { uid: t29Keys.uid, uidShort: t29Keys.uidShort },
    { storage, preferBiometric: false, pin });
  clearPinGuard(storage);
  let now = 1_000_000;
  // 前 4 次失败：只计数不锁定
  for (let i = 0; i < PIN_MAX_ATTEMPTS - 1; i++) {
    await assert.rejects(() => unlockIdentityVault(storage, { pin: 'wrongpin', now }), /解锁失败|密钥错误/);
    assert.equal(pinLockRemaining(storage, now), 0, '未达阈值不应锁定');
  }
  const g4 = readPinGuard(storage, now);
  assert.equal(g4.fails, PIN_MAX_ATTEMPTS - 1, '失败次数持久化');
  // 第 5 次失败：触发锁定（30s 起）
  await assert.rejects(() => unlockIdentityVault(storage, { pin: 'wrongpin', now }), /解锁失败|密钥错误/);
  const remain = pinLockRemaining(storage, now);
  assert.ok(remain >= PIN_LOCK_BASE_MS && remain <= PIN_LOCK_BASE_MS + 1000, '首次锁定约 30s（实得 ' + remain + 'ms）');
  // 锁定期内即便正确 PIN 也先拒绝（且不消耗解密）
  await assert.rejects(() => unlockIdentityVault(storage, { pin, now: now + 1000 }), /尝试过于频繁/);
  // 锁定过期后正确 PIN 可解锁并清空计数
  now += PIN_LOCK_BASE_MS + 1000;
  const r = await unlockIdentityVault(storage, { pin, now });
  assert.equal(r.mnemonic, normalizeMnemonic(t29Mnemonic), '锁定过期后正确 PIN 解锁成功');
  assert.equal(storage.getItem(VAULT_PIN_GUARD_KEY), null, '解锁成功清空失败计数');
  assert.equal(pinLockRemaining(storage, now), 0);
  // 连续失败继续叠加退避（上限 PIN_LOCK_MAX_MS）
  let t = now + 10;
  for (let i = 0; i < PIN_MAX_ATTEMPTS + 20; i++) recordPinFailure(storage, t);
  const g = readPinGuard(storage, t + 1);
  assert.equal(g.lockedUntil - t, PIN_LOCK_MAX_MS, '退避封顶 15min');
});

await okAsync('C8 正样本 · 既有 6 位纯数字 PIN 保险箱仍可解锁（兼容口径 isLegacyUnlockPin）', async () => {
  const storage = memStorage();
  const salt = new Uint8Array(32).fill(9);
  const legacyKek = derivePinKek('123456', salt);
  saveVault(storage, sealVault(t29Mnemonic, legacyKek, { uid: t29Keys.uid, uidShort: t29Keys.uidShort, kdf: 'pin', salt }));
  assert.equal(isLegacyUnlockPin('123456'), true);
  const r = await unlockIdentityVault(storage, { pin: '123456', now: Date.now() });
  assert.equal(r.mnemonic, normalizeMnemonic(t29Mnemonic), '旧 6 位 PIN 仍可解锁既有保险箱');
});

ok('C8 注入式负样本 · 伪造「永不锁定」的坏守卫记录必须被判据拒绝', () => {
  const storage = memStorage();
  storage.setItem(VAULT_PIN_GUARD_KEY, JSON.stringify({ v: 1, fails: 9, lockedUntil: 0 }));
  assert.equal(pinLockRemaining(storage, Date.now()), 0, 'lockedUntil=0 的记录不锁（旧计数）；下一次失败立即重新锁定');
  const g = recordPinFailure(storage, 5000);
  assert.ok(g.lockedUntil > 5000, '仅靠计数也应重新锁定');
  // 坏 JSON 不得崩
  storage.setItem(VAULT_PIN_GUARD_KEY, '{bad json');
  assert.deepEqual(readPinGuard(storage, 1000), { fails: 0, lockedUntil: 0 }, '坏记录回退空守卫');
});

console.log(`\n✓ check-identityvault 通过：${pass} passed`);
