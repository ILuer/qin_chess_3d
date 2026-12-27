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
} from '../src/identity.ts';
import {
  PIN_MIN_LEN, VAULT_STORAGE_KEY,
  isValidPin, derivePinKek, derivePrfKek, sealVault, openVault,
  encodeVault, decodeVault, hasVault, loadVault, saveVault, clearVault,
  createIdentityVault, unlockIdentityVault
} from '../src/identityVault.ts';
import { bytesToBase64Url, base64UrlToBytes } from '../src/net/bin.ts';
import { gcm } from '@noble/ciphers/aes.js';
import { utf8Encode } from '../src/net/bin.ts';
import { createIdentityBridge } from '../src/identityBridge.ts';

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
  assert.equal(isValidPin('123456'), true);
  assert.equal(isValidPin('  123456  '), true);
  assert.equal(isValidPin('a'.repeat(33)), false);
  assert.equal(PIN_MIN_LEN, 6);
});

ok('PIN KEK 确定性 + 不同 PIN 不同 key', () => {
  const salt = new Uint8Array(32).fill(9);
  const a = derivePinKek('123456', salt);
  const b = derivePinKek('123456', salt);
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
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(rec.kdf, 'pin');
  assert.equal(rec.uid, keys.uid);
  assert.equal(openVault(rec, kek), normalizeMnemonic(mnemonic));
  // 明文助记词绝不出现在记录里
  assert.equal(JSON.stringify(rec).includes(mnemonic.split(' ')[0] + ' ' + mnemonic.split(' ')[1]), false);
});

ok('错 PIN 解封被拒（GCM 认证失败）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  const wrong = derivePinKek('999999', salt);
  assert.throws(() => openVault(rec, wrong), /解锁失败/);
});

ok('密文篡改被拒（改一个字节即认证失败）', () => {
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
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
  const kek = derivePinKek('123456', salt);
  const rec = sealVault(mnemonic, kek, { ...meta, kdf: 'pin', salt }, rnd(4));
  assert.equal(decodeVault(JSON.stringify({ ...rec, uid: 'bad' })), null);
  assert.equal(decodeVault(JSON.stringify({ ...rec, kdf: 'unknown' })), null);
});

ok('存储层：has/load/save/clear + 隐私模式静默降级', () => {
  const s = memStorage();
  assert.equal(hasVault(s), false);
  const salt = new Uint8Array(32).fill(2);
  const kek = derivePinKek('123456', salt);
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
    storage: s, port: noBioPort(), pin: '123456'
  }, rnd(6));
  assert.equal(res.kdf, 'pin');
  assert.equal(res.downgraded, true);
  const unlocked = await unlockIdentityVault(s, { pin: '123456', port: noBioPort() });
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
  const chatStore = {
    setStorageKey(encKey, uid) { rec.storageKeys.push([encKey, uid]); }
  };
  const net = { identity: null, chatStore, chatSession: mainSession, spectators };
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
  return { bridge: createIdentityBridge(deps), deps, net, hud, storage, rec, over };
}

