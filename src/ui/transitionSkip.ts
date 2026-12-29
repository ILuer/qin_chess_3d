/**
 * transitionSkip.ts —— 玩法转场「按 Space 或点击跳过」轻量提示与监听（D2=A）
 *
 * 只在转场期间挂载；Space 走捕获阶段并阻止冒泡，避免触发 controls 的俯视切换；
 * Esc（关弹窗）/ Enter（终局溃散跳过）/ 复盘快捷键均保持原语义，不冲突。
 * 提示为 pointer-events:none 的单行文本，不新增面板、不挡移动端触控区。
 */

export const SKIP_HINT_ID = 'transition-skip-hint';
export const SKIP_KEY = ' ';
export const SKIP_HINT_TEXT = '按 Space 或点击跳过';

/**
 * 挂载转场跳过监听；返回幂等 detach（过场结束 / 跳过触发时立即移除监听与提示）。
 * onSkip 只负责快进原有补间链，绝不另起终态路径。
 */
export function attachTransitionSkip(onSkip: () => void): () => void {
  let done = false;
  const hint = document.createElement('div');
  hint.id = SKIP_HINT_ID;
  hint.className = 'transition-skip-hint';
  hint.textContent = SKIP_HINT_TEXT;
  hint.setAttribute('aria-hidden', 'true');
  document.body.appendChild(hint);

  const detach = (): void => {
    if (done) return;
    done = true;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('pointerdown', onPointer, true);
    hint.remove();
  };

  const trigger = (): void => {
    if (done) return;
    detach();
    onSkip();
  };

  const onKey = (ev: KeyboardEvent): void => {
    const tgt = ev.target as HTMLElement | null;
    const tag = tgt?.tagName || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tgt?.isContentEditable) return;
    if (ev.key !== SKIP_KEY && ev.key !== 'Spacebar') return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    trigger();
  };

  const onPointer = (ev: PointerEvent): void => {
    const target = ev.target as Element | null;
    // 仅画布点击算跳过；按钮 / 输入框 / 面板点击保持原交互，不误吞
    if (target && target !== document.body && !target.closest('#canvas-container')) return;
    trigger();
  };

  window.addEventListener('keydown', onKey, true);
  window.addEventListener('pointerdown', onPointer, true);
  return detach;
}
