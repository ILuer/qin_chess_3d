/**
 * roomLink.ts —— 房间链接协议（点开即入房 / 扫码入房）
 *
 * 设计边界：
 *  - 链接只携带【会话坐标】：房间号、临时信令密钥、信令地址、局号、角色提示。
 *  - 绝不含 SDP 明文（SDP 走信令，且被 roomSecret 加密）；绝不含用户身份私钥/助记词。
 *  - 全部放在 URL #fragment：浏览器不会把 fragment 发给服务器/公共 broker，零泄漏。
 *
 * 与宪法对齐：
 *  - C4 零第三方：默认无 sig 时走离线手动换码；sig 仅可选公共信令，且不上传任何身份材料。
 *  - roomSecret 是每次建房的临时对称密钥（非用户长期私钥），仅在链接 fragment 与本地内存存在。
 *
 * 纪律：不 import three、不碰 DOM（base url 由调用方传入）；node 可直接断言。
 */

import { bytesToBase64Url, base64UrlToBytes, hexToBytes, concatBytes } from './bin.ts';
import { DEFAULT_MODE_ID, SUPPORTED_MODES, isSupportedMode, type GameModeId } from '../core/defaultMode.ts';

export const ROOM_LINK_VERSION = 2;
/** 旧版链接版本：仍可解析（新端以 legacy 模式跑信令/不强制帧签名），但新链接一律发 v2 */
export const ROOM_LINK_LEGACY_VERSION = 1;
/** fragment 参数名，避免与其它 hash 路由冲突。 */
export const ROOM_LINK_HASH_KEY = 'qin';

/**
 * 公共信令地址短码：二维码用单字节代替长 wss URL（v5 容量内）。
 *
 * 🔴 顺序即紧凑码索引（sigCode = idx+1）：新节点只能【追加到末尾】，
 * 保证旧房间码的 e/c/h（1/2/3）映射不变，历史二维码仍可解析。
 * 候选清单见 signalTransport.DEFAULT_BROKERS（国内节点优先）；此处仅收录
 * 有稳定短码的节点，房主建房时由 serviceProbe 测速选出最快者写入 sig。
 */
export const SIGNAL_CODES: Record<string, string> = {
  e: 'wss://broker.emqx.io:8084/mqtt',
  c: 'wss://broker-cn.emqx.io:8084/mqtt',
  h: 'wss://broker.hivemq.com:8884/mqtt',
  b: 'wss://broker.codenow.cn:8084/mqtt',       // 国内匿名节点（Bmob，保留旧短码兼容）
  w: 'wss://mqtt.eclipseprojects.io:443/mqtt'   // 443 端口：严格防火墙网络穿透兜底
};
/** 紧凑码前缀（扫码用，避与完整链接混淆）。 */
export const ROOM_CODE_PREFIX = 'Q1';
/** v2 紧凑码前缀（v=2 链接）：旧端 Q1 解码器按版本字节拒收并提示刷新 */
export const ROOM_CODE_PREFIX_V2 = 'Q2';

export type RoomLinkRole = 'host' | 'guest' | 'spectator';

export interface RoomLink {
  v: number;
  rid: string;          // 房间号：32 hex
  sec: string;          // 会话临时密钥：base64url 32B（信令帧 AES-GCM key）
  g: number;            // gameIndex
  role: RoomLinkRole;   // 生成者期望接收方扮演的角色（host 分享给观众 → spectator）
  nick?: string;        // 房主昵称（展示用，可选）
  /** 可选信令地址（wss://...）；缺省表示走离线手动换码。 */
  sig?: string;
  /** 房间级玩法契约（迷阵新增）；缺省/老链接一律按 'xiangqi' 兼容。 */
  mode?: GameModeId;
}

type RandomSource = (len: number) => Uint8Array;
const defaultRandom: RandomSource = (len) => {
  const b = new Uint8Array(len);
  (globalThis.crypto as Crypto).getRandomValues(b);
  return b;
};

/** 生成 32B 会话临时密钥（base64url）。 */
export function createRoomSecret(rnd: RandomSource = defaultRandom): string {
  return bytesToBase64Url(rnd(32));
}

function isRid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
}
function isRole(v: unknown): v is RoomLinkRole {
  return v === 'host' || v === 'guest' || v === 'spectator';
}

/** R-14：真正用于建连的信令地址只允许白名单节点（与 CSP connect-src / DEFAULT_BROKERS 同源） */
export function isAllowedSignalUrl(sig: unknown): sig is string {
  return typeof sig === 'string' && Object.values(SIGNAL_CODES).includes(sig);
}

