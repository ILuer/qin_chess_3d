/**
 * ipv6.ts —— 全局 IPv6 候选统计纯逻辑层（2026-12-25 起）
 *
 * 政策变更：用户裁定「IPv6 优先 + 局域网直连」，取代旧 T-NET-V6「强制 IPv6」。
 * 本模块只提供 isGlobalIpv6 / filterSdpToGlobalIpv6 / hasGlobalIpv6 供 netDiag
 * 统计全局 IPv6 候选数；signaling.ts 不再用其结果过滤本地 SDP（默认候选全保留，
 * 同 LAN 多设备 / 同设备双浏览器走 host 直连，跨网走 STUN srflx，无 TURN）。
 *
 * 纪律：纯函数，不 import three / DOM / RTCPeerConnection；node 可直接 import 做断言。
 */

/** ICE 候选行结构：a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ... */
export interface Ipv6CandidateStats {
  /** 原始候选总数 */
  total: number;
  /** 保留的全局单播 IPv6 候选数 */
  globalV6: number;
  /** 被剔除的候选数（IPv4 / mDNS / ULA / LL / loopback / mapped） */
  dropped: number;
}

export interface Ipv6FilterResult {
  /** 过滤后的 SDP 文本（仅保留全局 IPv6 候选行；其余行原样保留） */
  sdp: string;
  stats: Ipv6CandidateStats;
}

/**
 * 判定一个候选地址是否为"全局单播 IPv6"（2000::/3）。
 *
 * 判定规则（保守优先，宁可漏收不可错收）：
 *  - 必须含冒号（IPv6 字面量），且不含 '%' zone id（zone id 只出现在链路本地，本就剔除）；
 *  - 首个 hextet 数值落在 0x2000..0x3fff（即 2000::/3）；
 *  - 排除 ::1 / :: / ::ffff:a.b.c.d / fe80::/10 / fc00::/7 / fd00::/8。
 *
 * @param address SDP candidate 行中的 connection-address 字段
 */
export function isGlobalIpv6(address: string): boolean {
  if (typeof address !== 'string') return false;
  const a = address.trim().toLowerCase();
  if (!a || !a.includes(':') || a.includes('%') || a.includes('.')) return false;
  const first = a.split(':')[0] || '';
  if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
  const v = parseInt(first, 16);
  return v >= 0x2000 && v <= 0x3fff;
}

/** 从一条 a=candidate: 行取出 connection-address（第 6 个空格分隔字段）。 */
export function candidateAddress(line: string): string {
  const m = line.match(/^a=candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)/i);
  return m?.[1] ?? '';
}

/**
 * 过滤本地 SDP：只保留全局单播 IPv6 候选；非候选行（v=/o=/s=/t=/m=/a=group/a=ice-* 等）原样保留。
 * 远端 SDP 不做此过滤——不能替对端决定地址族；对端若只发 IPv4，其候选会在本机 ICE 层自然失败。
 */
export function filterSdpToGlobalIpv6(sdp: string): Ipv6FilterResult {
  if (!sdp || typeof sdp !== 'string') return { sdp: sdp || '', stats: { total: 0, globalV6: 0, dropped: 0 } };
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let total = 0, globalV6 = 0;
  for (const line of sdp.split(/\r?\n/)) {
    if (/^a=candidate:/i.test(line)) {
      total++;
      if (isGlobalIpv6(candidateAddress(line))) { out.push(line); globalV6++; }
      continue;
    }
    out.push(line);
  }
  return { sdp: out.join(eol), stats: { total, globalV6, dropped: total - globalV6 } };
}

/**
 * 本机是否具备强制 IPv6 直连条件：本地 SDP 至少有一条全局单播 IPv6 候选。
 * 无则调用方抛 NO_IPV6，绝不用 IPv4 / TURN 兜底。
 */
export function hasGlobalIpv6(sdp: string): boolean {
  return filterSdpToGlobalIpv6(sdp).stats.globalV6 > 0;
}
