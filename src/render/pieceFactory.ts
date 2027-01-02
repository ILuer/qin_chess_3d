/**
 * src/render/pieceFactory.js
 * ------------------------------------------------------------
 * 秦式棋子工厂 —— 七种棋子 = 七个可辨识的人物/器物立体形象。
 * 100% 由 Three.js 内置几何体程序化组合，零外部模型资源。
 *
 * 形象设计（剪影互不雷同）：
 *   'P' 兵/卒  → 秦步兵：介帻 + 皮甲，持戈与圆盾，最矮小前倾
 *   'N' 马     → 骑兵：人骑在马上，马四腿前腿抬起，骑手持长戟斜指
 *   'B' 象/相  → 书生：进贤冠 + 宽袖深衣，双手捧简牍，无兵器
 *   'A' 士/仕  → 卫兵：武弁 + 筒袖铠，双手拄剑于身前，笔直对称
 *   'R' 车     → 双马战车：两匹战马并排 + 车舆 + 御马兵 + 持戈兵 + 小旗
 *   'C' 炮     → 抛石车（修正朝向）：A 字木架 + 抛杆朝前 + 配重箱 + 两名操作士兵
 *   'K' 将/帅  → 主帅端坐龙椅：龙椅（扶手/椅背/底座）+ 坐姿人物 + 鹖冠立缨 + 帅旗
 *
 * 阶段二分组契约 2.0（去基座后，见 qin-refactor-master-plan §1.2）：
 *   root > orient > idleGroup > [body meshes] + [命名子组]
 *   K: body | throne | crown | sword | banner
 *   C: trebuchet | cart | soldierL | soldierR
 *   R: horses | body | driver | spearman
 *   P: body | arm | legs
 *   A: body | arms | sword
 *   N: bodyHorse | legFL | legFR | legBL | legBR | rider
 *   B: robe | arms
 *   公共零件（如 R 车轮）归入 idleGroup 顶层，不作为独立子组。
 *
 *   orient 继承阵营旋转（红方朝 -Z，黑方绕 Y 转 180°）。
 *   子 Group 通过 root.userData.subGroups 或 orient.getObjectByName(name) 访问。
 *
 * 契约导出：
 *   createPieceMesh(type, side, opts?) -> THREE.Group
 *     - 局部原点在地面接触点 (y=0)，整体沿 +Y 生长
 *     - group.userData.pieceType / pieceSide 已设置
 *     - 所有子 mesh castShadow = true
 *     - group.userData.dispose() 可安全释放（内部引用计数，共享几何体）
 *     - userData.baseMesh = null（无底座，兼容旧读取方）
 *     - opts.lodLevel = 0（默认，完整）/ 1（低模，仅 R/C/K 生效，lod-spec §2）——
 *       工程侧 LOD 切换用 lodLevel=1 建低模模板，与 lod0 模板独立缓存
 *
 * 性能说明（对契约的一处**优化性偏离**，见 docs/art-bible.md）：
 *   每枚棋子由 28~45 个几何"零件"塑形，但在构建期按材质
 *   mergeGeometries 合并为 3~7 个 Mesh，把 32 枚棋子的 draw call
 *   从 ~1200 压到 ~150，保证 1080p / 60fps。视觉细节量不变。
 *
 * ── B8（C-07）门面化说明（2026-12-30）──
 *   旧程序化几何构造段（常量 / 几何简写 / Parts / 七兵种 BUILDERS / buildTemplate /
 *   模板缓存 / M-01 取证钩子）已逐字归位到 `./legacy/pieceGeometryLegacy.ts`。
 *   本文件仅保留对外契约门面：10 个既有导出名、签名、数值逐一不变，
 *   外部 `import ... from './pieceFactory.ts'` 路径零改动。
 *   procRig 装配与 LOD / dispose 生命周期继续在此统一收口。
 */

import { createGlbPieceMesh, glbAssemblyEnabled } from './glbAssembly.ts';
import { createProcRigPieceMesh, procRigEnabled } from './procRig.ts';
import { capturePiecePoseBaseline } from './piecePose.ts';
import { variantKey } from './accessories.ts';
import {
  PIECE_GLYPH, PIECE_TOP_Y, _getTemplate, _collectSubgroupMeshes, disposeLegacyGeometry
} from './legacy/pieceGeometryLegacy.ts';

