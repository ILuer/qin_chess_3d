/**
 * check-lazy-resources.mjs —— 按需资源加载门禁（G-06 / T-14 迁移，2026-12-27）
 *
 * 判据口径变更：源码文本扫描 → 导出策略行为断言 + 关键接线锚点（不读整段 main/ambience）。
 * 覆盖：环境音关闭态、首个手势初始化、核心/扩展采样分包、SW 懒预缓存、AI Worker 懒创建。
 * 负样本一律把坏实现注入与正样本**同一个断言函数**，杜绝同义反复。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { decideAmbientStart, shouldStartAmbientOnGesture, nextAmbientEnabled } from '../src/audio/ambientPolicy.ts';
import { SAMPLE_MANIFEST, CORE_SAMPLE_KEYS, HEAVY_SAMPLE_KEYS, sampleKeysOf, preloadCoreSamples } from '../src/audio/sampleBank.ts';
import { AIEngine } from '../src/ai/engine.ts';
import {
  fnBody, calleesOf, calleesOrderedIn, calleesOfFile, memberAccessesOf, moduleSpecifiers, stringLiteralsIn, identifiersOf, callArgsContain
} from './lib/static-graph.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd(), path.resolve(process.cwd(), 'qin-chess-3d')]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  OK [pos] ' + name); }
  catch (e) { console.error('  FAIL [pos] ' + name + ' :: ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  OK [neg] ' + name); }
  catch (e) { console.error('  FAIL [neg] ' + name + ' :: ' + (e.stack || e.message)); process.exitCode = 1; }
}

function loadSw() {
  const src = read('sw.js');
  const sandbox = {
    console,
    URL,
    self: { addEventListener() {}, skipWaiting: async () => {}, clients: { claim: async () => {} }, location: { origin: 'https://example.test' } },
    caches: { open: async () => ({}), keys: async () => [], delete: async () => false },
    fetch: async () => ({ ok: true, json: async () => ({ files: [] }) })
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return vm.runInContext('pickPrecacheFromManifest', sandbox);
}

/** 环境音开关 / 手势 / 启动决策：判据独立于 ambience.ts 与 main.ts */
function assertAmbientPolicy(policy = { decideAmbientStart, shouldStartAmbientOnGesture, nextAmbientEnabled }) {
  const decide = policy.decideAmbientStart;
  const gesture = policy.shouldStartAmbientOnGesture;
  const next = policy.nextAmbientEnabled;
  assert.equal(decide({ active: false, ready: true, enabled: false }), 'disabled', '关闭态必须早退，不建层不加载采样床');
  assert.equal(decide({ active: false, ready: false, enabled: true }), 'not-ready', '音频未就绪不得启动');
  assert.equal(decide({ active: true, ready: true, enabled: true }), 'noop', '已激活须幂等');
  assert.equal(decide({ active: true, ready: false, enabled: false }), 'noop', '已激活优先于其它状态');
  assert.equal(decide({ active: false, ready: true, enabled: true }), 'start', '仅开启且就绪才启动');
  assert.equal(gesture(false), false, '手势初始化：关闭态不得拉起环境音');
  assert.equal(gesture(true), true, '手势初始化：开启态才拉起环境音');
  assert.equal(next(false), true, '开关取反 false->true');
  assert.equal(next(true), false, '开关取反 true->false');
}

/** 接线判据（结构·AST）：策略函数必须真的被 ambience.start() 与主循环/手势入口调用（否则是死导出） */
function ambientWiringViolations(env) {
  const bad = [];
  if (!env.ambImports.includes('../core/ambientPolicy.ts')) bad.push('ambience/ambience.ts 须引入策略');
  const dIdx = env.ambOrder.indexOf('decideAmbientStart');
  const bIdx = env.ambOrder.indexOf('this._buildLayers');
  if (dIdx < 0) bad.push('start() 须调 decideAmbientStart 决策');
  if (!(bIdx > dIdx)) bad.push('start() 的决策须在建层之前');
  if (!env.ambLits.includes('disabled')) bad.push('关闭态决策须早退');
  if (!env.mainGesturePolicy) bad.push('手势初始化须走策略');
  if (!env.mainTogglePolicy) bad.push('开关切换须走策略');
  if (!env.loopAmbientGate) bad.push('主循环须按环境音开关门控');
  return bad;
}
const ambientEnv = () => ({
  ambImports: moduleSpecifiers('src/audio/ambience/ambience.ts').static,
  ambOrder: calleesOrderedIn(fnBody('src/audio/ambience/ambience.ts', 'start')),
  ambLits: stringLiteralsIn(fnBody('src/audio/ambience/ambience.ts', 'start')),
  mainGesturePolicy: callArgsContain('src/main.ts', 'shouldStartAmbientOnGesture', 'isAmbient'),
  mainTogglePolicy: callArgsContain('src/main.ts', 'nextAmbientEnabled', 'isAmbient'),
  loopAmbientGate: calleesOf('src/main.ts', 'startLoop').includes('SFX.isAmbient')
    && memberAccessesOf('src/main.ts', 'startLoop').includes('SFX._internals.ready')
});
function assertAmbientWiring(env) {
  const bad = ambientWiringViolations(env);
  assert.deepEqual(bad, [], '环境音接线违规：' + bad.join('; '));
}

