/**
 * mqtt.ts —— 最小 MQTT 3.1.1 over WebSocket 客户端（仅房间信令所需子集）
 *
 * 为什么手写：宪法 C4 零第三方运行时依赖。MQTT 的 CONNECT/PUBLISH/SUBSCRIBE
 * 报文格式简单，这里只实现 QoS 0 发布/订阅 + PING 保活，约 200 行、纯逻辑可测。
 *
 * 纪律：协议编解码为纯函数（node 可断言）；socket 经接口注入，不 import three、不碰 DOM。
 * 帧内容由上层（signalTransport）用房间密钥加密后传入——broker 只见密文。
 */

import { utf8Encode, utf8Decode, concatBytes } from './bin.ts';

export const MQTT_VERSION = 4; // 3.1.1
/** R-05：单报文上限 64KB（信令码远小于此值；协议允许的 256MB 长度字段绝不照单全收） */
export const MQTT_MAX_PACKET = 64 * 1024;
/** R-05：入站拼包缓冲上限（超限即断开重连，杜绝无限 concat 内存增长） */
export const MQTT_MAX_INBOUND = 128 * 1024;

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

/**
 * CONNECT：clientId + keepalive；无用户名密码（匿名公共 broker）。
 *
 * MQTT 3.1.1 §3.1：Payload 必须含 Client Identifier。曾因 `client` 只计算未拼接，
 * 公共 broker 收到缺 payload 的 CONNECT 直接断链——表现为所有节点都"不可用"。
 */
export function encodeConnect(clientId: string, keepaliveSec = 30): Uint8Array {
  const protocol = encodeString('MQTT'); // 可变头：协议名
  const client = encodeString(clientId.slice(0, 100) || 'qin'); // payload：客户端标识（必填）
  const variable = concatBytes(
    protocol,
    new Uint8Array([MQTT_VERSION, 0x02]), // 协议级别 4 + clean session 标志
    new Uint8Array([(keepaliveSec >>> 8) & 0xff, keepaliveSec & 0xff]), // keepalive 2 字节
    client // ← 必须拼入 payload，否则 broker 拒绝连接
  );
  return concatBytes(new Uint8Array([0x10]), encodeRemainingLength(variable.length), variable);
}

/** SUBSCRIBE：topic，QoS 0，packetId=1。 */
export function encodeSubscribe(topic: string): Uint8Array {
  const variable = concatBytes(new Uint8Array([0x00, 0x01]), encodeString(topic), new Uint8Array([0x00]));
  return concatBytes(new Uint8Array([0x82]), encodeRemainingLength(variable.length), variable);
}

/**
 * PUBLISH QoS0：topic + payload。retain=1 让 broker 保留该 topic 最后一条，
 * 后来的订阅者（点链接较慢的客人）订阅时立即收到 —— 解决「offer 早于订阅发出」的竞态。
 */
export function encodePublish(topic: string, payload: Uint8Array, retain = false): Uint8Array {
  const variable = concatBytes(encodeString(topic), payload);
  return concatBytes(new Uint8Array([retain ? 0x31 : 0x30]), encodeRemainingLength(variable.length), variable);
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
  // R-05：超过上限的报文视为非法（调用方须断开，不得等待 256MB）
  if (remain > MQTT_MAX_PACKET) return null;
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
  /** socket CONNECTING 超时（ms），超时视为该 broker 失败以触发切换。 */
  connectTimeoutMs?: number;
  /** 发出 CONNECT 后等待 CONNACK 超时（ms）。 */
  connackTimeoutMs?: number;
  onPublish?: (topic: string, payload: Uint8Array) => void;
  onStatus?: (status: 'open' | 'closed' | 'error') => void;
  /** 可选诊断回调：输出连接握手的关键事件。协议层不碰 console，由 transport 注入并加 broker 前缀。 */
  onDebug?: (event: string) => void;
}

/**
 * 极简 MQTT 客户端：连接后自动 SUBSCRIBE 指定 topic，收 PUBLISH 回调。
 *
 * 连接建立以 CONNACK(returnCode=0) 为准，不是 socket open —— MQTT 3.1.1 要求
 * SUBSCRIBE/PUBLISH 必须等 CONNACK 之后，提前发会被公共 broker 直接断链。
 */
