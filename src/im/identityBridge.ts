/**
 * identityBridge.ts —— T-29 身份胶水外迁（main.ts → root 层纯逻辑桥）
 *
 * 职责：把 main.ts 的身份注入 / 恢复码暂存 / 保险箱封装 / 快速解锁 / 忘记本机
 *       从入口文件剥离，行为与迁移前逐字等价。
 * 边界：只依赖 identity / identityVault 与最小化结构接口；不碰 three/DOM，
 *       不持有 net / hud / storage 快照——全部通过 deps getter 实时读取。
 * 纪律：明文恢复码仅在本工厂闭包内暂存，供「记住本机」封装使用，绝不落盘或外泄。
 */

import {
  generateMnemonic, isValidMnemonic, deriveIdentity, type IdentityKeys
} from './identity.ts';
import {
  loadVault, createIdentityVault, unlockIdentityVault, clearVault,
  type VaultKdf, type VaultStorage
} from './identityVault.ts';

/** 保险箱状态：给 HUD 显示「本机已记住 / 可快速解锁 / 未记住」。 */
export interface IdentityVaultState {
  has: boolean;
  kdf: VaultKdf | null;
  unlocked: boolean;
  uidShort: string | null;
}

/** 结构化 peer 契约（不 import 入口的 NetRuntime / ChatSession 实例） */
export interface IdentityBridgeSession {
  setIdentity(keys: IdentityKeys): void;
}

export interface IdentityBridgeSpectator {
  readonly chatSession: IdentityBridgeSession | null;
}

export interface IdentityBridgeChatStore {
  setStorageKey(encKey: Uint8Array, uid?: string): void;
}

export interface IdentityBridgeNet {
  readonly spectators: IdentityBridgeSpectator[];
}

/** IM 运行时视图（A6：身份根/chatStore/主会话归 ImRuntime 所有，本桥只经此读写） */
export interface IdentityBridgeIm {
  identity: IdentityKeys | null;
  installIdentity(keys: IdentityKeys): void;
  clearIdentity(): void;
}

export interface IdentityBridgeHud {
  setIdentityBadge(uidShort: string | null): void;
  setVaultState(state: IdentityVaultState): void;
}

export interface IdentityBridgeDeps {
  getNet(): IdentityBridgeNet;
  getIm(): IdentityBridgeIm;
  getHud(): IdentityBridgeHud;
  getStorage(): VaultStorage | null;
  refreshChatGate(): void;
  driveChatHandshake(): void;
  /** IM 身份就绪后的旁路回调（如预热语音降噪模型）；不阻塞身份注入 */
  onIdentityReady?(): void;
}

export interface IdentityBridge {
  generateMnemonic(): string;
  install(keys: IdentityKeys): string;
  restore(mnemonic: string): string;
  vaultStateSnapshot(): IdentityVaultState;
  remember(pin: string, preferBiometric: boolean): Promise<{ kdf: VaultKdf; downgraded: boolean }>;
  quickUnlock(pin: string): Promise<string>;
  forget(): void;
}

/**
 * 构造身份桥。deps 全部是 getter/回调，跟随 main.ts 的可变局部（hud / net / storage），
 * 绝不在构造时快照；net 声明之后调用即可，函数声明提升保证薄壳转发安全。
 */
