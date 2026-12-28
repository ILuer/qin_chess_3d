/**
 * netPhaseView.ts —— T-42 联机阶段视图表纯模块（ui 层）
 *
 * 职责：把 hud.ts 中 T-004 / T-005 的「阶段 → 视图」纯函数模型原样外迁，
 *       行为、文案、注释与 null 语义逐字等价；hud.ts 只做 import + re-export。
 * 边界：零 DOM / 零 three，仅类型与常量；不 import main.ts / flipRuntime.ts / hud.ts。
 */

// ---------------------------------------------------------------------------
// T-004 / T-005：联机阶段视图模型（纯函数，无 DOM）
// ---------------------------------------------------------------------------
// 为什么抽成纯视图模型：握手期间 label / 主按钮 / 码文本 / 状态文字必须原子同步，
// 历史 bug 正是各处只改其中一项。把「阶段→视图」收敛到一张表，setNetPhase 只做落盘。
// T-005：码的生成/复制/粘贴全部收进浮层；发码区与贴码区由同一阶段原子驱动。

export const NET_PHASES = [
  'idle',
  'host-input',
  'host-code-ready',
  'host-await-peer',
  'host-await-join',
  'host-join-answer-ready',
  'guest-await-input',
  'spectator-await-invite',
  'spectator-join-ready',
  'spectator-answer-accepted',
  'guest-code-ready',
  'signal-connecting',
  'connecting',
  'connected',
  'disconnected',
  'failed'
] as const;

export type NetPhase = typeof NET_PHASES[number];

/**
 * 房主生成对局码后必须进入的下一阶段（死状态机修复的唯一真源）。
 * 旧实现停在 host-code-ready（只读 + 复制），对方码没有可贴的入口；
 * main.netOffer 与单测都引用本常量，避免两处各写一遍再漂移。
 */
export const HOST_AFTER_OFFER_PHASE: NetPhase = 'host-await-peer';

export interface NetPhaseCtx {
  /** 贴码输入框内容；null/undefined = 保留用户当前输入，不覆写。 */
  code?: string | null;
  /** 发给对方的码文本；null/undefined = 保留当前展示。 */
  shareCode?: string | null;
  /** 附加状态前缀（局号 / 座位 / 胜场），阶段自身的状态词由阶段表提供。 */
  detail?: string;
}

export interface NetPhaseView {
  label: string;          // ① 贴码输入框 label
  buttonText: string;     // ② 单一主按钮文案
  buttonAction: string;   // 主按钮派发的语义动作（'' 表示不可点）
  buttonDisabled: boolean;
  code: string | null;    // ③ 贴码框内容；null = 保留现状
  codeVisible: boolean;
  codeEditable: boolean;
  placeholder: string;
  status: string;         // ④ 状态文字
  seatsVisible: boolean;  // 连上后显示昵称/座位/胜场
  rolesVisible: boolean;  // 仅 idle 显示三角色选择
  /** 发码区：把这段发给对方（只读文本 + 复制） */
  shareLabel: string;
  shareCode: string | null;
  shareVisible: boolean;
  copyText: string;
  copyVisible: boolean;
  /** 码浮层在本阶段是否自动弹出 */
  modalVisible: boolean;
  /**
   * 「重新打开对局码」按钮是否可见（独立真源，与 modalVisible 解耦）。
   * 语义：本阶段浮层内承载了用户可能想再看一次的「对局码/发码内容」才显示。
   * 🔴 二维码在常驻联机面板，不属于浮层内容，因此不进这个判断——
   *   绝不能让「关浮层」把二维码或它的重开入口一起带走（历史 UX 事故根因）。
   */
  reopenVisible: boolean;
}

type PhaseBase = Omit<NetPhaseView, 'code' | 'shareCode' | 'status'> & { statusWord: string };

