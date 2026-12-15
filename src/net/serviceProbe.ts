/**
 * serviceProbe.ts —— 公共信令 broker 网络质量探测与择优（纯逻辑 + 注入 socket/时钟）
 *
 * 为什么只对 broker 测速：MQTT over WSS 的 CONNECT→CONNACK 是可从浏览器测的单端往返，
 * 而 STUN 走裸 UDP、浏览器无法直接发包测 RTT（只能交给 ICE agent 间接观察），
 * 故 STUN 采用「国内优先静态目录」，broker 才做运行时探测择优。
 *
 * 谁择优：房主建房时探测并选最快节点，写进房间链接的 sig —— 客人必须沿用同一节点，
 * 否则双方连不同 broker 永远收不到对方帧。客人不二次探测。
 *
 * 纪律：纯函数 + socketFactory/时钟注入，node 可直接断言；不 import three、不碰 DOM、
 * 不直接读写 localStorage（缓存由上层 main.ts 负责，这里只做编解码与新鲜度判定）。
 */

import { encodeConnect, decodePacket, type MqttSocket } from './mqtt.js';

export interface BrokerProbe {
  url: string;
  /** CONNECT→CONNACK 往返毫秒；null = 失败 / 拒绝 / 超时。 */
  rttMs: number | null;
}

export interface ProbeCache {
  at: number;
  probes: BrokerProbe[];
}

/** 单节点探测超时。取 2500ms：公共 broker 建连通常 <1s，超时节点不宜久等。 */
export const PROBE_CONNECT_TIMEOUT_MS = 2500;
/** 探测结果缓存有效期（30 分钟）；过期后下次建房重新测。 */
export const PROBE_CACHE_TTL_MS = 30 * 60 * 1000;
/** localStorage key（main.ts 使用）。 */
export const PROBE_CACHE_KEY = 'qin-signal-probe-v1';

export interface ProbeOptions {
  nowMs?: () => number;
  connectTimeoutMs?: number;
  clientIdPrefix?: string;
}

/**
 * 探测单个 broker：WSS 建连 → 发 CONNECT → 收 CONNACK(0) 计时 → 关连接。
 * 只发 CONNECT，绝不 SUBSCRIBE/PUBLISH（不碰房间 topic，不污染公共 broker）。
 * 任何失败（建连异常 / CONNACK 非 0 / error / close / 超时）记 rttMs=null。
 */
export function probeOneBroker(
  url: string,
  socketFactory: (url: string) => MqttSocket,
  opt: ProbeOptions = {}
): Promise<BrokerProbe> {
  const timeoutMs = opt.connectTimeoutMs ?? PROBE_CONNECT_TIMEOUT_MS;
  const now = opt.nowMs ?? (() => Date.now());
  const prefix = opt.clientIdPrefix ?? 'qin-probe';
  return new Promise<BrokerProbe>((resolve) => {
    let settled = false;
    let socket: MqttSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let start = 0;
    const finish = (rttMs: number | null) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      try { socket?.close(); } catch (e) { /* 探测连接关闭失败无妨 */ }
      resolve({ url, rttMs });
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    try {
      socket = socketFactory(url);
    } catch (e) { finish(null); return; }
    socket.onOpen(() => {
      start = now();
      try {
        socket!.send(encodeConnect(`${prefix}-${Math.floor(Math.random() * 1e9)}`));
      } catch (e) { finish(null); }
    });
    socket.onMessage((data) => {
      const parsed = decodePacket(data);
      if (parsed?.packet.type !== 'connack') return;
      finish(parsed.packet.returnCode === 0 ? Math.max(0, now() - start) : null);
    });
    socket.onError(() => finish(null));
    socket.onClose(() => finish(null));
  });
}

/** 并行探测全部候选；单个失败不影响其他，Promise.all 恒 resolve。 */
export function probeAll(
  urls: readonly string[],
  socketFactory: (url: string) => MqttSocket,
  opt: ProbeOptions = {}
): Promise<BrokerProbe[]> {
  return Promise.all(urls.map(url => probeOneBroker(url, socketFactory, opt)));
}

/**
 * 公共信令服务简称目录（下拉菜单展示用）。
 * 简称要短到能塞进 <option> 且不误导；国内节点标注「国内」，443 节点标注穿透用途。
 * 🔴 key 必须与 DEFAULT_BROKERS / SIGNAL_CODES 的 url 完全一致，门禁会校验覆盖。
 */
