/**
 * src/render/pieceJoints.ts
 * ------------------------------------------------------------
 * 棋子结构契约的 **唯一真相源（SSOT）**。
 *
 * ⚠ 本文件是「关节契约」的唯一来源：
 *   - `pieceFactory.ts`（构建期：几何 translate(−joint) + Group.position = joint）
 *   - `accessories.ts`（槽位契约：`SlotSpec.anchor` 由此**派生**）
 *   两者均从本文件取值；**禁止在任何其它文件重复定义关节坐标 / 父链 / 顶高梯度**。
 *   历史缺陷 D2/O4：`SUBGROUP_JOINTS` 与 `SLOT_TABLE.anchor` 曾双表手工同步，
 *   M-06 因漂移返工。抽出本模块后「漂移在构造上不可能」，并由
 *   `scripts/check-piece-contract.mjs`（纯 Node，进 CI）兜底断言。
 *
 * ⚠ **零 import 纪律（不可破）**：
 *   本文件**不得 import 任何模块**（连 `three` 的 type-only import 都不要）。
 *   原因：three 走 `vendor/three-r185` 别名，不在 `node_modules`（仅有 esbuild/typescript），
 *   纯 Node 下 `import ... from 'three'` 会 `Cannot find package 'three'`。
 *   本文件被 CI 契约脚本在**无浏览器 / 无 GPU** 环境 import，必须保持纯数据。
 *   （实测：`node --experimental-strip-types` 下本文件可成功 import；`pieceFactory.ts` 失败。）
 *
 * ⚠ **关节坐标口径（红线 JOINT）**：
 *   本表数值 = **pre-idleScale 的 piece-local 坐标**（相对棋子根，去基座 FOOT 后重算）。
 *   **不得乘 `K_IDLE_SCALE = 1.25`** —— 历史缺陷 D2 已证伪（结论见
 *   `docs/piece-modeling/08-穿模分离修复落地与验证.md` §2）：各 K 命名子组 localPos ≡ joint
 *   （比值 1.0），`g.position.set(jx,jy,jz)` 与几何 `translate(−joint)` 同在 idleGroup 局部系、
 *   同被 `idleGroup.scale(1.25)` 等比缩放 → 二者恒相消，**不存在 25% 关节/几何错配**。
 *
 * ⚠ **历史坐标系统混用（已登记，本轮只搬移不修正）**：
 *   `SUBGROUP_JOINTS` 历来的写法**混用了「作者坐标（含 FOOT）」与「去基座坐标（不含 FOOT）」
 *   两套系**（见下方 M-03/M-06 校准注）。任何坐标系的统一修正属于 S1/S2 范围，
 *   会破坏 S0「零几何改动」验收 —— **S0 只做搬移，逐个数值不得改动**。
 */

/** 三维向量（piece-local 坐标，单位与棋盘 GRID=1.0 同尺度） */
export type Vec3 = readonly [number, number, number];

/**
 * 各命名子组在棋子根局部坐标中的「关节锚点」（去基座后重算，master-plan §1.2）。
 * buildTemplate 多分组路径会把该子组几何整体平移 -joint，再把 Group 放到 joint，
 * 于是子组旋转即绕关节本身（不再是绕棋子根/棋盘中心公转）。
 * 仅列出需要精炼旋转的子组；为空则 Group 留在原点（平移类动画不受影响）。
 *
 * ★ M-03 关节校准（01-几何量化审计 C3「pivotOutside」+ 02 §9 #2/#11/#13/#15/#16/#17）：
 *   本表历来的写法混用了「作者坐标（含 FOOT）」与「去基座坐标（不含 FOOT）」两套系，
 *   导致一批 pivot 落在该子组自身 AABB 之外（P.armR/L 0.075、B.hem 0.086、
 *   N 四腿 0.062~0.079、R.driver 0.352、R.spearman 0.317、C.wheelL/R 0.039、
 *   K.sword 0.101）。静态无害（translate(-J) 与 position(J) 相消），但一旦该子组
 *   被 POSE_TABLE 旋转，几何就绕一个空中的点公转（吃子峰值 rotX −0.70 时
 *   R.spearman 末端位移可达 0.20）。
 *   本轮按「pivot = 该子组真实旋转中心（去基座坐标，= 作者 y − FOOT）」逐项校准，
 *   语义锚点（肩/髋/腰/轮心）不变，只是补回 FOOT 差或修正 z 遗留错误。
 *   ⚠ 不驱动旋转的子组（K.crown 只走 translateY）本轮不校，见 04 文档遗留风险。
 *
 * ★ M-06 关节收尾（07-残余缺陷美术裁定 §2/§6，全量残余）：M-03 后残留 4 处 pivotOutside
 *   （K.banner 0.218 / K.crown 0.215 / A.arms 0.036 / C.cart 0.032），本轮全部清零。
 *   注：**D2 已证伪** —— 实测各 K 命名子组 localPos ≡ joint（比值 1.0，见 `_m06-audit.json`
 *   的 A.types.K.subgroups[*].localPos），`g.position.set(jx,jy,jz)` 与几何 translate(−joint)
 *   同在 idleGroup 局部系、同被 idleGroup.scale(1.25) 等比缩放 → 二者恒相消，**不存在
 *   25% 关节/几何错配**。故本轮只改 pivot 的**数值**（旋转中心选择），不动缩放机制。
 *   所有改动均为「旋转枢轴选择」，静态外观恒不变（translate(−J)+position(J) 相消），
 *   `DISSOLVE_POSE` 的 translateY 语义亦不受影响（位移量与 pivot 无关）。
 */
