/**
 * check-flip-defaultscene.mjs —— L1 默认场景回归断言（含正 / 负样本）
 *
 * 判据与被判对象不同源：判据为「boot 默认 9×10 象棋路径」的独立字符串契约，
 * 被判对象为 src/main.ts 当前源码；负样本用原位替换后的伪源码验证判据确实会报警。
 * T4 接线后仍须保持 boot 默认 9×10 象棋路径逐项不变（迷阵只在 flipRuntime / 分流中）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 直接运行与 run-esbuild 打包运行（临时文件在 os.tmpdir）都要能定位仓库根
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const MAIN = path.join(ROOT, 'src', 'main.ts');
const source = fs.readFileSync(MAIN, 'utf8');

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}

/** 独立判据：检查 boot 的 9×10 默认路径仍在，且没有把默认玩法改成 flip */
function assertDefaultXiangqiBoot(text) {
  const check = (cond, msg) => { if (!cond) throw new Error(msg); };
  const bootAt = text.indexOf('async function boot(');
  check(bootAt >= 0, '找不到 boot()');
  const boot = text.slice(bootAt);
  check(/boardGroup\s*=\s*createBoard\(\s*\);/.test(boot), 'boot 默认 createBoard() 路径缺失');
  // 锚定 boot 的「3) 初始局面 + 棋子」段，避免把迷阵退出钩子的 GameState 误当默认路径
  check(/\/\/ 3\)\s*初始局面[\s\S]{0,80}?gs\s*=\s*new GameState\(\s*\);/.test(boot), 'boot 默认 new GameState() 路径缺失');
  check(/openingAnimation\(\s*\);/.test(boot), 'boot 开场演出 openingAnimation() 缺失');
  check(!/(?:const|let|var)\s+gameMode\s*=\s*'flip'/.test(text), 'gameMode 默认被设为 flip');
  check(!/gameMode\s*[:=]\s*'flip'/.test(boot), 'boot 中出现默认 flip 分流');
}

console.log('── T2/L1 · 默认场景回归门禁 ──');

okPositive('src/main.ts boot 默认 9×10 象棋路径未改动', () => {
  assertDefaultXiangqiBoot(source);
  assert.equal(source.includes('createFlipBoard('), false, '尚未接线 4×8 棋盘');
  assert.equal(source.includes('new FlipState('), false, '尚未接线暗棋状态');
});

okNegative('负样本：把 boot 默认 createBoard() 换成 createFlipBoard() 必须被拒', () => {
  const mutated = source.replace('boardGroup = createBoard();', 'boardGroup = createFlipBoard();');
  assert.notEqual(mutated, source);
  assert.throws(() => assertDefaultXiangqiBoot(mutated), /createBoard\(\)/);
});

okNegative('负样本：把 boot 默认 new GameState() 换成 new FlipState() 必须被拒', () => {
  const bootAt = source.indexOf('async function boot(');
  const boot = source.slice(bootAt);
  const mutated = source.slice(0, bootAt) + boot.replace(
    /(\/\/ 3\)\s*初始局面[\s\S]{0,80}?)gs = new GameState\(\);/, '$1gs = new FlipState();'
  );
  assert.notEqual(mutated, source);
  assert.throws(() => assertDefaultXiangqiBoot(mutated), /new GameState\(\)/);
});

okNegative('负样本：默认 gameMode 改成 flip 必须被拒', () => {
  const mutated = source.replace('async function boot(', "const gameMode = 'flip';\nasync function boot(");
  assert.notEqual(mutated, source);
  assert.throws(() => assertDefaultXiangqiBoot(mutated), /gameMode/);
});

console.log(`── 默认场景门禁：正样本 ${pos} / 负样本 ${neg} ──`);