export function createIdentityBridge(deps: IdentityBridgeDeps): IdentityBridge {
  /** 当前已确认的恢复码（仅内存，供「记住本机」封装；不落盘，也不对外暴露）。 */
  let identityMnemonicInMemory = '';

  /** 身份公共注入尾段：把已派生的 IdentityKeys 装进运行时并续接所有会话。 */
  function install(keys: IdentityKeys): string {
    const net = deps.getNet();
    const hud = deps.getHud();
    // 身份根 + 按 uid 分片重读加密历史 + 主会话 setIdentity 统一由 ImRuntime 承接（A6）；
    // 🔴 死锁根因：chatSession 在 netBegin 时构造，若当时无身份，构造快照 opt.identity 恒为 null，
    // 旧的 kick() 因此永远 return，"加密会话建立中"卡死。必须把身份注入到已存在的会话实例。
    deps.getIm().installIdentity(keys);
    hud.setIdentityBadge(keys.uidShort);
    // 观战链路会话仍挂在 net.spectators 上（host 侧每条观众链路各持一个 ChatSession），逐一注入。
    for (const sp of net.spectators) sp.chatSession?.setIdentity(keys);
    deps.driveChatHandshake();   // 身份就绪后立即驱动；通道未 open 也不丢（缓存帧由看门狗重发）
    hud.setVaultState(vaultStateSnapshot());
    deps.refreshChatGate();
    deps.onIdentityReady?.();   // IM 登录完成：后台预热语音降噪，不等首次录音
    return keys.uidShort;
  }

  /** 身份：用恢复码派生身份（仅内存）。返回短 UID 或抛错由 UI 捕获。 */
  function restore(mnemonic: string): string {
    if (!isValidMnemonic(mnemonic)) throw new Error('恢复码无效（词表或校验和不匹配）');
    // 暂存规范化恢复码，仅供紧随其后的「记住本机」封装使用；不落盘，封装后立即清零。
    identityMnemonicInMemory = mnemonic.replace(/\s+/g, ' ').trim().toLowerCase();
    return install(deriveIdentity(mnemonic));
  }

  /** 保险箱状态：给 HUD 显示「本机已记住 / 可快速解锁 / 未记住」。 */
  function vaultStateSnapshot(): IdentityVaultState {
    const rec = loadVault(deps.getStorage());
    const id = deps.getIm().identity;
    return {
      has: !!rec,
      kdf: rec?.kdf ?? null,
      unlocked: !!id && !!rec && id.uid === rec.uid,
      uidShort: rec?.uidShort ?? null
    };
  }

  /** 把当前（内存中的）身份写入本机保险箱：生物识别优先，无硬件降级 PIN。 */
  async function remember(pin: string, preferBiometric: boolean): Promise<{ kdf: VaultKdf; downgraded: boolean }> {
    const im = deps.getIm();
    const hud = deps.getHud();
    if (!im.identity) throw new Error('请先设置身份再记住本机');
    if (!identityMnemonicInMemory) throw new Error('恢复码仅暂存在本次设置流程中，请重新用恢复码设置身份后再记住本机');
    try {
      const res = await createIdentityVault(
        identityMnemonicInMemory,
        { uid: im.identity.uid, uidShort: im.identity.uidShort },
        { storage: deps.getStorage(), pin, preferBiometric }
      );
      hud.setVaultState(vaultStateSnapshot());
      return { kdf: res.kdf, downgraded: res.downgraded };
    } finally {
      // 明文恢复码用完即弃：无论成功失败都从内存抹除，缩小驻留窗口。
      identityMnemonicInMemory = '';
    }
  }

  /** 快速解锁：读本机保险箱 → 生物识别轻触 / PIN → 派生身份并注入。 */
  async function quickUnlock(pin: string): Promise<string> {
    const rec = loadVault(deps.getStorage());
    if (!rec) throw new Error('本机没有已记住的身份');
    const { mnemonic } = await unlockIdentityVault(deps.getStorage(), { pin });
    const keys = deriveIdentity(mnemonic);
    if (keys.uid !== rec.uid) throw new Error('解锁出的身份与本机记录不一致');
    return install(keys);
  }

  /** 忘记本机：清除保险箱 + 内存身份（聊天历史密文留待下次身份重设时用新 key 解不开，自动为空）。 */
  function forget(): void {
    const hud = deps.getHud();
    clearVault(deps.getStorage());
    deps.getIm().clearIdentity();
    identityMnemonicInMemory = '';
    hud.setIdentityBadge(null);
    hud.setVaultState(vaultStateSnapshot());
    deps.refreshChatGate();
  }

  return {
    generateMnemonic, install, restore, vaultStateSnapshot,
    remember, quickUnlock, forget
  };
}