export const SUBGROUP_JOINTS: Record<string, Record<string, Vec3>> = {
  // ★ Sprint 1 重构：兵/卒 P 拆为 armL/armR、legL/legR，新增独立 shield，戈(spear)挂 armR 子节点。
  //   零新 Mesh（仅重新分组到 Group 容器），draw call 不增。
  // ★ M-03 #15：armR/armL 的 y 由 0.505（作者坐标）校准为 0.505−FOOT=0.419（真肩点）。
  // ★ S2b head 物化（M-08d2 · 2026-09-22）：head = 头颈独立子组（枢轴 = 寰关节，颈柱顶缘）。
  //   静态外观恒不变（translate(−J)+position(J) 相消）；拆分动机 = §7.3 #11 的 head 通道
  //   与后续动作细分。R.spearman / C.soldierL/R **刻意不拆**：crew 是变体槽位，
  //   applySlotOverrides 整组重建会把变体自带头部与新 head 子组叠加成重复几何。
  P: {
    body: [0, 0.334, 0],
    head: [0, 0.585, 0],       // 寰关节（颈柱 0.566±0.019 顶缘）
    armR: [0.096, 0.419, 0],   // 右肩（= 作者 0.505 − FOOT）
    armL: [-0.096, 0.419, 0],  // 左肩
    forearmR: [0.122, 0.352, -0.006], // 右肘（★ S2b-step3：肘球作者 [0.122,0.438,−0.006] − FOOT；持械臂肘，§7.3 #3 前提）
    // ★ P4-MOTION-06：procRig 物化了**左肘**（GLB 资产只有右肘）。命名与 HUMAN_RIG_STD 对齐
    //   用 `forearmL`（小写 a）—— 另起 `foreArmL` 会被 ⑧-I2 判「已物化但未在声明树」。
    //   锚点 = procRig 自己的肘球（肩 ∓0.098/0.448 → 肘 ∓0.106/0.3625），与 GLB 的 forearmR 是两套几何的两套数。
    forearmL: [-0.106, 0.3625, 0.002],
    legR: [0.055, 0.300, 0],   // 右胯（踏步绕胯转）
    legL: [-0.055, 0.300, 0],  // 左胯
    shield: [-0.176, 0.400, -0.058], // 盾心
    spear: [0.170, 0.440, -0.020]    // 戈握把（作为 armR 子节点，随右臂挥动）
  },
  // ★ M-03 #14：sword 子组向躯干内收 0.044（z −0.170 → −0.126），使剑柄落入握持范围。
  // ★ M-06 ④：arms pivot.y 0.378 → 0.474（= 真肩点，双大臂 strut 起点作者 y 0.560 − FOOT；
  //   原 0.378 落在臂盒 [0.414,0.506] 之下 0.036，绕空点公转）。
  // ★ S2b-step2（M-08d2 · 2026-09-22）：A.arms → armR/armL 独立肩关节（§7.3 #1 几何前提）。
  //   枢轴 = 各侧真肩点 = 大臂 strut 起点 a=[±0.140, 0.560, −0.006] 作者 y − FOOT(0.086)
  //   → [±0.140, 0.474, −0.006]；M-06 ④ 的 y=0.474 校准值在两侧肩点中逐位保留。
  //   静态外观恒不变（translate(−J)+position(J) 相消）；armR/armL 与 body 平级挂 idleGroup
  //   （与拆分前的 arms 同位，不嵌套 body —— 与 P 的 armR/armL 布局一致）。
  //   后续可承接通道：§7.3 #1 的 armR/L.*（forearmR/L、handR/L 仍未物化，继续延后）。
  A: { body: [0, 0.334, 0], head: [0, 0.663, 0], armR: [0.140, 0.474, -0.006], armL: [-0.140, 0.474, -0.006], forearmR: [0.094, 0.470, -0.052], sword: [0, 0.328, -0.126], shield: [0, 0.45, -0.20] },
  // ★ M-03 #16：四腿 hip 由 0.300（作者坐标）校准为 0.300−FOOT=0.214（真髋点，= strut 起点）。
  // 🔴 L1（#71 / 90 §3）新增四蹄骨：锚点 = procRig BONES 的 rest（世界尺度、未镜像；
  //   与 GLB 路径的 legFL/FR/BL/BR 是两套坐标，勿混用）。腿顶端为枢轴，非膝球。
  N: { bodyHorse: [0, 0.128, 0], head: [0, 0.691, 0.008], legFL: [+0.076, 0.214, -0.140], legFR: [-0.076, 0.214, -0.140], legBL: [+0.080, 0.214, 0.165], legBR: [-0.080, 0.214, 0.165], rider: [0, 0.328, 0],
       horseForeL: [-0.062 * 1.22, 0.479,  0.152 * 1.38], horseForeR: [0.062 * 1.22, 0.479,  0.152 * 1.38],
       horseHindL: [-0.062 * 1.22, 0.479, -0.137 * 1.38], horseHindR: [0.062 * 1.22, 0.479, -0.137 * 1.38] },
  // ★ S2b-step4（M-08d2 · 2026-09-22）：B 持械双臂肘物化（§7.3 精选档「持械臂的肘」；
  //   B 双手捧简牍 → 左右肘都拆）。枢轴 = 肘球（作者 [±0.140,0.462,−0.026] − FOOT）。
  //   静态外观恒不变；手 + 简牍留 arms（捧持物随前臂的驱动语义属接线轮，带姿态评审）。
  B: { bodyRobe: [0, 0.368, 0], hem: [0, 0.110, 0], arms: [0, 0.328, -0.10], forearmR: [0.140, 0.376, -0.026], forearmL: [-0.140, 0.376, -0.026] },
  // ★ M-03 #2/#4/#12：
  //   driver  [0.05, 0.378, 0.40] → [0.050, 0.4465, −0.050]（真髋：作者 0.150×0.85+0.405−FOOT；
  //           z 由遗留错误 0.40 校正到实际站位 −0.030，并按 #12 外扩 0.02 → −0.050）
  //   spearman[−0.05,0.378, 0.46] → [−0.050, 0.451, 0.080]（同理；z 0.060 外扩 → 0.080）
  //   horses  z −0.30 → −0.24（随马群整体后移 0.06 同步跟随，保持相对枢轴不变）
  //   driverHead 锚点 = 御手颈柱顶缘（sc=0.85, oy=0.405 同 buildChariot 实参；
  //   y = 0.376·sc+oy+0.014·sc = 0.7365，z = oz−0.004·sc = −0.0534 —— 与 driverSpec
  //   工厂同表达式，契约 ⑧-I2(d) 逐位对上）。
  // ★ S2b-step4（M-08d2 · 2026-09-22）：
  //   ① driverHead 枢轴 FOOT 口径修正 —— step1 误存作者 y（0.376·sc+oy+0.014·sc = 0.7365），
  //      正确 piece-local = 作者 − FOOT = 0.6505。**世界位置不变**（translate(−J)+position(J) 相消），
  //      仅旋转枢轴下移 0.086 回到颈柱顶缘（head 通道接线前必须校正）。
  //   ② spearmanHead 物化（crew 头，寰关节 = 颈 skin 柱顶缘局部 0.66396；z = 颈柱轴 oz）。
  //      变体路径同步改造：SLOT_TABLE R.crew 扩入 spearmanHead，halberdier 变体构建器按
  //      ctx.subgroup 分支重建（不再叠加重复头部）。
  //   ③ spearmanForearmR 物化（持械臂肘，精选档；肘球局部 [0.03624, 0.57244, 0.0448]）。
  //      嵌套于 spearman（crew 的 armR 未独立物化，上臂段在 spearman 组内）。
  R: { horses: [0, 0.168, -0.24], body: [0, 0.288, 0.02], driverHead: [0.050, 0.6505000000000001, -0.0534], driver: [0.050, 0.4465, -0.050], spearman: [-0.050, 0.451, 0.080], spearmanHead: [-0.050, 0.66396, 0.08], spearmanForearmR: [0.036239999999999994, 0.5724400000000001, 0.0448], wheelL: [-0.26, 0.330, 0], wheelR: [0.26, 0.330, 0] },
  // ★ R-1 修复同步：counterweight 关节由 [0,0.250,-0.150] 改为箱体实际中心 [0,cwY,cwZ]；
  //   wheelL/R 的 y 由 0.060 改为 CANNON_HUB（=FOOT+外半径，与 R 车 joint.y===HUB 同规约）。
  // ★ M-03 #11：wheelL/R 的 z 由 0.110 校正为 0.000（轮几何整体在 z=0，轮心才是自转轴）。
  // ★ M-06 ⑤：cart pivot.y 0.114 → 0.041（= 木底座自身 AABB 中心 [−0.001,0.082]，
  //   语义锚点 = 车体中心；原 0.114 在底座之上 0.032，绕空点公转）。
  //   注：地面接触层纪律 —— 仅改**旋转枢轴**，未引入任何竖向平移通道；
  //   DISSOLVE_POSE.C.cart 的 translateY 语义与 pivot 无关，保持不变。
  // ★ S2b-step4（M-08d2 · 2026-09-22）：soldierL/RHead 物化（crew 头，寰关节 = 颈 skin 柱顶缘
  //   局部 0.35815；z 随士兵镜像 0.018·mx）。变体路径同步改造：SLOT_TABLE C.crew 扩入两个
  //   head 子组，sapper 变体构建器按 ctx.subgroup 分支重建（mx 改由子组名派生）。
  //   C 兵默认推车/绞盘无持械臂 → 肘按精选档跳过（变体工兵撬棍臂随接线轮再议）。
  // 🔴 L1（#71）新增抛臂骨；cannonWheelL/R 为 procRig C 的双轮骨（与 R.wheelL/R 分名，BONES 单表不可重名）
  C: { trebuchet: [0, 0.308, 0], cart: [0, 0.041, 0], soldierL: [-0.25, 0.248, 0.09], soldierR: [0.25, 0.248, 0.09], soldierLHead: [-0.25, 0.35814999999999997, 0.018], soldierRHead: [0.25, 0.35814999999999997, -0.018], counterweight: [0, 0.182, -0.105], wheelL: [-0.145, 0.160, 0.000], wheelR: [0.145, 0.160, 0.000],
       throwArm: [0, 0.520, -0.19], cannonWheelL: [-0.235, 0.078, -0.19], cannonWheelR: [0.235, 0.078, -0.19] },
  // ★ M-03 #13：sword pivot → 剑柄握持段（作者 0.171+0.204−FOOT≈0.289，x 取剑身轴 0.162）；
  //   rArm pivot → 真肩点（作者 FOOT+0.480 − FOOT = 0.480）。
  // ★ M-06 ①②③（07 裁定 §2.1/§2.2/§3，全量残余）：
  //   crown  pivot.y 0.964 → 0.688（= 冕体 AABB 中心 piece-local，世界 0.86；原 1.205 在
  //          冕顶之上 0.215）。**仅位移驱动**（DISSOLVE_POSE 冕落 translateY），translateY 语义不变。
  //   banner pivot.x 0 → 0.228 且 z 0 → 0.126（= 旗杆轴线，世界 x 0.285/z 0.158）：
  //          POSE_TABLE 以 rotation.z 驱动到 ±0.30 rad，原 pivot 落在棋子中轴 x=0（离旗面 0.218），
  //          旗底会被抬离地面 ≈0.10 并整体横移；对齐旗杆轴线后绕旗面自身摆动，旗底 ownMinY 恒 ≈0。
  // ★ S2b-step4 枢轴 FOOT 口径修正：forearmR 误存作者 y（FOOT+0.360 = 0.446，肘球作者 y），
  //   正确 piece-local = 0.360（肘球局部）。世界位置不变，仅旋转枢轴回到肘关节
  //   （§7.3 #10 的 forearmR.x 通道接线前必须校正）。
  K: { body: [0, 0.378, 0], head: [0, 0.626, -0.005], throne: [0, 0.028, 0], crown: [0, 0.688, 0], sword: [0.162, 0.289, -0.018], banner: [0.228, 0.394, 0.126], rArm: [0.140, 0.480, 0.000], forearmR: [0.160, 0.360, 0.040], capeHem: [0, 0.420, -0.010] }
};

