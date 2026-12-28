/**
 * netDiagnosticsView.ts —— T-41 hud.ts 信令节点菜单 / 前置检测视图组件化（ui 层）
 *
 * 职责：把 HUD 中 setPreflight / setBrokerMenu 两个视图方法原样外迁，
 *       行为、DOM 结构、文案与 5200ms 自动淡出逐字等价。
 * 边界：仅 DOM，零 three；不 import main.ts / flipRuntime.ts / hud.ts。
 *       不持有 HUD 实例或 DOM 快照——所有可变局部（预检三节点、_pfTimer、
 *       hidePreflight 回调、信令下拉/测速按钮/提示）均通过 deps getter/回调实时读取。
 */

export interface PreflightCheck {
  key: string;
  label: string;
  state: string;
  detail: string;
}

export interface PreflightConclusion {
  verdict: string;
  headline: string;
  advice: string;
}

export interface BrokerMenuOpts {
  locked?: boolean;
  hint?: string;
  probing?: boolean;
}

export interface NetDiagnosticsDeps {
  getNetPreflight(): any;
  getPfItems(): any;
  getPfSummary(): any;
  getPfTimer(): ReturnType<typeof setTimeout> | null;
  setPfTimer(t: ReturnType<typeof setTimeout> | null): void;
  hidePreflight(): void;
  getNetSignalSelect(): any;
  getBtnNetSignalProbe(): any;
  getNetSignalHint(): any;
}

export interface NetDiagnosticsView {
  setPreflight(checks: PreflightCheck[], conclusion?: PreflightConclusion | null): void;
  setBrokerMenu(items: Array<{ url: string, label: string }>, selectedUrl: string | null, opts?: BrokerMenuOpts): void;
}

/** 构造信令节点菜单 / 前置检测视图；deps 每次调用时实时求值，跟随 hud 的可变局部。 */
export function createNetDiagnosticsView(deps: NetDiagnosticsDeps): NetDiagnosticsView {
  return {
    /**
     * 更新预检浮层。逐项状态用 createElement + textContent 写入，禁 innerHTML（XSS 纪律）。
     * @param {Array<{key:string,label:string,state:string,detail:string}>} checks
     * @param {{verdict:string,headline:string,advice:string}|null} conclusion 结束时传入，逐项进度传 null
     */
    setPreflight(checks: PreflightCheck[], conclusion: PreflightConclusion | null = null): void {
      const netPreflight = deps.getNetPreflight();
      const pfItems = deps.getPfItems();
      const pfSummary = deps.getPfSummary();
      if (!netPreflight || !pfItems || !pfSummary) return;
      const pfTimer = deps.getPfTimer();
      if (pfTimer != null) { clearTimeout(pfTimer); deps.setPfTimer(null); }

      // 清空旧条目（DOM API）
      while (pfItems.firstChild) pfItems.removeChild(pfItems.firstChild);
      for (const c of checks) {
        const row = document.createElement('div');
        row.className = 'pf-item';
        row.setAttribute('data-state', c.state);
        const dot = document.createElement('span');
        dot.className = 'pf-dot';
        const label = document.createElement('span');
        label.className = 'pf-label';
        label.textContent = `${c.label}：`;
        const detail = document.createElement('span');
        detail.className = 'pf-detail';
        detail.textContent = c.detail;
        row.appendChild(dot); row.appendChild(label); row.appendChild(detail);
        pfItems.appendChild(row);
      }

      const summary = pfSummary as HTMLElement;
      while (summary.firstChild) summary.removeChild(summary.firstChild);
      if (conclusion) {
        summary.hidden = false;
        summary.setAttribute('data-verdict', conclusion.verdict);
        const head = document.createElement('span');
        head.textContent = conclusion.headline;
        summary.appendChild(head);
        if (conclusion.advice) {
          const advice = document.createElement('span');
          advice.className = 'pf-advice';
          advice.textContent = conclusion.advice;
          summary.appendChild(advice);
        }
        // 结论展示数秒后自动淡出，不常驻占屏
        deps.setPfTimer(setTimeout(() => deps.hidePreflight(), 5200));
      } else {
        summary.hidden = true;
      }

      const el = netPreflight as HTMLElement;
      el.classList.add('is-open');
      el.setAttribute('aria-hidden', 'false');
    },

    /**
     * 信令服务下拉：按实时网络质量排序，每项「简称 · 延迟 质量」。
     * 🔴 用 createElement + textContent 填选项，绝不 innerHTML（XSS 纪律，与二维码/img 一致）。
     * locked=true 时禁用选择与测速——建房后节点已写进房间链接，改选会造成「选 A 连 B」的不一致。
     */
    setBrokerMenu(items: Array<{ url: string, label: string }>, selectedUrl: string | null, opts: BrokerMenuOpts = {}): void {
      const netSignalSelect = deps.getNetSignalSelect();
      if (!netSignalSelect) return;
      const sel = netSignalSelect as HTMLSelectElement;
      // 清空旧选项（DOM API）
      while (sel.firstChild) sel.removeChild(sel.firstChild);
      if (!items.length) {
        const o = document.createElement('option');
        o.value = ''; o.textContent = '暂无可用节点';
        sel.appendChild(o);
      } else {
        for (const it of items) {
          const o = document.createElement('option');
          o.value = it.url;
          o.textContent = it.label;
          if (it.url === selectedUrl) o.selected = true;
          sel.appendChild(o);
        }
        if (selectedUrl && sel.value !== selectedUrl) sel.selectedIndex = 0;
      }
      sel.disabled = !!opts.locked;
      const btnNetSignalProbe = deps.getBtnNetSignalProbe();
      if (btnNetSignalProbe) {
        (btnNetSignalProbe as HTMLButtonElement).disabled = !!opts.locked || !!opts.probing;
        (btnNetSignalProbe as HTMLButtonElement).textContent = opts.probing ? '测速中…' : '重新测速';
      }
      const netSignalHint = deps.getNetSignalHint();
      if (netSignalHint) (netSignalHint as HTMLElement).textContent = opts.hint || '';
    }
  };
}