export {
  PIECE_BASE_RADIUS, PIECE_MAX_RADIUS, PIECE_GLYPH, PIECE_TOP_Y,
  LOD_TYPES, K_IDLE_SCALE, __debugCollectParts
} from './legacy/pieceGeometryLegacy.ts';

/**
 * GLB 装配开关（P4-WIRE-02）：**模块加载时求值一次**，避免每次建棋都解析 URL。
 * 默认关闭；`?glb=1` 开启。关闭时 `createPieceMesh` 走**完全相同的**程序化路径（零回归）。
 */
const GLB_SWITCH = glbAssemblyEnabled();

/**
 * 手搓刚性蒙皮开关（P4-PROC-01）：🔴 2026-12-01 更正——**默认开启走 procrig**；
 *   `?procrig=0` 显式回退本程序化路径（供 A/B 对比测绘）。
 *   原文「默认关闭；`?procrig=1` 开启」已作废，留此供追溯。
 * 关闭时下面的分支整段跳过 ⇒ 现有程序化路径逐字节不变。
 */
const PROCRIG_SWITCH = procRigEnabled();

/**
 * 创建一枚棋子。
 * @param {'K'|'A'|'B'|'N'|'R'|'C'|'P'} type
 * @param {'r'|'b'} side
 * @param {{lodLevel?: 0|1}} [opts] L4b：lodLevel=1 建低模模板（仅 R/C/K 生效，§2.2）；
 *   工程侧（LOD 切换）按距离/档位用 lodLevel=0/1 各建一套模板，`THREE.LOD` 或距离切换显示。
 * @returns {THREE.Group}
 */
