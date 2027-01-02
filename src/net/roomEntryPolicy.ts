/**
 * roomEntryPolicy.ts —— 阶段 2a「入房 / QR / 预检胶水」纯决策（T-34）
 *
 * 把 main.ts 中 6 处胶水的判定逻辑外迁为纯函数：零 DOM / 零 three / 零 socket /
 * 零全局可变状态。副作用（netBegin / net.* 字段写入 / flipRuntime.applyRoomMode /
 * hud.showToast / hud.setQuickRoom / startSignalTransport / netSpectatorJoinRequest /
 * history.replaceState / encodeQr / qrToSvg / console.info）一律留在 main.ts 同名薄壳，
 * 严格逐字等价。
 *
 * 纪律：只 import net/core 纯模块；node 可直接断言（见 scripts/check-roomlink.mjs）。
 */

import {
  decodeRoomLink, decodeRoomCode, encodeRoomLink, encodeRoomShortLink, ROOM_LINK_VERSION,
  parseRoomQrText,
  type RoomLink, type RoomLinkRole
} from './roomLink.ts';
import type { PreflightCheck } from './preflight.ts';
import { DEFAULT_MODE_ID, isSupportedMode, type GameModeId } from '../core/defaultMode.ts';

// ── 1) 地址栏 hash → RoomLink ─────────────────────────────────────────────

/**
 * 从当前地址栏 hash 解析 RoomLink：完整链接(#qin=<json>)优先，再逐个 k=v
 * 用 decodeRoomCode 兜底（扫码紧凑码可能落在 #qin=Q1... 或 #code=Q1...）。
 * 调用方负责 window / typeof window 守卫。
 */
