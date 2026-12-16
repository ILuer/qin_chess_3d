/**
 * preflight.ts —— 联机前置网络检测（纯逻辑 + 注入异步探测，node 可直接断言）
 *
 * 检测三项：网络状态（在线/原生 IPv6）、STUN 可达性、信令服务质量。
 * 全部在后台隐性进行，不阻塞建房/入房；浮层只负责展示进度与简洁结论。
 *
 * 🔴 判定核心来自 WARP 实测教训：全局 IPv6「前缀合规」不等于「可直连」。
 *    真正的直连条件是本地存在全局 IPv6 *host* 候选；只有 srflx（经 STUN 反射，
 *    可能是隧道出口）时，跨设备直连大概率失败。故 classifyNetwork 以 hostV6 为
 *    首要判据，这是结构性判据，完全不依赖任何「写死」的地址池。
 *
 * WARP 识别分三层，可靠性由高到低：
 *  1) 官方运行时信号：同源 /cdn-cgi/trace 的 warp=on（项目部署在 Cloudflare Pages 上，
 *     天然可用）。Cloudflare 不发布 WARP egress 清单，这是唯一精确判定，且不受出口轮换影响。
 *  2) 本地前缀表：仅用于给文案「点名 WARP」，不参与可用/不可用判定。官方明确不发布
 *     出口清单，此表来自本机实测，可能过期，故即使漏命中也只会退化成通用提示。
 *  3) 结构性兜底：hostV6=0 且 srflxV6>0 一律 warn，无论是否识别到隧道。
 * 不拉取外部 CSV：违反离线优先/零第三方依赖，且 local-ip-ranges.csv 是 Cloudflare
 * 全量地址（含 CDN/Workers），并非纯 WARP 出口列表，按它匹配会大量误杀。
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
  /** 是否疑似 WARP/隧道，由官方 trace 或前缀命中得出，结论层据此命名，不解析文案 */
  warpLikely?: boolean;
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
  /** Cloudflare /cdn-cgi/trace 的 warp 标记：true=on，false=off，null/缺省=未检测 */
  warpTrace?: boolean | null;
}

export const CHECK_LABELS: Readonly<Record<CheckKey, string>> = {
  network: '网络', stun: 'STUN', signal: '信令'
};

/**
 * 已知隧道/覆盖网络 IPv6 前缀（hextet 级匹配，规避前导零差异：0cf1 === cf1）。
 * 🔴 官方明确不发布 WARP egress 清单（Cloudflare Egress policies 原文），
 *    这两段来自本机实测：2a09:bac5::/32 是 srflx 出口，2606:4700:cf1::/64 是设备虚接口。
 *    它们只用于「点名 WARP」的文案，不参与可用判定——可用性始终看 hostV6（见文件头）。
 */
export interface TunnelPrefix {
  name: string;
  hextets: readonly number[];
}

export const TUNNEL_V6_PREFIXES: readonly TunnelPrefix[] = [
  { name: 'Cloudflare WARP 出口', hextets: [0x2a09, 0xbac5] },
  { name: 'Cloudflare WARP 设备', hextets: [0x2606, 0x4700, 0x0cf1] }
];

export function isTunnelV6(address: string): boolean {
  if (!isGlobalIpv6(address)) return false;
  const parts = address.trim().toLowerCase().split(':');
  return TUNNEL_V6_PREFIXES.some(p =>
    p.hextets.every((h, i) => {
      const seg = parts[i];
      return typeof seg === 'string' && /^[0-9a-f]{1,4}$/.test(seg) && parseInt(seg, 16) === h;
    })
  );
}

/**
 * 解析 Cloudflare /cdn-cgi/trace 文本中的 warp 标记。
 * true=warp=on（流量经 WARP），false=warp=off，null=字段缺失或无法判定。
 * 这是官方运行时信号，比任何 IP 段都精确，且不受出口 IP 轮换影响。
 */
export function parseCloudflareTrace(text: string): boolean | null {
  if (typeof text !== 'string') return null;
  const m = text.match(/(?:^|\r?\n)warp=(on|off)\b/i);
  if (!m || !m[1]) return null;
  return m[1].toLowerCase() === 'on';
}

/**
 * 是否疑似隧道：官方 trace 优先，前缀命中兜底。
 * 注意这只是「文案命名」信号；可用性判定始终看 hostV6/srflxV6 结构。
 */
export function warpSuspected(obs: IceObservation, traceWarp?: boolean | null): boolean {
  return (traceWarp ?? obs.warpTrace) === true || obs.tunnelV6 > 0;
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
  const out: IceObservation = { hostV6: 0, srflxV6: 0, tunnelV6: 0, srflxV4: 0, gatherMs, timedOut, warpTrace: null };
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

/**
 * 网络项判定：以「原生 IPv6 host 候选」为直连能力真源，与是否识别 WARP 无关。
 * traceWarp 只影响文案是否点名 WARP，不影响 ok/warn/fail 分级。
 */
export function classifyNetwork(
  online: boolean,
  obs: IceObservation,
  traceWarp?: boolean | null
): { state: CheckState; detail: string } {
  const warp = warpSuspected(obs, traceWarp);
  if (!online) return { state: 'fail', detail: '离线' };
  if (obs.hostV6 > 0) {
    return { state: 'ok', detail: warp ? '原生 IPv6 就绪，另有隧道地址' : '原生 IPv6 就绪' };
  }
  if (obs.srflxV6 > 0) {
    return warp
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
    // 🔴 读结构化信号，不再从 detail 文案里猜「WARP」字样——文案改动不应改变结论。
    const warp = network.warpLikely === true;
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
  const set = (key: CheckKey, state: CheckState, detail: string, extra?: Partial<PreflightCheck>) => {
    const c = checks.find(x => x.key === key);
    if (c) { c.state = state; c.detail = detail; if (extra) Object.assign(c, extra); }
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
      set('network', n.state, n.detail, { warpLikely: warpSuspected(obs) });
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
