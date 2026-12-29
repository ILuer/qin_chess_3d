/**
 * hintLayerPolicy.ts —— 落点/击杀提示层级覆写纯策略（G-03b）
 *
 * 从 effects.ts 的 setHintLayer / _applyHintLayer 抽出；注入 root 树，
 * 零 three / DOM 依赖，使「提示抬到井盖之上、明棋之下」可行为断言。
 */

export interface HintLayer {
  lift: number;
  order: number;
}

export function planHintLayer(lift = 0, order = 3): HintLayer {
  return { lift, order };
}

/** 默认（lift=0, order=3）直接早退；覆写后遍历所有 mesh 抬升并设 renderOrder */
export function applyHintLayerToRoot(root: any, layer: HintLayer): number {
  if (!layer.lift && layer.order === 3) return 0;
  let count = 0;
  root.traverse((o: any) => {
    if (o.isMesh) {
      o.position.y += layer.lift;
      o.renderOrder = layer.order;
      count++;
    }
  });
  return count;
}
