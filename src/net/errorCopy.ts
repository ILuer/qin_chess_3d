/**
 * errorCopy.ts —— 用户可读错误三元组映射（T-05，纯逻辑 / 零 DOM / 零 three）
 *
 * 背景：此前 `main.ts` 多处把 `(e as Error).message` 原文直接 toast（英文/堆栈/内部标识），
 *       违反「用代码复杂度换用户体验的简单」：错误应翻译成「发生了什么 / 为什么 / 下一步做什么」。
 *
 * 输出契约 `UserError`：
 *   - title  一句话说清发生了什么（上屏）
 *   - detail 一句补充原因（上屏；未知码时取清洗后的业务原文，限长 80）
 *   - next   用户下一步动作（上屏）
 *   - canRetry 是否值得点「重连/重试」
 *   - tech   技术细节（仅 console/诊断，不直接上屏）
 */
export type UserErrorContext = 'connect' | 'reconnect' | 'preflight' | 'chat' | 'generic';

export interface UserErrorInput {
  /** SignalErrorCode 或其它错误码（大小写不敏感） */
  code?: string | null;
  /** 原始错误对象 / message 字符串（可缺省） */
  raw?: unknown;
  /** 语义场景（当前文案表对 connect/reconnect 同口径；保留给后续分场景微调） */
  ctx?: UserErrorContext;
}

export interface UserError {
  title: string;
  detail: string;
  next: string;
  canRetry: boolean;
  tech: string;
}

interface Copy {
  title: string;
  detail: string;
  next: string;
  canRetry: boolean;
}

/** 已知错误码 → 人话三元组（键 = SignalErrorCode，全量覆盖） */
const COPY_BY_CODE: Record<string, Copy> = {
  NO_WEBRTC: {
    title: '当前浏览器不支持联机',
    detail: '未检测到 WebRTC 能力',
    next: '请换用 Chrome / Edge 等现代浏览器，或先玩单机对局',
    canRetry: false
  },
  NO_IPV6: {
    title: '当前网络没有可用的 IPv6 地址',
    detail: '本版本仅支持 IPv6 直连',
    next: '请开启 IPv6 或换一个网络后再试',
    canRetry: true
  },
  ICE_FAILED: {
    title: '联机连接失败',
    detail: '双方网络未能建立直连',
    next: '请确认对方仍在线；点「重连」重试，或改用离线对局码 / 换一个网络',
    canRetry: true
  },
  SDP_FAILED: {
    title: '连接码无效或不兼容',
    detail: '对局码格式校验未通过',
    next: '请确认两端的码完整（从开头到结尾）后重新粘贴',
    canRetry: true
  },
  PEER_CLOSED: {
    title: '对方已离线',
    detail: '连接被对端关闭',
    next: '等对方重新上线后点「重连」，或让对方用新码重新加入',
    canRetry: true
  },
  INVALID_MESSAGE: {
    title: '收到的连接信息无效',
    detail: '对方发来的码不完整或已过期',
    next: '请让对方重新生成 / 重发一次，再粘贴整段码',
    canRetry: true
  },
  ILLEGAL_TRANSITION: {
    title: '联机状态不同步',
    detail: '当前步骤与对端状态不匹配',
    next: '点「重连」重新握手；仍失败请双方退出房间后重进',
    canRetry: true
  },
  DIVERGENCE: {
    title: '双方局面不一致',
    detail: '本地校验发现分叉，已停局',
    next: '请重开本局或重新加入房间，勿继续落子',
    canRetry: false
  }
};

/** 未知码 / 无码时的兜底话术 */
const FALLBACK: Copy = {
  title: '操作未完成',
  detail: '',
  next: '请检查网络与输入内容后重试；仍失败可改用「离线对局码」手动连接',
  canRetry: true
};

/** 同义别名（非 SignalErrorCode 但在别处流转的错误码）→ 复用已知文案 */
const ALIAS: Record<string, string> = {
  TIMEOUT: 'ICE_FAILED',
  CONNECT_FAILED: 'ICE_FAILED',
  CONNECTION_FAILED: 'ICE_FAILED',
  OFFLINE: 'PEER_CLOSED'
};

function rawMessageOf(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (raw instanceof Error) return String(raw.message || '');
  if (typeof raw === 'object' && 'message' in (raw as Record<string, unknown>)) {
    return String((raw as { message?: unknown }).message ?? '');
  }
  return '';
}

/** 清洗：折叠空白、截掉 ` at foo (` 之后的堆栈尾巴、限长 80 */
function sanitizeDetail(s: string): string {
  return s
    .replace(/\r?\n/g, ' ')
    .replace(/\s+at\s+\S+.*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * 把任意错误转成用户可读三元组 + 技术细节。
 * 规则：已知码优先；未知码用清洗后的原文作 detail（多为中文业务校验文案），否则用兜底。
 */
export function toUserError(input: UserErrorInput = {}): UserError {
  const codeRaw = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';
  const code = ALIAS[codeRaw] || codeRaw;
  const raw = rawMessageOf(input.raw);
  const clean = sanitizeDetail(raw);
  const tech = [codeRaw, raw].filter(Boolean).join(' | ');
  const hit = code ? COPY_BY_CODE[code] : undefined;
  if (hit) {
    return {
      title: hit.title,
      detail: hit.detail,
      next: hit.next,
      canRetry: hit.canRetry,
      tech: tech || hit.title
    };
  }
  return {
    title: FALLBACK.title,
    detail: clean || FALLBACK.detail,
    next: FALLBACK.next,
    canRetry: FALLBACK.canRetry,
    tech
  };
}