/** 严格校验 RoomLink 字段；坏数据返回 null，绝不静默透传。 */
export function normalizeRoomLink(raw: unknown): RoomLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== ROOM_LINK_VERSION && r.v !== ROOM_LINK_LEGACY_VERSION) return null;
  if (!isRid(r.rid)) return null;
  if (typeof r.sec !== 'string') return null;
  try {
    if (base64UrlToBytes(r.sec).length !== 32) return null;
  } catch (e) { return null; }
  if (!Number.isInteger(r.g) || (r.g as number) < 1) return null;
  if (!isRole(r.role)) return null;
  const nick = typeof r.nick === 'string' ? r.nick.slice(0, 24) : undefined;
  let sig: string | undefined;
  if (typeof r.sig === 'string' && /^wss:\/\/[^\s]+$/i.test(r.sig)) sig = r.sig.slice(0, 512);
  let mode: GameModeId | undefined;
  if (typeof r.mode === 'string' && r.mode !== DEFAULT_MODE_ID && isSupportedMode(r.mode)) mode = r.mode;
  return {
    v: r.v as number, rid: r.rid, sec: r.sec, g: r.g as number, role: r.role,
    ...(nick ? { nick } : {}), ...(sig ? { sig } : {}), ...(mode ? { mode } : {})
  };
}

/** 把 RoomLink 编码进 URL 的 #qin=<base64url(json)>；baseUrl 可含已有 hash（会被替换）。 */
export function encodeRoomLink(baseUrl: string, link: RoomLink): string {
  const clean = normalizeRoomLink(link);
  if (!clean) throw new Error('房间链接字段非法');
  const json = JSON.stringify(clean);
  const payload = bytesToBase64Url(new TextEncoder().encode(json));
  const cleanBase = String(baseUrl || '').split('#')[0];
  return `${cleanBase}#${ROOM_LINK_HASH_KEY}=${payload}`;
}

/** 从 URL（或纯 fragment）解析 RoomLink；无 / 坏 → null。 */
export function decodeRoomLink(url: string): RoomLink | null {
  const s = String(url || '');
  const hashIdx = s.indexOf('#');
  const frag = hashIdx >= 0 ? s.slice(hashIdx + 1) : s;
  const prefix = ROOM_LINK_HASH_KEY + '=';
  let payload: string | null = null;
  for (const part of frag.split('&')) {
    if (part.startsWith(prefix)) { payload = part.slice(prefix.length); break; }
  }
  if (!payload) return null;
  try {
    const json = new TextDecoder().decode(base64UrlToBytes(payload));
    return normalizeRoomLink(JSON.parse(json));
  } catch (e) { return null; }
}

/** 仅取出房间号（对任意房间链接），便于 UI 快速展示；坏链接返回 null。 */
export function roomIdFromLink(url: string): string | null {
  return decodeRoomLink(url)?.rid ?? null;
}

// —— 紧凑码（扫码用）：把 RoomLink 压进 ~72 字符，落在 QR v5 容量内 ——
// 布局(52B)：[ver:1][rid:16][sec:32][g:1][role:1][sigCode:1]
// 可选第 53B：modeCode（0=象棋/缺省，1=迷阵）；老码 52B 仍按象棋解析。
// sigCode: 0=无, 1..N=SIGNAL_CODES 的键序, 255=不支持自定义（自定义地址请用完整链接）

const SIG_CODES_ORDER = Object.keys(SIGNAL_CODES); // ['e','c','h']
const ROLE_CODES: RoomLinkRole[] = ['host', 'guest', 'spectator'];

/**
 * 紧凑码 mode 槽位（注册表驱动，北极星①）：
 *  - 索引 0 保留给默认玩法（不落字节）；
 *  - 其余槽位按 SUPPORTED_MODES 的入列顺序占 1..N（内建 'flip' 恒为 1，与历史 53B 紧凑码一致）；
 *  - 新玩法经 registerSupportedMode 登记后自动获得下一个槽位，无需改本文件。
 */
function modeCodeTable(): GameModeId[] {
  return SUPPORTED_MODES.filter(m => m !== DEFAULT_MODE_ID);
}
function modeCodeOf(mode: GameModeId | undefined): number {
  if (!mode || mode === DEFAULT_MODE_ID) return 0;
  const i = modeCodeTable().indexOf(mode);
  return i >= 0 && i < 255 ? i + 1 : -1;   // -1 = 未注册/槽位溢出，不得进紧凑码
}
function modeFromCode(code: number): GameModeId | undefined {
  if (code === 0) return undefined;
  return modeCodeTable()[code - 1];
}

/**
 * 编码为扫码紧凑码。nick 与自定义 sig 不进二维码（昵称展示用可省，自定义地址走完整链接）。
 * @returns Q1<base64url> 或 null（自定义 sig / 字段非法）
 */
export function encodeRoomCode(link: RoomLink): string | null {
  const clean = normalizeRoomLink(link);
  if (!clean) return null;
  // 自定义 wss（非已知短码）不进紧凑码
  let sigCode = 0;
  if (clean.sig) {
    const idx = SIG_CODES_ORDER.findIndex(k => SIGNAL_CODES[k] === clean.sig);
    if (idx < 0) return null;
    sigCode = idx + 1;
  }
  const roleIdx = ROLE_CODES.indexOf(clean.role);
  const modeIdx = clean.mode && clean.mode !== DEFAULT_MODE_ID ? modeCodeOf(clean.mode) : 0;
  if (modeIdx < 0) return null; // 未注册玩法不得进紧凑码
  const body = concatBytes(
    new Uint8Array([ROOM_LINK_VERSION]),
    hexToBytes(clean.rid),
    base64UrlToBytes(clean.sec),
    new Uint8Array([clean.g, roleIdx, sigCode]),
    modeIdx > 0 ? new Uint8Array([modeIdx]) : new Uint8Array(0)
  );
  return ROOM_CODE_PREFIX_V2 + bytesToBase64Url(body);
}

