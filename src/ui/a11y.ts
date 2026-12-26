/**
 * a11y.ts —— 可访问性基线（T-04）：live region 播报 + 对话框焦点圈定 / 归还（零 three）
 *
 * 职责边界：只做 DOM 辅助；不改业务状态、不改文案。调用方：
 *   - `hud.showToast(msg)` → `announce(msg)`（单一播报口，90ms 合并 + 同文案去重，
 *     避免多条 toast 连番打断读屏；toast 元素本身不再挂 role=status，避免双播）
 *   - 4 个 `role="dialog"` 浮层（设置抽屉 / 对局码浮层 / 扫码浮层 / 悔棋确认浮层）
 *     → `trapFocus(container)` / `handle.release()`（Tab 圈定 + 关闭归还焦点到触发元素）
 *
 * 纪律：零 three；不依赖 core/net；所有 DOM 访问 try/catch 兜底（隐私模式/测试桩不崩）。
 */

export interface FocusTrapHandle {
  container: HTMLElement;
  release(): void;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',');

function isElementVisible(el: HTMLElement): boolean {
  if (!el || !el.isConnected) return false;
  if (el.hasAttribute('hidden')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  try { return el.getClientRects().length > 0; } catch (e) { return true; }
}

/** 容器内可聚焦且当前可见的元素（按 DOM 顺序） */
export function getFocusable(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  try {
    return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
  } catch (e) { return []; }
}

// ── live region 播报（单一出口，合并突发）────────────────────────────────────

let _liveEl: HTMLElement | null = null;
let _liveTimer: ReturnType<typeof setTimeout> | null = null;
let _liveQueue: string[] = [];

export function ensureLiveRegion(): HTMLElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  if (_liveEl && _liveEl.isConnected) return _liveEl;
  let el = document.getElementById('a11y-live');
  if (!el) {
    el = document.createElement('div');
    el.id = 'a11y-live';
    el.className = 'a11y-live';
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-atomic', 'true');
    document.body.appendChild(el);
  }
  _liveEl = el as HTMLElement;
  return _liveEl;
}

/**
 * 读屏播报：90ms 窗口内多条合并为一句；与上一条同文案去重。
 * @param text 要播报的纯文本（禁止 HTML）
 * @param politeness 'polite'（默认，不打断）| 'assertive'（仅关键告警）
 */
export function announce(text: string, politeness: 'polite' | 'assertive' = 'polite'): void {
  const msg = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!msg) return;
  if (_liveQueue[_liveQueue.length - 1] === msg) return;
  _liveQueue.push(msg);
  const el = ensureLiveRegion();
  if (!el) { _liveQueue = []; return; }
  el.setAttribute('aria-live', politeness);
  if (_liveTimer != null) return;
  _liveTimer = setTimeout(() => {
    _liveTimer = null;
    const out = _liveQueue.splice(0, 3).join('；');
    if (!out) return;
    try {
      // 先清空再写入：保证连续两次相同文本也触发读屏公告
      el.textContent = '';
      el.textContent = out;
    } catch (e) { /* 忽略 */ }
  }, 90);
}

// ── 对话框焦点圈定 / 归还 ───────────────────────────────────────────────────

export interface TrapOptions {
  /** 打开时若焦点不在容器内，是否自动把焦点移入（默认 true） */
  autoFocus?: boolean;
}

/**
 * 为打开的对话框划定焦点圈（Tab / Shift+Tab 只在容器内循环）。
 * 返回的 handle.release() 必须由关闭方调用：移除监听并把焦点归还给打开前的元素。
 */
export function trapFocus(container: HTMLElement | null, opts: TrapOptions = {}): FocusTrapHandle | null {
  if (!container || typeof document === 'undefined') return null;
  const doc = container.ownerDocument || document;
  const opener = (doc.activeElement as HTMLElement | null) || null;

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Tab') return;
    const list = getFocusable(container);
    if (!list.length) {
      ev.preventDefault();
      try {
        if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
        container.focus({ preventScroll: true });
      } catch (e) { /* 忽略 */ }
      return;
    }
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const active = doc.activeElement as HTMLElement | null;
    const inside = !!active && container.contains(active);
    if (!inside) {
      ev.preventDefault();
      (ev.shiftKey ? last : first).focus();
      return;
    }
    if (ev.shiftKey && active === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && active === last) { ev.preventDefault(); first.focus(); }
  };
  // L2 修正（2026-12-27）：监听挂 document（捕获）而非容器 —— 即使焦点在打开瞬间仍在容器外，
  // Tab 也会被拉回容器内（原挂容器：焦点未入内时 keydown 不经过容器，圈定失效）。
  try { doc.addEventListener('keydown', onKeyDown, true); } catch (e) { /* 忽略 */ }

  if (opts.autoFocus !== false) {
    const active = doc.activeElement as HTMLElement | null;
    if (!active || !container.contains(active)) {
      const list = getFocusable(container);
      const target: HTMLElement = list[0] || container;
      try {
        if (!list.length && !container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      } catch (e) { /* 忽略 */ }
    }
  }

  let released = false;
  return {
    container,
    release(): void {
      if (released) return;
      released = true;
      try { doc.removeEventListener('keydown', onKeyDown, true); } catch (e) { /* 忽略 */ }
      try {
        if (opener && opener.isConnected && typeof opener.focus === 'function') {
          opener.focus({ preventScroll: true });
        }
      } catch (e) { /* 忽略 */ }
    }
  };
}
