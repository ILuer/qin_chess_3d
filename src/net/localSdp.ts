/**
 * localSdp.ts —— 本地 SDP 观察（G-05 迁移，2026-12-27）：原样发送 + 全局 IPv6 统计（只观测不改写）
 *
 * 2026-12-25 用户裁定：IPv6 优先 + 局域网直连，默认候选全保留；
 * 不得恢复「强制 IPv6 / 剔除 IPv4」硬过滤（会阻断局域网/无 IPv6 环境直连）。
 *
 * 拆分目的：把「本地 SDP 原样返回」与「全局 IPv6 统计」变成可 import 的行为，
 * 门禁 check-ipv6 直接断言（不再读 signaling.ts 源码文本）。
 */
import { filterSdpToGlobalIpv6, type Ipv6CandidateStats } from './ipv6.ts';

/** 原样返回本地 gathered SDP（不过滤任何候选；IPv6 优先仅作 ICE 排序策略） */
export function buildLocalSdp(gatheredSdp: string): string {
  return gatheredSdp;
}

/** 统计全局 IPv6 候选数（供 netDiag 观测；不影响实际发送的 SDP） */
export function localSdpIpv6Stats(gatheredSdp: string): Ipv6CandidateStats {
  return filterSdpToGlobalIpv6(gatheredSdp).stats;
}
