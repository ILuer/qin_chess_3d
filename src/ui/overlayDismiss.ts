/**
 * overlayDismiss.ts —— 通配「点击空白处浮层消隐」单一委托（零 three / 零业务逻辑）
 *
 * 设计：所有可消隐浮层登记为 OverlayDismissEntry，由一次 document pointerdown 捕获
 * 统一判定，杜绝每个浮层各写一份 backdrop / 空白点击监听（漏一个就出现「只有设置能关」）。
 * 阻塞型弹窗（终局、玩法协商、悔棋确认）不登记，避免误关关键流程。
 */

export interface ContainsNode {
  contains(n: Node | null): boolean;
}

export interface OverlayDismissEntry {
  readonly id: string;
  isOpen(): boolean;
  close(): void;
  panel(): (Node & ContainsNode) | null;
  /** 点击这些元素不触发消隐（触发按钮 / 唤起气泡等），避免与自身 toggle 冲突 */
  triggers?(): Array<(Node & ContainsNode) | null>;
}

/** 判据：浮层开启、点击目标不在浮层内、也不在触发区内 ⇒ 应消隐 */
export function shouldDismissOverlay(target: Node, entry: OverlayDismissEntry): boolean {
  if (!entry.isOpen()) return false;
  const panel = entry.panel();
  if (!panel || panel.contains(target)) return false;
  for (const t of entry.triggers?.() ?? []) {
    if (t && t.contains(target)) return false;
  }
  return true;
}

/** 单次 document 捕获委托；返回卸载函数。一次点击最多关一个（按登记逆序＝最上层优先）。 */
export function installOverlayDismiss(doc: Document, entries: readonly OverlayDismissEntry[]): () => void {
  const onDown = (ev: Event): void => {
    const target = ev.target as Node | null;
    if (!target) return;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (shouldDismissOverlay(target, entry)) { entry.close(); break; }
    }
  };
  doc.addEventListener('pointerdown', onDown, true);
  return () => doc.removeEventListener('pointerdown', onDown, true);
}
