/**
 * chainLifecyclePolicy.ts —— 联机陷棋哈希链生命周期单一真源（L3 链节校验回归根治）
 *
 * 背景：此前 myChain / verifiers 只在 enterFlipState() 的 `if (isNet()) startNetChain()`
 * 副作用里初始化，且 chain-tip 在数据通道未开时发出即丢弃。于是「离线先切陷棋再建房」
 * 「手动贴码入房立即装配」「下一局 chain-tip 乱序」等入口顺序都会让一端缺链或缺对端链尖，
 * 首次翻棋报「链节校验失败，已拒绝本次翻牌」。
 *
 * 不变量：联机陷棋对局 lifecycle（netBegin / ICE connected / 入房 / 下一局）无条件收敛到
 * planChainLifecycle：链按 (seat, gameIndex) 幂等建立，对端链尖只在同一 gameIndex 内保留，
 * 且通道打开后必发布一次本机链尖。零 three / DOM 依赖，供门禁行为断言与注入式负样本。
 */

export interface ChainLifecycleInput {
  isNet: boolean;
  active: boolean;
  hasState: boolean;
  seat: 'host' | 'guest' | null;
  peer: 'host' | 'guest' | null;
  gameIndex: number;
  /** 当前 myChain 属于哪个 gameIndex；null 表示尚未建链 */
  myChainGameIndex: number | null;
  /** 当前保存的对端 chain-tip 属于哪个 gameIndex；null 表示无同局对端链尖 */
  peerTipGameIndex: number | null;
  /** 当前 gameIndex 下是否已经向对端发布过本机链尖 */
  publishedTip: string | null;
  selfTip: string | null;
  channelOpen: boolean;
}

export interface ChainLifecyclePlan {
  /** 需创建/恢复本 seat 的本局哈希链（重建时清空 reveals / pendingIntents） */
  initChain: boolean;
  /** 允许保留上一轮保存的对端链尖/验证器（仅同局有效） */
  keepPeerVerifier: boolean;
  /** 需在数据通道上发布本机 chain-tip（含通道打开后的补齐重发） */
  publishTip: boolean;
}

export function planChainLifecycle(input: ChainLifecycleInput): ChainLifecyclePlan {
  const eligible = input.isNet && input.active && input.hasState && input.seat !== null;
  if (!eligible) return { initChain: false, keepPeerVerifier: false, publishTip: false };
  const initChain = input.myChainGameIndex !== input.gameIndex;
  const keepPeerVerifier = !initChain && input.peerTipGameIndex === input.gameIndex && input.peer !== null;
  const publishTip = input.channelOpen && (initChain || input.publishedTip !== input.selfTip || input.selfTip === null);
  return { initChain, keepPeerVerifier, publishTip };
}

/**
 * 双源预检失败时的分流：缺链尖/缺验证器属于「同步未完成」，须补齐并重发本机链尖，
 * 不得报「链节校验失败」（该文案专指链节哈希被篡改/跳节，误报会冤枉对端作弊）。
 */
export function planChainVerifyFailure(input: {
  hasHostVerifier: boolean;
  hasGuestVerifier: boolean;
  hostCanVerify: boolean;
  guestCanVerify: boolean;
}): 'resync' | 'tamper' {
  if (!input.hasHostVerifier || !input.hasGuestVerifier) return 'resync';
  if (!input.hostCanVerify || !input.guestCanVerify) return 'tamper';
  return 'tamper';
}
