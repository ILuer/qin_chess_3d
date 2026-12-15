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
} from './bin.js';
import { MqttClient, type MqttSocket } from './mqtt.js';

/** 默认公共 broker 顺序（cn 优先，国内可达性最好）。 */
export const DEFAULT_BROKERS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt'
] as const;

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
  onStatus?: (status: 'connecting' | 'connected' | 'fallback' | 'failed') => void;
}

/**
 * 公共信令传输：连接 broker、订阅房间 topic、密封发布 / 解封接收。
 * 多 broker 回退：当前 broker 连接失败时切下一个，全失败则 onStatus('failed') 由上层回退手动码。
 */
export class MqttSignalTransport {
  private client: MqttClient | null = null;
  private brokerIdx = 0;
  private stopped = false;
  private readonly selfId: string;

  constructor(
    private readonly roomId: string,
    private readonly roomSecret: string,
    role: string,
    private readonly events: SignalEnvelopeEvents,
    private readonly socketFactory: (url: string) => MqttSocket,
    private readonly brokers: readonly string[] = DEFAULT_BROKERS
  ) {
    this.selfId = clientNonce(roomId, role);
  }

  get self(): string { return this.selfId; }

  start(): void {
    this.stopped = false;
    this.brokerIdx = 0;
    this.events.onStatus?.('connecting');
    this.tryBroker();
  }

  private tryBroker(): void {
    if (this.stopped) return;
    const url = this.brokers[this.brokerIdx];
    if (!url) { this.events.onStatus?.('failed'); return; }
    const topic = roomTopic(this.roomId);
    const socket = this.socketFactory(url);
    this.client = new MqttClient({
      socket,
      clientId: 'qin-' + this.selfId + '-' + Math.floor(Math.random() * 1e6),
      onStatus: (status) => {
        if (status === 'open') {
          this.events.onStatus?.(this.brokerIdx === 0 ? 'connected' : 'fallback');
        } else if (status === 'error' || status === 'closed') {
          if (!this.stopped) {
            this.client?.close();
            this.brokerIdx++;
            this.tryBroker();
          }
        }
      },
      onPublish: (t, payload) => {
        if (t !== topic) return;
        const env = decodeEnvelope(utf8Decode(payload));
        if (!env || env.from === this.selfId) return; // 忽略自己发的（broker 回环）
        try { this.events.onFrame(openFrame(this.roomSecret, env.sealed)); }
        catch (e) { /* 坏帧/错密钥丢弃，绝不把脏 SDP 交给上层 */ }
      }
    });
    this.client.subscribe(topic);
  }

  /** 发布一条信令码（内部密封）；返回是否成功投递到本地客户端。 */
  publish(plainSignalCode: string): boolean {
    if (!this.client || this.stopped) return false;
    const env: SignalEnvelope = {
      from: this.selfId,
      sealed: sealFrame(this.roomSecret, plainSignalCode),
      ts: Date.now()
    };
    this.client.publish(roomTopic(this.roomId), utf8Encode(encodeEnvelope(env)));
    return true;
  }

  stop(): void {
    this.stopped = true;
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
