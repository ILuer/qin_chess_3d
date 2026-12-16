/**
 * preflight.ts —— 联机前置网络检测（纯逻辑 + 注入异步探测，node 可直接断言）
 *
 * 检测三项：网络状态（在线/原生 IPv6）、STUN 可达性、信令服务质量。
 * 全部在后台隐性进行，不阻塞建房/入房；浮层只负责展示进度与简洁结论。
 *
 * 🔴 判定核心来自 WARP 实测教训：全局 IPv6「前缀合规」不等于「可直连」。
 *    真正的直连条件是本地存在全局 IPv6 *host* 候选；只有 srflx（经 STUN 反射，
 *    可能是 WARP 隧道出口 2a09:bac5::/32）时，跨设备直连大概率失败。
 *    故 classifyNetwork 以 hostV6 为首要判据，tunnelV6 单独标记以便给出准确建议。
 *
 * 纪律：纯函数 + 注入；不 import three / DOM / RTCPeerConnection；浏览器侧探测由
 *      main 注入 probeIce / probeSignal，本模块只做归并、分级、文案。
 */

import { isGlobalIpv6 } from './ipv6.js';
import type { BrokerProbe } from './serviceProbe.js';

export type CheckKey = 'network' | 'stun' | 'signal';
export type CheckState = 'checking' | 'ok' | 'warn' | 'fail';
export type Verdict = 'ready' | 'caution' | 'blocked';

export interface PreflightCheck {
  key: CheckKey;
  label: string;
  state: CheckState;
  detail: string;
}

export interface PreflightReport {
  checks: PreflightCheck[];
  verdict: Verdict;
  headline: string;
  advice: string;
}

/** 一次短时 ICE 收集观察到的候选分布。 */
export interface IceObservation {
  /** 全局 IPv6 host 候选数（本机网卡直连能力） */
  hostV6: number;
  /** 全局 IPv6 srflx 候选数（STUN 反射地址） */
  srflxV6: number;
  /** 落在已知隧道前缀的 IPv6 候选数（WARP 等） */
  tunnelV6: number;
  /** IPv4 srflx 候选数（仅参考，强制 IPv6 下不参与直连） */
  srflxV4: number;
  /** 收集耗时毫秒 */
  gatherMs: number;
  /** 是否因超时提前结束（候选可能不全） */
  timedOut: boolean;
}

export const CHECK_LABELS: Readonly<Record<CheckKey, string>> = {
  network: '网络', stun: 'STUN', signal: '信令'
};

/**
 * 已知隧道/覆盖网络 IPv6 前缀。命中即视为「非真实直连地址」。
 * 🔴 2a09:bac5::/32 是 Cloudflare WARP 客户端地址段（本机实测出口），
 *    它落在 2000::/3 内会被 isGlobalIpv6 误判为可用全局地址，必须单独拦截。
 */
const TUNNEL_V6_PREFIXES: readonly string[] = [
  '2a09:bac5',  // Cloudflare WARP
  '2606:4700:cf1' // WARP 隧道接口（部分版本）
];

export function isTunnelV6(address: string): boolean {
  if (!isGlobalIpv6(address)) return false;
  const a = address.trim().toLowerCase();
  return TUNNEL_V6_PREFIXES.some(p => a.startsWith(p));
}

/**
 * 从 onicecandidate 的 candidate 字符串（或带 a= 前缀的 SDP 行）取地址与类型。
 * 兼容两种形态，靠 typ 后的类型字段定位，避免被 IPv6 冒号干扰。
 */
export function parseCandidate(line: string): { address: string; type: string } | null {
  if (typeof line !== 'string') return null;
  const m = line.trim().match(
    /^(?:a=)?candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+\s+typ\s+(host|srflx|prflx|relay)/i
  );
  if (!m || !m[1] || !m[2]) return null;
  return { address: m[1], type: m[2].toLowerCase() };
}

/** 纯函数：统计一组候选行的分布（ IceObservation 的候选字段部分）。 */
export function analyzeIceCandidates(
  lines: readonly string[],
  gatherMs: number,
  timedOut: boolean
): IceObservation {
  const out: IceObservation = { hostV6: 0, srflxV6: 0, tunnelV6: 0, srflxV4: 0, gatherMs, timedOut };
  for (const line of lines) {
    const c = parseCandidate(line);
    if (!c) continue;
    if (c.type === 'host') {
      if (isGlobalIpv6(c.address)) out.hostV6++;
    } else if (c.type === 'srflx' || c.type === 'prflx') {
      if (isGlobalIpv6(c.address)) {
        out.srflxV6++;
        if (isTunnelV6(c.address)) out.tunnelV6++;
      } else if (!c.address.includes(':') && /\d+\.\d+\.\d+\.\d+/.test(c.address)) {
        out.srflxV4++;
      }
    }
  }
  return out;
}

/** 网络项判定：以「原生 IPv6 host 候选」为直连能力真源。 */
export function classifyNetwork(online: boolean, obs: IceObservation): { state: CheckState; detail: string } {
  if (!online) return { state: 'fail', detail: '离线' };
  if (obs.hostV6 > 0) {
    const extra = obs.tunnelV6 > 0 ? '，另有隧道地址' : '';
    return { state: 'ok', detail: `原生 IPv6 就绪${extra}` };
  }
  if (obs.srflxV6 > 0) {
    return obs.tunnelV6 > 0
      ? { state: 'warn', detail: '疑似 WARP/隧道，仅反射地址' }
      : { state: 'warn', detail: '仅反射地址，直连可能失败' };
  }
  return { state: 'fail', detail: '无全局 IPv6 直连地址' };
}

