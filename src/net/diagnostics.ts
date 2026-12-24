/**
 * diagnostics.ts —— P2P 连接诊断（纯记录层，不改行为）。
 *
 * 纪律：不 import Three.js、不碰 DOM、不发网络请求；只记录事实供人判读。
 * 价值：把"ICE 连接失败"拆成可定位的几类事实——
 *   - 两端 SDP 是否收集到 srflx（反射候选）：没有 ⇒ STUN 全不可达 / UDP 被封；
 *     有但仍连不上 ⇒ 对称 NAT / CGNAT / 两端候选不兼容（此时只有 TURN 能救）。
 *   - ICE 状态迁移序列：connected 后是否又 disconnected（抖动）还是直接 failed。
 *   - gathering 是否 8 秒超时（候选可能不全）。
 *
 * 用户无需抓包：控制台 [NET:diag] 分组输出 + window.__game.netDiagText() 一键取文本。
 */

export interface CandidateCounts {
  host: number;
  srflx: number;
  prflx: number;
  relay: number;
}

export interface GatheringRecord {
  elapsedMs: number;
  timedOut: boolean;
  candidates: CandidateCounts;
}

/** 强制 IPv6 过滤统计：total 原始候选 / globalV6 保留 / dropped 剔除。 */
export interface Ipv6FilterStats {
  total: number;
  globalV6: number;
  dropped: number;
}

/** 从 SDP 文本统计候选类型（a=candidate:... typ <type>）。纯函数，可在 node 测。 */
export function countSdpCandidates(sdp: string): CandidateCounts {
  const out: CandidateCounts = { host: 0, srflx: 0, prflx: 0, relay: 0 };
  if (!sdp || typeof sdp !== 'string') return out;
  const lines = sdp.split(/\r?\n/);
  for (const line of lines) {
    if (!/^a=candidate:/i.test(line)) continue;
    const m = line.match(/\btyp\s+(host|srflx|prflx|relay)\b/i);
    if (!m) continue;
    const key = m[1]!.toLowerCase() as keyof CandidateCounts;
    out[key]++;
  }
  return out;
}

export function candidateVerdict(local: CandidateCounts, remote: CandidateCounts): string {
  const lSr = local.srflx + local.prflx;
  const rSr = remote.srflx + remote.prflx;
  const lRelay = local.relay + remote.relay;
  if (lRelay > 0) return '含 relay 候选（TURN 拓扑），本产品不使用 TURN';
  if (lSr === 0 && rSr === 0) {
    return '两端都无反射候选：STUN 不可达或 UDP 被防火墙拦截，换 STUN 通常无效';
  }
  if (lSr === 0 || rSr === 0) {
    return '仅一端有反射候选：另一端 STUN 不可达 / 处于对称 NAT 之后';
  }
  return '两端均有反射候选仍失败：对称 NAT 或 CGNAT 端口不匹配，纯 STUN 无法打洞';
}

interface DiagEvent {
  at: number;
  kind: string;
  detail: string;
}

/** 连接诊断记录器。全局单例由 main.ts 持有，NetPeer 各实例向同一记录器写。 */
export class NetDiagnostics {
  private role: string = '-';
  private startedAt = 0;
  private events: DiagEvent[] = [];
  private stunTried = 0;
  private localSdp: string | null = null;
  private remoteSdp: string | null = null;
  private gathering: GatheringRecord | null = null;
  private ipv6Filter: Ipv6FilterStats | null = null;
  private lastIceState = '-';
  private lastConnState = '-';
  private failure: string | null = null;
  private connected = false;

  reset(role: string): void {
    this.role = role || '-';
    this.startedAt = Date.now();
    this.events = [];
    this.stunTried = 0;
    this.localSdp = null;
    this.remoteSdp = null;
    this.gathering = null;
    this.ipv6Filter = null;
    this.lastIceState = '-';
    this.lastConnState = '-';
    this.failure = null;
    this.connected = false;
    this.log('reset', `会话开始 role=${this.role}`);
  }

  private log(kind: string, detail: string): void {
    this.events.push({ at: Date.now(), kind, detail });
    if (this.events.length > 120) this.events.shift();
    if (typeof console !== 'undefined' && console.info) {
      try { console.info(`[NET:diag] ${kind}: ${detail}`); } catch (e) { /* 控制台不可用忽略 */ }
    }
  }

  setStunTried(n: number): void {
    this.stunTried = Math.max(this.stunTried, n || 0);
  }

