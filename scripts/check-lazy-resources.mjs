/**
 * check-lazy-resources.mjs —— 按需资源加载门禁（含正/负样本）
 *
 * 覆盖：背景音关闭态不建层不加载、音频核心/扩展分包预热、SW 按需预缓存、AI Worker 延迟创建。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('src/main.ts');
const AMB = read('src/audio/ambience.ts');
const BANK = read('src/audio/sampleBank.ts');
const SFX = read('src/audio/sfx.ts');
const SW = read('sw.js');
const ENGINE = read('src/ai/engine.ts');

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ❌ [负] ' + name + '（应被拒却通过）'); process.exitCode = 1; }
  catch { pos++; console.log('  ✅ [负] ' + name); }
}

function assertAmbientGate(amb) {
  const start = amb.slice(amb.indexOf('start(): boolean | void'), amb.indexOf('/* ---- 停止 ---- */'));
  assert.ok(start.includes('if (!this._enabled) return false;'), 'start() 关闭态必须早退不建层');
  assert.ok(start.indexOf('if (!this._enabled) return false;') < start.indexOf('this._buildLayers()'),
    '早退必须在 _buildLayers() 之前');
  const mount = amb.slice(amb.indexOf('_mountSampleBed('), amb.indexOf('_buildSampleBed('));
  assert.ok(mount.includes('!this._enabled'), '_mountSampleBed 须双保险检查开关');
}
function assertMainAmbientGate(main) {
  const audioInit = main.slice(main.indexOf('const audioInit = () =>'), main.indexOf("window.addEventListener('pointerdown', audioInit"));
  assert.ok(audioInit.includes('SFX.isAmbient()'), 'audioInit 须按环境音开关门控');
  const toggle = main.slice(main.indexOf('function toggleAmbient()'), main.indexOf('function toggleFollowCamera'));
  assert.ok(toggle.includes('SFX.isAmbient()') && !toggle.includes('ambience.start()'),
    'toggleAmbient 须按开关门控且不得无条件 start()');
  const loop = main.slice(main.indexOf('computeTensionState(), dt'), main.indexOf('sceneSys.render()'));
  assert.ok(main.includes('if (SFX.isAmbient() && SFX._internals && SFX._internals.ready)'),
    '主循环须按环境音开关门控');
  void loop;
}
function assertSampleSplit(bank, sfxSrc) {
  assert.ok(bank.includes('export const CORE_SAMPLE_KEYS') && bank.includes('export const HEAVY_SAMPLE_KEYS'),
    'sampleBank 须拆分核心集与大体积扩展集');
  assert.ok(bank.includes('export async function preloadCoreSamples()') && bank.includes('requestIdleCallback'),
    '核心集须后台预载 + 扩展集空闲补载');
  assert.ok(sfxSrc.includes('preloadCoreSamples()'), 'SFX.init 须调用核心预载而非全集');
}
function assertSwLazy(sw) {
  const pick = sw.slice(sw.indexOf('function pickPrecacheFromManifest'), sw.indexOf('/* ---- 安装'));
  assert.ok(pick.includes('!base.startsWith(\'qrScan-\')') && pick.includes('!base.startsWith(\'three.webgpu-\')'),
    'SW 须排除 qrScan 与 three.webgpu 的预缓存');
}
function assertWorkerLazy(engine, main) {
  const ctor = engine.slice(engine.indexOf('constructor(opts: AIEngineOpts'), engine.indexOf('ensureWorker('));
  assert.ok(!ctor.includes('this._initWorker()'), 'AIEngine 构造不得直接创建 Worker');
  assert.ok(engine.includes('ensureWorker(): void'), 'AIEngine 须提供 ensureWorker()');
  assert.ok(main.includes('aiEngine?.ensureWorker()'), 'main 须在首次启用 AI 时 ensureWorker()');
}

okPositive('P0 背景音关闭态 start() 不建层/不加载采样床，三处入口统一门控', () => {
  assertAmbientGate(AMB); assertMainAmbientGate(MAIN);
});
okPositive('P1 音频核心/扩展分包预热（ambient 按需、heavy 空闲补载）', () => assertSampleSplit(BANK, SFX));
okPositive('P2 SW 排除 qrScan / three.webgpu 预缓存', () => assertSwLazy(SW));
okPositive('P2 AI Worker 延迟到首次启用 AI', () => assertWorkerLazy(ENGINE, MAIN));

okNegative('负样本：ambience.start() 恢复关闭态仍建层必须被拒', () => {
  assertAmbientGate(AMB.replace('    if (!this._enabled) return false;\n', ''));
});
okNegative('负样本：audioInit 无条件 start 背景音必须被拒', () => {
  assertMainAmbientGate(MAIN.replace('if (SFX.isAmbient()) {\n      if (!ambience) ambience = new AmbienceSystem();', 'if (true) {\n      if (!ambience) ambience = new AmbienceSystem();'));
});
okNegative('负样本：SW 恢复预缓存 qrScan 必须被拒', () => {
  assertSwLazy(SW.replace("&& !base.startsWith('qrScan-')", ''));
});
okNegative('负样本：AIEngine 构造恢复立即创建 Worker 必须被拒', () => {
  assertWorkerLazy(ENGINE.replace('    // 按需：构造不创建 Worker；首次启用 AI（toggleAI / requestAI）才 ensureWorker()', '    this._initWorker();'), MAIN);
});

console.log(`\n[check-lazy-resources] PASS ${pos} / FAIL ${neg}`);