/** STUN 项判定：有反射候选即可达（强制 IPv6 下 srflxV6 更有意义）。 */
export function classifyStun(obs: IceObservation): { state: CheckState; detail: string } {
  const total = obs.srflxV6 + obs.srflxV4;
  if (total > 0) return { state: 'ok', detail: `可达 · ${total} 个反射候选` };
  if (obs.timedOut) return { state: 'warn', detail: '收集超时，未收到反射候选' };
  return { state: 'warn', detail: '未收到反射候选，可能被拦截' };
}

/** 信令项判定：复用 broker 快检结果（三态）。 */
export function classifySignal(probes: readonly BrokerProbe[]): { state: CheckState; detail: string } {
  const measured = probes.filter(p => typeof p.rttMs === 'number' && Number.isFinite(p.rttMs));
  if (measured.length === 0) return { state: 'warn', detail: '快检未响应，建房时逐个尝试' };
  const fastest = Math.round(Math.min(...measured.map(p => p.rttMs as number)));
  return { state: 'ok', detail: `${measured.length} 个节点可用 · 最快 ${fastest}ms` };
}

/** 由三项结果得出整体结论：简洁一句话 + 建议。 */
export function summarizePreflight(checks: readonly PreflightCheck[]): {
  verdict: Verdict; headline: string; advice: string
} {
  const get = (k: CheckKey) => checks.find(c => c.key === k);
  const network = get('network');
  const stun = get('stun');
  const signal = get('signal');

  if (network?.state === 'fail') {
    return { verdict: 'blocked', headline: '当前网络无法直连', advice: '请换用有原生 IPv6 的网络，或关闭 WARP 后重试' };
  }
  if (network?.state === 'warn') {
    const warp = (network.detail || '').includes('WARP');
    return {
      verdict: 'caution',
      headline: warp ? '检测到 WARP/隧道，直连可能失败' : '未拿到原生 IPv6，直连可能失败',
      advice: warp ? '跨设备联机请关闭 WARP 后重试' : '建议换用有原生 IPv6 的网络'
    };
  }
  if (stun?.state === 'warn' && signal?.state === 'warn') {
    return { verdict: 'caution', headline: 'STUN 与信令均响应不佳', advice: '仍可建房，但可能需要手动换码兜底' };
  }
  return { verdict: 'ready', headline: '网络就绪，可联机', advice: '' };
}

export interface PreflightOptions {
  nowMs?: () => number;
  isOnline?: () => boolean;
  /** 浏览器侧 ICE 收集探测；未注入时网络/STUN 项标为 checking→warn（不误判为就绪）。 */
  probeIce?: () => Promise<IceObservation>;
  /** 信令快检；通常注入 probeAll 的封装。 */
  probeSignal?: () => Promise<BrokerProbe[]>;
  /** 每完成一项即回调，供浮层实时刷新。 */
  onProgress?: (checks: PreflightCheck[]) => void;
}

const initialChecks = (): PreflightCheck[] => ([
  { key: 'network', label: CHECK_LABELS.network, state: 'checking', detail: '检测中…' },
  { key: 'stun', label: CHECK_LABELS.stun, state: 'checking', detail: '检测中…' },
  { key: 'signal', label: CHECK_LABELS.signal, state: 'checking', detail: '检测中…' }
]);

/**
 * 编排三项检测（并发）；每项完成即 onProgress 刷新浮层；整体恒 resolve，绝不抛错阻塞联机。
 */
export async function runPreflight(opt: PreflightOptions = {}): Promise<PreflightReport> {
  const checks = initialChecks();
  const emit = () => { try { opt.onProgress?.(checks.map(c => ({ ...c }))); } catch (e) { /* UI 回调异常不阻断 */ } };
  const set = (key: CheckKey, state: CheckState, detail: string) => {
    const c = checks.find(x => x.key === key);
    if (c) { c.state = state; c.detail = detail; }
    emit();
  };
  emit();

  const online = opt.isOnline ? opt.isOnline() : true;

  // 网络 / STUN 共用一次 ICE 收集结果；信令快检并行进行。
  const iceTask = (async () => {
    if (!opt.probeIce) {
      set('network', 'warn', '未做 ICE 检测');
      set('stun', 'warn', '未做 ICE 检测');
      return;
    }
    try {
      const obs = await opt.probeIce();
      const n = classifyNetwork(online, obs);
      const s = classifyStun(obs);
      set('network', n.state, n.detail);
      set('stun', s.state, s.detail);
    } catch (e) {
      set('network', 'warn', '检测异常');
      set('stun', 'warn', '检测异常');
    }
  })();

  const signalTask = (async () => {
    if (!opt.probeSignal) { set('signal', 'warn', '未做信令快检'); return; }
    try {
      const s = classifySignal(await opt.probeSignal());
      set('signal', s.state, s.detail);
    } catch (e) {
      set('signal', 'warn', '检测异常');
    }
  })();

  await Promise.all([iceTask, signalTask]);
  return { checks: checks.map(c => ({ ...c })), ...summarizePreflight(checks) };
}