export const NET_PHASE_TABLE: Record<NetPhase, PhaseBase> = {
  idle: {
    label: '对局码', buttonText: '生成对局码', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '未选择角色',
    seatsVisible: false, rolesVisible: true,
    shareLabel: '把这段发给对方', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    modalVisible: false, reopenVisible: false
  },
  'host-input': {
    label: '对局码', buttonText: '生成对局码', buttonAction: 'offer', buttonDisabled: false,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '准备生成对局码',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    // host-input 只是「正在出码」过渡态：自动 netOffer 期间不叠开对局码浮层，出码后由 host-await-peer 打开。
    modalVisible: false, reopenVisible: false
  },
  'host-code-ready': {
    label: '把这段发给对方', buttonText: '复制发给对方', buttonAction: 'copy', buttonDisabled: false,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '对局码已生成，发给对方',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: true, copyText: '复制发给对方', copyVisible: false,
    modalVisible: true, reopenVisible: true
  },
  'host-await-peer': {
    label: '把对方发来的贴到这里', buttonText: '确认连接', buttonAction: 'connect', buttonDisabled: false,
    codeVisible: true, codeEditable: true, placeholder: '把对方发来的贴到这里', statusWord: '已发出确认，等待连接',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: true, copyText: '复制发给对方', copyVisible: true,
    modalVisible: true, reopenVisible: true
  },
  'host-await-join': {
    label: '把观众发来的加入请求贴到这里', buttonText: '生成回执', buttonAction: 'join', buttonDisabled: false,
    codeVisible: true, codeEditable: true, placeholder: '把观众发来的加入请求贴到这里', statusWord: '等待观众加入请求',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '房间邀请码（可群发）', shareVisible: true, copyText: '复制邀请码', copyVisible: true,
    modalVisible: true, reopenVisible: true
  },
  'host-join-answer-ready': {
    label: '把下一位观众的加入请求贴到这里', buttonText: '生成下一位回执', buttonAction: 'join', buttonDisabled: false,
    codeVisible: true, codeEditable: true, placeholder: '把下一位观众的加入请求贴到这里',
    statusWord: '回执已生成并发回；可继续贴下一位加入请求',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段回执发回该观众', shareVisible: true, copyText: '复制回执', copyVisible: true,
    modalVisible: true, reopenVisible: true
  },
  'guest-await-input': {
    label: '把对方发来的贴到这里', buttonText: '加入对局', buttonAction: 'answer', buttonDisabled: false,
    codeVisible: true, codeEditable: true, placeholder: '把对方发来的贴到这里', statusWord: '等待粘贴对局码',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    modalVisible: true, reopenVisible: true
  },
  'spectator-await-invite': {
    label: '把房主发来的房间邀请码贴到这里', buttonText: '生成加入请求', buttonAction: 'answer', buttonDisabled: false,
    codeVisible: true, codeEditable: true, placeholder: '把房主发来的房间邀请码贴到这里', statusWord: '等待粘贴房间邀请码',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发回房主', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    modalVisible: true, reopenVisible: true
  },
  'guest-code-ready': {
    label: '把这段发给对方', buttonText: '复制发给对方', buttonAction: 'copy', buttonDisabled: false,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '对局码已生成，发给对方',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: true, copyText: '复制发给对方', copyVisible: false,
    modalVisible: true, reopenVisible: true
  },
  'spectator-join-ready': {
    label: '把房主回复的回执贴到这里', buttonText: '确认回执', buttonAction: 'connect', buttonDisabled: false,
    codeVisible: true, codeEditable: true, placeholder: '把房主回复的回执贴到这里',
    statusWord: '加入请求已生成并发回；收到回执后贴回此处即可观战',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段加入请求发回房主', shareVisible: true, copyText: '复制加入请求', copyVisible: true,
    modalVisible: true, reopenVisible: true
  },
  'spectator-answer-accepted': {
    label: '房主回执已确认', buttonText: '', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '已确认回执，等待连接',
    seatsVisible: false, rolesVisible: false,
    shareLabel: '把这段发回房主', shareVisible: false, copyText: '复制加入请求', copyVisible: false,
    modalVisible: false, reopenVisible: false
  },
  /** 公共信令自动握手中：不需要任何手动贴码，浮层不弹输入码框。 */
  'signal-connecting': {
    label: '正在自动连接', buttonText: '', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '信令已连接，正在自动连接对方（等待直连握手完成）…',
    seatsVisible: true, rolesVisible: false,
    shareLabel: '', shareVisible: false, copyText: '', copyVisible: false,
    modalVisible: false, reopenVisible: false
  },
  /** SDP 已交换、等待 ICE/DataChannel 真正连通：不得提前显示「已连接」。 */
  connecting: {
    label: '正在建立直连', buttonText: '', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '对局码已确认，正在建立直连（等待 P2P 连通）…',
    seatsVisible: true, rolesVisible: false,
    shareLabel: '', shareVisible: false, copyText: '', copyVisible: false,
    modalVisible: false, reopenVisible: false
  },
  connected: {
    label: '对局信息', buttonText: '已连接', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '已连接',
    seatsVisible: true, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    modalVisible: false, reopenVisible: false
  },
  disconnected: {
    label: '对局信息', buttonText: '已断线', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '已断线（可点「重连」重走握手）',
    seatsVisible: true, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    modalVisible: false, reopenVisible: false
  },
  /** ICE/握手失败导致停局：明确与「对方离线」区分，保留重连入口。 */
  failed: {
    label: '对局信息', buttonText: '已停局', buttonAction: '', buttonDisabled: true,
    codeVisible: false, codeEditable: false, placeholder: '', statusWord: '连接失败已停局（可点「重连」重试）',
    seatsVisible: true, rolesVisible: false,
    shareLabel: '把这段发给对方', shareVisible: false, copyText: '复制发给对方', copyVisible: false,
    modalVisible: false, reopenVisible: false
  }
};

/** 阶段 → 视图的唯一映射；setNetPhase 与单测都只认它。 */
export function computeNetPhaseView(phase: NetPhase, ctx: NetPhaseCtx = {}): NetPhaseView {
  const base = NET_PHASE_TABLE[phase] || NET_PHASE_TABLE.idle;
  const { statusWord, ...view } = base;
  const detail = ctx.detail ? `${ctx.detail} · ` : '';
  return {
    ...view,
    code: ctx.code == null ? null : String(ctx.code),
    shareCode: ctx.shareCode == null ? null : String(ctx.shareCode),
    status: `${detail}${statusWord}`
  };
}
