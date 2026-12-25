/**
 * check-perf-quality.mjs —— 自适应画质判据门禁（含正/负样本与灵敏度反证）
 *
 * 判据：档 3→2 必须有实质收益；降档看中位帧时（偶发尖峰不误伤），
 *       升档看 p75 帧时且冷却更长（杜绝升/降抖动反复提示）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'render', 'scene.ts'))) ?? process.cwd();
const SRC = fs.readFileSync(path.join(root, 'src', 'render', 'scene.ts'), 'utf8');

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ❌ [负] ' + name + '（应被拒却通过）'); process.exitCode = 1; }
  catch { pos++; console.log('  ✅ [负] ' + name); }
}

function levelsOf(src) {
  const m = src.match(/const QUALITY_LEVELS = (\[[\s\S]*?\n\]);/);
  assert.ok(m, '找不到 QUALITY_LEVELS');
  return Function('return ' + m[1])();
}
function constOf(src, name) {
  const m = src.match(new RegExp('const ' + name + ' = ([0-9.]+);'));
  assert.ok(m, '找不到常量 ' + name);
  return Number(m[1]);
}

function assertLevelsGain(src) {
  const L = levelsOf(src);
  assert.equal(L.length, 4);
  const l3 = L[3], l2 = L[2];
  assert.equal(l2.shadows, false, '档 2 必须关阴影（省约 50% tri + 1 pass）');
  assert.ok(l2.pixelRatio < 1, '档 2 的 PR 必须低于初始 1（DPR=1 屏亦生效）');
  assert.ok(l3.pixelRatio === null || l3.shadows === null, '档 3 保持初始配置');
}
okPositive('档 3→2 有实质收益（关阴影 + 降 PR），非无变化空降档', () => assertLevelsGain(SRC));

okPositive('相邻档位至少一项实质变化（PR / 阴影 / 装饰灯 / 低模）', () => {
  const L = levelsOf(SRC);
  for (let i = 1; i < L.length; i++) {
    const a = L[i - 1], b = L[i];
    const diff = ['pixelRatio', 'shadows', 'deco', 'lowMesh'].some(k => a[k] !== b[k]);
    assert.ok(diff, `档 ${i - 1}→${i} 无实质变化`);
  }
});

okPositive('降档看中位帧时、升档看 p75 帧时，升档冷却长于降档', () => {
  const track = SRC.slice(SRC.indexOf('_trackFps(dt: number)'), SRC.indexOf('_setQualityLevel(level: number'));
  assert.ok(track.includes('const sorted = w.slice().sort((a, b) => a - b)'), '须对帧时排序取分位');
  assert.ok(track.includes('const median =') && track.includes('median > 1 / FPS_DROP_THRESHOLD'),
    '降档须以中位帧时判定（尖峰不误伤）');
  assert.ok(track.includes('const p75 =') && track.includes('p75 < 1 / FPS_RISE_THRESHOLD'),
    '升档须以 p75 帧时判定');
  assert.ok(track.includes('w.push(Math.min(dt, 0.5))'), '须截断 tab 切回超长停顿');
  const set = SRC.slice(SRC.indexOf('_setQualityLevel(level: number'), SRC.indexOf('_applyQualityLevel()'));
  assert.ok(set.includes('dropping ? QUALITY_COOLDOWN : QUALITY_RISE_COOLDOWN'), '升档须用更长冷却');
  assert.ok(constOf(SRC, 'QUALITY_RISE_COOLDOWN') > constOf(SRC, 'QUALITY_COOLDOWN'),
    '升档冷却必须大于降档冷却');
});

okPositive('灵敏度反证：5 帧 200ms 尖峰下均值会误降档，中位判据不降', () => {
  const frames = [...Array(85).fill(0.016), ...Array(5).fill(0.2)];
  const avg = frames.reduce((a, b) => a + b, 0) / frames.length;
  const sorted = frames.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length * 0.5)];
  const p75 = sorted[Math.floor(sorted.length * 0.75)];
  const drop = 1 / constOf(SRC, 'FPS_DROP_THRESHOLD');
  assert.ok(avg > drop, `均值 ${avg.toFixed(4)}s 应超过降档阈值（证明旧判据会误降）`);
  assert.ok(median < drop, `中位 ${median.toFixed(4)}s 应低于降档阈值（新判据不降）`);
  assert.ok(p75 < 1 / constOf(SRC, 'FPS_RISE_THRESHOLD'), `p75 ${p75.toFixed(4)}s 应允许升档`);
});

okNegative('负样本：档 3→2 退回无收益空降档必须被拒', () => {
  const s = SRC.replace('{ pixelRatio: 0.85, shadows: false, deco: true,  lowMesh: false }',
    '{ pixelRatio: 1.5, shadows: true,  deco: true,  lowMesh: false }');
  assert.notEqual(s, SRC);
  assertLevelsGain(s);
});

okNegative('负样本：降档退回 90 帧均值判据（尖峰误伤）必须被拒', () => {
  const s = SRC.replace('median > 1 / FPS_DROP_THRESHOLD', 'avg < FPS_DROP_THRESHOLD');
  assert.notEqual(s, SRC);
  assert.ok(s.includes('median > 1 / FPS_DROP_THRESHOLD'), '降档判据必须仍为中位帧时');
});

console.log(`\n[check-perf-quality] PASS ${pos} / FAIL ${neg}`);
