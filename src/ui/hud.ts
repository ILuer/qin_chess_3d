/**
 * hud.js —— DOM 层界面：回合指示 / 将军横幅 / 走子记录 / 吃子陈列 /
 *            toast / 结束面板 / 帮助面板 / 加载进度
 *
 * 所有 DOM 查询都做空值保护：即使某个节点缺失也不会让游戏崩溃。
 * class / id 命名严格遵循契约第 5 节与 index.html。
 */

import {
  RED, BLACK, SIDE_NAMES, PIECE_NAMES, PALETTE, TIMING, PT
} from '../core/constants.ts';
import { base64UrlToBytes } from '../net/bin.ts';
import {
  downmixResampleToInt16, encodeMuLawPcm, muLawToFloat32,
  VOICE_SAMPLE_RATE, VOICE_MAX_MS
} from '../voiceClip.ts';
import { announce, trapFocus, type FocusTrapHandle } from './a11y.ts';

const $ = (sel: string, root: Document = document): any => root.querySelector(sel);
const $$ = (sel: string, root: Document = document): any[] => Array.from(root.querySelectorAll(sel));

/** 规则速查（Windex：一句话说清每个子怎么走） */
export const RULE_CHEATSHEET = [
  ['帥 / 將', '九宫内每次走一步直线，不能出九宫；双方将帅不可在同一纵线上直接照面（白脸将）。'],
  ['仕 / 士', '九宫内每次走一步斜线，不能出九宫。'],
  ['相 / 象', '走"田"字（斜走两格），田字中心有子则被"塞象眼"，且永远不可过河。'],
  ['馬', '走"日"字，若移动方向的相邻格有子则被"蹩马腿"，此方向不可走。'],
  ['俥 / 車', '直线任意步，路径上不能有任何棋子。'],
  ['炮 / 砲', '不吃子时走法同车；吃子时中间必须**恰好隔一个棋子**（炮架）。'],
  ['兵 / 卒', '过河前只能向前一步；过河后可向前或左右横走一步；任何时候都不能后退。']
];

/** 陷棋规则速查：短句直白，按玩法切换 */
export const FLIP_RULE_CHEATSHEET = [
  ['开局', '4×8 全暗，翻棋才定身份，翻棋占一回合。'],
  ['走法', '帅横竖 1 格；士/相/马斜 1 格；兵横竖 1 格；车/炮非吃子仅横竖 1 格。'],
  ['吃子', '帅吃 8 邻敌明棋；车越空/暗吃第一枚明棋；炮隔第一枚明棋吃第二枚。暗棋不挡路、不作炮架。'],
  ['压暗', '明棋可压暗棋；先移走上方明棋才能翻下层。'],
  ['悔棋', '只退到最近一次翻棋后；翻棋不可撤回。'],
  ['胜负', '无明棋可战或无合法动作即溃散判负。']
];

/** 快捷键说明 */
export const SHORTCUTS = [
  ['R', '复位视角'],
  ['F', '翻转红黑视角'],
  ['Space', '俯视 / 斜视切换'],
  ['U 或 Ctrl+Z', '悔棋'],
  ['M', '音效开关'],
  ['N', '重新开局'],
  ['T', '棋盘居中 / 棋子居中（跟随相机开关）'],
  ['?', '打开 / 关闭本帮助'],
  ['Esc', '取消当前选择 / 关闭浮层']
];

/** L2：复盘模式快捷键（docs/design/review-export-design.md §5.6，追加到帮助面板） */
export const REVIEW_SHORTCUTS = [
  ['← / →', '复盘：上一 / 下一步'],
  ['Shift+← / Shift+→ 或 Home / End', '复盘：跳到开始 / 结尾'],
  ['Space', '复盘：自动播放 开 / 关'],
  ['Esc', '复盘：退出复盘']
];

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

