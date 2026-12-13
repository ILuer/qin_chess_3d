/**
 * orderGuard.ts — 主循环调用顺序守卫（阶段 A，91 §2.1 铁律 4）
 *
 * 🔴 tickIdle 必须先、mixer.update 后；反之动画被 _writeBaseline/_writeChannel 同帧覆盖
 *   （本项目已踩 4 次同族坑，原型第 5 次证实）。静态守卫读 main.ts 源码行号，
 *   运行时断言记录本帧实际顺序。
 */

export interface OrderMarks { tickIdle: number; l25Write: number; mixerUpdate: number; stateBranches: number; }

let runtimeMarks: OrderMarks = { tickIdle: -1, l25Write: -1, mixerUpdate: -1, stateBranches: -1 };
/** 单调递增序号——每枚棋子的五个打点共享同一 frameIndex 会让 > 比较恒 false（#101 D-2 实证） */
let seq = 0;

/** 运行时打点（由 main.ts 主循环调用）；语义顺序由内部单调 seq 保证，不依赖调用方传的棋子下标 */
export function markOrder(which: keyof OrderMarks, _pieceHint?: number): void {
  const n = ++seq;
  if (which === 'tickIdle') runtimeMarks = { tickIdle: n, l25Write: -1, mixerUpdate: -1, stateBranches: -1 };
  else runtimeMarks[which] = n;
}

/** 运行时断言：tickIdle < l25Write < mixerUpdate < stateBranches（全链严格递增） */
export function assertRuntimeOrder(): { ok: boolean; detail: string } {
  const { tickIdle, l25Write, mixerUpdate, stateBranches } = runtimeMarks;
  const ok = tickIdle >= 0 && l25Write > tickIdle && mixerUpdate > l25Write && stateBranches > mixerUpdate;
  return { ok, detail: `tickIdle=${tickIdle} l25Write=${l25Write} mixerUpdate=${mixerUpdate} stateBranches=${stateBranches}` };
}

/** 静态源码守卫：从 main.ts 文本中断言 tickIdle 出现在 mixer.update 之前、状态分支在其后 */
export function staticOrderGuard(mainSrc: string): { ok: boolean; detail: string } {
  const iTick = mainSrc.search(/animator\.tickIdle\s*\(/);
  const iMixer = mainSrc.search(/animMixers\.updateIfPresent\s*\(|\.mixer\.update\s*\(|mixerBridge\w*\.update\s*\(/);
  const iState = mainSrc.indexOf('pm.userData._gait');
  const ok = iTick >= 0 && iMixer > iTick && iState >= iMixer;
  return { ok, detail: `tickIdle@${iTick} mixer@${iMixer} state@${iState}` };
}

/**
 * 大括号配平提取函数体（不含行号魔数）：从 `name(` 后的首个 `{` 起，数到配平 `}`。
 * 解析失败返回空串（守卫会判 FAIL，不会假绿）。
 */
function functionBody(src: string, name: string): string {
  // 找**方法定义**而非调用点：name(...) 后必须跟返回类型标注（`: void` / `: number` 等）再 `{`。
  //   `this._writeBaseline(def, sg, 1.0)` 这类调用点后面没有 `: void`，会被跳过。
  const re = new RegExp(name + '\\s*\\([^)]*\\)\\s*:\\s*[A-Za-z_][\\s\\S]*?\\{');
  const m = re.exec(src);
  if (!m) return '';
  const open = src.indexOf('{', m.index + m[0].length - 1);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(open, i + 1); }
  }
  return '';
}

/**
 * L2.5 清零守卫：真清零必须在 tickIdle（或 _writeBaseline）**函数体内**。
 * 🔴 #101 D-1：旧版全文正则会被 strikeRecoil 的 onComplete `idleGroup.rotation.x=0` 骗过——
 *   删掉 tickIdle 内真清零后仍 PASS。这里改为配平提取函数体后只在其内部匹配。
 */
export function staticLeanClearGuard(animatorSrc: string): { ok: boolean; detail: string } {
  const bodies = [functionBody(animatorSrc, 'tickIdle'), functionBody(animatorSrc, '_writeBaseline')];
  const inBody = bodies.some(b => /idleGroup\.rotation\.x\s*=\s*0\s*;/.test(b));
  const anywhere = /idleGroup\.rotation\.x\s*=\s*0\s*;/.test(animatorSrc);
  return {
    ok: inBody,
    detail: `tickIdle/_writeBaseline 函数体内清零=${inBody}（全文任意位置=${anywhere}）`
  };
}
