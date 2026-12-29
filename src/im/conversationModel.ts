/**
 * conversationModel.ts —— 社交主程演进预留：最小会话/联系人视图（A-09 / B3）
 *
 * 目的 2（主程演进）：当前以游戏为主程，聊天依附于 Role + gameIndex；
 * 后期以 IM 为主程时，会话与联系人必须以 uid 为主键、与具体玩法/对局编号解耦。
 * 本模块只导出纯类型与 uid 路由构造助手，**不引入新 UI/面板、不接线、不改 ChatStore/ChatSession**。
 */

export type ConversationKind = 'direct' | 'room' | 'group';

/** 联系人最小视图：身份以 uid 为主键，与 gameIndex / 席位无关。 */
export interface ContactRef {
  uid: string;
  nick: string;
  verified?: boolean;
  lastSeenAt?: number;
}

/** 会话最小路由视图：可脱离当前对局独立存在并承载 outbox 条目。 */
export interface ConversationRef {
  id: string;
  kind: ConversationKind;
  /** 单聊为对端 uid；群聊/房间为主持人或房间主体 uid；与 gameIndex 完全解耦。 */
  peerUid: string;
  contact?: ContactRef;
  lastSeq?: number;
  lastTs?: number;
  unread?: number;
}

export const DIRECT_CONVERSATION_PREFIX = 'direct:';

export function directConversationId(peerUid: string): string {
  if (typeof peerUid !== 'string' || !peerUid) throw new Error('conversation 需要合法 peerUid');
  return `${DIRECT_CONVERSATION_PREFIX}${peerUid}`;
}

/** 由 uid 构造单聊路由视图，供未来社交主程与 Outbox.conversationId 对齐。 */
export function makeDirectConversation(peerUid: string, contact?: ContactRef): ConversationRef {
  return {
    id: directConversationId(peerUid),
    kind: 'direct',
    peerUid,
    ...(contact ? { contact } : {})
  };
}
