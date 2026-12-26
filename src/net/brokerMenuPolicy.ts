/**
 * brokerMenuPolicy.ts —— 信令节点快检菜单的状态策略（G-11 / T-17）
 *
 * 纯函数、零 DOM / 零 socket；把 main.ts 中原本靠源码文本锁定的
 * 「先罗列后检测 / 逐节点回填 / 实测真源 / 建房锁定 / 实测在线标注」抽为行为契约。
 */

export interface BrokerProbeState {
  url: string;
  rttMs: number | null | undefined;
}

/** 先罗列：三态 rttMs=undefined 让每个候选立即显示「检测中…」 */
export function initialBrokerProbes(brokers: readonly string[]): BrokerProbeState[] {
  return brokers.map(url => ({ url, rttMs: undefined }));
}

/** 逐节点实时回填：仅替换同 url 的探针，保留其余候选状态与顺序 */
export function mergeBrokerProgress(probes: readonly BrokerProbeState[], done: BrokerProbeState): BrokerProbeState[] {
  return probes.map(p => (p.url === done.url ? done : p));
}

/** 实测真源：优先 transport.activeBroker，缺则回退 signalUrl（覆盖快检预估） */
export function resolveLiveBroker(activeBroker: string | null | undefined, signalUrl: string | null | undefined): string | null {
  return activeBroker ?? signalUrl ?? null;
}

/** 建房锁定：房间已开启信号传输后禁止重测/改选节点，杜绝「选 A 连 B」 */
export function canRefreshBrokerMenu(signalTransport: unknown): boolean {
  return !signalTransport;
}

/** 实测在线标注：只给实测连上的节点加「● … · 实测在线」，其余保留快检信息 */
export function withLiveTag(label: string, url: string, live: string | null | undefined): string {
  return url === live ? `● ${label} · 实测在线` : label;
}
