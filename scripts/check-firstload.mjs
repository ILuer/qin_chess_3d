/**
 * check-firstload.mjs - first-screen load gate (G-01 migration, 2026-12-27).
 * GPU device gating imports render/gpuPolicy.ts behavior instead of reading scene.ts text.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  allowWebgpuByDevice, allowWebgpuForRenderer, webgpuQueryOverride
} from '../src/render/gpuPolicy.ts';

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  OK ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n     ' + (e.message || e)); process.exitCode = 1; }
}
function okNeg(name, fn) {
  try { fn(); console.error('  FAIL [neg] ' + name + ' (should be rejected)'); process.exitCode = 1; }
  catch { pass++; console.log('  OK [neg] ' + name); }
}
function load(rel) {
  for (const p of [path.resolve(process.cwd(), rel), path.resolve(process.cwd(), 'qin-chess-3d', rel)]) {
    try { return readFileSync(p, 'utf8'); } catch (e) { /* next */ }
  }
  throw new Error('missing ' + rel);
}
function assertModulePreload(html) {
  assert.match(html, /<link\s+rel="modulepreload"\s+href="dist\/main\.js"/, 'missing modulepreload for dist/main.js');
}
console.log('-- firstload gate --');
ok('index.html modulepreloads entry module', () => assertModulePreload(load('index.html')));

ok('device gate: desktop allows WebGPU; save-data / coarse / narrow skips', () => {
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 1280 }), true);
  assert.equal(allowWebgpuByDevice({ search: '', saveData: true, coarsePointer: false, viewportWidth: 1280 }), false);
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: true, viewportWidth: 1280 }), false);
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 390 }), false);
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 0 }), true);
});

ok('renderer gate: no-WebGL device still allows WebGPU fallback', () => {
  assert.equal(allowWebgpuForRenderer(false, false), true);
  assert.equal(allowWebgpuForRenderer(false, true), false);
  assert.equal(allowWebgpuForRenderer(true, true), true);
});

ok('force override ?webgpu=1 / ?webgpu=0 beats device policy', () => {
  assert.equal(webgpuQueryOverride('?webgpu=1'), true);
  assert.equal(webgpuQueryOverride('?webgpu=0'), false);
  assert.equal(webgpuQueryOverride('?webgpu=2'), null);
  assert.equal(allowWebgpuByDevice({ search: '?webgpu=1&x=1', saveData: true, coarsePointer: true, viewportWidth: 390 }), true);
  assert.equal(allowWebgpuByDevice({ search: '?webgpu=0', saveData: false, coarsePointer: false, viewportWidth: 1920 }), false);
});

ok('jsQR/qrScan not in first screen: dynamic import only (import-boundary structure)', () => {
  const main = load('src/main.ts');
  const hud = load('src/ui/hud.ts');
  assert.match(hud, /await import\('\.\/qr\/qrScan\.ts'\)/, 'hud must dynamically import qrScan');
  const staticImports = (src) => src.split('\n').filter(l => /^import\s/.test(l)).join('\n');
  assert.equal(/qrScan|jsqr/.test(staticImports(main)), false, 'main must not statically import qrScan/jsqr');
  assert.equal(/qrScan|jsqr/.test(staticImports(hud)), false, 'hud must not statically import qrScan/jsqr');
});

okNeg('neg: missing modulepreload must be rejected', () => {
  assertModulePreload(load('index.html').replace(/<link\s+rel="modulepreload"[^>]*>/, ''));
});

okNeg('neg: no-WebGL device rejected from WebGPU fallback must be rejected', () => {
  assert.equal(allowWebgpuForRenderer(false, false), false);
});

okNeg('neg: ?webgpu=1 blocked by mobile/save-data policy must be rejected', () => {
  assert.equal(allowWebgpuByDevice({ search: '?webgpu=1', saveData: true, coarsePointer: true, viewportWidth: 390 }), false);
});

okNeg('neg: desktop default blocked from WebGPU must be rejected', () => {
  assert.equal(allowWebgpuByDevice({ search: '', saveData: false, coarsePointer: false, viewportWidth: 1920 }), false);
});

console.log('\nFIRSTLOAD: ' + pass + ' passed');
