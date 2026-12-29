/**
 * controlsSyncPolicy.ts —— 跨玩法控件同步职责划分单一真源（L3 陷棋设置失效根因收敛）
 *
 * 共用设置（音效/环境/音量/人机难度/视角/跟随相机/联机按钮）必须与玩法分流解耦：
 * 任何玩法下都必须无条件同步，不得因当前处于陷棋态而早退。
 * 玩法专属控件（悔棋按钮文案与可用性、大师档可用性）才按玩法分流。
 */

export const SHARED_SETTING_SYNCS = Object.freeze([
  'setNetState',
  'setAIState',
  'setSoundState',
  'setAmbientState',
  'setVolumeStates',
  'setFlipState',
  'setTopViewState',
  'setFollowCamState'
] as const);

export const MODE_SPECIFIC_SYNCS = Object.freeze([
  'setUndoEnabled',
  'setUndoLabel',
  'setMasterAvailable'
] as const);

export function partitionControlSync(): {
  shared: readonly string[];
  mode: readonly string[];
} {
  return { shared: SHARED_SETTING_SYNCS, mode: MODE_SPECIFIC_SYNCS };
}
