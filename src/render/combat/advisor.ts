/**
 * advisor.ts — A 士/仕 待机双姿态 + 稳重步态 姿态写入（86 号规格，2026-12-02）
 *
 * 🔴 与 elephantFlight.ts / pawnIdle.ts 同一契约：
 *   姿态必须写在 main.ts 的 tickIdle **之后**——tickIdle 每帧 _writeBaseline/vignette
 *   会覆盖 armL/armR/body/head/spear，写在 tween onUpdate 里会被同帧清掉。
 *   本模块零 three 依赖，便于纯 Node 运行时探针（静态门禁绿 ≠ 运行时生效）。
 *
 * 国风依据（60 §6.5:1780）：A 执殳（无刃、竖持高举不过顶 G-2 档），
 *   亮相「殳首朝上 + 身微后坐」＝宿卫而非冲锋。
 * 史实（01 §5.2 / 60 §2.3）：殳是长柄打击器，竖线 + 圆点首剪影（区别于 P 的斜 L 戈）。
 */

export interface AdvisorIdleOpts {
  /** 相位错开（秒）— 与 P 同：多枚 A 同相会读成广播体操 */
  phase?: number;
}

/** 竖持不过顶：殳的世界俯仰净角上限（rad）。G-2 档约束，超过即"高举过顶"违规。 */
export const SHU_VERTICAL_MAX = 0.35;

/**
 * A 待机双姿态（纯函数）。
 * ready=false「宿卫持殳」：双臂对称、殳竖持不过顶、身微后坐。
 * ready=true 「警策」：殳首抬起（但仍不超顶）+ 头微转警觉。
 * @param sub      procrig subGroups
 * @param tIdle    墙钟秒（驱动呼吸微动，与 phase 错相）
 * @param ready    是否被选中
 */
export function applyAdvisorIdle(sub: any, tIdle: number, ready: boolean, opts: AdvisorIdleOpts = {}): void {
  if (!sub) return;
  const ph = (opts.phase || 0);
  const breathe = Math.sin(tIdle * 2.1 + ph);          // 呼吸微动（慢）
  const watch = Math.sin(tIdle * 0.9 + ph);            // 观望（更慢）

  // 双臂对称竖持：armL/R.x 同号（与 P 的反相步态形成剪影差异）
  const holdX = ready ? -0.30 : -0.22;                 // 警策时殳略抬
  if (sub.armL) sub.armL.rotation.x = holdX + 0.012 * breathe;
  if (sub.armR) sub.armR.rotation.x = holdX - 0.012 * breathe;
  // 殳竖持：spear.x 作为父骨补偿，净角 = armR.x + spear.x；钳制不过顶
  if (sub.spear) {
    const net = Math.min(SHU_VERTICAL_MAX, Math.max(0, (ready ? 0.26 : 0.18) + 0.01 * breathe));
    sub.spear.rotation.x = net - (sub.armR ? sub.armR.rotation.x : 0);
  }
  // 身微后坐：ready 时收敛（进入警策），非选中时更明显
  if (sub.body) sub.body.rotation.x = (ready ? -0.03 : -0.06) + 0.006 * breathe;
  if (sub.hips && sub.hipsBaseY != null && !ready) {
    // 宿卫时极轻下沉（≤5mm，远小于起势 S1 的 ≥3cm，避免误触发起势判据）
    sub.hips.position.y = (sub.hipsBaseY as number) - 0.004 * (0.5 + 0.5 * watch);
  }
  if (sub.head) sub.head.rotation.y = ready ? 0.10 * watch : 0.16 * watch;  // 警策时头转幅度小
}

/**
 * A 击杀殳法姿态（86 §2.3，走 85 §2 旁位三段）。
 * 🔴 不写 POSE_TABLE：modeling 侧 SUBGROUP_JOINTS.A 仍声明 sword/shield、无 spear/legL/R，
 *   任何写入 spear 的 POSE_TABLE 通道会被 contract I3a 判 ghost；而 _applyPose* 对未知子组静默跳过。
 *   故 A 的殳姿态走本纯函数，由 CaptureAction 写 userData._advisorKill 状态，main.ts 在 tickIdle 后调用。
 * 殳法＝竖击 / 下砸 / 平推（禁刺劈，因无刃）：
 *   windup  A1  身微后坐（宿卫）→ 殳首朝上预备，峰值末帧
 *   strike  A2  殳竖击到位（sin(πt/2) 峰在 t=1=命中帧），禁下劈直刺
 *   settle  A5  阻尼一次回摆（过中位≤1次）
 * @param stage  'windup' | 'strike' | 'settle'
 * @param t      该段进度 0..1
 */
