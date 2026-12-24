/**
 * check-flip-endgame.mjs —— L1 迷阵终局 / 重开 / 下一局 / 井盖文字门禁（含正负样本）
 *
 * 判据（源码契约）与被判对象（当前实现）不同源；每条判据都配原位突变负样本，
 * 证明判据确实会报警（非恒真）。防止回归：认输无终局画面、无法重开、无法第二回合、
 * 井盖文字非「秦风迷阵」或随视角倒读。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = [path.resolve(here, '..'), process.cwd()]
  .find(d => fs.existsSync(path.join(d, 'src', 'main.ts'))) ?? process.cwd();
const MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.ts'), 'utf8');
const RT = fs.readFileSync(path.join(ROOT, 'src', 'flipRuntime.ts'), 'utf8');
const SILO = fs.readFileSync(path.join(ROOT, 'src', 'render', 'flipSilo.ts'), 'utf8');

let pos = 0, neg = 0;
function okPositive(name, fn) {
  try { fn(); pos++; console.log('  ✅ [正] ' + name); }
  catch (e) { console.error('  ❌ [正] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
function okNegative(name, fn) {
  try { fn(); neg++; console.log('  ✅ [负] ' + name); }
  catch (e) { console.error('  ❌ [负] ' + name + '\n     ' + (e.stack || e.message)); process.exitCode = 1; }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg); };
/** 同时兼容顶层 function 与类方法（按同缩进闭合大括号截断） */
function fnBody(src, name) {
  const re = new RegExp('^[ \\t]{0,6}(?:export[ \\t]+)?(?:private[ \\t]+)?(?:function[ \\t]+)?' + name + '[ \\t]*\\([^)\\n]*\\)[ \\t]*(?::[^\\{\\n;]+)?[ \\t]*\\{', 'm');
  const m = re.exec(src);
  check(!!m, '找不到 ' + name);
  const start = m.index;
  const indent = src.slice(src.lastIndexOf('\n', start) + 1, start).length;
  const closeRe = new RegExp('^[ \\t]{' + indent + '}\\}', 'm');
  const cm = closeRe.exec(src.slice(start + m[0].length));
  check(!!cm, '找不到 ' + name + ' 结束');
  return src.slice(start, start + m[0].length + cm.index + cm[0].length);
}

/** ① 认输分流：迷阵先于 netMode，且走 requestResign（不写 gameOver 直接返回） */
function assertResignDispatch(main) {
  const body = fnBody(main, 'doResign');
  const flipAt = body.indexOf('if (flipRuntime?.active)');
  const netAt = body.indexOf('if (netMode())');
  check(flipAt >= 0 && netAt > flipAt, '迷阵认输分支必须早于 netResign 分流');
  check(/flipRuntime\.requestResign\(\)/.test(body.slice(flipAt, netAt)), '迷阵认输必须调用 requestResign()');
}

/** ② 认输协议与终局上报：发 flip-resign + reportGameOver，对端分支也上报 */
function assertResignRuntime(rt) {
  const req = fnBody(rt, 'requestResign');
  check(/t:\s*'flip-resign'/.test(req), 'requestResign 必须广播 flip-resign');
  check(/this\.reportGameOver\(\)/.test(req), 'requestResign 必须上报终局面板');
  const handle = rt.slice(rt.indexOf('handleWire('));
  const resignCase = handle.slice(handle.indexOf("case 'flip-resign'"), handle.indexOf("case 'flip-next'"));
  check(resignCase.includes('this.reportGameOver()'), '对端收到 flip-resign 必须上报终局面板');
}

/** ③ 溃散终局走统一面板信息，且公开视图派生 */
function assertRoutPanel(rt) {
  const after = fnBody(rt, 'afterAction');
  check(/this\.reportGameOver\(\)/.test(after), 'afterAction 终局必须调用 reportGameOver()');
  const info = fnBody(rt, 'buildGameOverInfo');
  check(/projectPublicView\(s\)/.test(info), '终局信息必须由公开视图派生');
  check(!/\bgs\./.test(info), '终局信息不得读取 9×10 GameState');
}

