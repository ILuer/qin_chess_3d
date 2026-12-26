/**
 * defaultMode.ts —— 默认玩法契约（G-02/T-13）
 *
 * 红线（flip 线冻结）：
 *  - boot 默认必须是象棋（9×10 / GameState），陷棋只经房间契约或显式切换进入。
 *  - 未知/缺省/非法的 mode 值一律归一为默认象棋，禁止静默落到陷棋。
 *
 * 本模块为纯逻辑导出，供 main / flipRuntime / roomLink 与门禁共用（行为断言取代源码文本扫描）。
 */

export type GameModeId = 'xiangqi' | 'flip';

/** 默认玩法（boot 首屏）：象棋 */
export const DEFAULT_MODE_ID: GameModeId = 'xiangqi';

/** 现行支持的全部玩法（注册表式扩展点：新增玩法只往这里加 id） */
export const SUPPORTED_MODES: readonly GameModeId[] = ['xiangqi', 'flip'];

/** 归一任意来源的玩法值：仅显式 'flip' 进陷棋，其余一律回默认象棋 */
export function normalizeMode(mode: unknown): GameModeId {
  return mode === 'flip' ? 'flip' : DEFAULT_MODE_ID;
}

/** 是否处于默认玩法（象棋） */
export function isDefaultMode(mode: unknown): boolean {
  return normalizeMode(mode) === DEFAULT_MODE_ID;
}

/** 是否为陷棋玩法（显式 'flip'） */
export function isFlipMode(mode: unknown): boolean {
  return normalizeMode(mode) === 'flip';
}
