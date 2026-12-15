/**
 * mqtt.ts —— 最小 MQTT 3.1.1 over WebSocket 客户端（仅房间信令所需子集）
 *
 * 为什么手写：宪法 C4 零第三方运行时依赖。MQTT 的 CONNECT/PUBLISH/SUBSCRIBE
 * 报文格式简单，这里只实现 QoS 0 发布/订阅 + PING 保活，约 200 行、纯逻辑可测。
 *
 * 纪律：协议编解码为纯函数（node 可断言）；socket 经接口注入，不 import three、不碰 DOM。
 * 帧内容由上层（signalTransport）用房间密钥加密后传入——broker 只见密文。
 */

import { utf8Encode, utf8Decode, concatBytes } from './bin.js';

export const MQTT_VERSION = 4; // 3.1.1

// —— 变长剩余长度编码（MQTT 1–4 字节）——

export function encodeRemainingLength(len: number): Uint8Array {
  if (!Number.isInteger(len) || len < 0 || len > 268435455) throw new Error('剩余长度非法');
  const out: number[] = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return new Uint8Array(out);
}

/** 从字节流解析剩余长度；返回 [value, consumedBytes]，不完整返回 null。 */
export function decodeRemainingLength(bytes: Uint8Array, offset = 0): [number, number] | null {
  let mul = 1, value = 0, i = 0;
  for (; i < 4; i++) {
    const b = bytes[offset + i];
    if (b === undefined) return null;
    value += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [value, i + 1];
    mul *= 128;
  }
  return null;
}

function encodeString(s: string): Uint8Array {
  const bytes = utf8Encode(s);
  const len = new Uint8Array([(bytes.length >>> 8) & 0xff, bytes.length & 0xff]);
  return concatBytes(len, bytes);
}

// —— 报文构造（纯函数）——

/** CONNECT：clientId + keepalive；无用户名密码（匿名公共 broker）。 */
export function encodeConnect(clientId: string, keepaliveSec = 30): Uint8Array {
  const protocol = encodeString('MQTT');
  const client = encodeString(clientId.slice(0, 100) || 'qin');
  const variable = concatBytes(
    protocol,
    new Uint8Array([MQTT_VERSION, 0x02, 0x00]), // clean session
    new Uint8Array([(keepaliveSec >>> 8) & 0xff, keepaliveSec & 0xff])
  );
  return concatBytes(new Uint8Array([0x10]), encodeRemainingLength(variable.length), variable);
}

/** SUBSCRIBE：topic，QoS 0，packetId=1。 */
export function encodeSubscribe(topic: string): Uint8Array {
  const variable = concatBytes(new Uint8Array([0x00, 0x01]), encodeString(topic), new Uint8Array([0x00]));
  return concatBytes(new Uint8Array([0x82]), encodeRemainingLength(variable.length), variable);
}

/** PUBLISH QoS0：topic + payload。 */
export function encodePublish(topic: string, payload: Uint8Array): Uint8Array {
  const variable = concatBytes(encodeString(topic), payload);
  return concatBytes(new Uint8Array([0x30]), encodeRemainingLength(variable.length), variable);
}

/** PINGREQ。 */
export function encodePingReq(): Uint8Array { return new Uint8Array([0xc0, 0x00]); }
/** DISCONNECT。 */
export function encodeDisconnect(): Uint8Array { return new Uint8Array([0xe0, 0x00]); }

export type MqttPacket =
  | { type: 'connack'; returnCode: number }
  | { type: 'suback'; packetId: number; returnCodes: number[] }
  | { type: 'publish'; topic: string; payload: Uint8Array }
  | { type: 'pingresp' }
  | { type: 'unknown'; typeByte: number };

/** 解析一个完整报文；数据不完整返回 null（等待更多字节）。 */
export function decodePacket(bytes: Uint8Array, offset = 0): { packet: MqttPacket; total: number } | null {
  const typeByte = bytes[offset];
  if (typeByte === undefined) return null;
  const rl = decodeRemainingLength(bytes, offset + 1);
  if (!rl) return null;
  const [remain, rlLen] = rl;
  const payloadStart = offset + 1 + rlLen;
  const end = payloadStart + remain;
  if (bytes.length < end) return null;
  const body = bytes.subarray(payloadStart, end);
  const total = end - offset;
  const type = typeByte >>> 4;
  if (type === 2) { // CONNACK: [flags, returnCode]
    return { packet: { type: 'connack', returnCode: body[1] ?? 1 }, total };
  }
  if (type === 9) { // SUBACK: [packetId hi, lo, returnCodes...]
    const packetId = ((body[0] ?? 0) << 8) | (body[1] ?? 0);
    return { packet: { type: 'suback', packetId, returnCodes: Array.from(body.subarray(2)) }, total };
  }
  if (type === 3) { // PUBLISH
    if (body.length < 2) return null;
    const tlen = ((body[0] ?? 0) << 8) | (body[1] ?? 1);
    if (body.length < 2 + tlen) return null;
    const topic = utf8Decode(body.subarray(2, 2 + tlen));
    return { packet: { type: 'publish', topic, payload: body.subarray(2 + tlen) }, total };
  }
  if (type === 13) return { packet: { type: 'pingresp' }, total };
  return { packet: { type: 'unknown', typeByte }, total };
}