/** ③b AI 落定解锁：aiBusy 必须在终局分支之外清零，否则第二回合输入永久锁死 */
function assertAiUnlock(rt) {
  const tick = fnBody(rt, 'tick');
  check(tick.includes('this.aiBusy = true'), 'tick 必须在 AI 思考前置 aiBusy');
  const after = fnBody(rt, 'afterAction');
  const terminalAt = after.indexOf("if (this.state.status() !== 'playing')");
  const clearAt = after.indexOf('this.aiBusy = false');
  check(terminalAt > 0 && clearAt > 0 && clearAt < terminalAt,
    'afterAction 必须在非终局分支之前清零 this.aiBusy = false（防第二回合死锁）');
}

/** ④ main 终局面板接线：onFlipGameOver + hooks 注入 */
function assertPanelHook(main) {
  const fn = fnBody(main, 'onFlipGameOver');
  check(fn.includes('hud.showGameOver('), 'onFlipGameOver 必须显示结束面板');
  check(fn.includes('gameOver = true'), 'onFlipGameOver 必须同步 gameOver 标志');
  const hooks = main.slice(main.indexOf('flipRuntime = new FlipRuntime('));
  check(/onGameOver:\s*\(info: any\) => onFlipGameOver\(info\)/.test(hooks), 'hooks 必须注入 onGameOver');
  check(/onGameReset:/.test(hooks), 'hooks 必须注入 onGameReset');
}

/** ⑤ 重开清理：gameOver / 面板 / flipBusy / endReason 全部归零 */
function assertResetClean(main, rt) {
  const body = fnBody(main, 'doReset');
  const flipStart = body.indexOf('if (flipRuntime?.active)');
  const flipEnd = body.indexOf('\n  }', flipStart);
  check(flipStart >= 0 && flipEnd > flipStart, 'doReset 找不到迷阵分支块');
  const flip = body.slice(flipStart, flipEnd);
  check(flip.includes('gameOver = false'), 'doReset 迷阵分支必须清 gameOver');
  check(flip.includes('hud.hideGameOver()'), 'doReset 迷阵分支必须 hud.hideGameOver() 隐藏终局面板');
  check(flip.includes('flipRuntime.resetLocalGame()'), 'doReset 迷阵分支必须复位迷阵');
  const reset = fnBody(rt, 'resetLocalGame');
  for (const key of ['this.flipBusy = false', 'this.aiBusy = false', 'this.endReason = null', 'this.hooks.onGameReset()']) {
    check(reset.includes(key), 'resetLocalGame 必须清 ' + key);
  }
}

/** ⑥ 第二回合：联机 nextGame 唯一递增 + 广播 flip-next；本地「再来一局」走 doReset */
function assertNextGame(main, rt) {
  const netNext = fnBody(main, 'netNextGame');
  check(netNext.includes('flipRuntime.requestNextGame()'), 'netNextGame 必须分流到迷阵');
  const req = fnBody(rt, 'requestNextGame');
  check(req.includes('ms.nextGame()'), 'requestNextGame 必须递增 matchSession 局号');
  check(/t:\s*'flip-next'/.test(req), 'requestNextGame 必须广播 flip-next');
  check(req.includes('this.resetLocalGame()'), 'requestNextGame 必须复位本地局面');
}

/** ⑦ 井盖「秦风迷阵」竖排 + 随视角正向可读 */
function assertSiloText(silo, rt) {
  const tex = fnBody(silo, 'createFlipSiloTexture');
  for (const ch of ['秦', '风', '迷', '阵']) check(tex.includes("'" + ch + "'"), '井盖贴图必须刻「' + ch + '」');
  check(/VERTICAL_COLUMNS\s*=\s*GLYPH_H\s*>=\s*GLYPH_W/.test(silo), '竖排须按规格尺寸派生');
  const face = fnBody(silo, 'faceCamera');
  check(/Math\.atan2\(dx,\s*dz\)/.test(face), 'faceCamera 必须按相机水平方位 Math.atan2(dx,dz) 求 yaw');
  check(face.includes('coverGroup.rotation.y = yaw'), 'faceCamera 必须旋转盖面');
  check(/for \(const silo of this\.silos\.values\(\)\) silo\.faceCamera\(cam\)/.test(rt), 'tick 必须每帧刷新全部井盖朝向');
}