function assertSampleSplit() {
  const all = Object.keys(SAMPLE_MANIFEST);
  const heavy = HEAVY_SAMPLE_KEYS.slice();
  const core = CORE_SAMPLE_KEYS.slice();
  assert.equal(typeof preloadCoreSamples, 'function', '须导出 preloadCoreSamples');
  assert.equal(heavy.length, 6);
  for (const k of heavy) {
    assert.ok(all.includes(k));
    assert.equal(core.includes(k), false, 'heavy 不得与 core 重叠');
  }
  for (const k of core) assert.ok(all.includes(k));
  assert.equal(core.some(k => k.startsWith('ambient.')), false, 'core 不得预载 ambient 采样床');
  const covered = new Set([...core, ...heavy, ...sampleKeysOf('ambient')]);
  assert.equal(covered.size, all.length, 'core/heavy/ambient 须覆盖全部清单且无遗漏');
}

function assertSwLazy(pick) {
  const input = [
    'dist/chunks/three.webgpu-abc123.js',
    'dist/chunks/qrScan-def456.js',
    'dist/chunks/eval-789.js',
    'dist/main.js'
  ];
  const out = pick(input);
  assert.equal(out.includes('dist/chunks/three.webgpu-abc123.js'), false);
  assert.equal(out.includes('dist/chunks/qrScan-def456.js'), false);
  assert.equal(out.includes('dist/chunks/eval-789.js'), true);
  assert.equal(out.includes('dist/main.js'), true);
  assert.equal(out.length, 2);
}

function assertWorkerLazy(EngineClass = AIEngine, mainCalls = null) {
  const created = [];
  class FakeWorker {
    constructor(url) { created.push(String(url)); }
    addEventListener() {}
    postMessage() {}
    terminate() {}
  }
  const prev = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  try {
    const eng = new EngineClass({ difficulty: 2 });
    assert.equal(created.length, 0, 'constructor must not create Worker');
    assert.equal(eng.mode, 'unknown', '构造后不应进入 worker/sliced 模式');
    eng.ensureWorker();
    assert.equal(created.length, 1, 'ensureWorker creates one Worker');
    eng.ensureWorker();
    assert.equal(created.length, 1, 'ensureWorker is idempotent');
    eng.dispose();
  } finally {
    if (prev === undefined) delete globalThis.Worker;
    else globalThis.Worker = prev;
  }
  if (mainCalls !== null) {
    assert.ok(mainCalls.includes('aiEngine.ensureWorker'), 'main 须在首次启用 AI / AI 回合调用 ensureWorker');
  }
}

console.log('-- lazy resources gate (G-06) --');

okPositive('ambient policy: disabled/not-ready never start; gesture + toggle gating', () => assertAmbientPolicy());
okPositive('ambient wiring: ambience.start() & main gesture/loop call the policy', () =>
  assertAmbientWiring(ambientEnv()));
okPositive('sample split: core/heavy/ambient partition covers manifest without overlap', () => assertSampleSplit());
okPositive('SW precache excludes lazy chunks (three.webgpu / qrScan) in VM', () => assertSwLazy(loadSw()));
okPositive('AIEngine constructor does not spawn Worker; ensureWorker spawns one lazily', () =>
  assertWorkerLazy(AIEngine, calleesOfFile('src/main.ts')));

okNegative('neg: disabled ambient wrongly allowed to start is rejected', () => {
  const leaky = { ...{ decideAmbientStart, shouldStartAmbientOnGesture, nextAmbientEnabled },
    decideAmbientStart: i => (i.ready ? 'start' : 'not-ready') };
  assert.throws(() => assertAmbientPolicy(leaky), /关闭态/);
});
okNegative('neg: gesture init ignoring ambient switch is rejected', () => {
  const leaky = { decideAmbientStart, shouldStartAmbientOnGesture: () => true, nextAmbientEnabled };
  assert.throws(() => assertAmbientPolicy(leaky), /手势初始化/);
});
okNegative('neg: main audioInit unconditionally starting ambient is rejected', () => {
  assert.throws(() => assertAmbientWiring({ ...ambientEnv(), mainGesturePolicy: false }), /手势初始化/);
});
okNegative('neg: ambience.start() building layers before disabled check is rejected', () => {
  const env = ambientEnv();
  const builtBeforeCheck = [...env.ambOrder.slice(0, env.ambOrder.indexOf('decideAmbientStart')), 'this._buildLayers', ...env.ambOrder.slice(env.ambOrder.indexOf('decideAmbientStart'))];
  assert.throws(() => assertAmbientWiring({ ...env, ambOrder: builtBeforeCheck }), /决策须在建层之前/);
  assert.throws(() => assertAmbientWiring({ ...env, ambLits: env.ambLits.filter((x) => x !== 'disabled') }), /关闭态决策须早退/);
});
okNegative('neg: SW filter keeping qrScan chunk is rejected', () => {
  const badPick = files => files.filter(f => !f.includes('three.webgpu'));
  assert.throws(() => assertSwLazy(badPick));
});
okNegative('neg: engine spawning Worker in constructor is rejected', () => {
  class EagerEngine {
    constructor() { this.worker = new globalThis.Worker('./worker.js'); this.mode = 'unknown'; }
    ensureWorker() {}
    dispose() {}
  }
  assert.throws(() => assertWorkerLazy(EagerEngine), /constructor/);
});
okNegative('neg: main missing ensureWorker call site is rejected', () => {
  const calls = calleesOfFile('src/main.ts').filter((c) => c !== 'aiEngine.ensureWorker');
  assert.throws(() => assertWorkerLazy(AIEngine, calls), /ensureWorker/);
});

console.log('G-06 gate PASS pos=' + pos + ' neg=' + neg);