export function parseHashRoomLink(hash: string): RoomLink | null {
  const direct = decodeRoomLink(hash);
  if (direct) return direct;
  for (const part of hash.replace(/^#/, '').split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const v = part.slice(eq + 1);
    const code = decodeRoomCode(v);
    if (code) return code;
  }
  return null;
}

// ── 2) 点开房间链接的入房决策 ──────────────────────────────────────────────

export type RoomLinkEntryPlan =
  | { kind: 'reject-busy'; toastText: '已在联机对局中，请先离开再点开新房间链接'; life: 4 }
  | {
      kind: 'enter';
      role: RoomLinkRole;
      how: '公共信令房间' | '离线房间';
      toastText: string;
      toastKind: 'info';
      life: 4;
      startSignal: boolean;
      joinReady: boolean;
    };

/**
 * link.role 是「生成者期望接收方扮演的角色」：guest=对战、spectator=观战；
 * 收到链接者不可能是 host，故 host 链接一律派生 guest。
 */
export function planRoomLinkEntry(
  link: RoomLink,
  currentModeRole: RoomLinkRole | null | undefined
): RoomLinkEntryPlan {
  const role: RoomLinkRole = link.role === 'host' ? 'guest' : link.role;
  if (currentModeRole) {
    return { kind: 'reject-busy', toastText: '已在联机对局中，请先离开再点开新房间链接', life: 4 };
  }
  const how = link.sig ? '公共信令房间' : '离线房间';
  return {
    kind: 'enter',
    role,
    how,
    toastText: `已按链接进入${role === 'spectator' ? '观战' : '对战'}（${how}）`,
    toastKind: 'info',
    life: 4,
    startSignal: !!link.sig,
    joinReady: !link.sig && role === 'spectator'
  };
}

// ── 3) 扫码文本路由决策 ────────────────────────────────────────────────────

export type ScannedTextRoute =
  | { kind: 'invalid'; toastText: '未识别到本游戏的房间二维码，请对准房主分享的二维码重试'; life: 3.4 }
  | { kind: 'enter-room'; link: RoomLink }
  | { kind: 'attach'; link: RoomLink; target: 'guest' | 'spectator' }
  | { kind: 'reject-busy'; toastText: '已在联机对局中，请先离开当前对局再扫码加入'; life: 3.6 };

/**
 * 扫码成功回调的纯路由：
 *  - 文本非法 → invalid（提示对准房主二维码重试）；
 *  - 尚未选角色（idle）→ enter-room，等价「点开房间链接」；
 *  - 已选角色 → attach，由 attachRoomLinkToCurrent 判断能否接入当前会话。
 * parsed 可注入（main 薄壳首句已解析一次，避免重复解析，也便于坏输入注入断言）。
 */
export function planScannedTextRoute(
  text: string,
  modeRole: RoomLinkRole | null | undefined,
  parsed: RoomLink | null = parseRoomQrText(text)
): ScannedTextRoute {
  if (!parsed) {
    return {
      kind: 'invalid',
      toastText: '未识别到本游戏的房间二维码，请对准房主分享的二维码重试',
      life: 3.4
    };
  }
  if (!modeRole) return { kind: 'enter-room', link: parsed };
  return {
    kind: 'attach',
    link: parsed,
    target: parsed.role === 'spectator' ? 'spectator' : 'guest'
  };
}

/** attachRoomLinkToCurrent 拒绝时的统一忙碌提示（与 invalid 文案区分）。 */
export function scanAttachReject(): Extract<ScannedTextRoute, { kind: 'reject-busy' }> {
  return { kind: 'reject-busy', toastText: '已在联机对局中，请先离开当前对局再扫码加入', life: 3.6 };
}

// ── 4) 房主房间链接 payload 构造 ───────────────────────────────────────────

export interface RoomLinkPayloadFields {
  rid: string | null | undefined;
  sec: string | null | undefined;
  g: number;
  role: RoomLinkRole;
  sig?: string | null;
  /** 受支持的非默认玩法原样写入 mode；缺省/默认象棋不写，保持老链接字段等价（注册表驱动，不写死玩法）。 */
  mode?: GameModeId | null;
}

/** 仅负责 encodeRoomLink 构造与异常兜底；字段录制的 v/rid/sec/g/role/sig/mode 完全等价。 */
export function buildRoomLinkPayload(base: string, fields: RoomLinkPayloadFields): string | null {
  if (!fields.rid || !fields.sec) return null;
  try {
    // 🔴 sec v3：新建房间链接必须写当前链接版本（v2）——写 v:1 会让入房端按旧链接走 legacy 信令（epochG=null），
    //    与新端的 v3 局级 topic/密钥错配，表现为「建房后房客永远连不上」。
    const mode = fields.mode && fields.mode !== DEFAULT_MODE_ID && isSupportedMode(fields.mode) ? fields.mode : null;
    return encodeRoomLink(base, {
      v: ROOM_LINK_VERSION, rid: fields.rid, sec: fields.sec,
      g: fields.g, role: fields.role,
      ...(fields.sig ? { sig: fields.sig } : {}),
      ...(mode ? { mode } : {})
    });
  } catch (e) { return null; }
}

// ── 5) 快速房间面板状态决策 ────────────────────────────────────────────────

export interface QuickRoomPanelPlan {
  /** 二维码内容：首选短链（#qin=Q2...），自定义 sig 压不成短码则降级完整链接；无 link/坏 link 为 null。 */
  qrTarget: string | null;
  statusText: string;
  panelRole: 'spectator' | 'guest';
  quickEnabled: boolean;
}

/**
 * quickRoom 面板纯决策：短链目标 + 4 条 status 文案 + 角色 + 快捷房间开关。
 * base 由调用方从 link 的 origin+pathname 传入（本模块不碰 DOM）。
 */
export function planQuickRoomPanel(
  role: RoomLinkRole,
  quick: boolean,
  link: string | null,
  hasSignalTransport = false
): QuickRoomPanelPlan {
  let qrTarget: string | null = null;
  if (link) {
    const linkObj = decodeRoomLink(link);
    if (linkObj) {
      const base = link.split('#')[0] ?? '';
      qrTarget = encodeRoomShortLink(base, linkObj) ?? link;
    }
  }
  const isSpec = role === 'spectator';
  return {
    qrTarget,
    statusText: quick
      ? (isSpec ? '观战链接已生成：对方扫码/点链接即自动进入只读观战' : '公共信令已开启：对方扫码/点链接即自动连接')
      : (isSpec ? '离线观战链接：对方打开后把加入请求发给你，你贴回执即可观战' : '离线手动模式：对方扫码/点链接后仍需在浮层互贴对局码'),
    panelRole: isSpec ? 'spectator' : 'guest',
    quickEnabled: !hasSignalTransport
  };
}

// ── 6) 预检过期轮次守卫 ────────────────────────────────────────────────────

/** 仅最新一轮预检可刷新浮层，避免建房重测与入房检测交错。 */
export function shouldApplyPreflightResult(round: number, currentRound: number): boolean {
  return round === currentRound;
}

/** 逐项进度守卫：过期返回 null，最新一轮原样返回 checks。 */
export function planPreflightProgress(
  checks: readonly PreflightCheck[],
  round: number,
  currentRound: number
): readonly PreflightCheck[] | null {
  return shouldApplyPreflightResult(round, currentRound) ? checks : null;
}