console.log('── T8/L1 · 迷阵终局 / 重开 / 井盖文字门禁 ──');

okPositive('认输分流：迷阵优先于 9×10 netResign', () => assertResignDispatch(MAIN));
okPositive('认输同步：flip-resign + 双方终局面板上报', () => assertResignRuntime(RT));
okPositive('溃散终局：统一面板且仅由公开视图派生', () => assertRoutPanel(RT));
okPositive('AI 落定解锁：aiBusy 在终局分支外清零', () => assertAiUnlock(RT));
okPositive('面板接线：onFlipGameOver + hooks 注入', () => assertPanelHook(MAIN));
okPositive('重开清理：gameOver / 面板 / flipBusy / endReason 归零', () => assertResetClean(MAIN, RT));
okPositive('第二回合：matchSession 局号递增 + flip-next 广播', () => assertNextGame(MAIN, RT));
okPositive('井盖「秦风迷阵」竖排 + 视角正向可读', () => assertSiloText(SILO, RT));

okNegative('负样本：认输退回旧 toast 分支必须被拒', () => {
  const m = MAIN.replace('flipRuntime.requestResign();', 'gameOver = true;');
  assert.notEqual(m, MAIN);
  assert.throws(() => assertResignDispatch(m), /requestResign/);
});
okNegative('负样本：溃散终局只弹 toast 不上报面板必须被拒', () => {
  const r = RT.replace("if (this.state.status() !== 'playing') {\n      this.reportGameOver();", "if (this.state.status() !== 'playing') {\n      this.hooks.syncControls();");
  assert.notEqual(r, RT);
  assert.throws(() => assertRoutPanel(r), /reportGameOver/);
});
okNegative('负样本：重开不清终局面板必须被拒', () => {
  const m = MAIN.replace('    hud.hideGameOver();\n    gameOver = false;\n    flipRuntime.resetLocalGame();', '    gameOver = false;\n    flipRuntime.resetLocalGame();');
  assert.notEqual(m, MAIN);
  assert.throws(() => assertResetClean(m, RT), /hideGameOver/);
});
okNegative('负样本：aiBusy 只在终局分支清零（第二回合死锁）必须被拒', () => {
  const r = RT.replace(
    '    // 🔴 AI 动作落定即解锁：aiBusy 不在这里清零会使 adapter.isLocked() 永久为真（第二回合死锁）\n    this.aiBusy = false;\n    if (this.state.status() !== \'playing\') {\n      this.reportGameOver();',
    '    if (this.state.status() !== \'playing\') {\n      this.aiBusy = false;\n      this.reportGameOver();'
  );
  assert.notEqual(r, RT);
  assert.throws(() => assertAiUnlock(r), /aiBusy/);
});
okNegative('负样本：第二回合不广播 flip-next 必须被拒', () => {
  const r = RT.replace("this.send({ t: 'flip-next', gameIndex: gi, from: 'host' });", 'void gi;');
  assert.notEqual(r, RT);
  assert.throws(() => assertNextGame(MAIN, r), /flip-next/);
});
okNegative('负样本：井盖文字不随视角旋转必须被拒', () => {
  const s = SILO.replace('Math.atan2(dx, dz)', '0');
  assert.notEqual(s, SILO);
  assert.throws(() => assertSiloText(s, RT), /atan2/);
});
okNegative('负样本：井盖只剩「迷阵」二字必须被拒', () => {
  const s = SILO.split("drawGlyph(ctx, '秦'").join("drawGlyph(ctx, '迷'");
  assert.notEqual(s, SILO);
  assert.throws(() => assertSiloText(s, RT), /秦/);
});

console.log(`── 迷阵终局门禁：正样本 ${pos} / 负样本 ${neg} ──`);