  setLocalSdp(sdp: string): void {
    this.localSdp = sdp || '';
  }

  setRemoteSdp(sdp: string): void {
    this.remoteSdp = sdp || '';
  }

  /** 强制 IPv6 过滤结果（在 SDP 出口记录；null=未走过滤路径，如纯逻辑测试）。 */
  setIpv6Filter(stats: Ipv6FilterStats): void {
    this.ipv6Filter = {
      total: Math.max(0, stats.total | 0),
      globalV6: Math.max(0, stats.globalV6 | 0),
      dropped: Math.max(0, stats.dropped | 0)
    };
    this.log('ipv6', `原始候选 ${this.ipv6Filter.total} · 保留全局 IPv6 ${this.ipv6Filter.globalV6} · 剔除 ${this.ipv6Filter.dropped}`);
  }

  gatheringDone(elapsedMs: number, timedOut: boolean): void {
    const candidates = countSdpCandidates(this.localSdp || '');
    this.gathering = { elapsedMs, timedOut, candidates };
    this.log('gather', `耗时 ${Math.round(elapsedMs)}ms${timedOut ? '（8s 超时，候选可能不全）' : ''} · 本地候选 host=${candidates.host} srflx=${candidates.srflx} prflx=${candidates.prflx} relay=${candidates.relay}`);
  }

  iceState(state: string): void {
    if (state === this.lastIceState) return;
    this.lastIceState = state;
    this.log('ice', `iceConnectionState → ${state}`);
  }

  connState(state: string): void {
    if (state === this.lastConnState) return;
    this.lastConnState = state;
    this.log('conn', `connectionState → ${state}`);
  }

  markConnected(): void {
    this.connected = true;
    this.log('ok', '数据通道 open，P2P 已连通');
  }

  fail(reason: string): void {
    if (this.failure) return;
    this.failure = reason || '未知原因';
    this.log('fail', this.failure);
  }

  /** 结构化快照，供调试句柄与断言读取。 */
  snapshot(): Record<string, unknown> {
    const local = countSdpCandidates(this.localSdp || '');
    const remote = countSdpCandidates(this.remoteSdp || '');
    return {
      role: this.role,
      elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0,
      connected: this.connected,
      stunTried: this.stunTried,
      gathering: this.gathering,
      ipv6Filter: this.ipv6Filter,
      iceState: this.lastIceState,
      connState: this.lastConnState,
      localCandidates: local,
      remoteCandidates: remote,
      verdict: candidateVerdict(local, remote),
      failure: this.failure,
      events: this.events.slice()
    };
  }

  /** 可复制的诊断文本：贴给我即可定位，无需抓包。 */
  formatText(): string {
    const s = this.snapshot() as any;
    const lines: string[] = [];
    lines.push('=== Qin P2P 连接诊断 ===');
    lines.push(`角色: ${s.role} · 用时: ${s.elapsedMs}ms · 结果: ${s.connected ? '已连接' : (s.failure || '未连通')}`);
    lines.push(`STUN 尝试: ${s.stunTried}`);
    if (s.gathering) {
      const c = s.gathering.candidates;
      lines.push(`ICE 收集: ${Math.round(s.gathering.elapsedMs)}ms${s.gathering.timedOut ? ' [8s 超时]' : ''} · host=${c.host} srflx=${c.srflx} prflx=${c.prflx} relay=${c.relay}`);
    }
    const lc = s.localCandidates, rc = s.remoteCandidates;
    lines.push(`本端候选: host=${lc.host} srflx=${lc.srflx} prflx=${lc.prflx} relay=${lc.relay}`);
    lines.push(`对端候选: host=${rc.host} srflx=${rc.srflx} prflx=${rc.prflx} relay=${rc.relay}`);
    if (s.ipv6Filter) {
      const f = s.ipv6Filter;
      lines.push(`IPv6 强制过滤: 原始=${f.total} 保留=${f.globalV6} 剔除=${f.dropped}`);
    }
    lines.push(`判定: ${s.verdict}`);
    lines.push('--- 状态序列 ---');
    for (const e of s.events) {
      lines.push(`${e.at - s.startedAt >= 0 ? '+' : ''}${e.at - (this.startedAt || e.at)}ms [${e.kind}] ${e.detail}`);
    }
    return lines.join('\n');
  }
}

/** 全局单例：所有 NetPeer（主对局 / 观战）共用，便于一次导出完整诊断。 */
export const netDiag = new NetDiagnostics();
