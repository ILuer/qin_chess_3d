/**
 * flipDomView.ts —— 陷棋 DOM 端口浏览器实现（A4：DOM 查询归属 ui 层，flipRuntime 不再直连 document）
 *
 * 纪律：只做「按 id/选择器取元素」的纯查询，不绑事件、不改结构；每次按需查询（元素可能随 DOM 重建）。
 */
import type { FlipDomElement, FlipDomPort } from '../core/flip/flipDomPort.ts';

function byId(id: string): FlipDomElement | null {
  if (typeof document === 'undefined') return null;
  return document.getElementById(id) as unknown as FlipDomElement | null;
}

function bySelector(sel: string): FlipDomElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector(sel) as unknown as FlipDomElement | null;
}

export const browserFlipDom: FlipDomPort = {
  getBtnMode: () => byId('btn-mode'),
  getFlipStatus: () => byId('flip-status'),
  getRemainRow: () => byId('flip-remain-row'),
  getTurnLabel: () => bySelector('#hud .turn-label'),
  getTurnMeta: () => bySelector('#hud .turn-meta')
};

/**
 * 解析运行时 DOM 端口：优先注入（hooks.getFlipDom，可为门禁/测试/非浏览器宿主提供假实现），
 * 缺省回退 browserFlipDom。注入函数抛错时静默回退，不得因取 DOM 失败而中断玩法。
 */
export function resolveFlipDom(getDom?: (() => FlipDomPort | null | undefined) | null): FlipDomPort {
  if (getDom) {
    try {
      const injected = getDom();
      if (injected) return injected;
    } catch { /* 回退浏览器实现 */ }
  }
  return browserFlipDom;
}
