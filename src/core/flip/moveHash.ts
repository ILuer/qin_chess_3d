/**
 * moveHash.ts —— 陷棋联机走子「落子前公开视图哈希」单一口径（G-04 迁移，2026-12-27）
 *
 * 背景：发送端 commitMove 在 applyMove 之后算 publicViewHash，接收端在 commitMove 之前算
 * expectedHash，导致每次走子/吃子必报「陷棋局面哈希分叉」。现行口径：
 *   - 发送端：**落子前**算 `computePreMoveHash(state)`，随 `flip-move` 帧发出；
 *   - 接收端：`matchesPreMoveHash(state, w.h)` 校验（必须同样在 commitMove 之前调用）。
 * 本模块把口径抽成可 import 的纯函数，门禁 check-flip-move-hash 直接对行为断言（不再读源码文本）。
 */
import type { FlipState } from './state.ts';
import { projectPublicView, publicViewHash } from './publicView.ts';

/** 发送端：落子前公开视图哈希（必须在 applyMove 之前调用） */
export function computePreMoveHash(state: FlipState): string {
  return publicViewHash(projectPublicView(state));
}

/** 接收端：用当前公开视图校验来帧携带的落子前哈希（必须在 commitMove 之前调用） */
export function matchesPreMoveHash(state: FlipState, receivedHash: string): boolean {
  return publicViewHash(projectPublicView(state)) === receivedHash;
}
