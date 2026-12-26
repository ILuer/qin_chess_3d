/**
 * roomFlow.ts —— 联机入房/重连/自动接观众的路径决策（G-09 / T-15）
 *
 * 纯函数、零 DOM / 零 WebRTC 依赖；把 main.ts 中原本只能靠源码正则锁定的
 * 分支条件抽成可导入、可注坏样本的行为契约，业务语义原样保留。
 */

/** 公共信令模式：仅当 transport + roomId + roomSecret 齐备；否则回退离线手动码流程 */
export function reconnectViaSignal(net: {
  signalTransport: unknown | null | undefined;
  roomId: string | null | undefined;
  roomSecret: string | null | undefined;
}): boolean {
  return !!net.signalTransport && !!net.roomId && !!net.roomSecret;
}

/** 重连新建 SignalingSession 必须继承 roomId（answer/join-answer 自动帧按房间号配对） */
export function inheritRoomId(roomId: string | null | undefined): string | undefined {
  return roomId ?? undefined;
}

export type HostHelloAction = 'ignore' | 'reconnect' | 'republish';

/** 房主断线/停局判据；connected 但未 ready 也算断线 */
export function isHostBroken(input: {
  halted: boolean;
  disconnected: boolean;
  sessionState: string | null | undefined;
  ready: boolean;
}): boolean {
  const st = input.sessionState;
  return input.halted || input.disconnected || st === 'disconnected' || st === 'failed'
    || (st === 'connected' && !input.ready);
}

/** 房主收到客人 HELLO 的决策：断线时自动重走握手（且防重入），否则重发已发布的 offer */
export function planHostOnHello(input: {
  kind: string;
  helloKind: string;
  role: string;
  hostBroken: boolean;
  netReconnecting: boolean;
  publishedOfferCode: string | null | undefined;
}): HostHelloAction {
  if (input.kind !== input.helloKind || input.role !== 'host') return 'ignore';
  if (input.hostBroken) return input.netReconnecting ? 'ignore' : 'reconnect';
  return input.publishedOfferCode ? 'republish' : 'ignore';
}

/** 观战链接订阅成功后是否自动发加入请求（无需手动贴码） */
export function shouldSpectatorAutoJoin(input: {
  role: string;
  publishedOfferCode: string | null | undefined;
  hasPeer: boolean;
  sessionState: string | null | undefined;
  roomId: string | null | undefined;
}): boolean {
  return input.role === 'spectator' && !input.publishedOfferCode && input.hasPeer
    && input.sessionState === 'idle' && !!input.roomId;
}

/** 房主自动接入观众前的帧校验：与手动接入同房间号语义、停局不接 */
export function shouldAutoAcceptSpectatorJoin(msg: {
  kind: string;
  role?: string | null;
  roomId?: string | null;
}, netRoomId: string | null | undefined, halted: boolean): boolean {
  return !halted && !!netRoomId && msg.kind === 'join' && msg.role === 'spectator'
    && msg.roomId === netRoomId;
}

export type AttachRoomLinkPlan = 'attach' | 'manual-code-hint' | 'reject';

/** 扫码接入当前会话的判定：未选角走房间链接；已选角未连接时须角色匹配且有 sig */
export function planAttachRoomLink(input: {
  modeRole: string | null;
  target: 'guest' | 'spectator';
  ready: boolean;
  hasSignalTransport: boolean;
  halted: boolean;
  linkSig: string | null | undefined;
}): AttachRoomLinkPlan {
  if (input.modeRole !== input.target || input.ready || input.hasSignalTransport || input.halted) return 'reject';
  return input.linkSig ? 'attach' : 'manual-code-hint';
}
