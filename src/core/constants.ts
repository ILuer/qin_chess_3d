/**
 * constants.ts —— C-02 re-export 桶（5 域单一真源聚合，扇入零改动）
 *
 * 纯数据 + 纯函数，**不依赖 Three.js**，可被 Web Worker 与 node 直接加载。
 * 契约参考：docs/CONTRACT.md 第 1、2、3 节。
 *
 * 域划分（各域真源唯一，数值与语义一字未改）：
 *   - ./constants/geometry.ts —— 棋盘尺寸/坐标系/棋子规格/阵营类型/坐标映射
 *     （`setCoordMapper` 可变状态单一真源在本文件，桶仅 re-export）
 *   - ./constants/names.ts    —— 名称表（中文记谱 / UI 显示）
 *   - ./constants/setup.ts    —— 初始局面 / FEN 映射 / 子力价值
 *   - ./constants/palette.ts  —— 秦式配色（数值 + CSS）
 *   - ./constants/timing.ts   —— 动画/交互调参 + 和棋阈值
 *
 * 演出节拍 / 冲击 / 张力定额单一真源在 `src/render/combat/CombatConstants.ts`
 * （2026-12-27 T-02 已删除旧节拍块；由 check:anim-sot.mjs 防复发，AN-12《物理标尺》对账）。
 */

export {
  FILES, RANKS, GRID, CELLS, BOARD_HALF_W, BOARD_HALF_D, RIVER_Z,
  PALACE_FILE_MIN, PALACE_FILE_MAX, PALACE_BLACK, PALACE_RED,
  PIECE_BASE_RADIUS, PIECE_HEIGHT, PIECE_MAX_RADIUS,
  RED, BLACK, PT, PIECE_TYPES, opposite,
  toWorld, setCoordMapper, cellWorld, fromWorld, toIndex, fromIndex, inBoard
} from './constants/geometry.ts';

export {
  PIECE_NAMES, SIDE_NAMES, FILE_NAMES_RED, FILE_NAMES_BLACK,
  CN_NUM, AR_NUM, MOVE_VERB
} from './constants/names.ts';

export {
  INITIAL_FEN, FEN_TO_TYPE, TYPE_TO_FEN, INITIAL_LAYOUT,
  PIECE_VALUE, PAWN_CROSSED_VALUE
} from './constants/setup.ts';

export { PALETTE, hexToCss } from './constants/palette.ts';

export { TIMING, DRAW_HALFMOVE_HINT, DRAW_HALFMOVE_LIMIT, REPETITION_LIMIT } from './constants/timing.ts';
