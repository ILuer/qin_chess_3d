/**
 * signalTransport.ts —— 公共信令传输层（可选快捷模式）
 *
 * 职责边界：只负责把「信令码文本」在两台设备间搬运，绝不碰 SignalingSession 状态机。
 *  - ManualTransport：现状复制粘贴（离线，零第三方）。
 *  - MqttTransport：EMQX 公共 broker，房间 topic；帧用 roomSecret 派生 key 做 AES-GCM，
 *    broker 只见密文（SDP/IP 不裸奔）；多 broker 顺序回退。
 *
 * 宪法对齐：C4 零第三方是「默认/离线」；公共信令是用户可选快捷模式，经 URL #fragment 显式启用，
 * 且不上传身份/聊天内容——只上传加密后的 SDP/ICE 握手帧。
 *
 * 纪律：密封/解封为纯函数（node 可断言）；socket 经接口注入。
 */

import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  utf8Encode, utf8Decode, base64UrlToBytes, bytesToBase64Url, concatBytes, equalBytes
} from './bin.ts';
import { MqttClient, type MqttSocket } from './mqtt.ts';

/**
 * 公共 broker 候选目录（国内优先；全部 WSS + 匿名 + 无第三方运行时依赖）。
 *
 * 选源依据（2026-12-25 实测更新）：
 *  - broker-cn.emqx.io：EMQX 国内节点（腾讯云上海），TLS_OK，国内主节点。
 *  - broker.emqx.io：EMQX 全球节点（AWS 俄勒冈），TLS_OK，跨境可达性好。
 *  - mqtt.eclipseprojects.io:443：走标准 443，企业/校园等严苛防火墙穿透兜底。
 *  - broker.hivemq.com：HiveMQ 生态最成熟、文档全，作国际末位备用。
 * 🔴 broker.codenow.cn（Bmob）：2026-12-25 本机 TLS 实测 CERT_HAS_EXPIRED，
 *    故降至末位兜底（不再抢首选）；若对端网络经代理/中间 CA 仍能连该节点，
 *    保留末位回退不至于少一个可用信令通道。首选仍是 EMQX 国内。
 *
 * 该静态顺序只是「探测失败时的回退序」；正常建房由 serviceProbe 测速重排，
 * 最快者写进房间链接 sig，客人沿用同一节点（双方必须同 broker 才能收到帧）。
 *
 * 🔴 新增节点必须同步三处：本数组、roomLink.SIGNAL_CODES（若进二维码）、
 *    根目录 _headers 的 CSP connect-src（否则线上被浏览器拦截）。
 */
export const DEFAULT_BROKERS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://mqtt.eclipseprojects.io:443/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.codenow.cn:8084/mqtt'   // 末位兜底：本机证书过期，但代理网络可能仍可用
] as const;

/**
 * 控制帧：客人订阅 topic 成功后主动发 hello，房主收到后重发 offer。
 * 不依赖 broker 的 retained（实测公共 EMQX 对 QoS0 retained 不回放给晚订阅者）。
 * 用特殊前缀与正常信令码区分，不进 SignalingSession 状态机。
 */
export const SIG_CTRL_HELLO = '@qin/hello';

const KEK_DOMAIN = 'qin-signal/v1/frame-key';
const TOPIC_DOMAIN = 'qin-signal/v1/topic';
const ROLE_SALT = 'qin-signal/v1/client';

/** 从房间临时密钥（base64url 32B）派生帧加密 key。 */
export function deriveFrameKey(roomSecret: string): Uint8Array {
  const seed = base64UrlToBytes(roomSecret);
  if (seed.length < 16) throw new Error('房间密钥长度不足');
  return hkdf(sha256, seed, utf8Encode(KEK_DOMAIN), undefined, 32);
}