/** 解码扫码紧凑码；格式/校验非法一律返回 null。 */
export function decodeRoomCode(code: string): RoomLink | null {
  const s = String(code || '').trim();
  const prefix = s.startsWith(ROOM_CODE_PREFIX_V2) ? ROOM_CODE_PREFIX_V2 : (s.startsWith(ROOM_CODE_PREFIX) ? ROOM_CODE_PREFIX : null);
  if (!prefix) return null;
  try {
    const body = base64UrlToBytes(s.slice(prefix.length));
    if (body.length !== 52 && body.length !== 53) return null; // 1+16+32+1+1+1 [+1 mode]
    let p = 0;
    const ver = body[p++]!;
    const wantVer = prefix === ROOM_CODE_PREFIX_V2 ? ROOM_LINK_VERSION : ROOM_LINK_LEGACY_VERSION;
    if (ver !== wantVer) return null;
    const ridBytes = body.subarray(p, p + 16); p += 16;
    const rid = Array.from(ridBytes).map(b => b.toString(16).padStart(2, '0')).join('');
    const sec = bytesToBase64Url(body.subarray(p, p + 32)); p += 32;
    const g = body[p++]!;
    const roleIdx = body[p++]!;
    const sigCode = body[p++]!;
    const modeIdx = body.length === 53 ? body[p++]! : 0;
    if (g < 1 || !ROLE_CODES[roleIdx]) return null;
    if (sigCode >= 1 + SIG_CODES_ORDER.length) return null;
    const decodedMode = modeFromCode(modeIdx);
    if (modeIdx !== 0 && !decodedMode) return null;
    return normalizeRoomLink({
      v: ver, rid, sec, g, role: ROLE_CODES[roleIdx]!,
      ...(sigCode > 0 ? { sig: SIGNAL_CODES[SIG_CODES_ORDER[sigCode - 1]!] } : {}),
      ...(decodedMode ? { mode: decodedMode } : {})
    });
  } catch (e) { return null; }
}

/**
 * 扫码结果解析：把摄像头/图片识别出的文本还原为 RoomLink。
 * 兼容四类输入：
 *   - 完整房间链接（#qin=<base64url(json)>，可带其它 query/hash）
 *   - 扫码短链（#qin=Q1<紧凑码>）
 *   - 裸 fragment（qin=Q1...）与裸紧凑码（Q1...）
 * 非本协议 / 坏数据一律 null（调用方提示「未识别到本游戏的房间二维码」）。
 */
export function parseRoomQrText(raw: string): RoomLink | null {
  const s = String(raw || '').trim();
  if (!s || s.length > 4096) return null;
  const direct = decodeRoomLink(s);
  if (direct) return direct;
  // 短链 / 裸 fragment：在任意位置找 qin=Q1... 或独立出现的 Q1...
  const hashIdx = s.indexOf('#');
  const frag = hashIdx >= 0 ? s.slice(hashIdx + 1) : s;
  for (const part of frag.split('&')) {
    const eq = part.indexOf('=');
    const val = (eq >= 0 ? part.slice(eq + 1) : part).trim();
    if (val.startsWith(ROOM_CODE_PREFIX) || val.startsWith(ROOM_CODE_PREFIX_V2)) {
      const code = decodeRoomCode(val);
      if (code) return code;
    }
  }
  return null;
}

/** 把紧凑码还原成可点开的完整链接（baseUrl 由调用方给当前站点根）。 */
export function roomCodeToLink(code: string, baseUrl: string): string | null {
  const link = decodeRoomCode(code);
  if (!link) return null;
  return encodeRoomLink(baseUrl, link);
}

/**
 * 扫码专用短链：把紧凑码直接放进 #qin=，得到一个「可点开即入房」的真实 URL。
 *
 * 与 encodeRoomLink（完整 JSON 放 fragment，约 285 字符）的区别：短链约 105 字符，
 * 能落进 QR v6，且不牺牲可点开性。currentRoomLink() 支持解析 #qin=Q1...（紧凑码兜底分支）。
 * 自定义 sig 无法压成短码时返回 null，调用方降级用完整链接。
 */
export function encodeRoomShortLink(baseUrl: string, link: RoomLink): string | null {
  const code = encodeRoomCode(link);
  if (!code) return null;
  const cleanBase = String(baseUrl || '').split('#')[0];
  if (!cleanBase) return null;
  return `${cleanBase}#${ROOM_LINK_HASH_KEY}=${code}`;
}
