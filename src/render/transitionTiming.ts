/**
 * transitionTiming.ts —— 三段转场冻结时序参数（G-08 / T-19）
 *
 * 零 three / DOM 依赖；modeTransition.ts 从此表取值，门禁直接做常量行为断言。
 */
export const MODE_TRANSITION = Object.freeze({
  launchDuration: 0.78,
  launchHeight: 3.2,
  launchDelayMax: 0.52,
  collapseDuration: 0.86,
  collapseDelayMax: 0.28,
  siloDropDuration: 0.46,
  /** 32 枚井盖随机错峰总窗（细腻小步进，非整排齐落） */
  siloDropSpread: 0.68,
  siloDropJitter: 0.015,
  siloDropHeight: 1.9,
  siloRows: 8,
  siloCols: 4,
  /** 陷棋→象棋：井盖掀离 */
  siloLiftDuration: 0.42,
  siloLiftSpread: 0.55,
  siloLiftHeight: 3.2,
  /** 陷棋→象棋：棋子随机回落入场 */
  enterDuration: 0.62,
  enterHeight: 3.2,
  enterDelayMax: 0.52
});
