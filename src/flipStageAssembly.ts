/**
 * flipStageAssembly.ts —— 陷棋运行时依赖装配（入口层；唯一直接 import render/* 与 ui/* 的装配点）
 *
 * A4：flipRuntime 只依赖 core/flip/flipStagePort.ts 的纯类型端口；真实 render/ui 实现由本模块
 * 在入口装配一次、构造期注入。未来替换渲染实现（如统一 three）或测试注入替身，只改这里。
 */
import {
  animatePieceFrame, buildPieceFrameContext, pieceFrameIndex
} from './render/animatePieceFrame.ts';
import { createPieceMesh } from './render/pieceFactory.ts';
import { animator, Easing } from './render/animator.ts';
import { createBoard } from './render/boardMesh.ts';
import { createFlipBoard } from './render/flipBoardMesh.ts';
import { createFlipSiloBatch } from './render/flipSiloBatch.ts';
import { playBoardFlip, isBoardFlipping, isBoardFlippingAlive, abortBoardFlip } from './render/boardFlip.ts';
import { playBoardContractTransition, playBoardExpandTransition, abortBoardFold, isBoardFoldAlive } from './render/boardFold.ts';
import {
  playPieceExit, playSiloRowsDrop, playFlipExit, playPieceEnter,
  finishModeTransitionTweens, MODE_TRANSITION
} from './render/modeTransition.ts';
import { createConsentDialog } from './ui/consentDialog.ts';
import { attachTransitionSkip } from './ui/transitionSkip.ts';
import { resolveFlipDom } from './ui/flipDomView.ts';
import type { FlipRuntimeDeps } from './core/flip/flipStagePort.ts';

/** 构造 FlipRuntime 所需的一次性依赖（真实渲染/界面实现） */
export function buildFlipRuntimeDeps(): FlipRuntimeDeps {
  return {
    stage: {
      animatePieceFrame,
      buildPieceFrameContext,
      pieceFrameIndex,
      createPieceMesh,
      animator,
      Easing,
      createBoard,
      createFlipBoard,
      createFlipSiloBatch,
      playBoardFlip,
      isBoardFlipping,
      isBoardFlippingAlive,
      abortBoardFlip,
      playBoardContractTransition,
      playBoardExpandTransition,
      abortBoardFold,
      isBoardFoldAlive,
      playPieceExit,
      playSiloRowsDrop,
      playFlipExit,
      playPieceEnter,
      finishModeTransitionTweens,
      MODE_TRANSITION
    },
    ui: { createConsentDialog, attachTransitionSkip, resolveFlipDom }
  };
}

export type { FlipRuntimeDeps, FlipStageDeps, FlipUiDeps } from './core/flip/flipStagePort.ts';