export class MqttClient {
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private subscribed = false;
  private topic = '';
  private closed = false;
  /** WebSocket 只在 OPEN 后才能 send；CONNECTING 期间任何 send 都会抛 InvalidStateError。 */
  private ready = false;
  /** CONNACK 已确认（returnCode=0）；只有此时才可订阅/发布。 */
  private authorized = false;
  /** CONNECTING 期间上层发出的 PUBLISH 先排队，CONNACK 后按序补发（否则 host 的 offer 会丢）。 */
  private pending: Uint8Array[] = [];
  /** 真实 WebSocket 失败会先 error 后 close；只上报一次，避免上层切两次 broker。 */
  private statusReported = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private connackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opt: MqttClientOptions) {
    // socket 卡在 CONNECTING（防火墙静默丢包）时 error/close 都不会来 —— 必须有超时兜底，
    // 否则上层永远停在第一个 broker，表现为"一直连不上、不切备用"。
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (!this.ready && !this.closed) {
        this.opt.onDebug?.('WS CONNECTING 超时（socket 卡在握手，未 open）');
        this.fail('error');
      }
    }, opt.connectTimeoutMs ?? 10000);
    opt.socket.onOpen(() => {
      if (this.connectTimer != null) { clearTimeout(this.connectTimer); this.connectTimer = null; }
      this.ready = true;
      this.opt.onDebug?.('WS OPEN → 发 CONNECT');
      this.opt.socket.send(encodeConnect(opt.clientId, opt.keepaliveSec ?? 30));
      // 等 CONNACK 才订阅/补发；connackTimer 防止 broker 收到非法 CONNECT 后静默不回。
      this.connackTimer = setTimeout(() => {
        this.connackTimer = null;
        if (!this.authorized && !this.closed) {
          this.opt.onDebug?.('CONNACK 超时（broker 收 CONNECT 后未回）');
          this.fail('error');
        }
      }, opt.connackTimeoutMs ?? 8000);
    });
    opt.socket.onMessage((data) => this.onData(data));
    opt.socket.onClose(() => {
      this.opt.onDebug?.('WS CLOSE' + (this.authorized ? '' : '（握手未完成）'));
      this.ready = false;
      this.authorized = false;
      this.closed = true;
      this.stopTimers();
      if (!this.statusReported) { this.statusReported = true; this.opt.onStatus?.('closed'); }
    });
    opt.socket.onError(() => { this.opt.onDebug?.('WS ERROR'); this.fail('error'); });
  }

  private fail(status: 'error'): void {
    if (this.statusReported) return;
    this.statusReported = true;
    this.closed = true;
    this.stopTimers();
    this.opt.onStatus?.(status);
  }

  /** 设置订阅 topic：CONNACK 后立刻发 SUBSCRIBE；之前只记录，由授权回调补发。 */
  subscribe(topic: string): void {
    this.topic = topic;
    this.subscribed = true;
    if (!this.closed && this.authorized && this.ready) this.opt.socket.send(encodeSubscribe(topic));
  }

  /** 发布：CONNACK 后直发；之前排队等授权后补发；已关闭返回 false。 */
  publish(topic: string, payload: Uint8Array, retain = false): boolean {
    if (this.closed) return false;
    const pkt = encodePublish(topic, payload, retain);
    if (!this.authorized || !this.ready) { this.pending.push(pkt); return true; }
    this.opt.socket.send(pkt);
    return true;
  }

  get isSubscribed(): boolean { return this.subscribed; }
  /** 已完成 MQTT 握手且未被关闭；上层据此决定是否真正投递帧。 */
  get isReady(): boolean { return this.authorized && this.ready && !this.closed; }

  close(): void {
    this.closed = true;
    this.stopTimers();
    try { this.opt.socket.send(encodeDisconnect()); } catch (e) { /* 静默 */ }
    this.opt.socket.close();
  }

  private stopTimers(): void {
    this.stopPing();
    if (this.connectTimer != null) { clearTimeout(this.connectTimer); this.connectTimer = null; }
    if (this.connackTimer != null) { clearTimeout(this.connackTimer); this.connackTimer = null; }
  }

  private stopPing(): void {
    if (this.pingTimer != null) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  /** CONNACK 确认：先发 SUBSCRIBE、再补发队列，最后上报 open（顺序颠倒 broker 会丢帧）。 */
  private onConnack(returnCode: number): void {
    if (this.connackTimer != null) { clearTimeout(this.connackTimer); this.connackTimer = null; }
    if (returnCode !== 0) { // 非 0 = broker 拒绝（bad clientId/acl 等）
      this.opt.onDebug?.(`CONNACK 拒绝 rc=${returnCode}`);
      this.fail('error'); return;
    }
    this.opt.onDebug?.('CONNACK OK → 发 SUBSCRIBE');
    this.authorized = true;
    if (this.topic) this.opt.socket.send(encodeSubscribe(this.topic));
    for (const pkt of this.pending) this.opt.socket.send(pkt);
    this.pending.length = 0;
    this.opt.onStatus?.('open');
    const ka = (this.opt.keepaliveSec ?? 30) * 1000;
    this.pingTimer = setInterval(() => {
      if (!this.closed && this.ready) this.opt.socket.send(encodePingReq());
    }, Math.max(5000, ka * 0.7));
  }

  private onData(data: Uint8Array): void {
    if (this.closed) return;
    // R-05：入站缓冲与单帧长度有界；超限直接判失败断开（不 concat 巨型 buffer）
    const rl = this.buf.length === 0 ? decodeRemainingLength(data, 1) : null;
    if (data.length > MQTT_MAX_PACKET || this.buf.length + data.length > MQTT_MAX_INBOUND
      || (rl && rl[0] > MQTT_MAX_PACKET)) {
      this.opt.onDebug?.('入站报文超限，断开该 broker');
      this.fail('error');
      try { this.opt.socket.close(); } catch (e) { /* 已断开 */ }
      return;
    }
    this.buf = concatBytes(this.buf, data);
    let parsed;
    while ((parsed = decodePacket(this.buf))) {
      this.buf = this.buf.subarray(parsed.total);
      const p = parsed.packet;
      if (p.type === 'connack') this.onConnack(p.returnCode);
      else if (p.type === 'publish') this.opt.onPublish?.(p.topic, p.payload);
      // SUBACK / PINGRESP 无需上层处理。
    }
    // 头部声明的剩余长度超限：decodePacket 返回 null 不消费；持续堆积则在此断开
    if (this.buf.length > 0 && this.buf.length + 2 > MQTT_MAX_PACKET) {
      const head = decodeRemainingLength(this.buf, 1);
      if (!head || head[0] > MQTT_MAX_PACKET) {
        this.opt.onDebug?.('入站报文头超限，断开该 broker');
        this.fail('error');
        try { this.opt.socket.close(); } catch (e) { /* 已断开 */ }
      }
    }
  }
}
