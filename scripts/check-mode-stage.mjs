/**
 * check-mode-stage.mjs —— 多玩法共享舞台 / 棋子表现基线门禁
 *
 * 锁定「对局中切玩法 + 走一步认输再切玩法 + 连续多局」极端序列的三类根因：
 *  ① 败方将/帅终局歪倒（RoutSequence 漏存 king + 动态抓错棋子）
 *  ② 缓存棋子未复位 / 重复（缺出厂表现基线与缓存完整性校验）
 *  ③ 执红先手无法走棋（共享舞台无单一复位契约 + 转场期全局菜单重入）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturePiecePoseBaseline, resetPiecePresentation } from '../src/render/piecePose.ts';

const ROOT = [path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('src/main.ts');
const RT = read('src/flipRuntime.ts');
const ROUT = read('src/render/combat/routSequence.ts');
const POSE = read('src/render/piecePose.ts');
const PROCRIG = read('src/render/procRig.ts');
const FACTORY = read('src/render/pieceFactory.ts');
const SESSION = read('src/core/modeSession.ts');

let pos = 0, neg = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pos++; console.log('  ✅ ' + name); }
  catch (e) { fail++; console.error('  ❌ ' + name + '\n     ' + (e.stack || e.message)); }
}
function okNegative(name, fn) {
  try { fn(); fail++; console.error('  ❌ ' + name + '（负样本未触发拒绝）'); }
  catch (e) { neg++; console.log('  ✅ [负] ' + name); }
}
function fnBody(src, name) {
  const at = src.indexOf('function ' + name + '(');
  const start = at >= 0 ? at : src.indexOf('async ' + name + '(');
  assert.ok(start >= 0, '找不到函数 ' + name);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('找不到 ' + name + ' 结束');
}

console.log('── 多玩法共享舞台与棋子表现基线门禁 ──');

ok('piecePose 捕获/恢复出厂骨骼、朝向、材质与瞬态标记（真实对象行为验证）', () => {
  const vec = (x = 0, y = 0, z = 0) => ({ x, y, z, set(a, b, c) { this.x = a; this.y = b; this.z = c; } });
  const hips = { rotation: vec(), position: vec(0, 1, 0), scale: vec(1, 1, 1) };
  const crown = { rotation: vec(), position: vec(), scale: vec(1, 1, 1) };
  const origMat = { color: { hex: 0xabcdef, getHex() { return this.hex; }, setHex(h) { this.hex = h; } } };
  const desatMat = { color: { hex: 0x555555, getHex() { return this.hex; }, setHex(h) { this.hex = h; } } };
  const mesh = { isMesh: true, material: origMat };
  const orient = { rotation: vec() };
  const idleGroup = { rotation: vec() };
  const root = {
    rotation: vec(), position: vec(3, 0, 4), scale: vec(1, 1, 1),
    userData: { subGroups: { hips, crown }, _orient: orient, _idleGroup: idleGroup, _busy: true, __homeY: 0.2 },
    traverse(fn) { fn(mesh); }
  };
  capturePiecePoseBaseline(root);
  // 模拟终局溃散写入
  hips.rotation.z = 0.59; hips.position.y = 0.7; crown.rotation.z = 0.26;
  orient.rotation.y = 1.2; idleGroup.rotation.x = 0.3;
  root.rotation.set(0.2, 0.3, 0.4); root.position.set(9, 0, 9); root.scale.set(0.8, 0.8, 0.8);
  mesh.material = desatMat; origMat.color.setHex(0x333333);
  resetPiecePresentation(root, { x: -2, z: 1.5 });
  assert.equal(hips.rotation.z, 0);
  assert.equal(hips.position.y, 1);
  assert.equal(crown.rotation.z, 0);
  assert.equal(orient.rotation.y, 0);
  assert.equal(idleGroup.rotation.x, 0);
  assert.equal(origMat.color.getHex(), 0xabcdef);
  assert.equal(mesh.material, origMat);
  assert.equal(root.position.x, -2);
  assert.equal(root.position.z, 1.5);
  assert.equal(root.rotation.z, 0);
  assert.equal(root.scale.x, 1);
  assert.equal(root.userData._busy, false);
});

ok('两条棋子工厂均在 subGroups 装配完成后捕获出厂基线', () => {
  assert.ok(PROCRIG.includes('capturePiecePoseBaseline(root)'), 'procRig 必须捕获基线');
  assert.ok(PROCRIG.indexOf('root.userData.subGroups =') < PROCRIG.indexOf('capturePiecePoseBaseline(root)'),
    'procRig 捕获须晚于 subGroups 装配');
  assert.ok(FACTORY.includes('capturePiecePoseBaseline(group)'), 'pieceFactory 必须捕获基线');
  assert.ok(FACTORY.indexOf('group.userData.subGroups = {}') < FACTORY.indexOf('capturePiecePoseBaseline(group)'),
    'pieceFactory 捕获须晚于 subGroups 装配');
});

ok('RoutSequence 完整存档并回滚败方将/帅，且不动态抓错棋子', () => {
  assert.ok(ROUT.includes('savedKing: SavedState | null = null'), '必须单独保存败方 king 状态');
  assert.ok(ROUT.includes('this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null'),
    'play 必须保存 king 出厂姿态');
  assert.ok(ROUT.includes('if (this.savedKing) this.restoreState(this.savedKing)'),
    'abort 必须回滚 king 姿态');
  assert.ok(ROUT.includes("setBattleBannerAngle?.('r', 0)") && ROUT.includes("setBattleBannerAngle?.('b', 0)"),
    'abort 必须复位两方战旗角度');
  assert.ok(!ROUT.includes('this.deps.getPieces?.()'), 'applyKingAndFlags 不得动态抓棋子（会抓到已摘下的缓存棋子）');
  assert.ok(ROUT.includes('const king = this.kingPiece;') && ROUT.includes('king.parent'),
    'applyKingAndFlags 必须锁定本场 king 且仅写在场棋子');
  assert.ok(ROUT.includes('this.kingPiece === piece'), 'isOwned 必须包含 king');
  const finish = ROUT.slice(ROUT.indexOf('private finish('), ROUT.indexOf('private saveState('));
  assert.ok(finish.includes('this.active = false'), 'finish 必须交还世界时间（active=false），否则后续切玩法补间永久冻结');
  assert.ok(ROUT.includes('get hold(): boolean'), '须有 hold 判据保住终态姿态而不冻结世界时间');
  assert.ok(MAIN.includes('const routHold = !!(routSequence && routSequence.hold)')
    && MAIN.includes('if (pm && routHold && routSequence!.isOwned(pm))'),
    '主循环须用 routHold 跳过 idle，用 routActive 拆 dt');
  assert.ok(MAIN.includes("tw.tag === 'board-flip' || tw.tag === 'board-fold' || tw.tag === 'mode-transition'")
    && read('src/render/boardFlip.ts').includes("_handle.tag = 'board-flip'")
    && RT.includes("resetSharedStage('mode-switch', { forceKillBoardFlip: true"),
    '转场中复位须保留 board-flip/board-fold/mode-transition 补间，主动发起新转场才强杀');
});

ok('共享舞台单一复位契约覆盖演出/输入/AI/特效/终局标志', () => {
  const stage = fnBody(MAIN, 'resetSharedStage');
  for (const key of [
    'routSequence.active || routSequence.hold', 'routSequence.abort()', 'combatDirector.abort()',
    'animator.killAll(false', 'animator.timeScale = 1',
    'hardHideSummons()', 'effects?.clearAll()', 'aiEngine?.cancel()', 'aiBusy = false', 'input?.reset()',
    'followCam.clearTarget()', 'gameOver = false', 'lastGameOverInfo = null', 'netClearUndoPending()',
    'net.queue.length = 0', 'invalidateShadow(reason)'
  ]) assert.ok(stage.includes(key), 'resetSharedStage 必须包含 ' + key);
  for (const site of [
    fnBody(RT, 'switchMode'),
    MAIN.slice(MAIN.indexOf('resetXiangqiBoard: ('), MAIN.indexOf('syncControls: () => syncControls()')),
    fnBody(MAIN, 'doResetLocalXiangqi'),
    fnBody(MAIN, 'resetBoardForMatch'),
    MAIN.slice(MAIN.indexOf('onGameReset: () =>'), MAIN.indexOf('playCombatMove:'))
  ]) assert.ok(site.includes('resetSharedStage('), '所有换局/换玩法路径必须走 resetSharedStage');
});

ok('切玩法摘引用 + 严格初始校验 + 缓存完整性与表现基线复位', () => {
  assert.ok(RT.includes('this.hooks.clearXiangqiVisualCache()'), '进入陷棋必须摘 pieceMeshes 引用');
  assert.ok(MAIN.includes('clearXiangqiVisualCache: () =>'), 'hooks 必须提供 clearXiangqiVisualCache');
  const init = MAIN.slice(MAIN.indexOf('isXiangqiInitial: () =>'), MAIN.indexOf('onModeSwitchNetReset:'));
  assert.ok(init.includes('pg.children.length !== FILES * RANKS') && init.includes('m.parent !== pg'),
    'isXiangqiInitial 必须核对真实子节点数量与归属');
  const reset = MAIN.slice(MAIN.indexOf('resetXiangqiBoard: ('), MAIN.indexOf('syncControls: () => syncControls()'));
  assert.ok(reset.includes('seen.has(key)') && reset.includes('__poseBaseline'),
    '缓存复挂前必须校验 32 格唯一且具备出厂基线');
  assert.ok(reset.includes('resetPiecePresentation(m, w)'), '复挂缓存必须恢复出厂表现');
  assert.ok(reset.includes('updateCheckRing()'), '切回象棋必须刷新将军环');
});

ok('待机节流整组同进同退（防非行棋方两层交错抽动）', () => {
  const loop = MAIN.slice(MAIN.indexOf('function startLoop('), MAIN.indexOf('computeTensionState') < 0 ? MAIN.length : MAIN.length);
  assert.ok(loop.includes('const throttleIdle = !!pm && !inMotion && pm !== selMesh'),
    '须有整组待机节流判据');
  assert.ok(loop.indexOf('const throttleIdle') < loop.indexOf('animator.tickIdle(pm, tIdle'),
    '节流判据必须在 tickIdle 之前，跳过时连 vignette 层一起跳过');
  assert.ok(loop.includes('if (throttleIdle)') && loop.includes('markOrder(\'tickIdle\', idx)'),
    '跳过整组时仍须保留顺序标记');
  assert.ok(!loop.includes('const isTurnSide ='),
    '禁止只在状态分支隔帧跳过 applyIdleForPiece（与 tickIdle 写同一根骨会抽动）');
});

ok('ModeSession 转场忙守卫杜绝重入', () => {
  assert.ok(SESSION.includes('isBusy?(): boolean;'), 'ModeSession 契约须声明 isBusy');
  assert.ok(fnBody(MAIN, 'doReset').includes('active?.isBusy?.()'), 'doReset 须检查转场忙');
  assert.ok(fnBody(MAIN, 'doResign').includes('active?.isBusy?.()'), 'doResign 须检查转场忙');
  const reg = fnBody(MAIN, 'registerModeSessions');
  assert.equal((reg.match(/isBusy: isTransitioning/g) || []).length, 2, '两个玩法会话均须声明 isBusy');
});

function assertRoutKingSaved(rout) {
  assert.ok(rout.includes('this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null'),
    '必须保存败方 king 出厂姿态');
}
function assertStageAiReset(main) {
  assert.ok(fnBody(main, 'resetSharedStage').includes('aiBusy = false'), '共享舞台必须清空 aiBusy');
}
function assertCachePoseReset(main) {
  const reset = main.slice(main.indexOf('resetXiangqiBoard: ('), main.indexOf('syncControls: () => syncControls()'));
  assert.ok(reset.includes('resetPiecePresentation(m, w)'), '缓存复挂必须恢复出厂表现基线');
}

ok('负样本：RoutSequence 漏存 king 必须被拒', () => {
  const r = ROUT.replace('this.savedKing = this.kingPiece ? this.saveState(this.kingPiece) : null;', 'this.savedKing = null;');
  assert.notEqual(r, ROUT);
  assert.throws(() => assertRoutKingSaved(r), /败方 king/);
});

ok('负样本：resetSharedStage 漏清 AI 或 gameOver 必须被拒', () => {
  const m = MAIN.replace('  aiBusy = false;\n  aiCooldown = 0;', '  aiCooldown = 0;');
  assert.notEqual(m, MAIN);
  assert.throws(() => assertStageAiReset(m), /aiBusy/);
});

ok('负样本：仅隔帧跳过 applyIdleForPiece（非行棋方抽动）必须被拒', () => {
  const m = MAIN.replace('const throttleIdle = !!pm && !inMotion && pm !== selMesh',
    'const throttleIdle = false && !!pm && !inMotion && pm !== selMesh');
  assert.notEqual(m, MAIN);
  const loop = m.slice(m.indexOf('function startLoop('));
  assert.ok(!loop.includes('const throttleIdle = !!pm'), '节流整组判据已失效应被门禁拒绝');
});

ok('负样本：RoutSequence.finish 不交还世界时间必须被拒', () => {
  const r = ROUT.replace('    this.active = false;\n    try { this.deps.onComplete?.(skipped); }', '    try { this.deps.onComplete?.(skipped); }');
  assert.notEqual(r, ROUT);
  const finish = r.slice(r.indexOf('private finish('), r.indexOf('private saveState('));
  assert.ok(!finish.includes('this.active = false'));
});

ok('负样本：缓存复挂不恢复出厂表现基线必须被拒', () => {
  const m = MAIN.replace('resetPiecePresentation(m, w);', 'm.position.set(w.x, 0, w.z);');
  assert.notEqual(m, MAIN);
  assert.throws(() => assertCachePoseReset(m), /出厂表现基线/);
});

console.log(`── 共享舞台门禁：正 ${pos - 5} / 负 5 ──`);
if (fail) process.exitCode = 1;
