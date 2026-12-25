/**
 * check-mode-transition.mjs —— 象棋→陷棋三段式转场门禁
 *
 * 时序：① 棋子退场（普通高飞随机错峰淡出，不缩小 / 终局破败就地部件级崩解）→
 *      ② 棋盘真·对折（沿 z=0 切半合拢，换盘再展开）→
 *      ③ 空棋盘上井盖（含井口环）逐排逐列连续波浪盖落。
 * 正负样本复用同一判据函数，负样本必须触发对应拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SRC = {
  trans: read('src/render/modeTransition.ts'),
  fold: read('src/render/boardFold.ts'),
  batch: read('src/render/flipSiloBatch.ts'),
  rt: read('src/flipRuntime.ts'),
  main: read('src/main.ts'),
  pose: read('src/render/piecePose.ts'),
  rout: read('src/render/combat/routSequence.ts')
};

let pos = 0, neg = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { fail++; console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); }
}
function okNegative(name, fn) {
  try { fn(); fail++; console.error('  ❌ ' + name + '（负样本未触发拒绝）'); }
  catch { neg++; console.log('  ✅ [负] ' + name); }
}

const assertLaunchExit = t => {
  assert.ok(t.includes('launchHeight: 3.2'), '起飞高度须足够高（3.2wu）');
  assert.ok(t.includes('const delay = Math.random() *'), '起飞顺序须随机错峰');
  assert.ok(t.includes('mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t')
    && t.includes('cloneMaterialsForFade(mesh)') && t.includes('setTreeOpacity(mesh, fade)'),
    '普通态须原地高飞 + 材质淡出');
  const launch = t.slice(t.indexOf('// 普通态：原地高飞'), t.indexOf('export function playSiloRowsDrop'));
  assert.ok(!/mesh\.scale\b/.test(launch), '普通态起飞禁止缩小棋子');
};
const assertBatteredCollapse = (t, main, rout) => {
  assert.ok(t.includes('function collapseBatteredPiece('), '终局须有就地崩解函数');
  assert.ok(!t.includes('dissolvePiece'), '终局不得复用整体缩小淡出的 dissolvePiece');
  assert.ok(t.includes('const start = new Map<any,'), '崩解须以当前破败姿态为起点，绝不复位');
  assert.ok(t.includes('for (const [b, s] of start)') && t.includes('sub.crown')
    && t.includes('sub.banner') && t.includes('sub.seat'), '崩解须逐骨部件级散架');
  assert.ok(main.includes('routSequence.releaseWorldTime()')
    && rout.includes('releaseWorldTime(): void'), '终局须交还世界时间但保留破败姿态');
  assert.ok(rout.includes('this.active || this.completed || this.released'), 'released 须保住 hold');
};
const assertTrueFold = (f, rt, main) => {
  assert.ok(f.includes('export function splitGeometryByZ') && f.includes('clipPolygon')
    && f.includes('near.rotation.x = -angle') && f.includes('far.rotation.x = angle'),
    '折叠须沿 z=0 几何切两半并相向合拢');
  assert.ok(f.includes('playBoardFoldTransition') && f.includes('foldDuration')
    && f.includes('unfoldDuration') && f.includes('onMidpoint()'),
    '折叠须合拢→换盘→展开三段');
  assert.ok(rt.includes('playBoardFoldTransition({') && rt.includes('swapAtMidpoint([oldBoard], false, true)')
    && rt.includes('if (emptyBoard) this.ensureSiloBatch().setDropAll('),
    '象棋→陷棋须走真折叠，展开全程空棋盘，且中点不得清空折页代理');
  assert.ok(main.includes("tw.tag === 'board-fold'"), '折叠补间须在转场中复位保留');
};
const assertEmptyBoardSilo = (t, b) => {
  assert.ok(b.includes('dropHidden: boolean;') && b.includes('setDropAll(y: number)')
    && b.includes('dropHidden = true;  // 全部待落 ⇒ 空棋盘')
    && b.includes('show = !st.dropHidden'), '折叠展开后须全格隐藏为空棋盘');
  assert.ok(b.includes('dropY: number;')
    && b.includes('for (const k of STATIC_KEYS)') && b.includes('_t.y += st.dropY;')
    && !b.includes("if (k === 'pressed') _t.y += st.dropY;")
    && b.includes('setDrop(file: number, rank: number, y: number)')
    && b.includes('slots[i]!.dropHidden = false;'), '落位须整座井（含井口环）从高处一同显现并下落');
  assert.ok(t.includes('siloColDelay: 0.012') && t.includes('easing: Easing.easeOutCubic')
    && t.includes('delay: rank * MODE_TRANSITION.siloRowDelay + file * MODE_TRANSITION.siloColDelay')
    && t.includes('siloRows * MODE_TRANSITION.siloCols'),
    '井盖须逐排逐列连续波浪顺滑盖落');
};
const assertSequence = rt => {
  assert.ok(rt.indexOf('const exitPieces =') < rt.indexOf("resetSharedStage('mode-switch'"),
    '离场棋子须在共享舞台复位前捕获');
  assert.ok(rt.includes('keepRoutPose: isEndgame'));
  assert.ok(rt.includes('playPieceExit(exitPieces, isEndgame, startFold)'),
    '阶段①棋子退场完成后才进入阶段②折叠');
  assert.ok(rt.includes('onComplete: () => playSiloRowsDrop(this.siloBatch, finishTransition)'),
    '阶段②折叠完成后才进入阶段③井盖盖落');
  assert.ok(rt.indexOf('this.hooks.abortRout?.();') > rt.indexOf('const swapAtMidpoint'),
    '溃散演出回滚须延到换盘中点（退场棋子已摘下）');
};
const all = (o = {}) => ({ ...SRC, ...o });

console.log('── 象棋→陷棋三段式转场门禁 ──');

ok('普通态原地高飞 + 随机错峰 + 材质淡出（不缩小）', () => assertLaunchExit(SRC.trans));
ok('终局残存破败棋子就地部件级崩解（不复位/不缩小/不滑出）', () =>
  assertBatteredCollapse(SRC.trans, SRC.main, SRC.rout));
ok('棋盘 z=0 真·对折（切半合拢→换盘→展开），非整块翻转', () =>
  assertTrueFold(SRC.fold, SRC.rt, SRC.main));
ok('空棋盘上井盖（含井口环）逐排逐列顺滑波浪盖落', () =>
  assertEmptyBoardSilo(SRC.trans, SRC.batch));
ok('三段严格串行且终局回滚延后', () => assertSequence(SRC.rt));

okNegative('负样本：普通态起飞缩小棋子必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t;',
    'mesh.position.y = baseY + 3 * t; mesh.scale.multiplyScalar(0.9);') });
  assertLaunchExit(s.trans);
});

okNegative('负样本：终局退回 dissolvePiece 整体缩小消失必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('function collapseBatteredPiece(', 'function collapseUnused(')
    .replace('collapseBatteredPiece(mesh, delay, done);', 'animator.dissolvePiece(mesh, { knockDist: 0 });') });
  assertBatteredCollapse(s.trans, s.main, s.rout);
});

okNegative('负样本：棋盘退回整块 90° 翻转必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('playBoardFoldTransition({', 'playBoardFlip({') });
  assertTrueFold(s.fold, s.rt, s.main);
});

okNegative('负样本：井盖环预先出现（空棋盘失效）必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('dropHidden = true;  // 全部待落 ⇒ 空棋盘', 'dropHidden = false;') });
  assertEmptyBoardSilo(s.trans, s.batch);
});

okNegative('负样本：井口环先于盖板贴盘必须被拒', () => {
  const s = all({ batch: SRC.batch.replace('      _t.y += st.dropY;', "      if (k === 'pressed') _t.y += st.dropY;") });
  assertEmptyBoardSilo(s.trans, s.batch);
});

okNegative('负样本：井盖无逐列错峰（整排齐落不顺滑）必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('siloColDelay: 0.012', 'siloColDelay: 0') });
  assertEmptyBoardSilo(s.trans, s.batch);
});

console.log(`── 三段转场门禁：正 ${pos} / 负 ${neg} ──`);
if (fail) process.exitCode = 1;
