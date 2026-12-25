/**
 * check-mode-transition.mjs —— 象棋→陷棋三段式转场门禁
 *
 * 时序：① 棋子退场（普通飞起消隐 / 终局破败原地消散）→
 *      ② 棋盘折叠（playBoardFlip 90° 边缘换盘）→
 *      ③ 井盖逐排（rank 0..7）盖落。
 * 含正负样本，负样本必须被对应判据拒绝（判据函数复用同一份，绝不自造恒真断言）。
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
  batch: read('src/render/flipSiloBatch.ts'),
  rt: read('src/flipRuntime.ts'),
  main: read('src/main.ts'),
  pose: read('src/render/piecePose.ts')
};

let pos = 0, neg = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { fail++; console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { fail++; console.error('  ❌ ' + name + '（负样本未触发拒绝）'); }
}

// —— 判据函数（正负样本复用同一份） ——
const assertTagAll = t => {
  assert.ok(t.includes('export function tagTransitionTween(handle: any): void'));
  assert.equal((t.match(/tagTransitionTween\(h\)/g) || []).length, 3,
    '三种补间（飞起/消散/逐排落盖）均须打标');
};
const assertLaunchExit = t => {
  assert.ok(t.includes('cloneMaterialsForFade(mesh)') && t.includes('setTreeOpacity(mesh'),
    '飞起消隐须用克隆材质淡出');
  assert.ok(t.includes('mesh.position.y = baseY + MODE_TRANSITION.launchHeight * t')
    && t.includes('Math.max(0.0001, 1 - t * 0.88)'),
    '普通态须原地升高 + 缩小 + 消隐');
};
const assertEndgameInPlace = (t, main, rt, pose) => {
  assert.ok(t.includes('animator.dissolvePiece(mesh,') && /knockDist:\s*0\s*,/.test(t),
    '终局破败棋子须原地消散（knockDist=0）');
  assert.ok(main.includes('isXiangqiEndgame: () => gameOver') && rt.includes('isXiangqiEndgame(): boolean;'));
  assert.ok(main.includes('opts?.keepRoutPose && routSequence.active') && main.includes('routSequence.skip()'),
    '终局须 skip 交还世界时间但保住破败姿态');
  assert.ok(pose.includes('root.visible = true;'), '复挂缓存棋子须恢复可见');
};
const assertRowStagger = t => {
  assert.ok(t.includes('delay: rank * MODE_TRANSITION.siloRowDelay')
    && t.includes('easing: Easing.easeOutBounce')
    && t.includes('batch.setDropAll(MODE_TRANSITION.siloDropHeight)'),
    '井盖须先悬空再按排错峰弹落');
};
const assertBatchDrop = b => {
  assert.ok(b.includes('dropY: number;') && b.includes('setDrop(file: number, rank: number, y: number)')
    && b.includes('setDropAll(y: number)') && b.includes('_t.y += st.dropY;')
    && b.includes('st.dropY = 0;'), '井盖合批须支持独立落位高度与复位');
};
const assertSequence = rt => {
  assert.ok(rt.indexOf('const exitPieces =') < rt.indexOf("resetSharedStage('mode-switch'"),
    '离场棋子须在共享舞台复位前捕获');
  assert.ok(rt.indexOf('const isEndgame =') < rt.indexOf("resetSharedStage('mode-switch'"),
    '终局态须在共享舞台复位前捕获');
  assert.ok(rt.includes('keepRoutPose: isEndgame'), '终局切玩法须保住破败姿态供消散');
  assert.ok(rt.includes('playPieceExit(exitPieces, isEndgame, startFold)'),
    '阶段①棋子退场完成后才进入阶段②折叠');
  assert.ok(rt.includes('playSiloRowsDrop(this.siloBatch, finishTransition)'),
    '阶段②折叠完成后才进入阶段③井盖逐排盖落');
  assert.ok(rt.indexOf('this.hooks.abortRout?.();') > rt.indexOf('onMidpoint: () =>'),
    '溃散演出回滚须延到换盘中点（退场棋子已摘下）');
};

const all = (o = {}) => ({
  trans: o.trans ?? SRC.trans, batch: o.batch ?? SRC.batch,
  rt: o.rt ?? SRC.rt, main: o.main ?? SRC.main, pose: o.pose ?? SRC.pose
});

console.log('── 象棋→陷棋三段式转场门禁 ──');

ok('三种补间统一打 mode-transition 标（转场中复位保留）', () => assertTagAll(SRC.trans));
ok('普通态原地飞起并消隐（克隆材质淡出，不污染共享模板）', () => assertLaunchExit(SRC.trans));
ok('终局态残存破败棋子原地消散（复用部件级崩解、禁滑出）', () =>
  assertEndgameInPlace(SRC.trans, SRC.main, SRC.rt, SRC.pose));
ok('井盖逐排错峰弹落 + 合批独立落位高度', () => {
  assertRowStagger(SRC.trans); assertBatchDrop(SRC.batch);
});
ok('三段严格串行且终局回滚延后', () => assertSequence(SRC.rt));

okNegative('负样本：终局棋子消散带滑出（knockDist≠0）必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('knockDist: 0,', 'knockDist: 0.55,') });
  assert.throws(() => assertEndgameInPlace(s.trans, s.main, s.rt, s.pose), /原地消散/);
});

okNegative('负样本：井盖无逐排错峰（同时落下）必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('delay: rank * MODE_TRANSITION.siloRowDelay', 'delay: 0') });
  assert.throws(() => assertRowStagger(s.trans), /按排错峰/);
});

okNegative('负样本：棋子退场不在折叠前必须被拒', () => {
  const s = all({ rt: SRC.rt.replace('playPieceExit(exitPieces, isEndgame, startFold)', 'startFold()') });
  assert.throws(() => assertSequence(s.rt), /阶段①/);
});

okNegative('负样本：合批缺 dropY 高度通道必须被拒', () => {
  const s = all({ batch: SRC.batch.split('_t.y += st.dropY;').join('') });
  assert.throws(() => assertBatchDrop(s.batch), /落位高度/);
});

okNegative('负样本：补间漏打标（转场中复位会截断）必须被拒', () => {
  const s = all({ trans: SRC.trans.replace('tagTransitionTween(h);', '') });
  assert.throws(() => assertTagAll(s.trans), /三种补间/);
});

console.log(`── 三段转场门禁：正 ${pos} / 负 ${neg} ──`);
if (fail) process.exitCode = 1;