const NET_PHASE_TABLE: Record<NetPhase, PhaseBase> = {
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

export class HUD {
  opts: Record<string, any>;
  loadingScreen: any;
  loadingFill: any;
  loadingText: any;
  loadingError: any;
  hud: any;
  turnIndicator: any;
  turnSwatch: any;
  turnLabel: any;
  turnMeta: any;
  checkBanner: any;
  moveLog: any;
  moveLogList: any;
  moveLogEmpty: any;
  moveLogCollapse: any;
  btnReview: any;
  btnExport: any;
  exportPanel: any;
  btnExportClose: any;
  tabUcci: any;
  tabChinese: any;
  exportUcciPre: any;
  exportChinesePre: any;
  btnCopy: any;
  btnDownload: any;
  reviewBar: any;
  reviewCursor: any;
  rvFirst: any;
  rvPrev: any;
  rvNext: any;
  rvLast: any;
  rvPlay: any;
  rvInterval: any;
  rvExit: any;
  btnReviewGameOver: any;
  _exportTab: string;
  capturedRed: any;
  capturedBlack: any;
  toastContainer: any;
  netPreflight: any;    // 联机前置网络检测浮层（隐性，不挡点击）
  pfItems: any;
  pfSummary: any;
  _pfTimer: ReturnType<typeof setTimeout> | null;
  gameOver: any;
  gameOverTitle: any;
  gameOverDetail: any;
  gameOverStats: any;
  btnAgain: any;
  helpPanel: any;
  helpToggle: any;
  helpContent: any;
  /** 帮助面板当前玩法：切换玩法时规则内容随之切换 */
  ruleMode: 'xiangqi' | 'flip' = 'xiangqi';
  helpClose: any;
  helpBackdrop: any;
  /** T-002 联机面板：昵称/状态/座位一律 textContent 写入，禁 innerHTML。 */
  netPanel: any;
  netRoles: any;        // 三个 .net-role 角色按钮
  netRolesBox: any;     // 角色选择容器（仅 idle 显示）
  btnNetScan: any;      // 「加入对局」右侧的扫码按钮
  qrScanModal: any;     // 扫码加入浮层
  qrScanBackdrop: any;
  qrScanVideo: any;
  qrScanHint: any;
  btnQrScanClose: any;
  btnQrScanSwitch: any;
  btnQrScanManual: any;
  _qrScanCtl: { stop: () => void; switchCamera: () => void } | null = null;
  // T-04：role="dialog" 浮层焦点圈定句柄（打开 trapFocus / 关闭 release 归还焦点）
  _a11yNetModal: FocusTrapHandle | null = null;
  _a11yUndo: FocusTrapHandle | null = null;
  _a11yQr: FocusTrapHandle | null = null;
  netNickname: any;
  netCodeField: any;    // code 输入框那一 .net-field 容器（含 label）
  netCodeLabel: any;    // ① label 文案
  netCode: any;
  netStatus: any;
  netSeats: any;
  btnNetPrimary: any;   // ② 阶段化单一主按钮（action 由 data-net-action 决定）
  btnNetLeave: any;
  btnNetClose: any;
  btnNetReconnect: any;     // T-003：断线重连入口
  btnNetSpectator: any;     // T-003：host 生成观战码
  btnNetNext: any;          // T-003：终局面板「开下一局」（仅 host 可见）
  gameOverNext: any;        // T-003：「下一局由 X 执红先走」
  // —— T-IM：身份 + 聊天抽屉 ——
  imIdentityBadge: any;
  imTabChat: any;
  imTabId: any;
  imPaneChat: any;
  imPaneId: any;
  imIdTitle: any;
  imIdDesc: any;
  imIdPrimaryRow: any;
  imMnemonicTitle: any;
  imMnemonicWarn: any;
  imMnemonicCopyRow: any;
  imMnemonicCopy: any;
  imMnemonicAckRow: any;
  imMnemonicAck: any;
  imMnemonicCancel: any;
  imVaultPinRow: any;
  _identityShort: string | null = null;
  _vaultState: { has: boolean; kdf: 'prf' | 'pin' | null; unlocked: boolean; uidShort: string | null } | null = null;
  _mnemonicMode: 'create' | 'restore' | null = null;
  _pendingMnemonic = '';
  imIdGenerate: any;
  imIdRestore: any;
  imMnemonicBox: any;
  imMnemonicText: any;
  imMnemonicInput: any;
  imMnemonicConfirm: any;
  imMnemonicRemember: any;
  imVaultBox: any;
  imVaultStatus: any;
  imVaultPin: any;
  imVaultUnlock: any;
  imVaultRemember: any;
  imVaultForget: any;
  imChatToggle: any;
  imChatList: any;
  imChatInput: any;
  imChatSend: any;
  imChatQuick: any;
  imChatSas: any;
  imChatSasConfirm: any;
  imChatCount: any;
  imDock: any;
  imDockToggle: any;
  imDockHead: any;
  danmakuLayer: any;
  imBubble: any;
  imBubbleCount: any;
  quickSay: any;
  quickSayChips: any;
  quickSayMic: any;
  imChatMic: any;
  _chatPhrases: ReadonlyArray<string> = [];
  // —— 语音消息（按住说话 / 接收自动播放 / 弹幕喇叭状态）——
  _voiceAllowed = true;
  _voiceRecorder: any = null;
  _voiceStream: any = null;
  _voiceChunks: Blob[] = [];
  _voiceStartAt = 0;
  _voiceRecording = false;
  _voiceDiscard = false;    // pointercancel 取消本次录音：不发送
  _voiceTimer: ReturnType<typeof setTimeout> | null = null;
  _voiceCtx: AudioContext | null = null;
  _voiceSource: AudioBufferSourceNode | null = null;
  _voicePlayingKey: string | null = null;
  _voiceMsgs: Map<string, any> = new Map();
  _chatEnabled = false;
  _chatReason = '';
  danmakuToggle: any;
  imChatReason: any;
  gameoverChat: any;
  gameoverChatLog: any;
  gameoverChatInput: any;
  gameoverChatSend: any;
  gameoverChatReason: any;
  _imUnread: number;
  _bubbleDragged: boolean;                      // 气泡刚被拖拽：抑制随后的 click 误展开
  _bubbleAnchor: { x: number; y: number } | null; // 气泡逻辑左上角坐标；脱离 display 状态，供面板锚定
  _imSeatMap: Record<string, 'red' | 'black' | 'spectator'>;  // from(role) → 绝对阵营
  _imDanmakuOn: boolean;
  _netPrimaryDisabledByPhase: boolean; // setNetBusy(false) 时据此恢复，不覆盖阶段禁用态
  /** T-005：码交互浮层（发码/贴码/复制全在此闭环，主面板只留昵称与交互入口） */
  netModal: any;
  netModalBackdrop: any;
  netModalStatus: any;
  netShareField: any;
  netShareLabel: any;
  netShareCode: any;
  btnNetCopy: any;
  btnNetModalClose: any;
  btnNetModalReopen: any;
  // 快速房间（公共信令 / 离线二维码）
  netQuick: any;
  btnNetQuick: any;
  btnNetOfflineCode: any;
  netSignalSelect: any;      // 信令服务下拉（简称+实时质量，按质量排序）
  btnNetSignalProbe: any;    // 重新测速
  netSignalHint: any;        // 测速时间 / 降级提示
  netQrBox: any;
  netQrImg: any;
  netQrHint: any;
  netLinkField: any;
  netLink: any;
  btnNetLinkCopy: any;
  btnNetShare: any;
  netRoomRole: any;          // 邀请类型切换条（对战 / 观战）
  btnNetRoomGuest: any;
  btnNetRoomSpectator: any;
  _netModalPhase: NetPhase | null;  // 阶段切换时重置「已关闭」，同一阶段内尊重用户关闭
  _netModalDismissed: boolean;
  _roomRole: 'guest' | 'spectator' = 'guest';  // 当前分享的邀请类型（与 main.showQuickRoomPanel 同步）
  /** T-008 悔棋确认浮层：只做语义回调，昵称等信息一律 textContent 写入。 */
  undoRequest: any;
  undoRequestBackdrop: any;
  undoRequestInfo: any;
  btnUndoAccept: any;
  btnUndoReject: any;
  _undoDecision: { onAccept: () => void, onReject: () => void } | null;
  _toasts: Array<{ el: HTMLElement, timer: ReturnType<typeof setTimeout> }>;
  _timerStart: number;
  _timerRunning: boolean;
  _timerEl: HTMLElement | null = null;
  _timerText: string = '';
  _lastTurnSide: string | null;

  constructor(opts: Record<string, any> = {}) {
    this.opts = opts;

    // —— 加载 ——
    this.loadingScreen = $('#loading-screen');
    this.loadingFill = $('#loading-screen .loading-fill');
    this.loadingText = $('#loading-screen .loading-text');
    this.loadingError = $('#loading-screen .loading-error');

    // —— HUD ——
    this.hud = $('#hud');
    this.turnIndicator = $('.turn-indicator');
    this.turnSwatch = $('.turn-indicator .turn-swatch');
    this.turnLabel = $('.turn-indicator .turn-label');
    this.turnMeta = $('.turn-indicator .turn-meta');
    this.checkBanner = $('.check-banner');

    // —— 走子记录 ——
    this.moveLog = $('#move-log');
    this.moveLogList = $('.move-log-list');
    this.moveLogEmpty = $('.move-log-empty');
    this.moveLogCollapse = $('.move-log-collapse');   // UI-FIX-123：可折叠（移动端不遮棋盘）

    // —— L2 复盘 / 导出 ——
    this.btnReview = $('#btn-review');
    this.btnExport = $('#btn-export');
    this.exportPanel = $('#export-panel');
    this.btnExportClose = $('#btn-export-close');
    this.tabUcci = $('#tab-ucci');
    this.tabChinese = $('#tab-chinese');
    this.exportUcciPre = $('#export-ucci');
    this.exportChinesePre = $('#export-chinese');
    this.btnCopy = $('#btn-copy');
    this.btnDownload = $('#btn-download');
    this.reviewBar = $('#review-bar');
    this.reviewCursor = $('#rv-cursor');
    this.rvFirst = $('#rv-first');
    this.rvPrev = $('#rv-prev');
    this.rvNext = $('#rv-next');
    this.rvLast = $('#rv-last');
    this.rvPlay = $('#rv-play');
    this.rvInterval = $('#rv-interval');
    this.rvExit = $('#rv-exit');
    this.btnReviewGameOver = $('#btn-review-gameover');
    this._exportTab = 'ucci';

    // —— 吃子陈列 ——
    this.capturedRed = $('.captured-red');
    this.capturedBlack = $('.captured-black');

    // —— toast ——
    this.toastContainer = $('#toast-container');

    // —— 联机前置网络检测浮层 ——
    this.netPreflight = $('#net-preflight');
    this.pfItems = $('#pf-items');
    this.pfSummary = $('#pf-summary');

    // —— 结束面板 ——
    this.gameOver = $('#game-over');
    this.gameOverTitle = $('.game-over-title');
    this.gameOverDetail = $('.game-over-detail');
    this.gameOverStats = $('.game-over-stats');
    this.btnAgain = $('#btn-again');

    // —— 帮助 ——
    this.helpPanel = $('.help-panel');
    this.helpToggle = $('.help-toggle');
    this.helpContent = $('.help-content');
    this.helpClose = $('.help-close');        // UI-FIX-123：规则浮层关闭按钮
    this.helpBackdrop = $('.help-backdrop');  // UI-FIX-123：点击遮罩关闭

    // —— T-002 联机面板 ——
    this.netPanel = $('#net-panel');
    this.netRoles = Array.from(document.querySelectorAll('.net-role'));
    this.netRolesBox = $('#net-roles');
    this.btnNetScan = $('#btn-net-scan');
    this.qrScanModal = $('#qr-scan-modal');
    this.qrScanBackdrop = $('#qr-scan-backdrop');
    this.qrScanVideo = $('#qr-scan-video');
    this.qrScanHint = $('#qr-scan-hint');
    this.btnQrScanClose = $('#btn-qr-scan-close');
    this.btnQrScanSwitch = $('#btn-qr-scan-switch');
    this.btnQrScanManual = $('#btn-qr-scan-manual');
    this.netNickname = $('#net-nickname');
    this.netCodeField = $('#net-code-field');
    this.netCodeLabel = $('#net-code-label');
    this.netCode = $('#net-code');
    this.netStatus = $('#net-status');
    this.netSeats = $('#net-seats');
    this.btnNetPrimary = $('#btn-net-primary');
    this.btnNetLeave = $('#btn-net-leave');
    this.btnNetClose = $('#btn-net-close');
    this.btnNetReconnect = $('#btn-net-reconnect');
    this.btnNetSpectator = $('#btn-net-spectator');
    this.btnNetNext = $('#btn-net-next');
    this.gameOverNext = $('.game-over-next');

    // —— T-IM：身份 + 聊天抽屉 ——
    this.imIdentityBadge = $('#im-identity-badge');
    this.imTabChat = $('#im-tab-chat');
    this.imTabId = $('#im-tab-id');
    this.imPaneChat = $('#im-pane-chat');
    this.imPaneId = $('#im-pane-id');
    this.imIdTitle = $('#im-id-title');
    this.imIdDesc = $('#im-id-desc');
    this.imIdPrimaryRow = $('#im-id-primary-row');
    this.imMnemonicTitle = $('#im-mnemonic-title');
    this.imMnemonicWarn = $('#im-mnemonic-warn');
    this.imMnemonicCopyRow = $('#im-mnemonic-copy-row');
    this.imMnemonicCopy = $('#im-mnemonic-copy');
    this.imMnemonicAckRow = $('#im-mnemonic-ack-row');
    this.imMnemonicAck = $('#im-mnemonic-ack');
    this.imMnemonicCancel = $('#im-mnemonic-cancel');
    this.imVaultPinRow = $('#im-vault-pin-row');
    this.imIdGenerate = $('#im-id-generate');
    this.imIdRestore = $('#im-id-restore');
    this.imMnemonicBox = $('#im-mnemonic-box');
    this.imMnemonicText = $('#im-mnemonic-text');
    this.imMnemonicInput = $('#im-mnemonic-input');
    this.imMnemonicConfirm = $('#im-mnemonic-confirm');
    this.imMnemonicRemember = $('#im-mnemonic-remember');
    this.imVaultBox = $('#im-vault-box');
    this.imVaultStatus = $('#im-vault-status');
    this.imVaultPin = $('#im-vault-pin');
    this.imVaultUnlock = $('#im-vault-unlock');
    this.imVaultRemember = $('#im-vault-remember');
    this.imVaultForget = $('#im-vault-forget');
    this.imChatToggle = document.querySelector('.im-chat');
    this.imChatList = $('#im-chat-log');
    this.imChatQuick = $('#im-chat-quick');
    this.imChatInput = $('#im-chat-input');
    this.imChatSend = $('#im-chat-send');
    this.imChatSas = $('#im-sas');
    this.imChatSasConfirm = $('#im-sas-confirm');
    this.imChatCount = $('#im-chat-count');
    // —— 停靠面板 / 弹幕 / 手机气泡 / 终局内嵌聊天 ——
    this.imDock = $('#im-dock');
    this.imDockHead = $('.im-dock-head');
    this.imDockToggle = $('#im-dock-toggle');
    this.danmakuLayer = $('#danmaku-layer');
    this.imBubble = $('#im-bubble');
    this.imBubbleCount = $('#im-bubble-count');
    this.quickSay = $('#quick-say');
    this.quickSayChips = $('#quick-say-chips');
    this.quickSayMic = $('#quick-say-mic');
    this.imChatMic = $('#im-chat-mic');
    this.danmakuToggle = $('#im-danmaku-toggle');
    this.imChatReason = $('#im-chat-reason');
    this.gameoverChat = $('#gameover-chat');
    this.gameoverChatLog = $('#gameover-chat-log');
    this.gameoverChatInput = $('#gameover-chat-input');
    this.gameoverChatSend = $('#gameover-chat-send');
    this.gameoverChatReason = $('#gameover-chat-reason');
    this._imUnread = 0;
    this._bubbleDragged = false;
    this._bubbleAnchor = null;
    this._imSeatMap = { host: 'red', guest: 'black', spectator: 'spectator' };
    // reduced-motion 时强制关弹幕，尊重系统无障碍设置。
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    let saved: string | null = null;
    try { saved = typeof localStorage !== 'undefined' ? localStorage.getItem('qin-danmaku-on') : null; } catch (e) { /* 隐私模式降级 */ }
    this._imDanmakuOn = reduced ? false : saved !== '0';
    if (this.danmakuToggle) {
      this.danmakuToggle.textContent = this._imDanmakuOn ? '弹幕 开' : '弹幕 关';
      this.danmakuToggle.setAttribute('aria-pressed', this._imDanmakuOn ? 'true' : 'false');
    }
    this.wireIMEvents();

    // —— T-005：码交互浮层 ——
    this.netModal = $('#net-code-modal');
    this.netModalBackdrop = $('#net-code-modal-backdrop');
    this.netModalStatus = $('#net-modal-status');
    this.netShareField = $('#net-share-field');
    this.netShareLabel = $('#net-share-label');
    this.netShareCode = $('#net-share-code');
    this.btnNetCopy = $('#btn-net-copy');
    this.btnNetModalClose = $('#btn-net-modal-close');
    this.btnNetModalReopen = $('#btn-net-modal-reopen');
    this.netQuick = $('#net-quick');
    this.btnNetQuick = $('#btn-net-quick');
    this.btnNetOfflineCode = $('#btn-net-offline-code');
    this.netSignalSelect = $('#net-signal-select');
    this.btnNetSignalProbe = $('#btn-net-signal-probe');
    this.netSignalHint = $('#net-signal-hint');
    this.netQrBox = $('#net-qr-box');
    this.netQrImg = $('#net-qr-img');
    this.netQrHint = $('#net-qr-hint');
    this.netLinkField = $('#net-link-field');
    this.netLink = $('#net-link');
    this.btnNetLinkCopy = $('#btn-net-link-copy');
    this.btnNetShare = $('#btn-net-share');
    this.netRoomRole = $('#net-room-role');
    this.btnNetRoomGuest = $('#btn-net-room-guest');
    this.btnNetRoomSpectator = $('#btn-net-room-spectator');
    this._netModalPhase = null;
    this._netModalDismissed = false;

    // —— T-008：悔棋确认浮层 ——
    this.undoRequest = $('#undo-request-modal');
    this.undoRequestBackdrop = $('#undo-request-backdrop');
    this.undoRequestInfo = $('#undo-request-info');
    this.btnUndoAccept = $('#btn-undo-accept');
    this.btnUndoReject = $('#btn-undo-reject');
    this._undoDecision = null;

    this._netPrimaryDisabledByPhase = false;
    this._toasts = [];
    this._pfTimer = null;
    this._timerStart = 0;
    this._timerRunning = false;
    this._lastTurnSide = null;

    this._bind();
    this.renderHelp();
    // 移动端默认折叠对局记录，避免遮挡核心棋盘（UI-FIX-123）
    if (typeof matchMedia === 'function' && matchMedia('(max-width: 768px)').matches) {
      this.toggleMoveLog(true);
    }
  }

  _bind(): void {
    if (this.helpToggle) {
      this.helpToggle.addEventListener('click', () => this.toggleHelp());
    }
    if (this.helpClose) {
      this.helpClose.addEventListener('click', () => this.toggleHelp(false));
    }
    if (this.helpBackdrop) {
      this.helpBackdrop.addEventListener('click', () => this.toggleHelp(false));
    }
    if (this.moveLogCollapse) {
      this.moveLogCollapse.addEventListener('click', () => this.toggleMoveLog());
    }
    if (this.btnAgain) {
      this.btnAgain.addEventListener('click', () => {
        this.hideGameOver();
        if (this.opts.onRestart) this.opts.onRestart();
      });
    }
    const closeBtn = $('#game-over .game-over-close');
    if (closeBtn) closeBtn.addEventListener('click', () => this.hideGameOver());

    if (this.moveLogList) {
      this.moveLogList.addEventListener('click', (ev: Event) => {
        const cell = (ev.target as HTMLElement).closest('[data-move-index]') as HTMLElement | null;
        if (!cell) return;
        const idx = Number(cell.dataset.moveIndex);
        if (Number.isNaN(idx) || idx < 0) return;
        if (this.opts.onPreviewMove) this.opts.onPreviewMove(idx);
      });
      // L2：双击着法 → 进入复盘到该步（或复盘内跳转）
      this.moveLogList.addEventListener('dblclick', (ev: Event) => {
        const cell = (ev.target as HTMLElement).closest('[data-move-index]') as HTMLElement | null;
        if (!cell) return;
        const idx = Number(cell.dataset.moveIndex);
        if (Number.isNaN(idx) || idx < 0) return;
        if (this.opts.onMoveLogDblClick) this.opts.onMoveLogDblClick(idx);
      });
    }

    // —— L2：棋谱导出 ——
    if (this.btnExport) {
      this.btnExport.addEventListener('click', () => { if (this.opts.onExport) this.opts.onExport(); });
    }
    if (this.btnExportClose) {
      this.btnExportClose.addEventListener('click', () => this.closeExportPanel());
    }
    if (this.tabUcci) {
      this.tabUcci.addEventListener('click', () => this.setExportTab('ucci'));
    }
    if (this.tabChinese) {
      this.tabChinese.addEventListener('click', () => this.setExportTab('chinese'));
    }
    if (this.btnCopy) {
      this.btnCopy.addEventListener('click', () => {
        if (this._exportPanelOpen()) this.copyText(this.getExportText());
      });
    }
    if (this.btnDownload) {
      this.btnDownload.addEventListener('click', () => {
        if (this._exportPanelOpen()) this.downloadText(this.getExportText(), this._exportFilename());
      });
    }

    // —— L2：复盘控制条 ——
    const reviewBind = (el: any, action: string) => {
      if (!el) return;
      el.addEventListener('click', () => { if (this.opts[action]) this.opts[action](); });
    };
    reviewBind(this.rvFirst, 'onReviewFirst');
    reviewBind(this.rvPrev, 'onReviewPrev');
    reviewBind(this.rvNext, 'onReviewNext');
    reviewBind(this.rvLast, 'onReviewLast');
    reviewBind(this.rvPlay, 'onReviewTogglePlay');
    reviewBind(this.rvExit, 'onReviewExit');
    if (this.rvInterval) {
      this.rvInterval.addEventListener('change', (ev: Event) => {
        if (this.opts.onReviewInterval) this.opts.onReviewInterval(Number((ev.target as HTMLSelectElement).value));
      });
    }
    // T-009：昵称纯文本持久化 —— change / 失焦派发语义事件，UI 不碰 localStorage
    if (this.netNickname) {
      const persistNickname = () => {
        if (this.opts.onNetNicknameChange) this.opts.onNetNicknameChange(this.getNetNickname());
      };
      this.netNickname.addEventListener('change', persistNickname);
      this.netNickname.addEventListener('blur', persistNickname);
    }
    if (this.btnReviewGameOver) {
      this.btnReviewGameOver.addEventListener('click', () => {
        if (this.opts.onReviewEnter) this.opts.onReviewEnter();
      });
    }
    // L2：move-log 头部「复盘」按钮
    if (this.btnReview) {
      this.btnReview.addEventListener('click', () => { if (this.opts.onReviewEnter) this.opts.onReviewEnter(); });
    }

    // —— T-002：联机面板（只派发语义回调，业务状态留在 main） ——
    for (const btn of this.netRoles) {
      btn.addEventListener('click', () => {
        if (this.opts.onNetRole) this.opts.onNetRole(String((btn as HTMLElement).dataset.role || ''));
      });
    }
    // 扫码加入（「加入对局」右侧按钮）：懒加载摄像头/解码模块 → 识别文本交 main 解析入房。
    if (this.btnNetScan) this.btnNetScan.addEventListener('click', () => { void this.openQrScan(); });
    if (this.btnQrScanClose) this.btnQrScanClose.addEventListener('click', () => this.closeQrScan());
    if (this.qrScanBackdrop) this.qrScanBackdrop.addEventListener('click', () => this.closeQrScan());
    if (this.btnQrScanSwitch) this.btnQrScanSwitch.addEventListener('click', () => { this._qrScanCtl?.switchCamera?.(); });
    if (this.btnQrScanManual) this.btnQrScanManual.addEventListener('click', () => {
      this.closeQrScan();
      this.opts.onQrScanManualFallback?.();
    });
    const netBind = (el: any, action: string) => {
      if (!el) return;
      el.addEventListener('click', () => { if (this.opts[action]) this.opts[action](); });
    };
    // 单一主按钮：语义动作由 setNetPhase 写入 data-net-action，UI 不持有握手状态
    if (this.btnNetPrimary) {
      this.btnNetPrimary.addEventListener('click', () => {
        const actionMap: Record<string, string> = {
          offer: 'onNetOffer', answer: 'onNetAnswer',
          connect: 'onNetConnect', copy: 'onNetCopy', join: 'onNetJoin'
        };
        const action = String((this.btnNetPrimary as HTMLElement).dataset.netAction || '');
        const cb = actionMap[action];
        if (cb && this.opts[cb]) this.opts[cb]();
      });
    }
    netBind(this.btnNetLeave, 'onNetLeave');
    netBind(this.btnNetClose, 'onNetClose');
    netBind(this.btnNetReconnect, 'onNetReconnect');
    netBind(this.btnNetSpectator, 'onNetSpectator');
    netBind(this.btnNetNext, 'onNetNextGame');
    // 快速房间 / 离线链接 / 二维码
    netBind(this.btnNetQuick, 'onNetQuickRoom');
    netBind(this.btnNetOfflineCode, 'onNetOfflineCode');
    netBind(this.btnNetSignalProbe, 'onNetSignalProbe');
    if (this.netSignalSelect) {
      this.netSignalSelect.addEventListener('change', () => {
        const url = String((this.netSignalSelect as HTMLSelectElement).value || '');
        if (url && this.opts.onNetBrokerSelect) this.opts.onNetBrokerSelect(url);
      });
    }
    if (this.btnNetLinkCopy) this.btnNetLinkCopy.addEventListener('click', () => this.copyRoomLink());
    if (this.btnNetShare) this.btnNetShare.addEventListener('click', () => this.shareRoomLink());
    // 邀请类型切换：对战 / 观战（共用同一房间与信令节点，仅换 role 与二维码/链接）
    if (this.netRoomRole) this.netRoomRole.addEventListener('click', (ev: Event) => {
      const btn = (ev.target as HTMLElement)?.closest('[data-room-role]') as HTMLElement | null;
      if (!btn) return;
      const role = String(btn.dataset.roomRole || '');
      if (role !== 'guest' && role !== 'spectator') return;
      if (role === this._roomRole) return;
      this.opts.onNetRoomRole?.(role);
    });

    // —— T-005：码浮层（表现层只管开关/焦点，业务动作仍派发语义回调） ——
    if (this.btnNetCopy) {
      this.btnNetCopy.addEventListener('click', () => { if (this.opts.onNetCopy) this.opts.onNetCopy(); });
    }
    if (this.btnNetModalClose) {
      this.btnNetModalClose.addEventListener('click', () => this.closeNetCodeModal(true));
    }
    if (this.netModalBackdrop) {
      this.netModalBackdrop.addEventListener('click', () => this.closeNetCodeModal(true));
    }
    if (this.btnNetModalReopen) {
      this.btnNetModalReopen.addEventListener('click', () => this.reopenNetCodeModal());
    }
    // —— T-008：悔棋确认（表现层只派发语义回调，棋盘决策留在 main） ——
    if (this.btnUndoAccept) {
      this.btnUndoAccept.addEventListener('click', () => this._resolveUndoRequest(true));
    }
    if (this.btnUndoReject) {
      this.btnUndoReject.addEventListener('click', () => this._resolveUndoRequest(false));
    }
    if (this.undoRequestBackdrop) {
      this.undoRequestBackdrop.addEventListener('click', () => this._resolveUndoRequest(false));
    }
    // Esc：controls 在输入框聚焦时跳过快捷键，这里独立兜底保证浮层一定能关。
    window.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !this.isNetCodeModalOpen()) return;
      ev.preventDefault();
      this.closeNetCodeModal(true);
    });
  }

  // -------------------------------------------------------------------------
  // 加载界面
  // -------------------------------------------------------------------------

  /**
   * @param {number} pct 0..1
   * @param {string} [text]
   */
  setLoadingProgress(pct: number, text?: string): void {
    const p = Math.max(0, Math.min(1, pct));
    if (this.loadingFill) this.loadingFill.style.width = (p * 100).toFixed(1) + '%';
    if (text && this.loadingText) this.loadingText.textContent = text;
  }

  /** 淡出加载界面 */
  hideLoading(delay = 260): Promise<void> {
    if (!this.loadingScreen) return Promise.resolve();
    return new Promise(resolve => {
      setTimeout(() => {
        this.loadingScreen.classList.add('is-hidden');
        setTimeout(() => {
          if (this.loadingScreen) this.loadingScreen.style.display = 'none';
          resolve();
        }, 700);
      }, delay);
    });
  }

  /**
   * 在加载界面显示可读错误（替代白屏）。
   * @param links 可选诊断链接（白名单：仅允许 edge:// chrome:// https:// http://），
   *              渲染为可点击按钮，避免误导用户仅靠「开启硬件加速」无法解决时无处着手。
   */
  showFatalError(message: string, detail?: string, links?: { label: string; url: string }[]): void {
    if (this.loadingScreen) {
      this.loadingScreen.style.display = '';
      this.loadingScreen.classList.remove('is-hidden');
      this.loadingScreen.classList.add('has-error');
    }
    if (this.loadingText) this.loadingText.textContent = message || '初始化失败';
    if (this.loadingFill) this.loadingFill.style.width = '100%';
    if (this.loadingError) {
      this.loadingError.style.display = 'block';
      this.loadingError.textContent = detail || '';
    } else if (this.loadingScreen) {
      const p = document.createElement('pre');
      p.className = 'loading-error';
      p.textContent = detail || '';
      this.loadingScreen.appendChild(p);
    }
    // 诊断链接（白名单，杜绝 XSS）
    const ALLOW = /^(edge:\/\/|chrome:\/\/|https:\/\/|http:\/\/)/i;
    const box0 = this.loadingScreen?.querySelector('.loading-links') as HTMLElement | null;
    let box = box0;
    if (links && links.length) {
      if (!box && this.loadingScreen) {
        const inner = this.loadingScreen.querySelector('.loading-inner');
        box = document.createElement('div');
        box.className = 'loading-links';
        if (inner) inner.appendChild(box); else this.loadingScreen.appendChild(box);
      }
      if (box) {
        box.innerHTML = '';
        box.style.display = 'flex';
        for (const l of links) {
          if (!ALLOW.test(l.url)) continue;
          const a = document.createElement('a');
          a.className = 'loading-link';
          a.textContent = l.label;
          a.href = l.url;
          // 浏览器禁止网页直接跳转内部页（edge:// chrome://），改为点击复制地址并提示手动访问
          if (/^(edge:\/\/|chrome:\/\/)/i.test(l.url)) {
            a.addEventListener('click', (ev) => {
              ev.preventDefault();
              try { navigator.clipboard?.writeText(l.url); } catch (e) { /* 忽略 */ }
              a.textContent = `已复制地址，请在地址栏粘贴访问：${l.url}`;
            });
          } else {
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
          }
          box.appendChild(a);
        }
      }
    } else if (box) {
      box.style.display = 'none';
    }
  }

  // -------------------------------------------------------------------------
  // 回合 / 将军
  // -------------------------------------------------------------------------

  /**
   * @param {'r'|'b'} side
   * @param {{aiThinking?:boolean, moveNumber?:number}} [info]
   */
  setTurn(side: string, info: { aiThinking?: boolean, moveNumber?: number } = {}): void {
    if (this.turnIndicator) {
      this.turnIndicator.classList.toggle('is-red', side === RED);
      this.turnIndicator.classList.toggle('is-black', side === BLACK);
      if (this._lastTurnSide !== side) {
        this.turnIndicator.classList.remove('turn-flip');
        // 强制重排以重启动画
        void this.turnIndicator.offsetWidth;
        this.turnIndicator.classList.add('turn-flip');
        this._lastTurnSide = side;
      }
    }
    if (this.turnSwatch) {
      this.turnSwatch.style.background = side === RED ? PALETTE.CSS.chiHongLight : PALETTE.CSS.xuanHei;
      this.turnSwatch.style.boxShadow = side === RED
        ? `0 0 12px ${PALETTE.CSS.chiHongLight}`
        : `0 0 12px ${PALETTE.CSS.qingTong}`;
    }
    if (this.turnLabel) {
      this.turnLabel.textContent = info.aiThinking ? `${SIDE_NAMES[side]}思考中…` : `${SIDE_NAMES[side]}走棋`;
    }
    if (this.turnMeta && info.moveNumber != null) {
      this.turnMeta.textContent = `第 ${info.moveNumber} 回合`;
    }
  }

  /**
   * 将军横幅
   * @param {boolean} on
   * @param {'r'|'b'} [side] 被将军的一方
   */
  setCheck(on: boolean, side?: string): void {
    if (!this.checkBanner) return;
    this.checkBanner.classList.toggle('is-visible', !!on);
    if (on) {
      this.checkBanner.textContent = side ? `将 军 ！${SIDE_NAMES[side]}被将` : '将 军 ！';
      this.checkBanner.setAttribute('aria-hidden', 'false');
    } else {
      this.checkBanner.setAttribute('aria-hidden', 'true');
    }
  }

  // -------------------------------------------------------------------------
  // 走子记录
  // -------------------------------------------------------------------------

  /**
   * @param {Array<{no:number, red:string, black:string, redIndex:number, blackIndex:number}>} rows
   * @param {number} [activeIndex] 高亮的半回合下标
   */
  renderMoveLog(rows: Array<{ no: number, red: string, black: string, redIndex: number, blackIndex: number }>, activeIndex = -1): void {
    if (!this.moveLogList) return;
    if (this.moveLogEmpty) this.moveLogEmpty.style.display = rows.length ? 'none' : '';
    // L2：有历史才可复盘 / 导出
    const hasMoves = rows.length > 0;
    if (this.btnExport) this.btnExport.disabled = !hasMoves;
    if (this.btnReview) this.btnReview.disabled = !hasMoves;
    const html = rows.map(r => {
      const redActive = r.redIndex === activeIndex ? ' is-active' : '';
      const blackActive = r.blackIndex === activeIndex ? ' is-active' : '';
      const black = r.black
        ? `<span class="move-cell move-black${blackActive}" data-move-index="${r.blackIndex}">${escapeHtml(r.black)}</span>`
        : '<span class="move-cell move-black is-empty">—</span>';
      return `<li class="move-row">
        <span class="move-no">${r.no}</span>
        <span class="move-cell move-red${redActive}" data-move-index="${r.redIndex}">${escapeHtml(r.red)}</span>
        ${black}
      </li>`;
    }).join('');
    this.moveLogList.innerHTML = html;
    // 自动滚到底
    const scroller = this.moveLog && this.moveLog.querySelector('.move-log-scroll') || this.moveLogList;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }

  /** 吃子陈列 */
  renderCaptured(captured: any): void {
    const fill = (el: any, list: any) => {
      if (!el) return;
      if (!list || !list.length) { el.innerHTML = '<span class="captured-none">—</span>'; return; }
      const order = [PT.ROOK, PT.CANNON, PT.HORSE, PT.ELEPHANT, PT.ADVISOR, PT.PAWN, PT.KING];
      const sorted = list.slice().sort((a: any, b: any) => order.indexOf(a.type) - order.indexOf(b.type));
      el.innerHTML = sorted.map((p: any) =>
        `<span class="captured-chip ${p.side === RED ? 'is-red' : 'is-black'}">${PIECE_NAMES[p.side]?.[p.type] ?? ''}</span>`
      ).join('');
    };
    // captured[RED] = 被吃掉的红子
    fill(this.capturedRed, captured && captured[RED]);
    fill(this.capturedBlack, captured && captured[BLACK]);
  }

  /**
   * 陷棋三类棋子状态：复用象棋 .captured-row / .captured-chip 陈列与配色，
   * 不另造纯文字面板；剩余暗牌只显数量（「暗」chip），绝不泄露身份。
   */
  renderFlipStates(view: any): void {
    const labelKill = $('#cap-label-kill'), labelAlive = $('#cap-label-alive'), remainRow = $('#flip-remain-row');
    if (labelKill) labelKill.textContent = '击杀';
    if (labelAlive) labelAlive.textContent = '存活';
    if (remainRow) remainRow.hidden = false;
    const chip = (p: any) =>
      `<span class="captured-chip ${p.side === RED ? 'is-red' : 'is-black'}">${PIECE_NAMES[p.side]?.[p.type] ?? ''}</span>`;
    const fill = (el: any, list: any[]) => {
      if (el) el.innerHTML = list.length ? list.map(chip).join('') : '<span class="captured-none">—</span>';
    };
    const alive = (view.cells || []).filter((c: any) => c.k === 'open').map((c: any) => c.p);
    fill(this.capturedRed, view.captured || []);
    fill(this.capturedBlack, alive);
    const remainEl = $('#flip-remain-chips');
    const n = view.pool?.length || 0;
    const shown = Math.min(10, n);
    const remainHtml = n
      ? Array.from({ length: shown }, () => '<span class="captured-chip is-dark">暗</span>').join('')
        + (n > shown ? `<span class="captured-chip is-dark">+${n - shown}</span>` : '')
      : '<span class="captured-none">—</span>';
    if (remainEl) remainEl.innerHTML = remainHtml;
  }

  // -------------------------------------------------------------------------
  // 计时
  // -------------------------------------------------------------------------

  startTimer(): void { this._timerStart = performance.now(); this._timerRunning = true; }
  stopTimer(): void { this._timerRunning = false; }

  updateTimer(): void {
    if (!this._timerRunning) return;
    // 缓存元素与上次文本：旧实现每帧 querySelector + 每帧重写 textContent（布局失效）。
    if (!this._timerEl || !this._timerEl.isConnected) this._timerEl = $('.hud-timer');
    const el = this._timerEl;
    if (!el) return;
    const s = Math.floor((performance.now() - this._timerStart) / 1000);
    const text = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    if (text === this._timerText) return;
    this._timerText = text;
    el.textContent = text;
  }

  // -------------------------------------------------------------------------
  // Toast
  // -------------------------------------------------------------------------

  /**
   * @param {string} msg
   * @param {'info'|'warn'|'error'|'success'|'check'} [type]
   * @param {number} [life] 秒
   */
  showToast(msg: string, type: string = 'info', life: number = TIMING.toastLife): HTMLElement | null {
    if (!msg) return null;
    const container = this.toastContainer || document.body;
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    // T-04：读屏播报统一走 a11y.announce（90ms 合并）；toast 元素不再挂 role=status 以免双播
    announce(msg, 'polite');
    el.textContent = msg;
    container.appendChild(el);
    // 触发入场动画
    requestAnimationFrame(() => el.classList.add('is-in'));

    const timer = setTimeout(() => {
      el.classList.remove('is-in');
      el.classList.add('is-out');
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 420);
    }, life * 1000);

    // 最多同时 4 条
    this._toasts.push({ el, timer });
    while (this._toasts.length > 4) {
      const old = this._toasts.shift()!;
      clearTimeout(old.timer);
      if (old.el.parentNode) old.el.parentNode.removeChild(old.el);
    }
    return el;
  }

  clearToasts(): void {
    for (const t of this._toasts) {
      clearTimeout(t.timer);
      if (t.el.parentNode) t.el.parentNode.removeChild(t.el);
    }
    this._toasts.length = 0;
  }

  // -------------------------------------------------------------------------
  // 联机前置网络检测浮层（隐性后台检测：不遮挡、不拦截点击，结束自动淡出）
  // -------------------------------------------------------------------------

  /**
   * 更新预检浮层。逐项状态用 createElement + textContent 写入，禁 innerHTML（XSS 纪律）。
   * @param {Array<{key:string,label:string,state:string,detail:string}>} checks
   * @param {{verdict:string,headline:string,advice:string}|null} conclusion 结束时传入，逐项进度传 null
   */
  setPreflight(checks: Array<{ key: string, label: string, state: string, detail: string }>,
    conclusion: { verdict: string, headline: string, advice: string } | null = null): void {
    if (!this.netPreflight || !this.pfItems || !this.pfSummary) return;
    if (this._pfTimer != null) { clearTimeout(this._pfTimer); this._pfTimer = null; }

    // 清空旧条目（DOM API）
    while (this.pfItems.firstChild) this.pfItems.removeChild(this.pfItems.firstChild);
    for (const c of checks) {
      const row = document.createElement('div');
      row.className = 'pf-item';
      row.setAttribute('data-state', c.state);
      const dot = document.createElement('span');
      dot.className = 'pf-dot';
      const label = document.createElement('span');
      label.className = 'pf-label';
      label.textContent = `${c.label}：`;
      const detail = document.createElement('span');
      detail.className = 'pf-detail';
      detail.textContent = c.detail;
      row.appendChild(dot); row.appendChild(label); row.appendChild(detail);
      this.pfItems.appendChild(row);
    }

    const summary = this.pfSummary as HTMLElement;
    while (summary.firstChild) summary.removeChild(summary.firstChild);
    if (conclusion) {
      summary.hidden = false;
      summary.setAttribute('data-verdict', conclusion.verdict);
      const head = document.createElement('span');
      head.textContent = conclusion.headline;
      summary.appendChild(head);
      if (conclusion.advice) {
        const advice = document.createElement('span');
        advice.className = 'pf-advice';
        advice.textContent = conclusion.advice;
        summary.appendChild(advice);
      }
      // 结论展示数秒后自动淡出，不常驻占屏
      this._pfTimer = setTimeout(() => this.hidePreflight(), 5200);
    } else {
      summary.hidden = true;
    }

    const el = this.netPreflight as HTMLElement;
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
  }

  hidePreflight(): void {
    if (this._pfTimer != null) { clearTimeout(this._pfTimer); this._pfTimer = null; }
    if (!this.netPreflight) return;
    (this.netPreflight as HTMLElement).classList.remove('is-open');
    this.netPreflight.setAttribute('aria-hidden', 'true');
  }

  // -------------------------------------------------------------------------
  // T-008 · 悔棋确认浮层（信息在前、按钮在后；昵称只走 textContent）
  // -------------------------------------------------------------------------

  showUndoRequest(info: { requesterName: string, steps: number, turn: number,
    onAccept: () => void, onReject: () => void }): void {
    this._undoDecision = { onAccept: info.onAccept, onReject: info.onReject };
    if (this.undoRequestInfo) {
      this.undoRequestInfo.textContent =
        `${info.requesterName} 请求退回上一回合（退 ${info.steps} 步）· 当前第 ${info.turn} 回合`;
    }
    if (this.undoRequest) {
      this.undoRequest.classList.add('is-visible');
      this.undoRequest.setAttribute('aria-hidden', 'false');
    }
    if (this.undoRequestBackdrop) this.undoRequestBackdrop.classList.add('is-visible');
    if (!this._a11yUndo) this._a11yUndo = trapFocus(this.undoRequest);
  }

  hideUndoRequest(): void {
    this._undoDecision = null;
    if (this.undoRequest) {
      this.undoRequest.classList.remove('is-visible');
      this.undoRequest.setAttribute('aria-hidden', 'true');
    }
    if (this.undoRequestBackdrop) this.undoRequestBackdrop.classList.remove('is-visible');
    if (this._a11yUndo) { this._a11yUndo.release(); this._a11yUndo = null; }
  }

  isUndoRequestOpen(): boolean {
    return !!(this.undoRequest && this.undoRequest.classList.contains('is-visible'));
  }

  private _resolveUndoRequest(accept: boolean): void {
    const d = this._undoDecision;
    this.hideUndoRequest();
    if (!d) return;
    if (accept) d.onAccept(); else d.onReject();
  }

  // -------------------------------------------------------------------------
  // 结束面板
  // -------------------------------------------------------------------------

  /**
   * @param {{title:string, detail:string, stats?:Array<[string,string]>, tone?:'win'|'lose'|'draw'}} info
   */
  showGameOver(info: any): void {
    if (!this.gameOver) return;
    if (this.gameOverTitle) this.gameOverTitle.textContent = info.title || '对局结束';
    if (this.gameOverDetail) this.gameOverDetail.textContent = info.detail || '';
    if (this.gameOverStats) {
      this.gameOverStats.innerHTML = (info.stats || [])
        .map(([k, v]: [string, string]) => `<div class="stat-row"><span class="stat-k">${escapeHtml(k)}</span><span class="stat-v">${escapeHtml(v)}</span></div>`)
        .join('');
    }
    this.gameOver.classList.remove('tone-win', 'tone-lose', 'tone-draw');
    if (info.tone) this.gameOver.classList.add(`tone-${info.tone}`);
    this.gameOver.classList.add('is-visible');
    this.gameOver.setAttribute('aria-hidden', 'false');
    this.setNetNextInfo(info.nextText || '', !!info.canNext);
  }

  hideGameOver(): void {
    if (!this.gameOver) return;
    this.gameOver.classList.remove('is-visible');
    this.gameOver.setAttribute('aria-hidden', 'true');
    this.setNetNextInfo('', false);
  }

  // -------------------------------------------------------------------------
  // 帮助面板
  // -------------------------------------------------------------------------

  /** 切换玩法时同步刷新帮助面板规则（象棋 ↔ 陷棋） */
  setRuleMode(mode: 'xiangqi' | 'flip'): void {
    this.ruleMode = mode === 'flip' ? 'flip' : 'xiangqi';
    this.renderHelp();
  }

  renderHelp(): void {
    if (!this.helpContent) return;
    const isFlip = this.ruleMode === 'flip';
    const rules = (isFlip ? FLIP_RULE_CHEATSHEET : RULE_CHEATSHEET).map(([name, desc]) =>
      `<div class="help-rule"><span class="help-piece">${escapeHtml(name)}</span><span class="help-desc">${(desc ?? '').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')}</span></div>`
    ).join('');
    const keys = SHORTCUTS.map(([k, d]) =>
      `<div class="help-key-row"><kbd>${escapeHtml(k)}</kbd><span>${escapeHtml(d)}</span></div>`
    ).join('');
    // L2：复盘模式快捷键（design §5.6）
    const reviewKeys = REVIEW_SHORTCUTS.map(([k, d]) =>
      `<div class="help-key-row"><kbd>${escapeHtml(k)}</kbd><span>${escapeHtml(d)}</span></div>`
    ).join('');
    const uiHints = isFlip ? `
        <div class="help-rule"><span class="help-piece">井盖</span><span class="help-desc">点暗棋翻牌，占一回合</span></div>
        <div class="help-rule"><span class="help-piece">绿圈 / 红圈</span><span class="help-desc">可落点 / 可吃子</span></div>
        <div class="help-rule"><span class="help-piece">锁纹</span><span class="help-desc">被压暗棋，先移走上方明棋</span></div>
        <div class="help-rule"><span class="help-piece">蓝金框</span><span class="help-desc">上一步起终点</span></div>`
      : `
        <div class="help-rule"><span class="help-piece">绿色光圈</span><span class="help-desc">可以落子的空点</span></div>
        <div class="help-rule"><span class="help-piece">红色准星</span><span class="help-desc">可以吃掉的敌方棋子</span></div>
        <div class="help-rule"><span class="help-piece">灰色叉号</span><span class="help-desc">因蹩马腿 / 塞象眼 / 不可过河而走不到的点</span></div>
        <div class="help-rule"><span class="help-piece">蓝金方框</span><span class="help-desc">上一步的起点与终点</span></div>
        <div class="help-rule"><span class="help-piece">红色脉冲环</span><span class="help-desc">正在被将军的将 / 帅</span></div>`;
    const reviewSection = isFlip ? '' : `
      <section class="help-section">
        <h3 class="help-title">复盘模式</h3>
        ${reviewKeys}
        <div class="help-rule"><span class="help-piece">入口</span><span class="help-desc">move-log「复盘」按钮，或双击某步着法；结束面板「复盘本局」</span></div>
        <div class="help-rule"><span class="help-piece">说明</span><span class="help-desc">复盘期间输入与 AI 冻结，Esc 退出后原样恢复</span></div>
      </section>`;
    this.helpContent.innerHTML = `
      <section class="help-section">
        <h3 class="help-title">${isFlip ? '陷棋规则速查' : '走子规则速查'}</h3>
        ${rules}
      </section>
      <section class="help-section">
        <h3 class="help-title">界面提示</h3>
        ${uiHints}
      </section>
      <section class="help-section">
        <h3 class="help-title">快捷键</h3>
        ${keys}
      </section>
      ${reviewSection}
      <section class="help-section">
        <h3 class="help-title">操作方式</h3>
        <div class="help-rule"><span class="help-piece">选子</span><span class="help-desc">单击己方棋子，再单击目标点落子（无需拖拽）</span></div>
        <div class="help-rule"><span class="help-piece">换选</span><span class="help-desc">直接点击己方另一枚棋子即可切换</span></div>
        <div class="help-rule"><span class="help-piece">视角</span><span class="help-desc">按住拖动旋转，滚轮缩放</span></div>
      </section>`;
  }

  toggleHelp(force?: boolean): boolean {
    if (!this.helpPanel) return false;
    const open = force != null ? force : !this.helpPanel.classList.contains('is-open');
    this.helpPanel.classList.toggle('is-open', open);
    this.helpPanel.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (this.helpToggle) this.helpToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    // UI-FIX-123：遮罩随浮层显隐；关闭后清理焦点，保证再打开状态干净
    if (this.helpBackdrop) this.helpBackdrop.classList.toggle('is-open', open);
    if (!open && document.activeElement && this.helpClose &&
        (document.activeElement === this.helpClose || document.activeElement === this.helpToggle)) {
      (document.activeElement as HTMLElement).blur();
    }
    return open;
  }

  /**
   * 对局记录折叠 / 展开（UI-FIX-123：移动端不遮挡棋盘）。
   * @param {boolean} [force]
   * @returns {boolean} 折叠后是否为 collapsed
   */
  toggleMoveLog(force?: boolean): boolean {
    if (!this.moveLog) return false;
    const collapsed = force != null ? !!force : !this.moveLog.classList.contains('is-collapsed');
    this.moveLog.classList.toggle('is-collapsed', collapsed);
    if (this.moveLogCollapse) this.moveLogCollapse.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    return collapsed;
  }

  // -------------------------------------------------------------------------
  // L2 · 棋谱导出面板（design §4：双 Tab + 复制/下载）
  // -------------------------------------------------------------------------

  /** 切换导出面板 Tab（ucci / chinese），并同步内容显隐 */
  setExportTab(tab: string): void {
    this._exportTab = tab === 'chinese' ? 'chinese' : 'ucci';
    const isUcci = this._exportTab === 'ucci';
    if (this.tabUcci) {
      this.tabUcci.classList.toggle('is-active', isUcci);
      this.tabUcci.setAttribute('aria-selected', isUcci ? 'true' : 'false');
    }
    if (this.tabChinese) {
      this.tabChinese.classList.toggle('is-active', !isUcci);
      this.tabChinese.setAttribute('aria-selected', !isUcci ? 'true' : 'false');
    }
    if (this.exportUcciPre) this.exportUcciPre.classList.toggle('is-active', isUcci);
    if (this.exportChinesePre) this.exportChinesePre.classList.toggle('is-active', !isUcci);
  }

  /**
   * 打开导出面板并填充内容（导出始终为完整对局；复盘游标不影响导出内容）。
   * @param {{ucci:string, chinese:string}} data
   */
  openExportPanel({ ucci, chinese }: { ucci: string, chinese: string }): boolean {
    if (!this.exportPanel) return false;
    if (this.exportUcciPre) this.exportUcciPre.textContent = ucci || '';
    if (this.exportChinesePre) this.exportChinesePre.textContent = chinese || '';
    this.exportPanel.classList.add('is-visible');
    this.exportPanel.setAttribute('aria-hidden', 'false');
    this.setExportTab('ucci');
    return true;
  }

  closeExportPanel(): void {
    if (!this.exportPanel) return;
    this.exportPanel.classList.remove('is-visible');
    this.exportPanel.setAttribute('aria-hidden', 'true');
  }

  _exportPanelOpen(): boolean {
    return !!(this.exportPanel && this.exportPanel.classList.contains('is-visible'));
  }

  /** 当前 Tab 的棋谱文本 */
  getExportText(): string {
    const pre = this._exportTab === 'ucci' ? this.exportUcciPre : this.exportChinesePre;
    return pre ? pre.textContent : '';
  }

  /** 下载文件名：秦风棋谱_YYYYMMDD_HHmmss_格式.txt */
  _exportFilename(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `秦风棋谱_${stamp}_${this._exportTab === 'ucci' ? 'UCCI' : '中文'}.txt`;
  }

  /**
   * 复制文本到剪贴板（优先 Clipboard API，失败降级 execCommand）。
   * @returns {Promise<boolean>}
   */
  async copyText(text: string): Promise<boolean> {
    if (!text) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        this.showToast('已复制到剪贴板', 'success', 1.8);
        return true;
      }
    } catch (e) { /* 权限被拒 → 降级 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const done = document.execCommand('copy');
      document.body.removeChild(ta);
      if (done) { this.showToast('已复制到剪贴板', 'success', 1.8); return true; }
    } catch (e2) { /* 继续降级 */ }
    this.showToast('复制失败，请手动选择复制', 'warn', 2.4);
    return false;
  }

  /** 下载棋谱为 UTF-8 .txt（Blob + <a download>） */
  downloadText(text: string, filename: string): boolean {
    if (!text) return false;
    try {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.showToast('已下载棋谱', 'success', 1.8);
      return true;
    } catch (e) {
      this.showToast('下载失败，请手动复制', 'warn', 2.4);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // L2 · 复盘控制条（design §5：游标/自动播放/退出）
  // -------------------------------------------------------------------------

  /**
   * 同步复盘条状态（显隐 / 游标文本 / 按钮可用态 / 播放态）。
   * @param {{active:boolean, cursor:number, len:number, playing:boolean}} st
   */
  setReviewState({ active, cursor = 0, len = 0, playing = false }: { active: boolean, cursor?: number, len?: number, playing?: boolean }): void {
    if (!this.reviewBar) return;
    this.reviewBar.classList.toggle('is-visible', !!active);
    this.reviewBar.setAttribute('aria-hidden', active ? 'false' : 'true');
    if (this.reviewCursor) this.reviewCursor.textContent = `${cursor}/${len}`;
    const atStart = cursor <= 0;
    const atEnd = cursor >= len;
    if (this.rvFirst) this.rvFirst.disabled = atStart;
    if (this.rvPrev) this.rvPrev.disabled = atStart;
    if (this.rvNext) this.rvNext.disabled = atEnd;
    if (this.rvLast) this.rvLast.disabled = atEnd;
    if (this.rvPlay) {
      const canPlay = len > 0 && !atEnd;
      this.rvPlay.disabled = !canPlay && !playing;
      this.rvPlay.classList.toggle('is-on', playing);
      const label = this.rvPlay.querySelector('.btn-label') || this.rvPlay;
      label.textContent = playing ? '暂停' : '播放';
    }
  }

  // -------------------------------------------------------------------------
  // 状态整体刷新
  // -------------------------------------------------------------------------

  /**
   * 一次性同步全部 HUD 状态
   * @param {import('../core/gameState.ts').GameState} gs
   * @param {Object} [extra]
   */
  // —— T-002：联机面板（纯文本渲染，禁 innerHTML） ——

  openNetPanel(): void {
    if (!this.netPanel) return;
    this.netPanel.classList.add('is-visible');
    this.netPanel.setAttribute('aria-hidden', 'false');
  }

  closeNetPanel(): void {
    if (!this.netPanel) return;
    // 🔴 aria-hidden 前必须把焦点移出面板：否则焦点元素（如 btn-net-leave）
    // 藏在 aria-hidden 子树里，Chrome 报 "Blocked aria-hidden ... retained focus"，
    // 且辅助技术用户会失去焦点锚点。与 closeNetCodeModal 同一处理。
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && this.netPanel.contains && this.netPanel.contains(active as Node)
        && typeof (active as HTMLElement).blur === 'function') {
      (active as HTMLElement).blur();
    }
    this.netPanel.classList.remove('is-visible');
    this.netPanel.setAttribute('aria-hidden', 'true');
  }

  isNetPanelOpen(): boolean { return !!(this.netPanel && this.netPanel.classList.contains('is-visible')); }

  /** T-005：按阶段自动弹出码浮层；焦点优先给可贴的码框，其次给可点按钮。 */
  openNetCodeModal(): void {
    if (!this.netModal) return;
    this.netModal.classList.add('is-visible');
    this.netModal.setAttribute('aria-hidden', 'false');
    if (this.netModalBackdrop) this.netModalBackdrop.classList.add('is-visible');
    // L2 修正（2026-12-27）：默认 autoFocus —— 目标按钮均隐藏时也能把焦点先放入浮层（关闭按钮），
    // 避免焦点留在浮层外导致 Tab 圈定失效；随后仍优先把焦点移到输入/复制目标。
    if (!this._a11yNetModal) this._a11yNetModal = trapFocus(this.netModal);
    const canPaste = !!(this.netCode && !(this.netCode as HTMLTextAreaElement).readOnly
      && !(this.netCodeField && (this.netCodeField as HTMLElement).hidden));
    const target: any = canPaste ? this.netCode
      : (this.btnNetCopy && !this.btnNetCopy.hidden ? this.btnNetCopy : this.btnNetPrimary);
    if (target && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) { /* 忽略 */ } }
    }
  }

  /** dismissed=true 表示用户主动关闭：同一阶段内不再自动弹出，直到阶段变化或点重开。 */
  closeNetCodeModal(dismissed = false): void {
    if (!this.netModal) return;
    this.netModal.classList.remove('is-visible');
    this.netModal.setAttribute('aria-hidden', 'true');
    if (this.netModalBackdrop) this.netModalBackdrop.classList.remove('is-visible');
    if (dismissed) {
      this._netModalDismissed = true;
      if (this.opts.onNetModalClosed) this.opts.onNetModalClosed();
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && this.netModal.contains && this.netModal.contains(active as Node)
        && typeof (active as HTMLElement).blur === 'function') {
      (active as HTMLElement).blur();
    }
    if (this._a11yNetModal) { this._a11yNetModal.release(); this._a11yNetModal = null; }
  }

  isNetCodeModalOpen(): boolean { return !!(this.netModal && this.netModal.classList.contains('is-visible')); }

  /** 主面板「重新打开」：回到当前阶段对应的浮层内容，不改动任何握手状态。 */
  reopenNetCodeModal(): void {
    this._netModalDismissed = false;
    this.openNetCodeModal();
  }

  getNetNickname(): string { return this.netNickname ? String(this.netNickname.value || '') : ''; }
  /** T-009：启动回填昵称（真源为 settings，由 main 传入） */
  setNetNickname(value: string): void { if (this.netNickname) this.netNickname.value = String(value || ''); }
  /** T-009：启动回填复盘间隔下拉框（值必须在三个合法选项内） */
  setReviewInterval(ms: number): void {
    if (!this.rvInterval) return;
    const v = String(Number(ms) || 1000);
    const opts = Array.from(this.rvInterval.options || []) as Array<{ value: string }>;
    this.rvInterval.value = opts.some(o => String(o.value) === v) ? v : '1000';
  }
  getNetCode(): string { return this.netCode ? String(this.netCode.value || '') : ''; }
  /** 发码区的码文本（复制按钮读它，贴码框读 getNetCode，两者不混用）。 */
  getNetShareCode(): string { return this.netShareCode ? String(this.netShareCode.value || '') : ''; }
  // 刻意不提供 setNetCode / setNetStatus：局部更新正是两个握手 bug 的根因，
  // 所有写入必须经 setNetPhase 一次性同步整张视图。

  setNetRole(role: string): void {
    for (const el of this.netRoles) {
      const btn = el as HTMLElement;
      btn.classList.toggle('is-active', btn.dataset.role === role);
    }
    // 观战码只由创建者生成；观众端不出现任何可发起的联机操作。
    // 「离开对局」仅在已选角色后显示（idle 态显示该按钮曾导致点一下提示‘已离开联机对局’）。
    const isHost = role === 'host';
    if (this.btnNetSpectator) this.btnNetSpectator.hidden = !isHost;
    if (this.btnNetLeave) (this.btnNetLeave as HTMLElement).hidden = !role;
  }

  /**
   * T-004：所有握手迁移点的唯一 HUD 刷新入口。
   * 一次调用同步四件事：①label ②单一主按钮文案/动作 ③code 框内容与可见性 ④状态文字。
   * 禁止在 main 的回调里只改其中一项——历史两个 bug 的根因就是局部更新。
   */
  setNetPhase(phase: NetPhase, ctx: NetPhaseCtx = {}): void {
    const view = computeNetPhaseView(phase, ctx);
    // ① 输入框 label
    if (this.netCodeLabel) this.netCodeLabel.textContent = view.label;
    // ② 单一主按钮：文案 + 语义动作 + 可点状态
    if (this.btnNetPrimary) {
      const btn = this.btnNetPrimary as HTMLButtonElement;
      btn.textContent = view.buttonText;
      btn.dataset.netAction = view.buttonAction;
      btn.hidden = !view.buttonAction;
      btn.disabled = view.buttonDisabled;
      this._netPrimaryDisabledByPhase = view.buttonDisabled;
    }
    // ③ code 框内容 / 可见性 / 可编辑性
    if (this.netCodeField) (this.netCodeField as HTMLElement).hidden = !view.codeVisible;
    if (this.netCode) {
      const box = this.netCode as HTMLTextAreaElement;
      if (view.code !== null) box.value = view.code;
      box.readOnly = !view.codeEditable;
      box.placeholder = view.placeholder;
    }
    // ④ 状态文字
    if (this.netStatus) this.netStatus.textContent = view.status;
    if (this.netModalStatus) this.netModalStatus.textContent = view.status;
    if (this.netSeats) (this.netSeats as HTMLElement).hidden = !view.seatsVisible;
    if (this.netRolesBox) (this.netRolesBox as HTMLElement).hidden = !view.rolesVisible;
    // ⑤ T-005 发码区（与贴码区同一阶段原子落盘，杜绝只改一半）
    if (this.netShareLabel) this.netShareLabel.textContent = view.shareLabel;
    if (this.netShareField) (this.netShareField as HTMLElement).hidden = !view.shareVisible;
    if (this.netShareCode) {
      const box = this.netShareCode as HTMLTextAreaElement;
      if (view.shareCode !== null) box.value = view.shareCode;
      box.readOnly = true;
    }
    if (this.btnNetCopy) {
      const btn = this.btnNetCopy as HTMLButtonElement;
      btn.textContent = view.copyText;
      btn.hidden = !view.copyVisible;
    }
    // 🔴 重开入口按「浮层是否有可重看的码内容」显示，不跟 modalVisible 绑定。
    // 信令/连接态 modalVisible=false 只表示不自动弹浮层，不代表用户失去了分享二维码的入口
    // ——二维码现在常驻联机面板，与浮层生命周期彻底解耦。
    if (this.btnNetModalReopen) (this.btnNetModalReopen as HTMLElement).hidden = !view.reopenVisible;
    // ⑥ 浮层按阶段弹出：换阶段清除「用户已关闭」；同阶段的重复刷新尊重用户选择。
    if (phase !== this._netModalPhase) {
      this._netModalPhase = phase;
      this._netModalDismissed = false;
    }
    if (view.modalVisible) {
      if (!this._netModalDismissed) this.openNetCodeModal();
    } else {
      this.closeNetCodeModal();
    }
  }

  /**
   * 快速房间区：显隐 + 二维码（img src=data URL，绝不 innerHTML）+ 房间链接（textContent/value）。
   * qrDataUrl 为 null 时表示紧凑码过长降级为纯链接。
   */
  setQuickRoom(s: { visible: boolean; qrDataUrl?: string | null; link?: string | null; status?: string; quickEnabled?: boolean; role?: 'guest' | 'spectator' }): void {
    if (!this.netQuick) return;
    (this.netQuick as HTMLElement).hidden = !s.visible;
    if (!s.visible) return;
    if (s.role === 'guest' || s.role === 'spectator') this._roomRole = s.role;
    // 邀请类型切换条：有可分享链接时显示（对战/观战同房同密钥）
    const hasShare = !!s.link || !!s.qrDataUrl;
    if (this.netRoomRole) (this.netRoomRole as HTMLElement).hidden = !hasShare;
    for (const [btn, role] of [[this.btnNetRoomGuest, 'guest'], [this.btnNetRoomSpectator, 'spectator']] as Array<[any, string]>) {
      if (!btn) continue;
      const on = this._roomRole === role;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (this.netQrBox) {
      const showQr = !!s.qrDataUrl;
      (this.netQrBox as HTMLElement).hidden = !showQr;
      if (showQr && this.netQrImg) (this.netQrImg as HTMLImageElement).src = s.qrDataUrl!;
      if (this.netQrHint) this.netQrHint.textContent = showQr
        ? (s.status || '手机扫码或复制链接发给对方')
        : '二维码不可用，请直接复制下方房间链接';
    }
    if (this.netLinkField) {
      const showLink = !!s.link;
      (this.netLinkField as HTMLElement).hidden = !showLink;
      if (showLink && this.netLink) (this.netLink as HTMLTextAreaElement).value = s.link!;
    }
    if (this.btnNetQuick) {
      const btn = this.btnNetQuick as HTMLButtonElement;
      // 🔴 房间已开启时按钮仍可点：语义从「开启」转为「重新显示二维码」。
      // 禁用它曾导致二维码一旦被收起，用户点按钮毫无反应（UX 死胡同）。
      // 点击走 netQuickRoom 幂等分支，重绘二维码并展开面板，始终给得出反馈。
      btn.disabled = false;
      btn.textContent = s.quickEnabled === false ? '重新显示房间二维码' : '开启快速房间（一键连接）';
    }
  }

  /**
   * 信令服务下拉：按实时网络质量排序，每项「简称 · 延迟 质量」。
   * 🔴 用 createElement + textContent 填选项，绝不 innerHTML（XSS 纪律，与二维码/img 一致）。
   * locked=true 时禁用选择与测速——建房后节点已写进房间链接，改选会造成「选 A 连 B」的不一致。
   */
  setBrokerMenu(items: Array<{ url: string, label: string }>, selectedUrl: string | null, opts: {
    locked?: boolean; hint?: string; probing?: boolean
  } = {}): void {
    if (!this.netSignalSelect) return;
    const sel = this.netSignalSelect as HTMLSelectElement;
    // 清空旧选项（DOM API）
    while (sel.firstChild) sel.removeChild(sel.firstChild);
    if (!items.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = '暂无可用节点';
      sel.appendChild(o);
    } else {
      for (const it of items) {
        const o = document.createElement('option');
        o.value = it.url;
        o.textContent = it.label;
        if (it.url === selectedUrl) o.selected = true;
        sel.appendChild(o);
      }
      if (selectedUrl && sel.value !== selectedUrl) sel.selectedIndex = 0;
    }
    sel.disabled = !!opts.locked;
    if (this.btnNetSignalProbe) {
      (this.btnNetSignalProbe as HTMLButtonElement).disabled = !!opts.locked || !!opts.probing;
      (this.btnNetSignalProbe as HTMLButtonElement).textContent = opts.probing ? '测速中…' : '重新测速';
    }
    if (this.netSignalHint) (this.netSignalHint as HTMLElement).textContent = opts.hint || '';
  }

  private copyRoomLink(): void {
    const link = this.netLink ? String((this.netLink as HTMLTextAreaElement).value || '') : '';
    if (!link) { this.showToast('请先生成房间链接', 'warn'); return; }
    this.opts.onNetLinkCopy?.(link);
  }

  // —— 扫码加入（摄像头） ——

  private setQrScanHint(text: string, isError = false): void {
    if (!this.qrScanHint) return;
    this.qrScanHint.textContent = text;
    this.qrScanHint.classList.toggle('is-error', !!isError);
  }

  /**
   * 打开扫码浮层：动态 import('../qrScan.ts') —— 含 jsQR 的懒加载 chunk 只有点扫码才下载
   * （单机/普通联机用户零下载，首屏体积不变）。关闭时立即停摄像头并释放轨道。
   */
  async openQrScan(): Promise<void> {
    if (!this.qrScanModal || this.qrScanModal.classList.contains('is-visible')) return;
    this.qrScanModal.classList.add('is-visible');
    this.qrScanModal.setAttribute('aria-hidden', 'false');
    if (!this._a11yQr) this._a11yQr = trapFocus(this.qrScanModal);
    if (this.qrScanBackdrop) {
      this.qrScanBackdrop.classList.add('is-visible');
      this.qrScanBackdrop.setAttribute('aria-hidden', 'false');
    }
    this.setQrScanHint('正在启动摄像头…');
    try {
      const mod = await import('../qrScan.ts');
      if (!this.qrScanModal.classList.contains('is-visible')) return;  // 加载期间已被关闭
      this._qrScanCtl?.stop?.();
      this._qrScanCtl = mod.startQrScanner({
        video: this.qrScanVideo as HTMLVideoElement,
        onDetect: (text: string) => {
          this.closeQrScan();
          this.opts.onNetScanText?.(text);
        },
        onError: (msg: string) => {
          if (!this.qrScanModal.classList.contains('is-visible')) return;
          this.setQrScanHint(msg, true);
        }
      });
      this.setQrScanHint('对准房主分享的房间二维码，识别后自动进入');
    } catch (e) {
      this.setQrScanHint('扫码模块加载失败，请检查网络后重试，或改用手动加入', true);
    }
  }

  /** 关闭扫码浮层并释放摄像头（仅可见时操作，可安全重复调用）。 */
  closeQrScan(): void {
    try { this._qrScanCtl?.stop?.(); } catch (e) { /* 忽略 */ }
    this._qrScanCtl = null;
    if (this.qrScanModal) {
      this.qrScanModal.classList.remove('is-visible');
      this.qrScanModal.setAttribute('aria-hidden', 'true');
    }
    if (this.qrScanBackdrop) {
      this.qrScanBackdrop.classList.remove('is-visible');
      this.qrScanBackdrop.setAttribute('aria-hidden', 'true');
    }
    if (this._a11yQr) { this._a11yQr.release(); this._a11yQr = null; }
  }

  /** 一键分享房间：优先系统分享面板（onNetShare 内调用 navigator.share），不支持时由 main 回退复制。 */
  private shareRoomLink(): void {
    const link = this.netLink ? String((this.netLink as HTMLTextAreaElement).value || '') : '';
    if (!link) { this.showToast('请先生成房间链接', 'warn'); return; }
    this.opts.onNetShare?.(link);
  }

  /** 座位列表：只写 textContent，昵称允许重名，靠座位标记 + 胜场区分。 */
  setNetSeats(entries: Array<{ name: string, seat: string, wins?: number }>): void {
    if (!this.netSeats) return;
    while (this.netSeats.firstChild) this.netSeats.removeChild(this.netSeats.firstChild);
    for (const e of entries) {
      const row = document.createElement('span');
      row.textContent = `${e.name} · ${e.seat}${typeof e.wins === 'number' ? ` · ${e.wins}胜` : ''}`;
      this.netSeats.appendChild(row);
    }
  }

  setNetBusy(busy: boolean): void {
    for (const btn of [this.btnNetLeave, this.btnNetReconnect, this.btnNetSpectator]) {
      if (btn) btn.disabled = !!busy;
    }
    if (this.btnNetPrimary) {
      this.btnNetPrimary.disabled = busy ? true : this._netPrimaryDisabledByPhase;
    }
  }

  /** 昵称一旦选角即锁定：观战者同样不可改昵称（只读契约）。 */
  setNetNicknameLocked(locked: boolean): void {
    if (this.netNickname) this.netNickname.disabled = !!locked;
  }

  /** 断线/停局时显示「重连」入口；已连接时隐藏。 */
  setNetReconnectAvailable(available: boolean): void {
    if (this.btnNetReconnect) this.btnNetReconnect.hidden = !available;
  }

  /** 终局面板：双方都看到下一局执红提示，只有房主拿到「开下一局」按钮。 */
  setNetNextInfo(text: string, canStart: boolean): void {
    if (this.gameOverNext) {
      this.gameOverNext.textContent = String(text ?? '');
      this.gameOverNext.hidden = !text;
    }
    if (this.btnNetNext) this.btnNetNext.hidden = !canStart;
  }

  syncAll(gs: any, extra: { aiThinking?: boolean, activeIndex?: number } = {}): void {
    this.setTurn(gs.sideToMove, { moveNumber: gs.moveNumber, aiThinking: extra.aiThinking });
    const checked = gs.status === 'check' || gs.status === 'checkmate';
    this.setCheck(checked && !gs.isGameOver(), gs.sideToMove);
    this.renderMoveLog(gs.getMoveLog(), extra.activeIndex != null ? extra.activeIndex : gs.history.length - 1);
    const labelKill = $('#cap-label-kill'), labelAlive = $('#cap-label-alive'), remainRow = $('#flip-remain-row');
    if (labelKill) labelKill.textContent = '吃黑';
    if (labelAlive) labelAlive.textContent = '吃红';
    if (remainRow) remainRow.hidden = true;
    this.renderCaptured(gs.captured);
  }

  // —— T-IM：即时通讯 UI（纯 textContent，禁 innerHTML）——

  /** 绑定身份入口 + 聊天输入/快捷短语/SAS 确认；只派发语义回调，逻辑在 main。 */
  private wireIMEvents(): void {
    // —— 分区 Tab：聊天 / 身份（点顶部徽标也直达身份）——
    if (this.imTabChat) this.imTabChat.addEventListener('click', () => this.setImTab('chat'));
    if (this.imTabId) this.imTabId.addEventListener('click', () => this.setImTab('id'));
    if (this.imIdentityBadge) this.imIdentityBadge.addEventListener('click', (ev: Event) => {
      ev.stopPropagation();
      if (this.imDock?.classList.contains('is-collapsed')) this.expandDock();
      this.setImTab('id');
    });

    const closeMnemonic = (): void => {
      this._mnemonicMode = null; this._pendingMnemonic = '';
      if (this.imMnemonicBox) (this.imMnemonicBox as HTMLElement).hidden = true;
      if (this.imMnemonicInput) (this.imMnemonicInput as HTMLInputElement).value = '';
      if (this.imMnemonicAck) (this.imMnemonicAck as HTMLInputElement).checked = false;
      if (this.imMnemonicConfirm) (this.imMnemonicConfirm as HTMLButtonElement).disabled = false;
      this.renderIdentityPanel();
      this.repositionDock();
    };

    // 创建身份：生成 12 词 → 展示并抄写/复制 → 勾选「已保存」→ 完成（不再要求逐词重敲确认）
    if (this.imIdGenerate) this.imIdGenerate.addEventListener('click', () => {
      const m = this.opts.onIdentityGenerate?.();
      if (!m) { this.showToast('身份生成失败，请重试', 'error'); return; }
      this._mnemonicMode = 'create';
      this._pendingMnemonic = String(m);
      if (this.imMnemonicTitle) this.imMnemonicTitle.textContent = '你的 12 词恢复码';
      if (this.imMnemonicWarn) this.imMnemonicWarn.textContent = '请抄写或复制保存。丢失恢复码将无法找回身份，也不要发给别人。';
      if (this.imMnemonicText) { this.renderMnemonicWords(String(m)); (this.imMnemonicText as HTMLElement).hidden = false; }
      if (this.imMnemonicCopyRow) (this.imMnemonicCopyRow as HTMLElement).hidden = false;
      if (this.imMnemonicInput) (this.imMnemonicInput as HTMLElement).hidden = true;
      if (this.imMnemonicAckRow) (this.imMnemonicAckRow as HTMLElement).hidden = false;
      if (this.imMnemonicAck) (this.imMnemonicAck as HTMLInputElement).checked = false;
      if (this.imMnemonicConfirm) { this.imMnemonicConfirm.textContent = '完成，开始使用'; (this.imMnemonicConfirm as HTMLButtonElement).disabled = true; }
      if (this.imIdPrimaryRow) (this.imIdPrimaryRow as HTMLElement).hidden = true;  // 展示恢复码期间收起入口按钮，聚焦一件事
      if (this.imMnemonicBox) (this.imMnemonicBox as HTMLElement).hidden = false;
      this.repositionDock();
    });
    if (this.imMnemonicAck) this.imMnemonicAck.addEventListener('change', () => {
      if (this.imMnemonicConfirm && this._mnemonicMode === 'create') {
        (this.imMnemonicConfirm as HTMLButtonElement).disabled = !(this.imMnemonicAck as HTMLInputElement).checked;
      }
    });
    if (this.imMnemonicCopy) this.imMnemonicCopy.addEventListener('click', () => {
      const m = this._mnemonicMode === 'create' ? this._pendingMnemonic : String(this.imMnemonicInput?.value || '');
      if (m) void this.copyText(m);
    });
    if (this.imIdRestore) this.imIdRestore.addEventListener('click', () => {
      this._mnemonicMode = 'restore';
      this._pendingMnemonic = '';
      if (this.imMnemonicTitle) this.imMnemonicTitle.textContent = '输入恢复码';
      if (this.imMnemonicWarn) this.imMnemonicWarn.textContent = '粘贴你之前保存的 12 个英文词（空格分隔）。';
      if (this.imMnemonicText) (this.imMnemonicText as HTMLElement).hidden = true;
      if (this.imMnemonicCopyRow) (this.imMnemonicCopyRow as HTMLElement).hidden = true;
      if (this.imMnemonicInput) { (this.imMnemonicInput as HTMLElement).hidden = false; (this.imMnemonicInput as HTMLInputElement).value = ''; }
      if (this.imMnemonicAckRow) (this.imMnemonicAckRow as HTMLElement).hidden = true;
      if (this.imMnemonicConfirm) { this.imMnemonicConfirm.textContent = '恢复身份'; (this.imMnemonicConfirm as HTMLButtonElement).disabled = false; }
      if (this.imIdPrimaryRow) (this.imIdPrimaryRow as HTMLElement).hidden = true;
      if (this.imMnemonicBox) (this.imMnemonicBox as HTMLElement).hidden = false;
      this.repositionDock();
    });
    if (this.imMnemonicCancel) this.imMnemonicCancel.addEventListener('click', closeMnemonic);
    if (this.imMnemonicConfirm) this.imMnemonicConfirm.addEventListener('click', () => {
      const raw = this._mnemonicMode === 'create' ? this._pendingMnemonic : String(this.imMnemonicInput?.value || '').trim();
      if (!raw) { this.showToast('请先粘贴或输入 12 词恢复码', 'warn'); return; }
      if (this._mnemonicMode === 'create' && !this.imMnemonicAck?.checked) {
        this.showToast('请先勾选「我已抄写并妥善保存恢复码」', 'warn'); return;
      }
      try {
        const short = this.opts.onIdentityRestore?.(raw);
        if (short) {
          this.setIdentityBadge(short);
          closeMnemonic();
          this.showToast('身份已就绪，可以开始聊天了', 'success', 2.2);
        }
      } catch (e) {
        this.showToast((e as Error)?.message || '恢复码无效', 'error', 4);
      }
    });
    // —— 本机保险箱：按当前状态只露一个主操作（解锁 / 记住本机 / 忘记本机） ——
    if (this.imVaultUnlock) this.imVaultUnlock.addEventListener('click', async () => {
      const pin = String(this.imVaultPin?.value || '');
      try {
        const short = await this.opts.onVaultUnlock?.(pin);
        if (short) { this.setIdentityBadge(short); if (this.imVaultPin) this.imVaultPin.value = ''; this.showToast('身份已解锁', 'success', 2); }
      } catch (e) { this.showToast((e as Error)?.message || '解锁失败', 'error', 4); }
    });
    if (this.imVaultRemember) this.imVaultRemember.addEventListener('click', async () => {
      const pin = String(this.imVaultPin?.value || '');
      try {
        const res = await this.opts.onIdentityRemember?.(pin, true);
        if (res?.kdf === 'prf') this.showToast('已绑定生物识别，下次刷新免输恢复码', 'success');
        else if (res?.kdf === 'pin') this.showToast('已用 PIN 记住本机，下次刷新免输恢复码', 'success');
        if (this.imVaultPin) this.imVaultPin.value = '';
      } catch (e) { this.showToast((e as Error)?.message || '记住本机失败', 'error', 4); }
    });
    if (this.imVaultForget) this.imVaultForget.addEventListener('click', () => {
      this.opts.onVaultForget?.();
      this.showToast('已忘记本机身份（可用恢复码重新设置）', 'info', 3.5);
    });
    if (this.imChatSend) this.imChatSend.addEventListener('click', () => this.submitChat());
    if (this.imChatInput) this.imChatInput.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter') { ev.preventDefault(); this.submitChat(); }
    });
    if (this.imChatSasConfirm) this.imChatSasConfirm.addEventListener('click', () => {
      this.opts.onChatConfirmTrust?.();
    });
    // im-chat 现为常驻面板（非 details），消息可见即清除未读；由 showDock / 面板点击触发。
    // 快捷短语 chip：一键直发（机与 dock 内同义），textContent 读取，绝不 innerHTML。
    // 旧实现只把短语填进输入框并 focus，等于没有快捷发言；没打开发言条时也无从触发。
    if (this.imChatQuick) this.imChatQuick.addEventListener('click', (ev: Event) => {
      const chip = (ev.target as HTMLElement)?.closest('[data-phrase]');
      if (!chip) return;
      const phrase = String((chip as HTMLElement).dataset.phrase || '');
      if (!phrase) return;
      this.opts.onChatSend?.(phrase);
    });
    // 快捷发言条（不打开聊天框）：同样一键直发；芯片由 setChatQuickPhrases 渲染。
    if (this.quickSayChips) this.quickSayChips.addEventListener('click', (ev: Event) => {
      const chip = (ev.target as HTMLElement)?.closest('[data-phrase]');
      if (!chip || (chip as HTMLButtonElement).disabled) return;
      const phrase = String((chip as HTMLElement).dataset.phrase || '');
      if (phrase) this.opts.onChatSend?.(phrase);
    });
    // 语音：按住说话（快捷发言条 + 聊天输入区各一个按钮，语义一致）。
    // 触屏要点：pointerdown 立刻 setPointerCapture —— 否则手指滑出按钮再松开时 pointerup
    // 不落在按钮上，录音会一直录到 15s 上限才自动停止（误发长语音）。pointercancel 视为取消，不发送。
    const bindMic = (btn: any): void => {
      if (!btn) return;
      btn.addEventListener('pointerdown', (ev: PointerEvent) => {
        ev.preventDefault();
        try { btn.setPointerCapture?.(ev.pointerId); } catch (e) { /* 老浏览器降级 */ }
        void this.startVoiceRecord();
      });
      btn.addEventListener('pointerup', (ev: Event) => { ev.preventDefault(); this.stopVoiceRecord(); });
      btn.addEventListener('pointercancel', (ev: Event) => { ev.preventDefault(); this.cancelVoiceRecord(); });
      btn.addEventListener('pointerleave', (ev: PointerEvent) => { if (ev.pointerType === 'mouse' && this._voiceRecording) this.stopVoiceRecord(); });
      btn.addEventListener('contextmenu', (ev: Event) => ev.preventDefault());
    };
    bindMic(this.quickSayMic);
    bindMic(this.imChatMic);
    // 首次任意触摸/按键时解锁 WebAudio：否则接收方没点过语音按钮，自动播放语音时
    // AudioContext 仍 suspended，会被浏览器自动播放策略静默拦掉。
    if (typeof window !== 'undefined') {
      const unlock = (): void => {
        const c = this.ensureVoiceCtx();
        if (c && c.state === 'suspended') { try { void c.resume(); } catch (e) { /* 忽略 */ } }
      };
      window.addEventListener('pointerdown', unlock, { once: true, passive: true } as AddEventListenerOptions);
      window.addEventListener('keydown', unlock, { once: true });
    }

    // —— 停靠面板折叠 / 状态箭头同步 ——
    if (this.imDockToggle) this.imDockToggle.addEventListener('click', () => this.toggleDock());
    if (this.imDockHead) this.imDockHead.addEventListener('click', (ev: Event) => {
      if ((ev.target as HTMLElement).closest('button, input, summary, a')) return;
      this.toggleDock();
    });
    this.bindStateCarets();

    // —— 弹幕开关（持久化，不涉私钥）——
    if (this.danmakuToggle) this.danmakuToggle.addEventListener('click', () => {
      this._imDanmakuOn = !this._imDanmakuOn;
      try { localStorage.setItem('qin-danmaku-on', this._imDanmakuOn ? '1' : '0'); } catch (e) { /* 降级 */ }
      this.danmakuToggle.textContent = this._imDanmakuOn ? '弹幕 开' : '弹幕 关';
      this.danmakuToggle.setAttribute('aria-pressed', this._imDanmakuOn ? 'true' : 'false');
      if (!this._imDanmakuOn && this.danmakuLayer) {
        this.danmakuLayer.textContent = '';
        this.danmakuLayer.classList.remove('is-visible');
      }
    });

    // —— 气泡：联机收起态的唯一唤起入口，可全屏拖拽，位置持久化 ——
    if (this.imBubble) {
      this.restoreBubblePos();
      this.bindBubbleDrag();
      this.imBubble.addEventListener('click', () => {
        if (this._bubbleDragged) { this._bubbleDragged = false; return; } // 拖拽后的 click 不当作切换
        // 气泡联机态常驻，点击 toggle：收起态→展开（移动端首次显示是收起的），展开态→收起。
        if (this.imDock?.classList.contains('is-collapsed')) this.expandDock();
        else this.toggleDock();
      });
    }

    // —— 终局内嵌聊天：发送走同一语义回调 ——
    if (this.gameoverChatSend) this.gameoverChatSend.addEventListener('click', () => this.submitGameoverChat());
    if (this.gameoverChatInput) this.gameoverChatInput.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter') { ev.preventDefault(); this.submitGameoverChat(); }
    });
  }

  /** 状态箭头：<details>/dock 开合时把 <use> 切到对应图标（语义：↓展开 / →收起）。 */
  private bindStateCarets(): void {
    const details = $$('.im-identity');
    for (const d of details) {
      d.addEventListener('toggle', () => {
        const caret = d.querySelector(':scope > summary .state-caret use');
        if (caret) caret.setAttribute('href', d.open ? '#ic-chevron-down' : '#ic-chevron-right');
      });
    }
    const apply = (open: boolean): void => {
      const use = this.imDockToggle?.querySelector('use');
      if (use) use.setAttribute('href', open ? '#ic-chevron-down' : '#ic-chevron-right');
      if (this.imDockToggle) this.imDockToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (this.imBubble) this.imBubble.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    this._imApplyCaret = apply;
  }
  private _imApplyCaret: ((open: boolean) => void) | null = null;

  private submitChat(): void {
    const input = this.imChatInput as HTMLInputElement | null;
    if (!input) return;
    const text = input.value;
    if (!text.trim()) return;
    this.opts.onChatSend?.(text);
    input.value = '';
  }

  /** 联机会话分区切换：聊天 / 身份。 */
  setImTab(name: 'chat' | 'id'): void {
    const isId = name === 'id';
    if (this.imTabChat) { this.imTabChat.classList.toggle('is-active', !isId); this.imTabChat.setAttribute('aria-selected', String(!isId)); }
    if (this.imTabId) { this.imTabId.classList.toggle('is-active', isId); this.imTabId.setAttribute('aria-selected', String(isId)); }
    if (this.imPaneChat) { this.imPaneChat.classList.toggle('is-active', !isId); (this.imPaneChat as HTMLElement).hidden = isId; }
    if (this.imPaneId) { this.imPaneId.classList.toggle('is-active', isId); (this.imPaneId as HTMLElement).hidden = !isId; }
    if (isId) this.renderIdentityPanel();
    this.repositionDock();
  }

  /** 恢复码按 1–12 编号网格渲染（textContent，方便对照抄写）。 */
  private renderMnemonicWords(m: string): void {
    const box = this.imMnemonicText;
    if (!box) return;
    box.textContent = '';
    box.classList.add('is-grid');
    const words = String(m).trim().split(/\s+/).filter(Boolean);
    words.forEach((w, i) => {
      const span = document.createElement('span');
      span.className = 'im-word';
      const no = document.createElement('i');
      no.textContent = String(i + 1);
      span.appendChild(no);
      span.appendChild(document.createTextNode(w));
      box.appendChild(span);
    });
  }

  /** 内容高度变化后重新贴靠气泡：桌面端防止展开后底部超出视口（移动端固定为底部抽屉，不锚定）。 */
  private repositionDock(): void {
    if (!this.imDock || this.isMobileLayout()) return;
    if (!this.imDock.classList.contains('is-visible') || this.imDock.classList.contains('is-collapsed')) return;
    requestAnimationFrame(() => { try { this.anchorDockToBubble(); } catch (e) { /* 忽略 */ } });
  }

  /** 身份徽标：一行「短码 / 未设身份」，点击可直达身份页。 */
  setIdentityBadge(short: string | null): void {
    this._identityShort = short || null;
    this.renderIdentityPanel();
  }

  /** 本机保险箱状态：has=已记住；unlocked=当前身份即本机身份。只存状态，渲染统一收口。 */
  setVaultState(s: { has: boolean; kdf: 'prf' | 'pin' | null; unlocked: boolean; uidShort: string | null }): void {
    this._vaultState = s;
    this.renderIdentityPanel();
  }

  /**
   * 身份页唯一渲染入口：当前状态一句说清 + 只露一个主动作（创建/解锁/记住/忘记），
   * 技术说明收进折叠帮助，避免旧版“恢复码/PIN/保险箱/三个按钮同时堆叠”。
   */
  private renderIdentityPanel(): void {
    const short = this._identityShort;
    const v = this._vaultState;
    const active = !!short;
    const hasVault = !!v?.has;
    const how = v?.kdf === 'prf' ? '生物识别' : 'PIN';
    if (this.imIdentityBadge) this.imIdentityBadge.textContent = active ? `#${short}` : (hasVault ? '本机已记住' : '未设身份');
    if (this.imIdTitle) this.imIdTitle.textContent = active ? '身份已就绪' : (hasVault ? '解锁本机身份' : '设置棋友身份');
    if (this.imIdDesc) {
      this.imIdDesc.textContent = active
        ? `当前身份 #${short}，可以正常聊天与发弹幕。`
        : (hasVault ? `本机已记住身份 #${v?.uidShort || ''}，解锁即可开始聊天。` : '用于联机聊天与弹幕的身份标识。无需注册、不上传服务器。');
    }
    if (this.imIdPrimaryRow) (this.imIdPrimaryRow as HTMLElement).hidden = active;

    if (this.imVaultBox) {
      const showVault = hasVault || active;
      (this.imVaultBox as HTMLElement).hidden = !showVault;
      if (showVault) {
        const needUnlock = hasVault && !active;
        const canRemember = active && !hasVault;
        if (this.imVaultStatus) {
          if (active && hasVault && v?.unlocked) this.imVaultStatus.textContent = `已记住本机（${how}）· #${short} · 已解锁`;
          else if (active) this.imVaultStatus.textContent = '仅本次有效：刷新后需重新输入恢复码。可记住本机，下次免输。';
          else this.imVaultStatus.textContent = `本机已记住（${how}）· #${v?.uidShort || ''} · ${v?.kdf === 'prf' ? '轻触下方按钮解锁' : '输入 PIN 解锁'}`;
        }
        if (this.imVaultPinRow) (this.imVaultPinRow as HTMLElement).hidden = !(needUnlock || canRemember);
        if (this.imVaultPin) {
          (this.imVaultPin as HTMLElement).hidden = !!(needUnlock && v?.kdf === 'prf'); // 生物识别解锁无需 PIN 输入
          (this.imVaultPin as HTMLInputElement).placeholder = needUnlock ? '输入本机 PIN（6 位以上）' : '设置 PIN（6 位以上，可选）';
        }
        if (this.imVaultUnlock) {
          (this.imVaultUnlock as HTMLElement).hidden = !needUnlock;
          (this.imVaultUnlock as HTMLButtonElement).textContent = v?.kdf === 'prf' ? '轻触解锁' : '输入 PIN 解锁';
        }
        if (this.imVaultRemember) {
          (this.imVaultRemember as HTMLElement).hidden = !canRemember;
          (this.imVaultRemember as HTMLButtonElement).textContent = '记住本机（下次免输）';
        }
        if (this.imVaultForget) (this.imVaultForget as HTMLElement).hidden = !hasVault;
      }
    }
    this.repositionDock();
  }

  /** 追加一条消息（纯 textContent）；语音消息渲染为「语音 N 秒 + 播放」并尝试自动播放。 */
  appendChatMessage(m: { from: string; uidShort: string; nick: string; text: string; mine?: boolean; seq?: number; voiceMs?: number; voiceData?: string }): void {
    if (!this.imChatList) return;
    const empty = this.imChatList.querySelector('.im-chat-empty');
    if (empty) empty.remove();
    const row = document.createElement('div');
    const seat = this._imSeatMap[m.from] || 'spectator';
    const isVoice = !!m.voiceMs;
    row.className = `im-chat-row seat-${seat}` + (m.mine ? ' is-mine' : '') + (isVoice ? ' is-voice' : '');
    if (typeof m.seq === 'number') row.dataset.seq = String(m.seq);
    row.dataset.uid = String(m.uidShort);
    const head = document.createElement('div');
    head.className = 'im-chat-head';
    const seatTag = seat === 'red' ? '红方' : seat === 'black' ? '黑方' : '观战';
    head.textContent = `${m.nick} · #${m.uidShort} · ${seatTag}${m.mine ? ' · 我' : ''}`;
    const body = document.createElement('div');
    body.className = 'im-chat-text' + (isVoice ? ' is-voice' : '');
    if (isVoice) {
      const key = this.voiceKeyOf(m);
      if (m.voiceData) this._voiceMsgs.set(key, m);
      const label = document.createElement('span');
      label.className = 'im-voice-label';
      label.textContent = `语音 ${(m.voiceMs! / 1000).toFixed(1)}s` + (m.voiceData ? '' : '（仅保留记录）');
      body.appendChild(label);
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'voice-play-btn';
      play.textContent = '播放';
      play.disabled = !m.voiceData;
      play.addEventListener('click', (ev) => { ev.stopPropagation(); void this.playVoice(m); });
      body.appendChild(play);
    } else {
      body.textContent = m.text; // 纯文本，杜绝 HTML 注入
    }
    row.appendChild(head);
    row.appendChild(body);
    // 点击高亮：弹幕回溯时复用同一高亮类。
    row.addEventListener('click', () => {
      for (const r of this.imChatList.querySelectorAll('.im-chat-row.is-highlight')) r.classList.remove('is-highlight');
      row.classList.add('is-highlight');
    });
    this.imChatList.appendChild(row);
    this.imChatList.scrollTop = this.imChatList.scrollHeight;
    this._imUnread++;
    this.refreshChatBadge();
    // 语音消息：收到对端语音自动播放（用户手势策略拦截时退化为点击播放）。
    if (isVoice && !m.mine && m.voiceData) void this.playVoice(m);
  }

  /** 弹幕回溯：按 uidShort + seq 定位抽屉里的对应记录并高亮、打开联机会话。 */
  private highlightChatRecord(uidShort: string, seq: number | null): void {
    if (!this.imChatList) return;
    const rows = Array.from(this.imChatList.querySelectorAll('.im-chat-row')) as HTMLElement[];
    let target: HTMLElement | null = null;
    if (seq != null) target = rows.find(r => r.dataset.seq === String(seq) && r.dataset.uid === uidShort) || null;
    if (!target) target = rows.slice().reverse().find(r => r.dataset.uid === uidShort) || null;
    for (const r of rows) r.classList.remove('is-highlight');
    if (target) {
      target.classList.add('is-highlight');
      target.scrollIntoView({ block: 'nearest' });
    }
    this.showDock(true);
    this._imUnread = 0;
    this.refreshChatBadge();
  }

  /** 追加一条系统提示（SAS / 错误 / 门禁原因）。 */
  appendChatNotice(text: string): void {
    if (!this.imChatList) return;
    const row = document.createElement('div');
    row.className = 'im-chat-notice';
    row.textContent = text;
    this.imChatList.appendChild(row);
    this.imChatList.scrollTop = this.imChatList.scrollHeight;
  }

  /** SAS 展示（可选核验）：4×4 等宽分组 + 核验按钮；verified=true 时只显示已核验徽章。 */
  setChatSas(sas: string, verified: boolean): void {
    if (!this.imChatSas) return;
    this.imChatSas.hidden = !sas;
    const code = this.imChatSas.querySelector('.im-sas-code');
    const note = this.imChatSas.querySelector('.im-sas-note');
    const label = this.imChatSas.querySelector('.im-sas-label');
    const btn = this.imChatSasConfirm;
    if (code) code.textContent = sas || '';
    if (label) label.textContent = verified ? '该棋友身份已核验' : '可选核验 · 与对方核对安全码';
    if (note) note.textContent = verified
      ? '已核对并通过语音/其他 App 确认，消息始终端到端加密'
      : '消息已加密、可直接发言；如需确认对方身份，逐字核对后点下方按钮';
    if (btn) (btn as HTMLElement).hidden = verified;
  }

  /** 禁用态：输入/发送置灰，title 给原因（纯语义，不弹窗）。 */
  setChatEnabled(enabled: boolean, reason: string): void {
    this._chatEnabled = !!enabled;
    this._chatReason = reason || '';
    if (this.imChatInput) {
      (this.imChatInput as HTMLInputElement).disabled = !enabled;
      (this.imChatInput as HTMLInputElement).title = reason || '';
    }
    if (this.imChatSend) {
      (this.imChatSend as HTMLButtonElement).disabled = !enabled;
      (this.imChatSend as HTMLButtonElement).title = reason || '';
    }
    if (this.imChatMic) {
      const voiceOk = enabled && this._voiceAllowed;
      (this.imChatMic as HTMLButtonElement).disabled = !voiceOk;
      (this.imChatMic as HTMLButtonElement).title = voiceOk ? '按住说话' : (reason || '当前不能发言');
    }
    // 触屏无 hover：禁用原因必须在输入区旁可见（title 不足以传达）。
    if (this.imChatReason) this.imChatReason.textContent = enabled ? '' : (reason || '');
  }

  /** 语音权限按角色同步：观战席禁用语音按钮（文字仍可用）。 */
  setVoiceAllowed(allowed: boolean): void {
    this._voiceAllowed = !!allowed;
    if (this.quickSayMic && this.quickSayMic.disabled !== undefined && !this._voiceAllowed) {
      this.quickSayMic.disabled = true;
    }
  }

  /** 注入本局绝对阵营映射（host/guest 谁执红由 gameIndex 派生，观战恒灰）。 */
  setChatSeats(map: { host: 'red' | 'black'; guest: 'red' | 'black' }): void {
    this._imSeatMap = { host: map.host, guest: map.guest, spectator: 'spectator' };
  }

  /**
   * 联机会话面板显隐（仅联机态调用）：单机态永远隐藏，杜绝堆叠遮挡。
   * 面板与气泡互斥——联机展开时显示面板、隐藏气泡；收起时整块消失、只留气泡。
   */
  private isMobileLayout(): boolean {
    return typeof matchMedia === 'function' && matchMedia('(max-width: 768px)').matches;
  }

  showDock(visible: boolean): void {
    if (!this.imDock) return;
    if (!visible) {
      this.imDock.classList.remove('is-visible');
      this.imDock.setAttribute('aria-hidden', 'true');
      this.syncDockAffordance();
      return;
    }
    // 移动端默认收起为气泡（避免 340px 浮层盖住棋盘/控制栏/联机面板）；桌面保持展开。
    const collapse = this.isMobileLayout();
    this.imDock.classList.toggle('is-collapsed', collapse);
    this.imDock.classList.add('is-visible');
    this.imDock.setAttribute('aria-hidden', collapse ? 'true' : 'false');
    this._imApplyCaret?.(!collapse);
    this._imUnread = 0;
    this.refreshChatBadge();
    if (!collapse) {
      // 同步锚定到气泡旁：气泡常驻可见、rect 有效，无需 rAF 等待。
      this.anchorDockToBubble();
      this.playDockOpenAnim();
    }
    this.syncDockAffordance();
  }

  /** 气泡点击展开（移动端默认收起态的唯一展开入口；必须清掉 is-collapsed）。 */
  private expandDock(): void {
    if (!this.imDock) return;
    this.imDock.classList.add('is-visible');
    this.imDock.classList.remove('is-collapsed');
    this.imDock.setAttribute('aria-hidden', 'false');
    this._imApplyCaret?.(true);
    this._imUnread = 0;
    this.refreshChatBadge();
    this.anchorDockToBubble();
    this.playDockOpenAnim();
    this.syncDockAffordance();
  }

  /** 收起面板＝整块消失；气泡接管为唯一入口（带未读角标）。 */
  private toggleDock(): void {
    if (!this.imDock) return;
    const collapsed = this.imDock.classList.toggle('is-collapsed');
    this.imDock.setAttribute('aria-hidden', collapsed ? 'true' : 'false');
    this._imApplyCaret?.(!collapsed);
    this.syncDockAffordance();
  }

  /** 气泡在联机态常驻（点击可 toggle 面板）：既是收起态的唤起入口，也是展开态的收起入口。 */
  private syncDockAffordance(): void {
    const online = !!this.imDock?.classList.contains('is-visible');
    if (this.imBubble) {
      this.imBubble.classList.toggle('is-visible', online);
      // 气泡常驻可见、rect 始终有效：首次显示时补采锚点兜底。
      if (online && !this._bubbleAnchor) {
        const r = (this.imBubble as HTMLElement).getBoundingClientRect();
        if (r.width > 0 || r.height > 0) this._bubbleAnchor = { x: r.left, y: r.top };
      }
    }
    this.refreshBubble();
  }

  /** 恢复气泡位置（localStorage，不涉私钥；仅 UX 偏好）。 */
  private restoreBubblePos(): void {
    if (!this.imBubble) return;
    let raw: string | null = null;
    try { raw = typeof localStorage !== 'undefined' ? localStorage.getItem('qin-im-bubble-pos') : null; } catch (e) { /* 隐私模式降级 */ }
    if (!raw) return;
    try {
      const p = JSON.parse(raw) as { x?: number, y?: number };
      if (typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        this.placeBubble(p.x, p.y);
      }
    } catch (e) { /* 坏数据忽略，回默认位置 */ }
  }

  /** 保存气泡位置。 */
  private saveBubblePos(): void {
    if (!this.imBubble) return;
    const r = this.imBubble.getBoundingClientRect();
    try { localStorage.setItem('qin-im-bubble-pos', JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) })); } catch (e) { /* 降级 */ }
  }

  /** 把气泡放到视口内的指定左上角（clamp 边界）。 */
  private placeBubble(x: number, y: number): void {
    if (!this.imBubble) return;
    const w = this.imBubble.offsetWidth || 46;
    const h = this.imBubble.offsetHeight || 46;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const pad = 6;
    const cx = Math.max(pad, Math.min(x, Math.max(pad, vw - w - pad)));
    const cy = Math.max(pad, Math.min(y, Math.max(pad, vh - h - pad)));
    this.imBubble.style.left = `${cx}px`;
    this.imBubble.style.top = `${cy}px`;
    this.imBubble.style.right = 'auto';   // 覆盖 CSS 默认 right/bottom 锚定
    this.imBubble.style.bottom = 'auto';
    this._bubbleAnchor = { x: cx, y: cy };
  }

  /** 气泡全屏拖拽：pointer 事件统一鼠标/触屏；超过阈值才算拖，抬头抬手抑制 click。 */
  private bindBubbleDrag(): void {
    const b = this.imBubble as HTMLElement | null;
    if (!b) return;
    let dragging = false;
    let moved = false;
    let sx = 0, sy = 0;   // 指针按下起点
    let ox = 0, oy = 0;   // 指针在气泡内的偏移
    b.addEventListener('pointerdown', (ev: PointerEvent) => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      dragging = true; moved = false;
      this._bubbleDragged = false; // 新一轮手势：清掉上次的抑制标志
      sx = ev.clientX; sy = ev.clientY;
      const r = b.getBoundingClientRect();
      ox = ev.clientX - r.left; oy = ev.clientY - r.top;
      b.classList.add('is-dragging');
      try { b.setPointerCapture(ev.pointerId); } catch (e) { /* 降级 */ }
      ev.preventDefault();
    });
    b.addEventListener('pointermove', (ev: PointerEvent) => {
      if (!dragging) return;
      if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 4) return; // 阈值：防抖点击
      moved = true;
      const x = ev.clientX - ox, y = ev.clientY - oy;
      this.placeBubble(x, y);
      // 面板若已展开则实时跟随；收起态仅移动气泡本身
      if (this.imDock?.classList.contains('is-visible') && !this.imDock.classList.contains('is-collapsed')) this.anchorDockToBubble();
    });
    const end = (ev: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      b.classList.remove('is-dragging');
      try { b.releasePointerCapture(ev.pointerId); } catch (e) { /* 降级 */ }
      if (moved) { this._bubbleDragged = true; this.saveBubblePos(); }
    };
    b.addEventListener('pointerup', end);
    b.addEventListener('pointercancel', end);
  }

  /** 面板锚定到气泡附近：气泡偏下则面板在上，偏上则面板在下；水平居中后 clamp 进视口。
   *  关键：展开时气泡被 display:none，实时 rect 全 0 会把面板钉到左上角。
   *  因此只读缓存的逻辑锚点（拖拽/恢复/首次显示时采集），首次则按 CSS 默认右下角推算。 */
  private anchorDockToBubble(): void {
    const d = this.imDock as HTMLElement | null;
    if (!d) return;
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    // 气泡联机态常驻可见，实时 rect 有效（旧实现读隐藏气泡的 0 rect 才需缓存兜底）。
    const b = this.imBubble as HTMLElement | null;
    const br = b ? b.getBoundingClientRect() : null;
    const a = br && (br.width > 0 || br.height > 0)
      ? { x: br.left, y: br.top, w: br.width, h: br.height }
      : (() => { const p = this._bubbleAnchor ?? { x: Math.max(6, vw - 14 - 46), y: Math.max(6, vh - 60 - 46) }; return { x: p.x, y: p.y, w: 46, h: 46 }; })();
    const bw = a.w || 46, bh = a.h || 46;
    const bx = a.x + bw / 2, by = a.y + bh / 2;
    // 同步定位：showDock 已先切 is-visible（display:flex），offset 尺寸此刻即有效，
    // 不能再等 rAF——否则动画已在默认左下角开播，之后才瞬移到气泡旁。
    const dw = d.offsetWidth, dh = d.offsetHeight;
    const gap = 10, pad = 8;
    let left = bx - dw / 2;
    let top = by < vh / 2 ? a.y + bh + gap : a.y - dh - gap; // 气泡偏上→面板在下；偏下→面板在上
    left = Math.max(pad, Math.min(left, Math.max(pad, vw - dw - pad)));
    top = Math.max(pad, Math.min(top, Math.max(pad, vh - dh - pad)));
    d.style.right = 'auto';   // 覆盖移动端 CSS 的 left/right/bottom 通栏锚定
    d.style.bottom = 'auto';
    d.style.left = `${Math.round(left)}px`;
    d.style.top = `${Math.round(top)}px`;
    // 动画原点设为朝向气泡的那条边：面板在气泡上方→底边(100%)；在下方→顶边(0%)。
    // 旧实现把这对值写反，导致面板从远离气泡的一侧展开，看起来方向相反。
    const ox = Math.max(0, Math.min(1, (bx - left) / Math.max(1, dw)));
    const originY = by < vh / 2 ? '0%' : '100%';
    d.style.setProperty('--im-origin-x', `${(ox * 100).toFixed(1)}%`);
    d.style.setProperty('--im-origin-y', originY);
  }

  /** 面板展开动效：定位完成后触发，从朝向气泡的边 scale+fade 长出，无位置位移。 */
  private playDockOpenAnim(): void {
    const d = this.imDock as HTMLElement | null;
    if (!d || typeof d.animate !== 'function') return;
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    d.animate(
      [{ opacity: 0, transform: 'scale(.86)' }, { opacity: 1, transform: 'scale(1)' }],
      { duration: 170, easing: 'cubic-bezier(.2,.75,.3,1)' }
    );
  }

  /**
   * 弹幕总线（两种格式，按消息类型区分）：
   *  - 文字弹幕：`玩家昵称：弹幕内容`
   *  - 语音弹幕：`玩家昵称：喇叭图标`（播放中动态脉冲；点击可重播）；同时播放语音（由 appendChatMessage 触发）
   * 三色 + 自己边框；移动端 2 轨；reduced-motion/开关关闭时不飞。
   */
  pushDanmaku(m: { from: string; uidShort: string; nick: string; text: string; mine?: boolean; seq?: number; voiceMs?: number; voiceData?: string }): void {
    if (!this._imDanmakuOn || !this.danmakuLayer) return;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;
    const seat = this._imSeatMap[m.from] || 'spectator';
    const full = String(m.text || '');
    const isVoice = !!m.voiceMs;
    const key = this.voiceKeyOf(m);
    const item = document.createElement('div');
    item.className = `danmaku-item seat-${seat}${m.mine ? ' is-mine' : ''}${isVoice ? ' is-voice' : ''}`;
    item.title = isVoice ? `语音 ${(m.voiceMs! / 1000).toFixed(1)} 秒（点击播放）` : full;
    const nickEl = document.createElement('span');
    nickEl.className = 'dm-nick';
    // 两种格式统一以「昵称：」开头
    nickEl.textContent = `${m.nick}：`;
    item.appendChild(nickEl);
    if (isVoice) {
      if (m.voiceData) this._voiceMsgs.set(key, m);
      item.dataset.voiceKey = key;
      // 内联 SVG（不用 <use>：符号内部路径无法用 CSS 选中做动态）
      const NS = 'http://www.w3.org/2000/svg';
      const horn = document.createElementNS(NS, 'svg');
      horn.setAttribute('viewBox', '0 0 24 24');
      horn.setAttribute('class', 'dm-horn');
      horn.setAttribute('aria-hidden', 'true');
      const cone = document.createElementNS(NS, 'path');
      cone.setAttribute('d', 'M4 9v6h4l5 4V5L8 9z');
      cone.setAttribute('fill', 'currentColor');
      const waves = document.createElementNS(NS, 'path');
      waves.setAttribute('d', 'M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12');
      waves.setAttribute('fill', 'none');
      waves.setAttribute('stroke', 'currentColor');
      waves.setAttribute('stroke-width', '2');
      waves.setAttribute('stroke-linecap', 'round');
      horn.appendChild(cone); horn.appendChild(waves);
      item.appendChild(horn);
      // 语音：喇叭动态由播放状态驱动；自己刚发出发言动画 1.8s 后静止
      if (this._voicePlayingKey === key) item.classList.add('is-speaking');
      if (m.mine) {
        item.classList.add('is-speaking');
        setTimeout(() => { if (item.isConnected) item.classList.remove('is-speaking'); }, 1800);
      }
      item.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (m.voiceData) void this.playVoice(m);
        else this.highlightChatRecord(String(m.uidShort), typeof m.seq === 'number' ? m.seq : null);
      });
    } else {
      const textEl = document.createElement('span');
      textEl.className = 'dm-text';
      textEl.textContent = full.length > 60 ? full.slice(0, 60) + '…' : full;
      item.appendChild(textEl);
      item.addEventListener('click', () => this.highlightChatRecord(String(m.uidShort), typeof m.seq === 'number' ? m.seq : null));
    }
    // 轨道错峰：同屏最多 8 条，超出移除最早一条；移动端 2 轨，桌面 4 轨。
    const lanes = this.danmakuLayer.childElementCount;
    if (lanes >= 8) this.danmakuLayer.firstElementChild?.remove();
    const laneMod = this.isMobileLayout() ? 2 : 4;
    const top = (lanes % laneMod) * 30 + 4;
    item.style.top = `${top}px`;
    item.style.animationDuration = `${9 + (lanes % 3)}s`;
    item.dataset.uid = String(m.uidShort);
    if (typeof m.seq === 'number') item.dataset.seq = String(m.seq);
    item.addEventListener('animationend', () => item.remove());
    this.danmakuLayer.appendChild(item);
    this.danmakuLayer.classList.add('is-visible');
  }

  // —— 语音消息：录音 / 编码 / 播放 / 弹幕喇叭状态 ——

  private voiceKeyOf(m: { uidShort?: string; seq?: number }): string {
    return `${m.uidShort || ''}:${typeof m.seq === 'number' ? m.seq : ''}`;
  }

  private ensureVoiceCtx(): AudioContext | null {
    try {
      if (!this._voiceCtx) {
        const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!AC) return null;
        this._voiceCtx = new AC() as AudioContext;
      }
      return this._voiceCtx;
    } catch (e) { return null; }
  }

  private setVoiceDanmakuSpeaking(key: string, on: boolean): void {
    if (!this.danmakuLayer) return;
    const items = Array.from(this.danmakuLayer.querySelectorAll('.danmaku-item.is-voice')) as HTMLElement[];
    for (const el of items) if (el.dataset.voiceKey === key) el.classList.toggle('is-speaking', on);
  }

  private stopVoicePlayback(updateDanmaku = true): void {
    const oldKey = this._voicePlayingKey;
    if (this._voiceSource) {
      try { this._voiceSource.onended = null; this._voiceSource.stop(); } catch (e) { /* 已停止 */ }
    }
    this._voiceSource = null;
    this._voicePlayingKey = null;
    if (updateDanmaku && oldKey) this.setVoiceDanmakuSpeaking(oldKey, false);
  }

  /** 播放一条语音消息（WebAudio 直接按 μ-law 解码样本播放，无需 media-src/CSP 放行）。 */
  async playVoice(m: { uidShort?: string; seq?: number; voiceData?: string }): Promise<void> {
    if (!m.voiceData) { this.showToast('该语音已过期（仅保留记录）', 'warn', 2.2); return; }
    const ctx = this.ensureVoiceCtx();
    if (!ctx) { this.showToast('当前浏览器不支持语音播放', 'warn', 2.2); return; }
    const key = this.voiceKeyOf(m);
    this.stopVoicePlayback(true);
    try { await ctx.resume(); } catch (e) { /* 被自动播放策略拦截 */ }
    if (ctx.state !== 'running') {
      this.setVoiceDanmakuSpeaking(key, false);
      this.showToast('点击语音消息或弹幕喇叭即可播放', 'info', 2.2);
      return;
    }
    try {
      const bytes = base64UrlToBytes(m.voiceData);
      const samples = muLawToFloat32(bytes);
      const buf = ctx.createBuffer(1, Math.max(1, samples.length), VOICE_SAMPLE_RATE);
      buf.copyToChannel(samples as unknown as Float32Array<ArrayBuffer>, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      this._voiceSource = src;
      this._voicePlayingKey = key;
      src.onended = () => {
        if (this._voicePlayingKey === key) {
          this._voiceSource = null;
          this._voicePlayingKey = null;
          this.setVoiceDanmakuSpeaking(key, false);
        }
      };
      this.setVoiceDanmakuSpeaking(key, true);
      src.start();
    } catch (e) {
      this._voiceSource = null;
      this._voicePlayingKey = null;
      this.setVoiceDanmakuSpeaking(key, false);
      this.showToast('语音播放失败', 'warn', 2.2);
    }
  }

  private setVoiceRecordingUI(on: boolean): void {
    for (const btn of [this.quickSayMic, this.imChatMic]) {
      if (!btn) continue;
      btn.classList.toggle('is-recording', on);
      if (btn === this.quickSayMic) btn.textContent = on ? '松开发送…' : '按住说话';
      else btn.textContent = on ? '松开' : '语音';
    }
  }

  /** 按住说话：录音 → 8kHz μ-law → onVoiceSend(bytes, durMs)。上限 15s，松手自动停止并发送。 */
  private async startVoiceRecord(): Promise<void> {
    if (this._voiceRecording) return;
    if (!this._chatEnabled || !this._voiceAllowed) {
      this.showToast(this._chatReason || '当前不能发言', 'warn', 2.2);
      return;
    }
    const md = navigator.mediaDevices as any;
    if (!md || typeof md.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      this.showToast('当前浏览器不支持语音消息（建议用 Chrome/Edge 或手机浏览器）', 'warn', 2.8);
      return;
    }
    let stream: MediaStream;
    try {
      stream = await md.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      const name = String((e as { name?: string })?.name || '');
      const msg = (name === 'NotAllowedError' || name === 'SecurityError')
        ? '麦克风权限被拒绝：请在地址栏站点权限里允许麦克风后重试'
        : (name === 'NotFoundError' || name === 'OverconstrainedError')
          ? '未检测到可用的麦克风设备'
          : name === 'NotReadableError'
            ? '麦克风被其它应用占用，请关闭后重试'
            : '无法使用麦克风：请检查浏览器麦克风权限';
      this.showToast(msg, 'warn', 3.2);
      return;
    }
    // 在用户手势内解锁音频上下文
    const ctx = this.ensureVoiceCtx();
    try { await ctx?.resume(); } catch (e) { /* 忽略 */ }
    // 编码协商：桌面 Chrome/Android 多为 webm/opus；iOS Safari 仅 mp4(AAC/Opus)；旧 Firefox 走 ogg。
    // 逐个 isTypeSupported + 实际构造兜底（探测通过但构造抛错的环境也存在）。
    const mimes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];
    let rec: MediaRecorder | null = null;
    for (const t of mimes) {
      try {
        if (typeof (MediaRecorder as any).isTypeSupported === 'function' && !(MediaRecorder as any).isTypeSupported(t)) continue;
      } catch (e) { /* 无法探测则直接尝试构造 */ }
      try { rec = new MediaRecorder(stream, { mimeType: t }); break; } catch (e) { rec = null; }
    }
    if (!rec) {
      try { rec = new MediaRecorder(stream); } catch (e) { rec = null; }
    }
    if (!rec) {
      try { stream.getTracks().forEach(t => t.stop()); } catch (e2) { /* 忽略 */ }
      this.showToast('无法启动录音：当前浏览器不支持可用的录音格式，请改用文字/快捷发言', 'warn', 3.2);
      return;
    }
    this._voiceStream = stream;
    this._voiceRecorder = rec;
    this._voiceChunks = [];
    this._voiceStartAt = performance.now();
    this._voiceRecording = true;
    rec.ondataavailable = (ev: BlobEvent) => { if (ev.data && ev.data.size > 0) this._voiceChunks.push(ev.data); };
    rec.onstop = () => { void this.finishVoiceRecord(); };
    try { rec.start(); } catch (e) {
      this._voiceRecording = false;
      try { stream.getTracks().forEach(t => t.stop()); } catch (e2) { /* 忽略 */ }
      this._voiceRecorder = null; this._voiceStream = null;
      this.showToast('无法启动录音', 'warn', 2.2);
      return;
    }
    this.setVoiceRecordingUI(true);
    this._voiceTimer = setTimeout(() => this.stopVoiceRecord(), VOICE_MAX_MS);
  }

  private stopVoiceRecord(): void {
    if (this._voiceTimer) { clearTimeout(this._voiceTimer); this._voiceTimer = null; }
    if (!this._voiceRecording) return;
    this._voiceRecording = false;
    this.setVoiceRecordingUI(false);
    try {
      if (this._voiceRecorder && this._voiceRecorder.state !== 'inactive') this._voiceRecorder.stop();
      else void this.finishVoiceRecord();
    } catch (e) { void this.finishVoiceRecord(); }
  }

  private cancelVoiceRecord(): void {
    if (this._voiceTimer) { clearTimeout(this._voiceTimer); this._voiceTimer = null; }
    if (!this._voiceRecording) return;
    this._voiceDiscard = true;
    this._voiceRecording = false;
    this.setVoiceRecordingUI(false);
    try {
      if (this._voiceRecorder && this._voiceRecorder.state !== 'inactive') this._voiceRecorder.stop();
      else void this.finishVoiceRecord();
    } catch (e) { void this.finishVoiceRecord(); }
  }

  private async finishVoiceRecord(): Promise<void> {
    const discard = this._voiceDiscard; this._voiceDiscard = false;
    const chunks = this._voiceChunks; this._voiceChunks = [];
    const stream = this._voiceStream; this._voiceStream = null;
    const rec = this._voiceRecorder; this._voiceRecorder = null;
    const elapsed = Math.round(performance.now() - this._voiceStartAt);
    try { stream?.getTracks?.().forEach((t: MediaStreamTrack) => t.stop()); } catch (e) { /* 忽略 */ }
    if (discard) return;                 // 手势被系统取消（来电/切后台）：丢弃，不误发
    if (chunks.length === 0) return;
    const blob = new Blob(chunks, { type: rec?.mimeType || 'audio/webm' });
    if (blob.size < 200 || elapsed < 250) { this.showToast('说话时间太短', 'info', 1.8); return; }
    try {
      const ctx = this.ensureVoiceCtx();
      if (!ctx) { this.showToast('当前环境不支持语音处理', 'warn', 2.2); return; }
      const ab = await blob.arrayBuffer();
      let audioBuf: AudioBuffer;
      try {
        audioBuf = await new Promise<AudioBuffer>((resolve, reject) => {
          try {
            const p = ctx.decodeAudioData(ab, resolve, reject);
            if (p && typeof (p as any).then === 'function') (p as any).then(resolve).catch(reject);
          } catch (e) { reject(e); }
        });
      } catch (e) {
        // 常见于 iOS Safari 某些 mp4 录音或浏览器不支持该容器解码：明确告知改用文字
        this.showToast('当前浏览器无法解码录音格式，请改用文字或快捷发言', 'warn', 3.2);
        return;
      }
      const ch: Float32Array[] = [];
      for (let c = 0; c < audioBuf.numberOfChannels; c++) ch.push(audioBuf.getChannelData(c));
      const pcm = downmixResampleToInt16(ch, audioBuf.sampleRate, VOICE_MAX_MS);
      if (!pcm.length) { this.showToast('录音为空，请重试', 'warn', 2.0); return; }
      const mulaw = encodeMuLawPcm(pcm);
      const durMs = Math.max(1, Math.min(VOICE_MAX_MS, Math.round((pcm.length / VOICE_SAMPLE_RATE) * 1000)));
      this.opts.onVoiceSend?.(mulaw, durMs);
    } catch (e) {
      this.showToast('语音处理失败，请重试', 'warn', 2.4);
    }
  }

  /** 终局内嵌聊天条显隐 + 禁用原因可见文字（替代 title，触屏可见）。 */
  showGameoverChat(show: boolean, reason: string): void {
    if (this.gameoverChat) this.gameoverChat.hidden = !show;
    if (this.gameoverChatReason) this.gameoverChatReason.textContent = reason || '';
    if (this.gameoverChatInput) {
      (this.gameoverChatInput as HTMLInputElement).disabled = !show || !!(reason && !reason.includes('可发言'));
    }
    if (this.gameoverChatSend) (this.gameoverChatSend as HTMLButtonElement).disabled = !show;
  }

  appendGameoverChatLine(text: string): void {
    if (!this.gameoverChatLog) return;
    const line = document.createElement('div');
    line.className = 'im-chat-notice';
    line.textContent = text;
    this.gameoverChatLog.appendChild(line);
    this.gameoverChatLog.scrollTop = this.gameoverChatLog.scrollHeight;
  }

  private submitGameoverChat(): void {
    const input = this.gameoverChatInput as HTMLInputElement | null;
    if (!input || !input.value.trim()) return;
    this.opts.onChatSend?.(input.value);
    input.value = '';
  }

  private refreshBubble(): void {
    if (!this.imBubbleCount) return;
    const show = this._imUnread > 0;
    this.imBubbleCount.hidden = !show;
    if (show) this.imBubbleCount.textContent = String(this._imUnread);
  }

  /** 重置聊天区（离开对局时）。 */
  resetChat(): void {
    this.stopVoicePlayback(true);
    if (this._voiceTimer) { clearTimeout(this._voiceTimer); this._voiceTimer = null; }
    if (this._voiceRecording) {
      this._voiceRecording = false;
      try { this._voiceRecorder?.stop?.(); } catch (e) { /* 忽略 */ }
      try { this._voiceStream?.getTracks?.().forEach((t: MediaStreamTrack) => t.stop()); } catch (e) { /* 忽略 */ }
    }
    this._voiceRecorder = null; this._voiceStream = null; this._voiceChunks = []; this._voiceDiscard = false;
    this.setVoiceRecordingUI(false);
    this._voiceMsgs.clear();
    this.setImTab('chat');
    if (this.imChatList) this.imChatList.textContent = '';
    if (this.imChatSas) this.imChatSas.hidden = true;
    if (this.danmakuLayer) {
      this.danmakuLayer.textContent = '';
      this.danmakuLayer.classList.remove('is-visible');
    }
    if (this.gameoverChatLog) this.gameoverChatLog.textContent = '';
    this.showDock(false);
    this._imUnread = 0;
    this.refreshChatBadge();
  }

  /** 渲染快捷短语 chip（textContent）：聊天抽屉与屏上快捷发言条共用同一份短语表。 */
  setChatQuickPhrases(phrases: ReadonlyArray<string>): void {
    this._chatPhrases = phrases.slice();
    this.renderQuickChips(this.imChatQuick, phrases);
    this.renderQuickChips(this.quickSayChips, phrases.slice(0, 4));
  }

  private renderQuickChips(container: any, phrases: ReadonlyArray<string>): void {
    if (!container) return;
    container.textContent = '';
    for (const p of phrases) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'im-chip';
      chip.dataset.phrase = p;
      chip.textContent = p;
      container.appendChild(chip);
    }
  }

  /**
   * 屏上快捷发言条显隐/可用态（不打开聊天框即可一键发言）。
   * visible＝处于联机态；enabled/reason 与聊天门禁同源，禁用原因写进 title 与 aria-disabled。
   */
  setQuickSayVisible(visible: boolean, enabled: boolean, reason: string): void {
    if (!this.quickSay) return;
    (this.quickSay as HTMLElement).hidden = !visible;
    if (!visible) return;
    this.quickSay.classList.toggle('is-disabled', !enabled);
    this.quickSay.title = enabled ? '' : (reason || '');
    for (const el of Array.from(this.quickSayChips?.querySelectorAll('.im-chip') || []) as HTMLButtonElement[]) {
      el.disabled = !enabled;
      el.title = enabled ? '' : (reason || '');
    }
    if (this.quickSayMic) {
      const voiceOk = enabled && this._voiceAllowed;
      (this.quickSayMic as HTMLButtonElement).disabled = !voiceOk;
      (this.quickSayMic as HTMLButtonElement).title = voiceOk ? '按住说话' : (reason || '当前不能发言');
    }
  }

  private refreshChatBadge(): void {
    if (this.imChatCount) this.imChatCount.textContent = `(${this._imUnread})`;
    this.refreshBubble(); // 收起态气泡角标同步，确保唯一入口能提示未读
  }
}

function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!
  ));
}

export function createHUD(opts?: Record<string, any>): HUD { return new HUD(opts); }

export default HUD;