/** 房间 topic：SHA-256(roomId) 的 hex，broker 看不到房间明文号。 */
export function roomTopic(roomId: string): string {
  if (!/^[0-9a-f]{32}$/.test(roomId)) throw new Error('房间号非法');
  return 'qin-chess/v1/' + Array.from(sha256(utf8Encode(TOPIC_DOMAIN + roomId)))
    .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/** 密封一条信令码文本：nonce(12)+AES-GCM(utf8) → base64url。 */
export function sealFrame(roomSecret: string, plainText: string, rnd?: (n: number) => Uint8Array): string {
  const key = deriveFrameKey(roomSecret);
  const nonce = rnd ? rnd(12) : (() => {
    const b = new Uint8Array(12);
    (globalThis.crypto as Crypto).getRandomValues(b);
    return b;
  })();
  if (nonce.length !== 12) throw new Error('nonce 必须 12 字节');
  const ct = gcm(key, nonce).encrypt(utf8Encode(plainText));
  return bytesToBase64Url(concatBytes(nonce, ct));
}

/** 解封一条信令帧；篡改/错 key 抛错，绝不静默返回脏 SDP。 */
export function openFrame(roomSecret: string, sealed: string): string {
  const key = deriveFrameKey(roomSecret);
  const raw = base64UrlToBytes(sealed);
  if (raw.length < 12 + 16) throw new Error('信令帧损坏');
  let pt: Uint8Array;
  try { pt = gcm(key, raw.subarray(0, 12)).decrypt(raw.subarray(12)); }
  catch (e) { throw new Error('信令帧认证失败（密钥不符或被篡改）'); }
  return utf8Decode(pt);
}

/** 生成稳定 clientId 片段（同房间不同角色不同 id），用于 MQTT clientId。 */
export function clientNonce(roomId: string, role: string): string {
  const h = sha256(utf8Encode(ROLE_SALT + roomId + role));
  return Array.from(h.subarray(0, 6)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export interface SignalEnvelope {
  from: string;          // clientId
  sealed: string;        // 密封后的信令码
  ts: number;
}

export function encodeEnvelope(e: SignalEnvelope): string {
  return bytesToBase64Url(utf8Encode(JSON.stringify(e)));
}
export function decodeEnvelope(text: string): SignalEnvelope | null {
  try {
    const o = JSON.parse(utf8Decode(base64UrlToBytes(text)));
    if (!o || typeof o.from !== 'string' || typeof o.sealed !== 'string' || !Number.isFinite(o.ts)) return null;
    return { from: o.from, sealed: o.sealed, ts: o.ts };
  } catch (e) { return null; }
}

// ── sec v3（S5）：局级 epoch 派生 + 结构化密文 + 严格信封（跨局/重放/超窗拒绝）──────────────
const EPOCH_KEY_DOMAIN = 'qin-signal/v3/epoch';
const EPOCH_TOPIC_DOMAIN = 'qin-signal/v3/topic';
export const V3_MAX_SKEW_MS = 120_000;

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}
function sha256Hex(text: string): string {
  return Array.from(sha256(utf8Encode(text))).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 局级帧密钥：HKDF(sec, salt="qin-signal/v3/epoch|rid|u32be(g)", info="frame-key") → 32B */
export function deriveEpochKey(roomSecret: string, roomId: string, gameIndex: number): Uint8Array {
  const seed = base64UrlToBytes(roomSecret);
  if (seed.length < 16) throw new Error('房间密钥长度不足');
  if (!/^[0-9a-f]{32}$/.test(roomId)) throw new Error('房间号非法');
  if (!Number.isInteger(gameIndex) || gameIndex < 1) throw new Error('局号非法');
  const salt = concatBytes(utf8Encode(EPOCH_KEY_DOMAIN + '|' + roomId + '|'), u32be(gameIndex));
  return hkdf(sha256, seed, salt, utf8Encode('frame-key'), 32);
}

/** 局级 topic：'qin-chess/v3/' + sha256("qin-signal/v3/topic|rid|g")[:32]（跨局主题隔离） */
export function epochTopic(roomId: string, gameIndex: number): string {
  if (!/^[0-9a-f]{32}$/.test(roomId)) throw new Error('房间号非法');
  if (!Number.isInteger(gameIndex) || gameIndex < 1) throw new Error('局号非法');
  return 'qin-chess/v3/' + sha256Hex(EPOCH_TOPIC_DOMAIN + '|' + roomId + '|' + gameIndex).slice(0, 32);
}

export function epochAad(roomId: string, gameIndex: number, from: string, ts: number): Uint8Array {
  return utf8Encode('qin-signal/v3|' + roomId + '|' + gameIndex + '|' + from + '|' + ts);
}

/** AES-GCM 密封结构化密文（AAD 绑定 rid/g/from/ts：跨局/改字段帧认证失败） */
export function sealEpochPayload(key: Uint8Array, aad: Uint8Array, plaintext: string, rnd?: (n: number) => Uint8Array): string {
  const nonce = rnd ? rnd(12) : (() => { const b = new Uint8Array(12); (globalThis.crypto as Crypto).getRandomValues(b); return b; })();
  if (nonce.length !== 12) throw new Error('nonce 必须 12 字节');
  const ct = gcm(key, nonce, aad).encrypt(utf8Encode(plaintext));
  return bytesToBase64Url(concatBytes(nonce, ct));
}

export function openEpochPayload(key: Uint8Array, aad: Uint8Array, sealed: string): string {
  const raw = base64UrlToBytes(sealed);
  if (raw.length < 12 + 16) throw new Error('信令帧损坏');
  let pt: Uint8Array;
  try { pt = gcm(key, raw.subarray(0, 12), aad).decrypt(raw.subarray(12)); }
  catch (e) { throw new Error('信令帧认证失败（密钥/局号/AAD 不符或被篡改）'); }
  return utf8Decode(pt);
}

export interface EpochEnvelope { v: 3; from: string; g: number; ts: number; sealed: string; }
export function encodeEnvelopeV3(e: EpochEnvelope): string {
  return bytesToBase64Url(utf8Encode(JSON.stringify(e)));
}
export function decodeEnvelopeV3(text: string): EpochEnvelope | null {
  try {
    const o = JSON.parse(utf8Decode(base64UrlToBytes(text)));
    if (!o || o.v !== 3 || typeof o.from !== 'string' || !Number.isInteger(o.g) || o.g < 1
      || !Number.isFinite(o.ts) || typeof o.sealed !== 'string' || o.sealed.length > 65536) return null;
    return { v: 3, from: o.from, g: o.g, ts: o.ts, sealed: o.sealed };
  } catch (e) { return null; }
}

/** WebSocket → MqttSocket 适配（浏览器侧；node 测试注入假 socket）。 */
export function wsSocketFactory(url: string): MqttSocket {
  const ws = new WebSocket(url, 'mqtt');
  ws.binaryType = 'arraybuffer';
  return {
    send: (data) => ws.send(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
    close: () => ws.close(),
    onOpen: (cb) => ws.addEventListener('open', () => cb()),
    onMessage: (cb) => ws.addEventListener('message', (ev) => cb(new Uint8Array(ev.data as ArrayBuffer))),
    onClose: (cb) => ws.addEventListener('close', () => cb()),
    onError: (cb) => ws.addEventListener('error', (e) => cb(e))
  };
}

export interface TransportEvents {
  onFrame: (plainSignalCode: string) => void;
  /** 控制帧（如客人请求重发 offer），与信令码分开处理，不进 SignalingSession。 */
  onControl?: (kind: string) => void;
  onStatus?: (status: 'connecting' | 'connected' | 'fallback' | 'failed') => void;
  /** 可选诊断：节点尝试/切换/帧收发的分层日志，由上层注入 console，transport 自身不碰 console。 */
  onDebug?: (msg: string) => void;
}

/**
 * 公共信令传输：连接 broker、订阅房间 topic、密封发布 / 解封接收。
 * 多 broker 回退：当前 broker 连接失败时切下一个，全失败则 onStatus('failed') 由上层回退手动码。
 */
export class MqttSignalTransport {
  private client: MqttClient | null = null;
  private brokerIdx = 0;
  private stopped = false;
  /** R-12：本次 start() 的起始时刻（整体超时预算 12s，超出即落手动换码，不无限排队） */
  private startedAt = 0;
  private readonly selfId: string;
  /**
   * 尚未确认投递的信令码。跨 broker 切换时必须保留：
   * 首节点 CONNECTING 期间 host 的 offer 已入队，若该节点失败切备用，
   * 缓存在旧 MqttClient 里的帧会随之丢失 —— 队列放在 transport 层才不会丢。
   */
  private queuedFrames: Array<{ topic: string; payload: Uint8Array; retain: boolean }> = [];
  /** sec v3：局号（null=legacy v1 模式，兼容旧端/旧单测）；非 null 时启用 epoch 派生+结构化密文 */
  private readonly epochG: number | null;
  /** 重放/重复投递去重（LRU 上限 512） */
  private readonly replaySeen = new Map<string, number>();

  constructor(
    private readonly roomId: string,
    private readonly roomSecret: string,
    role: string,
    private readonly events: SignalEnvelopeEvents,
    private readonly socketFactory: (url: string) => MqttSocket,
    private readonly brokers: readonly string[] = DEFAULT_BROKERS,
    epoch?: { gameIndex?: number }
  ) {
    this.selfId = clientNonce(roomId, role);
    this.epochG = typeof epoch?.gameIndex === 'number' && Number.isInteger(epoch.gameIndex) && epoch.gameIndex >= 1
      ? epoch.gameIndex : null;
  }

  /** 当前订阅主题（v3=局级 topic；legacy=v1 topic） */
  private currentTopic(): string {
    return this.epochG != null ? epochTopic(this.roomId, this.epochG) : roomTopic(this.roomId);
  }

  /** 清理过期重放记录，防止 Map 无界增长 */
  private pruneReplay(now: number): void {
    if (this.replaySeen.size < 256) return;
    for (const [k, t] of this.replaySeen) if (now - t > V3_MAX_SKEW_MS) this.replaySeen.delete(k);
    if (this.replaySeen.size >= 512) this.replaySeen.clear();
  }

  get self(): string { return this.selfId; }

  /**
   * 实测连上的 broker url（CONNACK 成功后才非空）。供上层把「实测在线」回写菜单，
   * 让「网络质量显示」与「公共信令已连接」提示以同一个真源说话，杜绝相悖。
   */
  get activeBroker(): string | null {
    return this.client?.isReady ? (this.brokers[this.brokerIdx] ?? null) : null;
  }

  start(): void {
    this.stopped = false;
    this.brokerIdx = 0;
    this.startedAt = Date.now();
    this.events.onStatus?.('connecting');
    this.tryBroker();
  }

  private tryBroker(): void {
    if (this.stopped) return;
    // R-12：整体预算封顶 12s——恶劣网络下不再逐个节点排队等满（原 5×10s 最坏 ~90s）
    if (this.startedAt && Date.now() - this.startedAt > 12000) {
      this.events.onDebug?.('信令连接总预算 12s 用尽 → 回退手动换码');
      this.events.onStatus?.('failed');
      return;
    }
    const url = this.brokers[this.brokerIdx];
    if (!url) {
      this.events.onDebug?.(`全部 ${this.brokers.length} 个 broker 均失败 → 回退手动换码`);
      this.events.onStatus?.('failed'); return;
    }
    const tag = `[broker ${this.brokerIdx + 1}/${this.brokers.length} ${url}]`;
    this.events.onDebug?.(`${tag} 开始连接`);
    const topic = this.currentTopic();
    const socket = this.socketFactory(url);
    this.client = new MqttClient({
      socket,
      clientId: 'qin-' + this.selfId + '-' + Math.floor(Math.random() * 1e6),
      // R-12：单节点超时缩短（10s/8s → 4.5s/4s），配合总预算 12s 快速落手动换码
      connectTimeoutMs: 4500,
      connackTimeoutMs: 4000,
      onDebug: (event) => this.events.onDebug?.(`${tag} ${event}`),
      onStatus: (status) => {
        if (status === 'open') {
          this.events.onDebug?.(`${tag} 实测连上并订阅 topic`);
          this.events.onStatus?.(this.brokerIdx === 0 ? 'connected' : 'fallback');
          this.flushQueue();
        } else if (status === 'error' || status === 'closed') {
          // MqttClient 已对同一连接的 error/close 去重，这里每个失败连接只会进来一次。
          if (!this.stopped) {
            this.events.onDebug?.(`${tag} 失败，切换下一个节点`);
            const failed = this.client;
            this.client = null;
            try { failed?.close(); } catch (e) { /* 连接已断，close 失败无妨 */ }
            this.brokerIdx++;
            this.tryBroker();
          }
        }
      },
      onPublish: (t, payload) => {
        if (t !== topic) return;
        if (this.epochG != null) {
          // sec v3：v3 信封 → 局号/时间窗 → AAD 解封 → 域校验 → 重放去重 → 结构化码
          try {
            const env = decodeEnvelopeV3(utf8Decode(payload));
            if (!env || env.from === this.selfId) return;
            if (env.g !== this.epochG) { this.events.onDebug?.(`${tag} 丢弃跨局帧（g=${env.g}）`); return; }
            const now = Date.now();
            if (Math.abs(now - env.ts) > V3_MAX_SKEW_MS) { this.events.onDebug?.(`${tag} 丢弃时间窗外的帧`); return; }
            const key = deriveEpochKey(this.roomSecret, this.roomId, this.epochG);
            const aad = epochAad(this.roomId, this.epochG, env.from, env.ts);
            const plain = openEpochPayload(key, aad, env.sealed);
            const body = JSON.parse(plain);
            if (!body || body.v !== 3 || body.g !== this.epochG || body.from !== env.from
              || typeof body.code !== 'string' || body.ts !== env.ts) {
              this.events.onDebug?.(`${tag} 丢弃域不符帧`); return;
            }
            const dedupe = `${env.from}|${env.ts}|${env.sealed.slice(0, 48)}`;
            if (this.replaySeen.has(dedupe)) return; // 重放/重复投递：幂等丢弃
            this.pruneReplay(now);
            this.replaySeen.set(dedupe, now);
            this.events.onDebug?.(`${tag} 收到帧：${body.code === SIG_CTRL_HELLO ? 'HELLO' : body.code.slice(0, 16) + '…'}`);
            if (body.code === SIG_CTRL_HELLO) this.events.onControl?.(SIG_CTRL_HELLO);
            else this.events.onFrame(body.code);
            return;
          } catch (e) { this.events.onDebug?.(`${tag} 丢弃坏帧/错密钥`); return; }
        }
        const env = decodeEnvelope(utf8Decode(payload));
        if (!env || env.from === this.selfId) return; // 忽略自己发的（broker 回环）
        try {
          const plain = openFrame(this.roomSecret, env.sealed);
          this.events.onDebug?.(`${tag} 收到帧：${plain === SIG_CTRL_HELLO ? 'HELLO' : plain.slice(0, 16) + '…'}`);
          if (plain === SIG_CTRL_HELLO) this.events.onControl?.(SIG_CTRL_HELLO);
          else this.events.onFrame(plain);
        }
        catch (e) { this.events.onDebug?.(`${tag} 丢弃坏帧/错密钥`); /* 绝不把脏 SDP 交给上层 */ }
      }
    });
    this.client.subscribe(topic);
  }

  /**
   * 发布一条信令码（内部密封）；未连接时入队，OPEN 后补发，返回是否接受。
   * retain=true 让 broker 保留该 topic 最后一条：房主先到、客人后订阅时，客人仍能拿到 offer。
   */
  publish(plainSignalCode: string, retain = false): boolean {
    if (this.stopped) return false;
    const topic = this.currentTopic();
    let payload: Uint8Array;
    if (this.epochG != null) {
      const ts = Date.now();
      const key = deriveEpochKey(this.roomSecret, this.roomId, this.epochG);
      const body = JSON.stringify({ v: 3, g: this.epochG, from: this.selfId, ts, code: plainSignalCode });
      const sealed = sealEpochPayload(key, epochAad(this.roomId, this.epochG, this.selfId, ts), body);
      payload = utf8Encode(encodeEnvelopeV3({ v: 3, from: this.selfId, g: this.epochG, ts, sealed }));
    } else {
      const env: SignalEnvelope = {
        from: this.selfId,
        sealed: sealFrame(this.roomSecret, plainSignalCode),
        ts: Date.now()
      };
      payload = utf8Encode(encodeEnvelope(env));
    }
    const kind = plainSignalCode === SIG_CTRL_HELLO ? 'HELLO' : plainSignalCode.slice(0, 16) + '…';
    if (!this.client?.isReady) {
      // CONNECTING / 切换 broker 中：入 transport 层队列，跨节点切换不丢帧。
      this.queuedFrames.push({ topic, payload, retain });
      this.events.onDebug?.(`发布帧 ${kind}：transport 未就绪，入队等待`);
      return true;
    }
    this.events.onDebug?.(`发布帧 ${kind}：已发往 broker`);
    return this.client.publish(topic, payload, retain);
  }

  /** 连接就绪后把排队的帧按序投递。 */
  private flushQueue(): void {
    if (!this.client?.isReady || this.queuedFrames.length === 0) return;
    const frames = this.queuedFrames;
    this.queuedFrames = [];
    this.events.onDebug?.(`连接就绪，补发 ${frames.length} 条排队帧`);
    for (const f of frames) this.client.publish(f.topic, f.payload, f.retain);
  }

  /** C-N1：清空排队帧（sec 轮换前调用，杜绝旧密钥/topic 的排队帧被补发） */
  clearQueuedFrames(): void {
    this.queuedFrames.length = 0;
  }

  stop(): void {
    this.stopped = true;
    this.queuedFrames.length = 0;
    this.client?.close();
    this.client = null;
  }
}

/** 事件接口拆分声明（避免构造函数签名过长）。 */
interface SignalEnvelopeEvents extends TransportEvents {}

/**
 * ManualTransport：离线手动复制粘贴（现状）。实现同一接口便于上层统一调用。
 * publish 仅把码交回 UI 展示，由用户手动发给对端；receive 由 UI 调 feed。
 */
export class ManualTransport {
  constructor(private readonly onFrame: (code: string) => void) {}
  publish(code: string): void { /* UI 已在 setNetPhase 的 shareCode 展示，无需额外动作 */ }
  feed(code: string): void { this.onFrame(code); }
  stop(): void { /* no-op */ }
}