// —— 传输接口与客户端 ——

export interface MqttSocket {
  send(data: Uint8Array): void;
  close(): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: Uint8Array) => void): void;
  onClose(cb: () => void): void;
  onError(cb: (err: unknown) => void): void;
}

export interface MqttClientOptions {
  socket: MqttSocket;
  clientId: string;
  keepaliveSec?: number;
  onPublish?: (topic: string, payload: Uint8Array) => void;
  onStatus?: (status: 'open' | 'closed' | 'error') => void;
}

/** 极简 MQTT 客户端：连接后自动 SUBSCRIBE 指定 topic，收 PUBLISH 回调。 */
export class MqttClient {
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private subscribed = false;
  private topic = '';
  private closed = false;
  /** WebSocket 只在 OPEN 后才能 send；CONNECTING 期间任何 send 都会抛 InvalidStateError。 */
  private ready = false;
  /** CONNECTING 期间上层发出的 PUBLISH 先排队，OPEN 后按序补发（否则 host 的 offer 会丢）。 */
  private pending: Uint8Array[] = [];
  /** 真实 WebSocket 失败会先 error 后 close；只上报一次，避免上层切两次 broker。 */
  private statusReported = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opt: MqttClientOptions) {
    opt.socket.onOpen(() => {
      this.ready = true;
      // 先发握手报文，再上报 open：上层 onStatus('open') 会补发排队的信令帧，
      // 若顺序颠倒，PUBLISH 会跑到 CONNECT/SUBSCRIBE 之前，broker 会丢弃。
      this.opt.socket.send(encodeConnect(opt.clientId, opt.keepaliveSec ?? 30));
      if (this.topic) this.opt.socket.send(encodeSubscribe(this.topic));
      for (const pkt of this.pending) this.opt.socket.send(pkt);
      this.pending.length = 0;
      this.opt.onStatus?.('open');
      const ka = (opt.keepaliveSec ?? 30) * 1000;
      this.pingTimer = setInterval(() => {
        if (!this.closed && this.ready) this.opt.socket.send(encodePingReq());
      }, Math.max(5000, ka * 0.7));
    });
    opt.socket.onMessage((data) => this.onData(data));
    opt.socket.onClose(() => {
      this.ready = false;
      this.closed = true;
      this.stopPing();
      if (!this.statusReported) { this.statusReported = true; this.opt.onStatus?.('closed'); }
    });
    opt.socket.onError(() => {
      if (!this.statusReported) { this.statusReported = true; this.opt.onStatus?.('error'); }
    });
  }

  /** 设置订阅 topic：OPEN 后立刻发 SUBSCRIBE；CONNECTING 时只记录，由 onOpen 补发。 */
  subscribe(topic: string): void {
    this.topic = topic;
    if (!this.closed && this.ready) this.opt.socket.send(encodeSubscribe(topic));
    this.subscribed = true;
  }

  /** 发布：OPEN 后直发；CONNECTING 时排队等 onOpen 补发；已关闭返回 false。 */
  publish(topic: string, payload: Uint8Array): boolean {
    if (this.closed) return false;
    const pkt = encodePublish(topic, payload);
    if (!this.ready) { this.pending.push(pkt); return true; }
    this.opt.socket.send(pkt);
    return true;
  }

  get isSubscribed(): boolean { return this.subscribed; }
  /** socket 已 OPEN 且未关闭；上层据此决定是否能真正投递帧（跨 broker 切换需要）。 */
  get isReady(): boolean { return this.ready && !this.closed; }

  close(): void {
    this.closed = true;
    this.stopPing();
    try { this.opt.socket.send(encodeDisconnect()); } catch (e) { /* 静默 */ }
    this.opt.socket.close();
  }

  private stopPing(): void {
    if (this.pingTimer != null) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private onData(data: Uint8Array): void {
    this.buf = concatBytes(this.buf, data);
    let parsed;
    while ((parsed = decodePacket(this.buf))) {
      this.buf = this.buf.subarray(parsed.total);
      const p = parsed.packet;
      if (p.type === 'publish') this.opt.onPublish?.(p.topic, p.payload);
      // CONNACK / SUBACK / PINGRESP 无需上层处理（错误码仅记录，连接建立以 socket open 为准）
    }
  }
}
