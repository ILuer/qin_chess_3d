/**
 * defaultMode.ts —— 默认玩法契约（G-02/T-13；A5 二轮：玩法 id 开集，不再闭集）
 *
 * 红线（flip 线冻结）：
 *  - boot 默认必须是象棋（9×10 / GameState），陷棋只经房间契约或显式切换进入。
 *  - 未知/缺省/非法的 mode 值一律归一为默认象棋，禁止静默落到陷棋。
 *
 * A5（面向多玩法）：`GameModeId` 是开放字符串标识，不是 'xiangqi'|'flip' 闭集；
 * 支持哪些玩法由注册表在 register 时调用 `registerSupportedMode` 动态写入 `SUPPORTED_MODES`
 * （Schema/Wire 校验一律查 `SUPPORTED_MODES` 而非硬编码两个字面量）。
 * 本模块为纯逻辑导出，供 main / flipRuntime / roomLink / flipWire 与门禁共用。
 */

export type GameModeId = string;

/** 默认玩法（boot 首屏）：象棋 */
export const DEFAULT_MODE_ID: GameModeId = 'xiangqi';

/**
 * 现行动态支持的全部玩法（由各玩法注册表 register 时经 registerSupportedMode 登记；
 * 内建象棋/陷棋先入列，保证独立于注册顺序）。
 */
export const SUPPORTED_MODES: GameModeId[] = ['xiangqi', 'flip'];

/** 注册表登记一个受支持的玩法 id（幂等；供 ModeBehaviorRegistry/ModeRegistry 等调用） */
export function registerSupportedMode(id: unknown): void {
  if (typeof id !== 'string' || !id) return;
  if (!SUPPORTED_MODES.includes(id)) SUPPORTED_MODES.push(id);
}

/** 是否当前受支持的玩法 id（Wire/Schema 校验唯一判据） */
export function isSupportedMode(mode: unknown): mode is GameModeId {
  return typeof mode === 'string' && SUPPORTED_MODES.includes(mode);
}

/** 归一任意来源的玩法值：已注册受支持的玩法原样保留（含新增玩法），未知/缺省一律回默认象棋 */
export function normalizeMode(mode: unknown): GameModeId {
  return isSupportedMode(mode) ? mode : DEFAULT_MODE_ID;
}

/** 是否处于默认玩法（象棋） */
export function isDefaultMode(mode: unknown): boolean {
  return normalizeMode(mode) === DEFAULT_MODE_ID;
}

/** 是否为陷棋玩法（显式 'flip'） */
export function isFlipMode(mode: unknown): boolean {
  return normalizeMode(mode) === 'flip';
}
