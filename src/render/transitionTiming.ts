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
  /** 陷棋→象棋：棋子随机回落入场（首批零前置延迟，压缩错峰窗） */
  enterDuration: 0.62,
  enterHeight: 3.2,
  enterLeadDelay: 0,
  enterDelayMax: 0.16,
  /** 阶段②延伸首帧即接棒阶段③（零空盘前置等待；延伸 0.82s 与入场错峰窗+0.62s 同步落定） */
  enterOverlapAt: 0
});