export function createPieceMesh(type: string, side: string, opts?: any): any {
 try {
  // ─────────────────────────────────────────────────────────────────────────
  // P4-WIRE-02 · GLB 装配路径（**默认关闭**，?glb=1 开启）
  //
  // 语义（ADR 见 docs/fight/68 §10.5 / §11）：
  //   · 关闭（默认）：本分支**直接跳过**，下方程序化路径逐字节不变 ⇒ 零回归。
  //   · 开启：优先取已就绪的 GLB 模板 → `createGlbPieceMesh` 返回 Group；
  //           未就绪/加载失败/装配异常 → 返回 null → **落回下方程序化路径**（三级降级）。
  //   · 动态 import：GLTFLoader 只在 ?glb=1 时按需下载，默认包零字节增量。
  //
  // ⚠️ 只接 `P`（本轮仅一件 L1 人形基础甲），其余兵种恒走程序化，避免污染既有外观。
  // ─────────────────────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────────
  // P4-PROC-01 · 手搓刚性蒙皮路径（🔴 2026-12-01 更正：**默认开启**，?procrig=0 回退；
  //   原文「默认关闭，?procrig=1 开启」作废，留此供追溯）
  //   纯代码 BufferGeometry + 刚性单骨（skinWeight 恒 1）+ AO 烘进顶点色
  //   + 单材质 ⇒ 1 draw call / 枚。关闭时整段跳过，零影响。
  // ─────────────────────────────────────────────────────────────────────────
  if (PROCRIG_SWITCH) {
    const pr = createProcRigPieceMesh(type, side, {
      lodLevel: (opts && opts.lodLevel >= 1) ? 1 : 0,
      glyph: PIECE_GLYPH[side] ? PIECE_GLYPH[side]![type] : '',
      topY: PIECE_TOP_Y[type] || 0.9,
      noAO: !!(opts && opts.noAO) || /[?&]noao=1\b/.test(window.location.search)
    });
    if (pr) return pr;
  }

  if (GLB_SWITCH) {
    const g = createGlbPieceMesh(type, side, {
      lodLevel: (opts && opts.lodLevel >= 1) ? 1 : 0,
      targetHeight: PIECE_TOP_Y[type] || 0.9,
      glyph: PIECE_GLYPH[side] ? PIECE_GLYPH[side]![type] : '',
      topY: PIECE_TOP_Y[type] || 0.9
    });
    if (g) return g;                       // GLB 成功 → 直接返回
    // 否则落到下方程序化路径（不抛错、不记录失败以外的副作用）
  }

  // L4b：低模模板独立缓存桶（lod0 沿用旧 key，向后兼容）
  const lodLevel = (opts && opts.lodLevel >= 1) ? 1 : 0;
  const lodKey = lodLevel > 0 ? type + side + ':lod1' : type + side;
  // ★ M-05 资产化：可选变体装配表（缺省 undefined → 完全走原几何路径，缓存键与外显行为零变化）
  const variantSet: Record<string, string> | undefined = (opts && opts.variantSet) ? opts.variantSet : undefined;
  const vk = variantSet ? variantKey(variantSet) : '';
  const tpl = _getTemplate(type, side, lodLevel, variantSet);

  const group = tpl.root.clone(true);
  tpl.count++;

  group.name = 'piece_' + lodKey + (vk ? '@' + vk : '');
  group.userData.pieceType = type;
  group.userData.pieceSide = side;
  group.userData.lodLevel = lodLevel;   // L4b：实例携带模板档位，供工程切换逻辑判读
  group.userData.variantSet = variantSet || null;   // M-05：换装态装配表（默认 null）
  group.userData.variantKey = vk;                    // M-05：换装态缓存键（默认 ''）
  group.userData._tpl = tpl;            // L4b：当前模板引用（setPieceLod 切换后迁移，供 dispose 计数）
  group.userData.glyph = PIECE_GLYPH[side]![type];
  group.userData.topY = PIECE_TOP_Y[type] || 0.9;

  // H2：缓存 orient / idleGroup 引用（建棋一次查表，动画热路径每帧直接读 userData，
  // 消除 tickIdle 热路径每帧 64 次 getObjectByName（旧 _moveFlourish / captureStrike 已于 AN-14 删除）。
  const orientRef = group.getObjectByName('orient') || group;
  group.userData._orient = orientRef;
  group.userData._idleGroup = orientRef.getObjectByName('idleGroup') || orientRef;

  // 解析子组名 → Object3D 引用（clone 后 orient 已重建，需重新查找）
  if (group.userData._subGroupNames) {
    group.userData.subGroups = {};
    for (const name of group.userData._subGroupNames) {
      group.userData.subGroups[name] = orientRef.getObjectByName(name) || null;
    }
  }

  group.traverse(function (o: any) {
    if (o.isMesh) {
      o.castShadow = true;
      // 无底座：棋子自身不接收阴影，阴影由棋盘面承接形成"踩实"锚点
      o.receiveShadow = false;
    }
  });
  // clone 后 userData 为 JSON 深拷贝，骨骼/材质引用必须在实例上重新捕获
  capturePiecePoseBaseline(group);
  // 无底座：baseMesh 恒为 null（兼容旧读取方，V1 验收点）
  group.userData.baseMesh = null;

  let released = false;
  group.userData.dispose = function () {
    if (released) return;
    released = true;
    if (group.parent) group.parent.remove(group);
    // H3（关键修正）：只做引用计数释放，绝不在此处释放模板几何。
    // 模板几何统一收口到 disposePieceFactory()（卸载期一次性释放）——
    // 否则悔棋/重开 count 归零会销毁模板、紧接着重建 7×2 套几何造成卡顿。
    // L4b：走 _tpl 引用（setPieceLod 切换档位后计到当前模板，而非创建时模板）。
    const t = group.userData._tpl || tpl;
    if (t.count > 0) t.count--;
  };

  return group;
 } catch (e) {
  console.error('[RENDER:pieceFactory] createPieceMesh 棋子实例化异常', { type, side }, e);
  throw e;
 }
}

/**
 * L4b · 运行时切换棋子几何档位（高模 lod0 ↔ 低模 lod1）。
 *
 * 原理：lod0/lod1 模板的子组结构完全一致（同一份 BUILDERS + 同一套关节平移 +
 * 同一材质族合并决策），仅几何段数不同 → 按「子组名 + mesh 索引」一一替换
 * 实例 mesh 的 geometry 即可完成切换，零重建、零 pop（几何在同一局部坐标系）。
 *
 * swap 保护（由调用方 main.js 负责）：busy/selected 状态下不调用本函数；
 * 本函数只做结构一致性防御。
 *
 * @param {THREE.Group} group 棋子实例（createPieceMesh 返回）
 * @param {0|1} lodLevel 目标档位：0=高模（近景），1=低模（远景，仅 R/C/K 生效）
 * @returns {boolean} 是否发生了切换（供调用方统计 / H1 埋点）
 */