/** 与正/负样本共享的同一判据函数：任何一项行为被破坏都会报警。 */
async function assertBridgeContract(h) {
  const { bridge, net, rec, storage, over } = h;
  const emptyVault = { has: false, kdf: null, unlocked: false, uidShort: null };
  const input = over.mnemonicInput ?? t29MessyMnemonic();
  assert.equal(isValidMnemonic(input), true, '规范化输入仍是合法恢复码');
  assert.equal(bridge.generateMnemonic().split(' ').length, 12, 'generateMnemonic 生成 12 词');

  // ① restore：校验 + 规范化暂存 + install 注入主会话/所有观众会话 + 驱动握手 + HUD + 门禁
  assert.equal(bridge.restore(input), t29Keys.uidShort, 'restore 返回短 UID');
  assert.deepEqual(net.identity, t29Keys, 'net.identity 注入');
  assert.equal(rec.storageKeys.length, 1, 'chatStore.setStorageKey 调用一次');
  assert.deepEqual(rec.storageKeys[0][0], t29Keys.storageKey, 'storageKey 注入');
  assert.equal(rec.storageKeys[0][1], t29Keys.uid, '按 uid 分片');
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
  const r = await bridge.remember('123456', false);
  assert.deepEqual(r, { kdf: 'pin', downgraded: true }, 'PIN 降级返回');
  const unlocked = await unlockIdentityVault(storage, { pin: '123456' });
  assert.equal(unlocked.mnemonic, normalizeMnemonic(t29Mnemonic), '暂存的是规范化恢复码');
  assert.deepEqual(rec.vaultStates.at(-1), {
    has: true, kdf: 'pin', unlocked: true, uidShort: t29Keys.uidShort
  }, '记住后快照');
  await assert.rejects(() => bridge.remember('123456', false), /恢复码仅暂存在本次设置流程中/, '成功路径清空暂存');

  // ③ remember 失败：坏 PIN 抛错，finally 仍清空暂存
  bridge.restore(input);
  await assert.rejects(() => bridge.remember('1', false), /PIN/, '坏 PIN 拒绝');
  await assert.rejects(() => bridge.remember('123456', false), /恢复码仅暂存在本次设置流程中/, '失败路径清空暂存');

  // ④ quickUnlock：uid 校验通过后注入身份并驱动握手
  if (over.beforeQuickUnlock) over.beforeQuickUnlock(storage, rec);
  const handshakesBefore = rec.handshakes;
  assert.equal(await bridge.quickUnlock('123456'), t29Keys.uidShort, '快速解锁返回短 UID');
  assert.deepEqual(net.identity, t29Keys, '快速解锁注入身份');
  assert.equal(rec.handshakes, handshakesBefore + 1, '快速解锁驱动握手');

  // ⑤ forget：清保险箱 + 清身份 + 清内存恢复码 + 徽章 + 快照 + 门禁
  const refreshesBefore = rec.refreshes;
  bridge.forget();
  assert.equal(hasVault(storage), false, '保险箱已清除');
  assert.equal(net.identity, null, '内存身份已清除');
  assert.equal(rec.badges.at(-1), null, '徽章清空');
  assert.deepEqual(rec.vaultStates.at(-1), emptyVault, '快照复位');
  assert.equal(rec.refreshes, refreshesBefore + 1, 'forget 刷新门禁');
  await assert.rejects(() => bridge.remember('123456', false), /请先设置身份再记住本机/, 'forget 后身份为空');
}

/** 坏策略注入：保险箱记录 uid 与解出的助记词身份不一致 */
function t29SeedMismatchVault(storage) {
  const salt = new Uint8Array(32).fill(3);
  const kek = derivePinKek('123456', salt);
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
  let liveHud = h.hud;
  let liveStorage = h.storage;
  const deps = {
    getNet: () => liveNet,
    getHud: () => liveHud,
    getStorage: () => liveStorage,
    refreshChatGate: () => h.rec.refreshes++,
    driveChatHandshake: () => h.rec.handshakes++
  };
  const bridge = createIdentityBridge(deps);
  const altStorage = memStorage();
  liveNet = { ...h.net, identity: null };
  liveHud = { ...h.hud, setIdentityBadge: (s) => h.rec.badges.push('LIVE:' + s) };
  liveStorage = altStorage;
  bridge.restore(t29MessyMnemonic());
  assert.equal(h.rec.badges[0], 'LIVE:' + t29Keys.uidShort, '跟随新 hud');
  assert.equal(liveNet.identity.uid, t29Keys.uid, '跟随新 net');
  assert.equal(hasVault(altStorage), false, '跟随新 storage');
  const h2 = t29Harness();
  liveNet = h2.net;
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
  const { bridge, net, rec } = h;
  assert.throws(() => bridge.restore('不是恢复码'), /恢复码无效/, '非法恢复码拒绝');
  assert.equal(net.identity, null, '校验失败不注入身份');
  assert.equal(rec.handshakes, 0, '校验失败不驱动握手');
  await assert.rejects(() => bridge.remember('123456', false), /请先设置身份再记住本机/, '无身份不可记住');
  await assert.rejects(() => bridge.quickUnlock('123456'), /本机没有已记住的身份/, '无保险箱不可快速解锁');
  assert.equal(bridge.install(t29Keys), t29Keys.uidShort, 'install 返回短 UID');
  assert.equal(net.identity, t29Keys, 'install 注入同一 keys 对象');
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

console.log(`\n✓ check-identityvault 通过：${pass} passed`);
