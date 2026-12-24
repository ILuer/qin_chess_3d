/**
 * check-firstload.mjs —— 首屏加载门禁（纯静态断言）
 *
 * 锁两件事：
 *  1) index.html 对入口模块加 modulepreload（避免 HTML→main.js→chunk 串行发现）；
 *  2) 移动端/省流档默认跳过 three.webgpu 667KB 懒加载 chunk（WebGL 优先），
 *     同时保留「设备完全没有 WebGL 时仍放行 WebGPU」的兜底与 ?webgpu=1/0 覆盖。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✅ ' + name); }
  catch (e) { console.error('  ❌ ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function load(rel) {
  for (const p of [path.resolve(process.cwd(), rel), path.resolve(process.cwd(), 'qin-chess-3d', rel)]) {
    try { return readFileSync(p, 'utf8'); } catch (e) { /* 试下一个 */ }
  }
  throw new Error('找不到 ' + rel);
}

console.log('── 首屏加载门禁 ──');

ok('index.html 用 modulepreload 提前发现入口模块', () => {
  const html = load('index.html');
  assert.match(html, /<link\s+rel="modulepreload"\s+href="dist\/main\.js"/, '缺少 dist/main.js 的 modulepreload');
});

ok('移动端/省流档默认不下载 three.webgpu 大 chunk（WebGL 优先）', () => {
  const scene = load('src/render/scene.ts');
  assert.match(scene, /function webgpuAllowedByDevice\(\)/);
  assert.match(scene, /saveData/, '省流模式应跳过 WebGPU');
  assert.match(scene, /\(pointer: coarse\)/, '触屏设备应跳过 WebGPU');
  assert.match(scene, /innerWidth < 768/, '窄屏手机应跳过 WebGPU');
  assert.match(scene, /const allowWebgpu = webgpuAllowedByDevice\(\) \|\| !probeWebGL\(\)\.any/, '无 WebGL 设备仍应放行 WebGPU 兜底');
  assert.match(scene, /if \(allowWebgpu && await webgpuAvailable\(\)\)/, 'createRenderer 必须经过设备档位门控');
});

ok('保留 ?webgpu=1 / ?webgpu=0 强制覆盖（便于对拍排查）', () => {
  const scene = load('src/render/scene.ts');
  assert.match(scene, /get\('webgpu'\)/);
  assert.match(scene, /q === '1'/);
  assert.match(scene, /q === '0'/);
});

ok('扫码解码器（jsQR）不进首屏：仅动态 import 懒加载', () => {
  const main = load('src/main.ts');
  const hud = load('src/ui/hud.ts');
  assert.match(hud, /await import\('\.\.\/qrScan\.ts'\)/, 'hud 需动态 import qrScan');
  const staticImports = (src) => src.split('\n').filter(l => /^import\s/.test(l)).join('\n');
  assert.equal(/qrScan|jsqr/.test(staticImports(main)), false, 'main 不得静态引入扫码/解码器');
  assert.equal(/qrScan|jsqr/.test(staticImports(hud)), false, 'hud 不得静态引入扫码/解码器');
});

console.log(`\nFIRSTLOAD: ${pass} passed`);
