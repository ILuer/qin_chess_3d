/**
 * flipDomPort.ts —— 陷棋运行时 DOM 端口契约（A4：把 flipRuntime 的直连 DOM 收敛为可注入端口）
 *
 * 背景：flipRuntime 原先 6 处直接 document.getElementById/querySelector（btn-mode / flip-status /
 *       flip-remain-row / #hud .turn-label / #hud .turn-meta）—— 入口文件直连 DOM，无法在无 DOM 的
 *       门禁/未来非浏览器宿主中复用。现在：端口定义在本文件（core 纯类型，零 DOM 全局），
 *       浏览器实现在 ui/flipDomView.ts，运行时经 hooks.getFlipDom 注入（缺省回退浏览器实现）。
 * 边界：纯类型导出，零 three / 零 DOM / 零 import。
 */

/** 最小结构元素类型（只要 text/hidden，避免 core 依赖具体 DOM 类型） */
export interface FlipDomElement {
  textContent: string | null;
  hidden?: boolean;
}

export interface FlipDomPort {
  getBtnMode(): FlipDomElement | null;
  getFlipStatus(): FlipDomElement | null;
  getRemainRow(): FlipDomElement | null;
  getTurnLabel(): FlipDomElement | null;
  getTurnMeta(): FlipDomElement | null;
}
