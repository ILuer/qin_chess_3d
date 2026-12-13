/**
 * worker.js —— AI 搜索的 module worker
 * 由 build.mjs 显式第二 entry 打包为 dist/worker.js，engine.ts 以
 *   new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
 * 创建。只依赖纯逻辑模块（constants / board / rules / search），不触碰 Three.js 与 DOM。
 */

import { boardFromFen } from '../core/board.ts';
import { normalizeSeed } from '../core/rng.ts';
import { searchBestMove, DIFFICULTY } from './search.ts';

/**
 * 跨线程入参校验（depth / timeLimit / randomness）：脏值一旦进入搜索就会污染评分
 * 并产出不可复现的着法。统一做 **严格类型闸 + clamp**，不抛错（worker 契约保持宽松）。
 * 口径见 docs/fight/63 §7.5.2。
 *
 * 🔴 P2-3-FIX：判据必须是 `typeof value === 'number' && Number.isFinite(value)`，
 * **不能**只写 `Number.isFinite(Number(value))`。原因（契约回归复盘）：
 *   - 修复前 `Number(null) === 0` 是**有限值** ⇒ 被 clamp 到 min（depth 变 1），
 *     **不再回退 fallback**；而 `undefined` 因 `Number(undefined) === NaN` 走 fallback。
 *   - 于是 `null` 与 `undefined` 行为分裂，且原 `worker.ts` 的
 *     `msg.depth != null ? Number(msg.depth) : preset.depth` 语义是
 *     「`null` 与 `undefined` 都用 preset」⇒ `null` 属**契约回归**。
 *   - 同类陷阱：`Number([]) === 0`、`Number(true) === 1`、`Number('7') === 7`、
 *     `Number([7]) === 7` 全部是有限值，会把脏值当合法参数静默接受。
 *   ⇒ 非 number（含 `null` / `[]` / `true` / 字符串 / `[]` 包装的数字）一律回退 `fallback`；
 *     真正的有限 number 仍 clamp 到 [min, max]。
 */
function finiteInRange(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

self.addEventListener('message', ev => {
  const msg = (ev.data || {}) as Record<string, unknown>;
  if (msg.type === 'ping') { self.postMessage({ type: 'pong', id: msg.id }); return; }
  if (msg.type !== 'search') return;

  const id = msg.id;
  try {
    // 🔴 P2-3c：fen / side 是**同一根因（宽松强转）的最后一处，且后果最重 —— 静默失效**。
    // 修复前 `boardFromFen(String(msg.fen))` + `searchBestMove(board, String(msg.side), ...)`：
    //   - `fen: undefined` → `String(undefined)` = `"undefined"` → boardFromFen 解析出**空盘**
    //     → searchBestMove 的 rootMoves 为空 → 返回 `null`
    //   - `side: undefined` → `"undefined"` → generateAllLegalMoves 无该方棋子 → 同样 null
    //   ⇒ worker 照常回 `{type:'result', result:null}`，engine 当「无着可走」处理，
    //     **不崩、不报、无日志** —— 项目红线禁止的「静默失效」。实测基线：6 种坏 fen + 6 种坏 side
    //     全部回 `result:null`，outbox 里 **0 个 error 回包**。
    // 收紧后：坏入参直接 throw，由既有 catch 统一回 `{type:'error', message}` ⇒ engine
    // `_onWorkerMessage` 走 `entry.reject()` → `think()` 的 catch → `console.warn` + `_useSliced()`，
    // 即**从静默变为可观测**（链路已实测，见回传 §D）。
    //
    // ⚠️ 行为变化留痕：坏 fen/side 由「静默 result:null」变为「error 回包 + 降级 sliced」。
    //   属**修复**而非回归。校验口径：
    //   - fen：必须是**非空字符串**（`trim()` 后非空）—— 纯空白等同空盘，同样拒。
    //   - side：必须是**枚举 'r' | 'b'**，不是「任意 string」。`'R'`（大写）/`'red'`/`'x'` 一律拒，
    //     避免大小写或别名被下游 `opposite()`/`side===RED` 静默判成黑方。
    if (typeof msg.fen !== 'string' || !msg.fen.trim()) {
      throw new Error('bad fen: ' + typeof msg.fen);
    }
    if (msg.side !== 'r' && msg.side !== 'b') {
      throw new Error('bad side: ' + String(msg.side));
    }
    const fen = msg.fen;
    const side = msg.side;
    const board = boardFromFen(fen);
    // 🔴 P2-3b：difficulty 与 finiteInRange 同属「`Number()` 隐式强转」根因，一并收紧。
    // 修复前 `DIFFICULTY[Number(msg.difficulty)]` 的实际后果（实测基线）：
    //   - `true`  → Number(true)=1  → DIFFICULTY[1] = 入门档 ⇒ **意外降档**（上游误传布尔，AI 直接变最弱）
    //   - `"4"`   → Number("4")=4   → DIFFICULTY[4] = 大师档 ⇒ 字符串被当合法值接受
    //   - `null`/`[]` → Number()=0  → DIFFICULTY[0] 不存在 ⇒ fallback（碰巧安全）
    //   - `1.5`   → DIFFICULTY[1.5] 不存在 ⇒ fallback（碰巧安全）
    // 收紧后**唯一合法输入是 1|2|3|4 的整数 number**；其余一律 fallback DIFFICULTY[2]（进阶档，depth 3）。
    // ⚠️ 这是**行为变化**（`true`: 1档→3档、`"4"`: 4档→3档），属**修复**而非回归，已在回传中留痕。
    const rawDifficulty = msg.difficulty;
    const preset = (typeof rawDifficulty === 'number' && Number.isInteger(rawDifficulty) && DIFFICULTY[rawDifficulty])
      ? DIFFICULTY[rawDifficulty]!
      : DIFFICULTY[2]!;
    const depth = Math.round(finiteInRange(msg.depth, preset.depth, 1, 8));
    const timeLimit = Math.round(finiteInRange(msg.timeLimit, preset.timeLimit, 50, 10000));
    const randomness = finiteInRange(msg.randomness, preset.randomness, 0, 100);
    // seed 口径（P2-3-FIX：直接复用 core/rng.ts 的 `normalizeSeed`，**单一真相源**，
    // 不再在 worker 内重复一遍 clamp 逻辑，避免两处漂移）：
    //   非有限值 → 回退 DEFAULT_AI_SEED；有限值 → clamp 0..4294967295 后 `>>>0`。
    //   负数→0、超 uint32→4294967295 属 **clamp，不是回退**（与 depth/timeLimit 的
    //   「非 number 即 fallback」口径刻意不同：seed 是纯数值参数，无「缺省用预设」语义）。
    const seed = normalizeSeed(msg.seed);
    const result = searchBestMove(board, side, { depth, timeLimit, randomness, seed });
    self.postMessage({ type: 'result', id, result });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: ((err as Error) && (err as Error).message) || String(err) });
  }
});

self.postMessage({ type: 'ready' });