export const BROKER_LABELS: Readonly<Record<string, string>> = {
  'wss://broker-cn.emqx.io:8084/mqtt': 'EMQX 国内（上海）',
  'wss://broker.codenow.cn:8084/mqtt': 'Bmob 国内',
  'wss://broker.emqx.io:8084/mqtt': 'EMQX 国际（俄勒冈）',
  'wss://mqtt.eclipseprojects.io:443/mqtt': 'Eclipse 443（防火墙穿透）',
  'wss://broker.hivemq.com:8884/mqtt': 'HiveMQ 国际（法兰克福）'
};

/** 取服务简称；未登记的 url 回退为去掉协议前缀的 host，保证永不空白。 */
export function brokerLabel(url: string): string {
  return BROKER_LABELS[url] || url.replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
}

/**
 * RTT 质量分级：阈值按公共 broker 实测分布设定（国内 ~50ms / 国际 ~200-600ms）。
 * 仅用于下拉菜单的「实时网络质量」标签，不影响择优排序（排序仍按裸 RTT）。
 */
export type SignalQuality = '优' | '良' | '一般' | '较差' | '不可用';
export function signalQuality(rttMs: number | null): SignalQuality {
  if (rttMs === null || !Number.isFinite(rttMs)) return '不可用';
  if (rttMs < 80) return '优';
  if (rttMs < 180) return '良';
  if (rttMs < 400) return '一般';
  return '较差';
}

/** 下拉菜单单条显示文本：简称 + 实时延迟 + 质量标签，例如「EMQX 国内（上海） · 53ms 优」。 */
export function brokerOptionLabel(p: BrokerProbe): string {
  const name = brokerLabel(p.url);
  if (p.rttMs === null) return `${name} · 不可用`;
  return `${name} · ${Math.round(p.rttMs)}ms ${signalQuality(p.rttMs)}`;
}

/** 按 RTT 升序排 url；失败（null）排末尾且保持原顺序，仍保留以便备用回退。 */
export function rankBrokers(probes: readonly BrokerProbe[]): string[] {
  const good = probes
    .filter(p => p.rttMs !== null)
    .slice()
    .sort((a, b) => (a.rttMs as number) - (b.rttMs as number));
  const bad = probes.filter(p => p.rttMs === null);
  return [...good.map(p => p.url), ...bad.map(p => p.url)];
}

/**
 * 按网络质量给探测结果排序，返回带显示标签的菜单项（成功在前按 RTT 升序、失败排末尾）。
 * 供 HUD 下拉菜单直接消费——「按网络质量优劣排序」这一契约收敛在此纯函数。
 */
export interface BrokerMenuItem {
  url: string;
  label: string;       // 简称 · 实时延迟 · 质量
  rttMs: number | null;
  quality: SignalQuality;
}
export function brokerMenuItems(probes: readonly BrokerProbe[]): BrokerMenuItem[] {
  const ranked = rankBrokers(probes);
  const byUrl = new Map(probes.map(p => [p.url, p]));
  const items: BrokerMenuItem[] = [];
  for (const url of ranked) {
    const p = byUrl.get(url);
    if (!p) continue;
    items.push({
      url,
      label: brokerOptionLabel(p),
      rttMs: p.rttMs,
      quality: signalQuality(p.rttMs)
    });
  }
  return items;
}

/** 选最快节点；全部失败时回退到给定默认（国内节点）。 */
export function pickBestBroker(probes: readonly BrokerProbe[], fallback: string): string {
  return rankBrokers(probes)[0] ?? fallback;
}

/** 缓存是否新鲜：结构合法、时间在合理区间、未超 TTL。 */
export function isCacheFresh(cache: ProbeCache | null | undefined, nowMs: number): boolean {
  if (!cache || !Array.isArray(cache.probes) || cache.probes.length === 0) return false;
  if (!Number.isFinite(cache.at)) return false;
  const age = nowMs - cache.at;
  return age >= 0 && age < PROBE_CACHE_TTL_MS;
}

/** 缓存编解码（纯函数，坏数据返回 null 而非抛错）。 */
export function encodeProbeCache(cache: ProbeCache): string {
  return JSON.stringify(cache);
}
export function decodeProbeCache(text: string | null | undefined): ProbeCache | null {
  if (!text) return null;
  try {
    const o = JSON.parse(text);
    if (!o || !Number.isFinite(o.at) || !Array.isArray(o.probes)) return null;
    const probes: BrokerProbe[] = [];
    for (const p of o.probes) {
      if (!p || typeof p.url !== 'string') continue;
      probes.push({ url: p.url, rttMs: p.rttMs === null ? null : (Number.isFinite(p.rttMs) ? p.rttMs : null) });
    }
    return probes.length ? { at: o.at, probes } : null;
  } catch (e) { return null; }
}
