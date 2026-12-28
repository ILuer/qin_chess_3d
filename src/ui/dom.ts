/**
 * dom.ts —— 公共 DOM 查询与媒体查询工具（单一真源，T-39）
 *
 * 仅依赖浏览器 DOM API：零 three、零逻辑状态、不依赖入口或运行时模块。
 * 与 hud.ts / controls.ts 原内联实现严格逐字等价。
 */

export const $ = (sel: string, root: Document = document): any => root.querySelector(sel);
export const $$ = (sel: string, root: Document = document): any[] => Array.from(root.querySelectorAll(sel));

export function isMobileLayout(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(max-width: 768px)').matches;
}

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}