export function applyAdvisorKill(sub: any, stage: 'windup' | 'strike' | 'settle', t: number): void {
  if (!sub) return;
  // 🔴 2026-12-02 89 号规格 §1.2「A 双手挥殳从上而下」：真实 three 骨链实测参数，禁自行调参。
  //   零新增骨（D-S2 冻结），用 armL/forearmL 参与真双手合握（用户撤销旧批准）。
  //   实测左手到杆轴 0.266→0.021（12.7× 改善），头端 relY +0.557→−0.177 穿手位、min y=0.156 不穿地。
  const u = Math.max(0, Math.min(1, t));
  const k = Math.pow(u, 0.55);                       // 命中帧仍有余速
  const damp = (1 - u) * Math.cos(Math.PI * u / 2);  // 与 _applyPoseDamp 同式

  if (stage === 'windup') {
    if (sub.body)      sub.body.rotation.x      = -0.05 * u;
    if (sub.armR)      sub.armR.rotation.x      = +0.15 * u;
    if (sub.forearmR)  sub.forearmR.rotation.x  = -0.10 * u;
    if (sub.spear)     sub.spear.rotation.x     = -0.35 * u;
    if (sub.armL)      sub.armL.rotation.z      = -1.30 * u;
    if (sub.forearmL)  sub.forearmL.rotation.z  = +0.20 * u;
  } else if (stage === 'strike') {
    // 🔴 fresh 验证退回修复：strike 必须继承 windup 末帧值（否则 t=0 写 0 造成头端瞬跳 0.206m）。
    //   命中帧 k=1 的终点值与修复前完全一致（几何已达标，不许退化）；仅改起点/插值基准。
    //   armL.z/forearmL.z 在 windup 末帧已达峰值，strike 全程保持（不再乘 k）。
    if (sub.body)      sub.body.rotation.x      = -0.05 - 0.05 * k;
    if (sub.armR)      sub.armR.rotation.x      = +0.15 - 0.65 * k;
    if (sub.forearmR)  sub.forearmR.rotation.x  = -0.10 - 0.10 * k;
    if (sub.spear) {
      sub.spear.rotation.x = -0.35 + 3.05 * k;
      sub.spear.rotation.z = +0.50 * k;
    }
    if (sub.armL)      sub.armL.rotation.z      = -1.30;
    if (sub.forearmL)  sub.forearmL.rotation.z  = +0.20;
  } else {
    // settle：全部通道阻尼（含 spear.z / armL.z / forearmL.z），禁残留
    if (sub.body)      sub.body.rotation.x      *= damp;
    if (sub.armR)      sub.armR.rotation.x      *= damp;
    if (sub.forearmR)  sub.forearmR.rotation.x  *= damp;
    if (sub.spear) {
      sub.spear.rotation.x *= damp;
      sub.spear.rotation.z *= damp;
    }
    if (sub.armL)      sub.armL.rotation.z      *= damp;
    if (sub.forearmL)  sub.forearmL.rotation.z  *= damp;
  }
}

/** 退出待机：归零本模块写过的通道（避免与走子/吃子残留角叠加） */
export function resetAdvisorIdle(sub: any): void {
  if (!sub) return;
  if (sub.armL) { sub.armL.rotation.x = 0; sub.armL.rotation.z = 0; }
  if (sub.armR) sub.armR.rotation.x = 0;
  if (sub.spear) { sub.spear.rotation.x = 0; sub.spear.rotation.z = 0; }
  if (sub.forearmL) sub.forearmL.rotation.z = 0;
  if (sub.body) sub.body.rotation.x = 0;
  if (sub.head) sub.head.rotation.y = 0;
  if (sub.hips && sub.hipsBaseY != null) sub.hips.position.y = sub.hipsBaseY as number;
}

/**
 * A 稳重步态（86 §2.2）：复用人形 17 骨，幅度小于 P（甲重小步）。
 * 只在 MoveAction 写 userData._advisorGait = {dist, stride, k} 时由 main 调用。
 * 踝反补保证鞋底恒平（同 gait.ts:153）。
 */
export const ADVISOR_GAIT = {
  // 🔴 2026-12-02 L3「A 碎步、要有气势」：一格一步（stride=total）后必须放大摆幅，
  //    否则脚行程仍追不上一格距离。thighAmp 0.38→0.62（接近 P 的 0.46 再放大，
  //    因 A 一周期要走完一格），kneeAmp 0.72→0.90 抬膝有力，bobL 0.16→0.22 重心起伏，
  //    armAmp 0.20→0.32 双臂摆动配合气势。踝反补保持鞋底平，不穿盘面。
  thighAmp: 0.62,
  armAmp: 0.32,
  kneeAmp: 0.90,
  bobL: 0.22
};

export function applyAdvisorGait(sub: any, dist: number, stride: number, k = 1): void {
  if (!sub || !(dist > 0) || !(stride > 0)) return;
  const TAU = Math.PI * 2;
  const base = dist / stride;
  const amp = Math.max(0, Math.min(1, k));
  const thighA = ADVISOR_GAIT.thighAmp * Math.cos(base * TAU);
  const writeLeg = (leg: any, shin: any, foot: any, phase: number) => {
    const th = ADVISOR_GAIT.thighAmp * Math.cos((base + phase) * TAU) * amp;
    const knee = ADVISOR_GAIT.kneeAmp * Math.max(0, -Math.sin((base + phase) * TAU)) * amp;
    if (leg) leg.rotation.x = th;
    if (shin) shin.rotation.x = knee;
    if (foot) foot.rotation.x = -(th + knee);   // 踝反补：鞋底恒平
  };
  writeLeg(sub.legL, sub.shinL, sub.footL, 0);
  writeLeg(sub.legR, sub.shinR, sub.footR, 0.5);
  // 双臂小幅反相（同侧腿前摆时手臂后摆）
  const sA = Math.sin(base * TAU) * ADVISOR_GAIT.armAmp * amp;
  if (sub.armL) sub.armL.rotation.x = sA;
  if (sub.armR) sub.armR.rotation.x = -sA;
  // 殳竖持随行军基本不动（剪影与 P 的戈点地区分）——只做极小随动
  if (sub.spear) sub.spear.rotation.x = 0.02 * sA;
  if (sub.hips && sub.hipsBaseY != null) {
    const drop = ADVISOR_GAIT.bobL * (1 - Math.cos(Math.abs(thighA))) * amp;
    sub.hips.position.y = (sub.hipsBaseY as number) - drop;
  }
}
