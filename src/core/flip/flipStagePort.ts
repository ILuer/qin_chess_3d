/**
 * flipStagePort.ts —— 陷棋运行时与舞台表现层（render/ui）的端口契约（纯类型 / 零实现 / 零依赖）
 *
 * A4（性能优先版）：flipRuntime 不再直接 import render/* 与 ui/* 模块，改为在构造期一次性
 * 注入 FlipRuntimeDeps（由入口层 src/flipStageAssembly.ts 装配真实实现；测试可注入替身）。
 * 设计取舍：
 *   - 注入在构造期完成（this.stage / this.ui 为稳定单态字段），热路径调用 ≈ 直接调用，无每帧壳/代理/闭包；
 *   - 只暴露 flipRuntime 真正用到的成员；类型用结构声明避免 core 层反向 import render（分层门禁）。
 */
import type { FlipDomPort } from './flipDomPort.ts';

/** 井盖合批/单格句柄（render/flipSiloBatch 的结构化 any 别名，避免 core 反向 import render） */
export type FlipSiloBatch = any;
export type FlipSiloHandle = any;

/** 与 render/animatePieceFrame.ts 的 PieceFrameTiming 结构一致 */
export interface FlipPieceFrameTiming {
  tIdle: number;
  idleFrame: number;
  charDt: number;
  effectiveDt: number;
  farView: boolean;
  routHold: boolean;
  routOwned: ((pm: any) => boolean) | null;
}

/** 与 render/animatePieceFrame.ts 的 PieceFrameContext 结构一致（逐帧复用同一对象） */
export interface FlipPieceFrameContext extends FlipPieceFrameTiming {
  file: number;
  rank: number;
  index: number;
  selMesh: any;
  turnSide: any;
  board: any;
  deps: any;
}

/** 界面协商浮层（ui/consentDialog.ts 的 ConsentDialog 结构子集） */
export interface FlipConsentDialog {
  init(): void;
  show(mode: string, status: string, showActions?: boolean, autoHideMs?: number): void;
  hide(): void;
  isVisible(): boolean;
  clearTimer(): void;
}

/** 舞台表现依赖（render/* 实现集合；函数入参/返回值保持 any 以免 core 反向依赖 render 类型） */
export interface FlipStageDeps {
  animatePieceFrame: (pm: any, ctx: any) => void;
  buildPieceFrameContext: (input: any) => FlipPieceFrameContext;
  pieceFrameIndex: (file: number, rank: number, ranks: number, flip?: boolean) => number;
  createPieceMesh: (...args: any[]) => any;
  animator: any;
  Easing: any;
  createBoard: (...args: any[]) => any;
  createFlipBoard: (...args: any[]) => any;
  createFlipSiloBatch: (...args: any[]) => any;
  playBoardFlip: (...args: any[]) => any;
  isBoardFlipping: () => boolean;
  isBoardFlippingAlive: () => boolean;
  abortBoardFlip: (...args: any[]) => any;
  playBoardContractTransition: (...args: any[]) => any;
  playBoardExpandTransition: (...args: any[]) => any;
  abortBoardFold: (...args: any[]) => any;
  isBoardFoldAlive: () => boolean;
  playPieceExit: (...args: any[]) => any;
  playSiloRowsDrop: (...args: any[]) => any;
  playFlipExit: (...args: any[]) => any;
  playPieceEnter: (...args: any[]) => any;
  finishModeTransitionTweens: (animator: any) => void;
  MODE_TRANSITION: any;
}

/** UI 侧依赖（冷路径：协商浮层/转场跳过提示/DOM 端口解析） */
export interface FlipUiDeps {
  createConsentDialog: (deps: { onAccept(): void; onReject(): void }) => FlipConsentDialog;
  attachTransitionSkip: (onSkip: () => void) => () => void;
  resolveFlipDom: (getDom?: (() => FlipDomPort | null | undefined) | null) => FlipDomPort;
}

export interface FlipRuntimeDeps {
  stage: FlipStageDeps;
  ui: FlipUiDeps;
}
