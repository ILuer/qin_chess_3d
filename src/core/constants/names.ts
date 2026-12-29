/**
 * names.ts —— C-02 域 2：名称表（中文记谱 / UI 显示）
 * 经 `src/core/constants.ts` re-export 桶对外暴露。
 */
import { RED, BLACK, PT } from './geometry.ts';

/** 棋子中文名：红黑各一套 */
export const PIECE_NAMES: Record<string, Record<string, string>> = {
  [RED]: {
    [PT.KING]: '帥', [PT.ADVISOR]: '仕', [PT.ELEPHANT]: '相',
    [PT.HORSE]: '馬', [PT.ROOK]: '俥', [PT.CANNON]: '炮', [PT.PAWN]: '兵'
  },
  [BLACK]: {
    [PT.KING]: '將', [PT.ADVISOR]: '士', [PT.ELEPHANT]: '象',
    [PT.HORSE]: '馬', [PT.ROOK]: '車', [PT.CANNON]: '砲', [PT.PAWN]: '卒'
  }
};

/** 阵营中文名 */
export const SIDE_NAMES: Record<string, string> = { [RED]: '红方', [BLACK]: '黑方' };

/**
 * 红方纵线名：按 file 索引。红方从右往左数 一..九。
 * file 8（红方最右）= 一，file 0（红方最左）= 九。
 */
export const FILE_NAMES_RED = ['九', '八', '七', '六', '五', '四', '三', '二', '一'];

/**
 * 黑方纵线名：按 file 索引。黑方从其右往左数 1..9。
 * 黑方的右 = 红方的左 = file 0 → '1'。
 */
export const FILE_NAMES_BLACK = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** 汉字数字（记谱用步数 / 目标线） */
export const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
/** 阿拉伯数字（黑方记谱用） */
export const AR_NUM = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** 记谱动作词 */
export const MOVE_VERB = { FORWARD: '进', BACKWARD: '退', LATERAL: '平' };
