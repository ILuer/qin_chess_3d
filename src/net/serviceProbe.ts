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
 * 三态模型（rttMs）：number=测量完成 / null=失败超时 / undefined=检测中（尚未返回）。
 *   → UI 据此先把全部候选罗列为「检测中…」，再逐节点刷新为实时质量，才是真·实时显示。
 *
 * 不做缓存：每次快速建房都重测，避免 30 分钟旧结果让「实时质量」名不副实。
 * 整体硬超时：无论单节点 socket 是否挂起，到点强制结束，杜绝 UI 永久停在「检测中」。
 *
 * 纪律：纯函数 + socketFactory/时钟注入，node 可直接断言；不 import three、不碰 DOM、
 * 不直接读写 localStorage。
 */

import { encodeConnect, decodePacket, type MqttSocket } from './mqtt.js';

export interface BrokerProbe {
  url: string;
  /** CONNECT→CONNACK 往返毫秒；null = 失败/拒绝/超时；undefined = 检测中（尚未返回）。 */
  rttMs: number | null | undefined;
}

/** 单节点探测超时。实测高延迟网络 WS 握手+CONNACK 可达 3s 以上，在门禁上限内放宽到 1800ms。 */
export const PROBE_CONNECT_TIMEOUT_MS = 1800;
/** 整体硬超时：无论单节点 socket 是否挂起，到点强制结束，杜绝 UI 永久停在「检测中」。 */
export const PROBE_OVERALL_TIMEOUT_MS = 4800;

export interface ProbeOptions {
  nowMs?: () => number;
  connectTimeoutMs?: number;
  clientIdPrefix?: string;
  /** 整体硬超时（仅 probeAll 使用）。 */
  overallTimeoutMs?: number;
  /** 每完成一个节点即回调（实时刷新下拉用）。 */
  onProgress?: (done: BrokerProbe, completed: number, total: number) => void;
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

/**
 * 并行探测全部候选；单个失败不影响其他，Promise.all 语义恒 resolve。
 * 两个保障让 UI 永不卡死：
 *  1) 整体硬超时 overallTimeoutMs 到点强制结束，未返回者记 null（socket 挂起也不等）；
 *  2) 每完成一个即触发 onProgress，上层可逐节点刷新「实时网络质量」。
 */
export function probeAll(
  urls: readonly string[],
  socketFactory: (url: string) => MqttSocket,
  opt: ProbeOptions = {}
): Promise<BrokerProbe[]> {
  const overallMs = opt.overallTimeoutMs ?? PROBE_OVERALL_TIMEOUT_MS;
  return new Promise<BrokerProbe[]>((resolve) => {
    if (urls.length === 0) { resolve([]); return; }
    const results = new Map<string, BrokerProbe>();
    let settled = false;
    let completed = 0;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (deadline != null) clearTimeout(deadline);
      resolve(urls.map(u => results.get(u) ?? { url: u, rttMs: null }));
    };
    deadline = setTimeout(finish, overallMs);
    for (const url of urls) {
      probeOneBroker(url, socketFactory, opt).then((r) => {
        if (settled) return;
        results.set(url, r);
        completed += 1;
        try { opt.onProgress?.(r, completed, urls.length); } catch (e) { /* UI 回调异常不阻断探测 */ }
        if (completed >= urls.length) finish();
      });
    }
  });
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
export type SignalQuality = '检测中' | '优' | '良' | '一般' | '较差' | '不可用';
export function signalQuality(rttMs: number | null | undefined): SignalQuality {
  if (rttMs === undefined) return '检测中';
  if (rttMs === null || !Number.isFinite(rttMs)) return '不可用';
  if (rttMs < 80) return '优';
  if (rttMs < 180) return '良';
  if (rttMs < 400) return '一般';
  return '较差';
}

/**
 * 下拉菜单单条显示文本：简称 + 快检状态。
 * 🔴 快检 null 只代表「1200ms 内 CONNECT/CONNACK 未响应」，不等于服务不可用——
 * 真实连接走多节点回退 + 更长超时，可能照样连上。故文案用「快检未响应」而非「不可用」，
 * 避免与稍后的「公共信令已连接」提示相悖；实测结果由上层回写为「● 实测在线」。
 */
export function brokerOptionLabel(p: BrokerProbe): string {
  const name = brokerLabel(p.url);
  if (p.rttMs === undefined) return `${name} · 检测中…`;
  if (p.rttMs === null) return `${name} · 快检未响应`;
  return `${name} · ${Math.round(p.rttMs)}ms ${signalQuality(p.rttMs)}`;
}

/**
 * 按 RTT 升序排 url；失败（null）与检测中（undefined）排末尾且保持原静态顺序。
 * 检测中节点不会被当作失败甩到末尾乱跳——它们保持「国内优先」静态序，直到结果回来。
 */
export function rankBrokers(probes: readonly BrokerProbe[]): string[] {
  const isMeasured = (p: BrokerProbe): boolean =>
    typeof p.rttMs === 'number' && Number.isFinite(p.rttMs);
  const good = probes.filter(isMeasured)
    .slice()
    .sort((a, b) => (a.rttMs as number) - (b.rttMs as number));
  const rest = probes.filter(p => !isMeasured(p));
  return [...good.map(p => p.url), ...rest.map(p => p.url)];
}

/**
 * 按网络质量给探测结果排序，返回带显示标签的菜单项（已测按 RTT 升序，检测中/失败排末尾）。
 * 供 HUD 下拉菜单直接消费——「按网络质量优劣排序」这一契约收敛在此纯函数。
 */
export interface BrokerMenuItem {
  url: string;
  label: string;       // 简称 · 实时延迟 · 质量（或「检测中…」）
  rttMs: number | null | undefined;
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

/** 选最快节点；尚未测出/全部失败时回退到给定默认（国内节点）。 */
export function pickBestBroker(probes: readonly BrokerProbe[], fallback: string): string {
  return rankBrokers(probes)[0] ?? fallback;
}
