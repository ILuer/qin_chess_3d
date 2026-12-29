/**
 * palette.ts —— C-02 域 4：秦式配色（玄黑 / 赤红 / 青铜 / 鎏金）
 * 数值形式供 Three.js 使用；PALETTE.CSS 供 UI 层使用。
 * art-director 如需调整，通过 team-lead 转达后在此处统一落盘。
 * 经 `src/core/constants.ts` re-export 桶对外暴露。
 */

export const PALETTE = {
  // —— 基调 ——
  xuanHei: 0x14161a,        // 玄黑（秦尚黑水德）
  xuanHeiLight: 0x272b33,
  chiHong: 0xb0281f,        // 赤红
  chiHongLight: 0xd8483a,
  qingTong: 0x6f7d63,       // 青铜（带绿锈）
  qingTongDark: 0x3f4a3a,
  liuJin: 0xc9a227,         // 鎏金
  liuJinLight: 0xe8cf72,

  // —— 棋盘 ——
  boardBase: 0x3a2a1c,      // 台面主色（深木/夯土）
  boardBaseDark: 0x241a11,
  boardEdge: 0x1a1209,      // 外框
  boardLine: 0xc9a227,      // 界线（鎏金细线）
  boardLineSoft: 0x8a7030,
  riverText: 0xb9a06a,      // 河界文字（秦扫 / 六合）
  palaceLine: 0xc07a2c,

  // —— 红方棋子 ——
  redBody: 0x8d2b20,
  redBodyDark: 0x5b1a12,
  redGlyph: 0xf3e3c0,
  redRim: 0xc9a227,
  redAccent: 0xe0574a,

  // —— 黑方棋子 ——
  blackBody: 0x1c1f26,
  blackBodyDark: 0x0d0f13,
  blackGlyph: 0xd8d2c2,
  blackRim: 0x7f8a6e,
  blackAccent: 0x6f7d63,

  // —— 环境 ——
  bg: 0x1a1f2a,
  fog: 0x1a1f2a,
  ground: 0x15161a,
  bannerRed: 0x8e1f18,
  bannerBlack: 0x16181d,
  keyLight: 0xfff2dc,
  fillLight: 0x3f6ea8,      // 偏冷补光
  rimLight: 0xffb45c,       // 暖色轮廓光
  hemiSky: 0x5a6a80,
  hemiGround: 0x241a11,

  // —— 交互反馈 ——
  select: 0xffd35c,         // 选中光环
  hintEmpty: 0x6fd6a8,      // 可走空点
  hintCapture: 0xff4d3d,    // 可吃点（危险环）
  hintBlocked: 0x9aa0a8,    // 蹩马腿 / 塞象眼 灰叉
  lastMoveFrom: 0x7fa8d8,
  lastMoveTo: 0xffc861,
  checkGlow: 0xff2b1d,
  hover: 0xfff0c0,

  /** UI / CSS 用色（字符串） */
  CSS: {
    xuanHei: '#14161a',
    chiHong: '#b0281f',
    chiHongLight: '#d8483a',
    qingTong: '#6f7d63',
    liuJin: '#c9a227',
    liuJinLight: '#e8cf72',
    parchment: '#e6dcc3',
    ink: '#0f1013',
    panelBg: 'rgba(16,17,21,0.86)',
    panelBorder: 'rgba(201,162,39,0.42)',
    red: '#d8483a',
    black: '#c9ccd4',
    check: '#ff2b1d',
    ok: '#6fd6a8'
  }
};

/** 十六进制数值 -> CSS 颜色串 */
export function hexToCss(hex: number): string {
  return '#' + hex.toString(16).padStart(6, '0');
}
