/**
 * transitionSkipPolicy.ts —— 转场补间链「快进到终态」纯策略（A2-2 / D2=A）
 *
 * 零 three / 零 DOM：只依赖 animator 的 { tweens, finish } 窄接口与转场标签集合。
 * 跳过不另起终态路径，而是沿 animator.finish 跑原有 onUpdate(1) / onComplete 回调链，
 * 因此棋子位置 / 可见度 / 材质还原、settle → finishTransition 次数与完整播逐项一致。
 * 分轮推进：onComplete 里会派生下一阶段补间，直到无带指定标签的活跃补间。
 */
export interface FinishableAnimator {
  tweens: Array<{ dead?: boolean; tag?: string; [k: string]: any }>;
  finish(handle: any): void;
}

export function finishTaggedTweens(
  anim: FinishableAnimator,
  tags: readonly string[],
  maxRounds = 12
): number {
  let finished = 0;
  const tagSet = new Set(tags);
  for (let round = 0; round < maxRounds; round++) {
    const active = anim.tweens.filter(tw => !tw.dead && tw.tag !== undefined && tagSet.has(tw.tag));
    if (!active.length) break;
    for (const tw of active) { anim.finish(tw); finished++; }
  }
  return finished;
}
