/**
 * check-perf-quality.mjs - adaptive quality gate (G-15 migration, 2026-12-27).
 * Migrated from reading scene.ts source text to importing render/quality.ts behavior.
 */
import assert from 'node:assert/strict';
import {
  QUALITY_LEVELS, FPS_DROP_THRESHOLD, FPS_RISE_THRESHOLD,
  QUALITY_COOLDOWN, QUALITY_RISE_COOLDOWN, FPS_WINDOW_MIN, FPS_FRAME_CLAMP,
  decideQualityWindow, cooldownForQualityChange
} from '../src/render/quality.ts';

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  OK [pos] ' + name); }
  catch (e) { console.error('  FAIL [pos] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.error('  FAIL [neg] ' + name + ' (should be rejected)'); process.exitCode = 1; }
  catch { pos++; console.log('  OK [neg] ' + name); }
}

function assertLevelsGain(L) {
  assert.equal(L.length, 4);
  const l3 = L[3], l2 = L[2];
  assert.equal(l2.shadows, false, 'level 2 must disable shadows');
  assert.ok(l2.pixelRatio < 1, 'level 2 PR must be < 1');
  assert.ok(l3.pixelRatio === null || l3.shadows === null, 'level 3 keeps initial config');
}

okPositive('level 3->2 has real gain (shadows off + lower PR)', () => assertLevelsGain(QUALITY_LEVELS));

okPositive('adjacent levels differ in at least one dimension', () => {
  for (let i = 1; i < QUALITY_LEVELS.length; i++) {
    const a = QUALITY_LEVELS[i - 1], b = QUALITY_LEVELS[i];
    const diff = ['pixelRatio', 'shadows', 'deco', 'lowMesh'].some(k => a[k] !== b[k]);
    assert.ok(diff, `level ${i - 1}->${i} no real change`);
  }
});

okPositive('drop uses median, rise uses p75; window gate/clamp/cooldown', () => {
  const slow = Array(FPS_WINDOW_MIN).fill(0.05);
  const d = decideQualityWindow(slow, 3);
  assert.equal(d.action, 'drop');
  assert.equal(d.level, 2);
  assert.equal(d.median, 0.05);
  assert.equal(d.avgFps, 20);

  const fast = Array(FPS_WINDOW_MIN).fill(1 / 80);
  const r = decideQualityWindow(fast, 2);
  assert.equal(r.action, 'rise');
  assert.equal(r.level, 3);
  assert.equal(r.p75, 1 / 80);
  assert.equal(r.avgFps, 80);

  assert.equal(decideQualityWindow(Array(FPS_WINDOW_MIN - 1).fill(0.05), 3).action, 'hold');
  assert.equal(decideQualityWindow(Array(FPS_WINDOW_MIN).fill(0.05), 0).action, 'hold');
  assert.equal(decideQualityWindow(Array(FPS_WINDOW_MIN).fill(0.001), 3).action, 'hold');

  const huge = decideQualityWindow(Array(FPS_WINDOW_MIN).fill(5), 3);
  assert.equal(huge.median, FPS_FRAME_CLAMP);
  assert.equal(huge.action, 'drop');

  assert.equal(cooldownForQualityChange(3, 2), QUALITY_COOLDOWN);
  assert.equal(cooldownForQualityChange(2, 3), QUALITY_RISE_COOLDOWN);
  assert.ok(QUALITY_RISE_COOLDOWN > QUALITY_COOLDOWN);
});

okPositive('sensitivity counterexample: 5x200ms spikes would fool avg, median holds', () => {
  const frames = [...Array(85).fill(0.016), ...Array(5).fill(0.2)];
  const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
  assert.ok(avg > 1 / FPS_DROP_THRESHOLD);
  const d = decideQualityWindow(frames, 3);
  assert.equal(d.action, 'hold');
  assert.ok(d.median < 1 / FPS_DROP_THRESHOLD);
  assert.ok(d.p75 < 1 / FPS_RISE_THRESHOLD);
});

okNegative('neg: level 3->2 without gain must be rejected', () => {
  assertLevelsGain(QUALITY_LEVELS.map((x, i) => i === 2 ? { ...x, pixelRatio: 1.5, shadows: true } : x));
});

okNegative('neg: avg-based drop rule (spike false positive) must be rejected', () => {
  const frames = [...Array(85).fill(0.016), ...Array(5).fill(0.2)];
  const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
  const buggy = avg > 1 / FPS_DROP_THRESHOLD ? 'drop' : 'hold';
  assert.equal(buggy, 'hold');
});

console.log(`\n[check-perf-quality] PASS ${pos} / FAIL ${neg}`);