export function setPieceLod(group: any, lodLevel: number): boolean {
  if (!group || !group.userData || !group.userData.pieceType) return false;
  // 🔴 P4-FIX-LODSKIN：procRig 棋子（手搓几何 + 刚性单骨蒙皮）**不参与程序化 LOD**。
  //   曾经的 bug：本函数对 R/C/K 放行后，用 _getTemplate 建出【程序化】低模模板，
  //   再把它的 geometry 赋给 procRig 的 SkinnedMesh —— 那份几何有 uv、**没有 skinWeight**、
  //   idx=72/pos=40，而对象仍是蒙皮管线 ⇒ WebGPU 严格校验报
  //   「Vertex buffer slot 4 required ... was not set」，每个 draw 抛一次；WebGL 缺省填 0 不报。
  //   判据选 procRigDriven（显式语义）而非 !_tpl：程序化棋子的 _tpl 在创建时恒被赋为模板对象
  //   （见 createPieceMesh 里 `group.userData._tpl = tpl`），用 !_tpl 虽然也能拦住 procRig，
  //   但语义含糊、且一旦将来有"延迟绑定模板"的路径就会误伤程序化 LOD。
  if (group.userData.procRigDriven) return false;
  const target = lodLevel >= 1 ? 1 : 0;
  const type = group.userData.pieceType;
  const side = group.userData.pieceSide;
  if (group.userData.lodLevel === target) return false;   // 已是目标档位
  // P/N/B/A 不在 LOD 范围（lod-spec §2.2）：buildTemplate 恒建完整几何，无低模模板可切
  if (target === 1 && (type !== 'R' && type !== 'C' && type !== 'K')) return false;

  const tpl = _getTemplate(type, side, target, group.userData.variantSet || undefined);
  const from = _collectSubgroupMeshes(group);
  const to = _collectSubgroupMeshes(tpl.root);
  let swapped = 0;
  for (const [name, fromMeshes] of from) {
    const toMeshes = to.get(name) || [];
    // 结构一致性防御：同一子组高低模 mesh 数必须一致（理论保证：仅段数不同，
    // 材质族分类/合并决策相同）。不一致则跳过该子组，不中断其余子组切换。
    if (fromMeshes.length !== toMeshes.length) continue;
    for (let i = 0; i < fromMeshes.length; i++) {
      // 🔴 P4-FIX-LODSKIN · 永不静默的防御断言：
      //   任何路径（LOD / GLB / 换装 / 实例复用）把**非蒙皮几何**塞进 SkinnedMesh，
      //   都在这里当场炸并回滚 —— 不要等 WebGPU 报 slot 4，也不要等人眼发现。
      const dst = fromMeshes[i]!;
      const prev = dst.geometry;
      dst.geometry = toMeshes[i]!.geometry;
      const at = dst.geometry && dst.geometry.attributes;
      if (dst.isSkinnedMesh && !(at && at.skinWeight)) {
        dst.geometry = prev;   // 回滚
        throw new Error(
          '[LOD] 拒绝把非蒙皮几何塞进 SkinnedMesh: ' + (dst.name || dst.uuid) +
          '（目标几何 attributes=[' + (at ? Object.keys(at).join(',') : 'none') + '] 缺 skinWeight）'
        );
      }
    }
    swapped += fromMeshes.length;
  }
  if (swapped === 0) return false;   // 无一子组可切换（防御：结构异常时不改状态）

  // 引用计数迁移（H3：模板几何由 disposePieceFactory 统一释放，此处仅计数）
  const oldTpl = group.userData._tpl;
  if (oldTpl && oldTpl !== tpl && oldTpl.count > 0) oldTpl.count--;
  tpl.count++;
  group.userData._tpl = tpl;
  group.userData.lodLevel = target;
  return true;
}

/**
 * 强制释放全部棋子模板几何体（换局/退出时调用）。
 * ⚠ 调用后所有仍在场景中的棋子实例将失效，请先清空场景。
 * H3：统一收口点 —— 模板几何释放 + _mapCache（Canvas 像素数据，约 4-6MB）清理。
 * B8：实现归位于 `./legacy/pieceGeometryLegacy.ts`（disposeLegacyGeometry），门面签名不变。
 */
export function disposePieceFactory(): void {
  disposeLegacyGeometry();
}