/**
 * 子组父子关系（Sprint 1 新增）：某些子组需作为另一子组的**子 Object3D**，
 * 继承父组变换（如 P 的戈 spear 挂在右臂 armR 下，挥臂时戈自然跟随）。
 * 键 = 子组名，值 = 父组名。构建时该子组 Group 会被 add 到父组而非 idleGroup。
 * 父组的关节锚定（translate -joint + position joint）已先完成，子组再以自身 joint
 * 叠加，world 位置正确。
 *
 * ★ S2b head 嵌套（M-08d2）：head 挂所属人形躯干子组下 —— 躯干被战斗/待机通道旋转时
 *   头部刚性跟随（与拆分前「头在躯干 mesh 内」的行为逐帧一致）；head 自身的 rotation
 *   通道（§7.3 #11）则绕寰关节局部转动。
 *
 * ⚠ 嵌套子组锚定用「**只减直接父锚点**」（`buildTemplate` 的 `parentAnchor`，S2b 修正）：
 *   子组 Group.position = J_self − J_直接父。旧「ΣJ_祖先」公式对 ≥2 层嵌套代数错误。
 */
export const SUBGROUP_PARENTS: Record<string, Record<string, string>> = {
  // ★ S2b-step3：forearmR 嵌套于所属上臂子组（K 的上臂子组名为 rArm）——
  //   上臂被战斗/待机通道旋转时前臂刚性跟随（与拆分前「前臂段在上臂 mesh 内」逐帧一致）；
  //   forearmR 自身 rotation（§7.3 #3/#10）绕肘关节局部转动。武器挂点本轮不动
  //   （P.spear 留 armR、A.sword 留 idleGroup —— 改挂属驱动语义，随接线轮带姿态评审）。
  // ★ S2b-step4：B.forearmR/L 嵌套 arms（B 上臂段在 arms 组内）；crew 头/肘嵌套所属乘员组
  //   （crew 的 armR 未独立物化，spearmanForearmR 直接挂 spearman）。变体整组重建时
  //   这些子组随 SLOT_TABLE.crew.subgroups 一并清空重建（不叠加重复几何）。
  B: { forearmR: 'arms', forearmL: 'arms' },
  P: { spear: 'armR', head: 'body', forearmR: 'armR' },
  A: { head: 'body', forearmR: 'armR' },
  N: { head: 'rider' },
  R: { driverHead: 'driver', spearmanHead: 'spearman', spearmanForearmR: 'spearman' },
  C: { soldierLHead: 'soldierL', soldierRHead: 'soldierR' },
  K: { head: 'body', forearmR: 'rArm' }
};

/**
 * 各兵种「顶高」声明值（piece-local，= 该型最高件的设计顶高）。
 * 用途：
 *   - `pieceFactory.createPieceMesh` → `group.userData.topY`（拾取包围球高度）；
 *   - 高度梯度契约 L1-4：`P < B < A < N < C < R < K` 严格递增，且与声明一致。
 *
 * （原定义在 `pieceFactory.ts`；S0 护栏阶段**搬移**至本 SSOT，`pieceFactory.ts` 仅重新导出。）
 */
export const PIECE_TOP_Y: Record<string, number> = { P: 0.70, N: 0.86, B: 0.74, A: 0.79, R: 0.99, C: 0.90, K: 1.00 };
