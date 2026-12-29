/**
 * timing.ts —— C-02 域 5：动画 / 交互调参 + 和棋规则阈值
 * 经 `src/core/constants.ts` re-export 桶对外暴露。
 */

// ---------------------------------------------------------------------------
// 动画 / 交互调参（Juice 相关的统一时间常量，单位：秒）
// ---------------------------------------------------------------------------

export const TIMING = {
  moveDuration: 0.38,       // 普通移动
  captureLunge: 0.12,       // 吃子冲刺
  strikeRecoil: 0.18,       // 吃子斩杀姿态（前刺回弹）时长
  // 2026-12-08 口径更正：captureDissolve 是「opts.duration 缺省时」的兜底值，不随 A4_COLLAPSE 缩放。
  //   A4_COLLAPSE = A4_COLLAPSE_BASE(0.90) × PACING_MUL.base(1.30) = 1.17，由调用方显式传入。
  //   三个真实调用点均显式传 duration（CaptureAction.ts:274 A4 / :558 0.30 / :698 0.42），
  //   故本兜底值不参与交付路径，保持 0.90 不动；勿为「两值统一」改数，会误动未预期路径。
  captureDissolve: 0.90,    // 被吃方消散（缺省兜底，不随 A4_COLLAPSE 缩放）
  liftHeight: 0.85,         // 抛物线最高点相对高度
  squashDuration: 0.16,     // 落子回弹
  hintFade: 0.18,
  viewTween: 0.75,          // 视角切换插值时长
  toastLife: 3.0
};

/** 无吃子提示阈值（半回合数）：60 个回合 = 120 半回合 */
export const DRAW_HALFMOVE_HINT = 120;
/** 自动判和阈值（半回合数） */
export const DRAW_HALFMOVE_LIMIT = 240;

/**
 * 局面重复判和阈值（同一局面（棋子布局 + 走子方）第 N 次出现即判定）。
 *
 * 中国象棋正式规则：同一局面出现三次 → 需判定「长将 / 长捉」归属：
 *   - 一方长将（每步都将军）→ 该方**判负**（见 END_REASON.PERPETUAL_CHECK）；
 *   - 双方均长将、或双方均无违规 → **判和**（见 END_REASON.DRAW_REPETITION）。
 * 判定实现见 `gameState.ts` 的 `_checkRepetition()`。
 */
export const REPETITION_LIMIT = 3;

// ---------------------------------------------------------------------------
// 演出节拍 / 冲击 / 张力定额：单一真源在 `src/render/combat/CombatConstants.ts`
//   （2026-12-27 T-02 删除本文件旧节拍块 MOVE_BEAT/MOVE_CRUISE/CAPTURE_BEAT/
//     HITSTOP/TENSION_TIMESCALE —— 曾 0 引用且值与现行不一致；由 check:anim-sot 防复发）
// ---------------------------------------------------------------------------
