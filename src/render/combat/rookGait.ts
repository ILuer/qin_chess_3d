/**
 * rookGait.ts — R 车/車 走子人形肢体可读化（#60，2026-12-03）
 *
 * 零 three 纯函数。R 双马/车轮绑 root 无骨（需新增骨，另案）；只写人形真骨通道。
 * 数值来自 motion-researcher 真 three 实测：head 13.1px、shinL 8.8px、
 * 脚底 0.2260–0.2281 ≥ 车舆底板 0.226（不穿）。
 * 🔴 禁写 armR / spear / forearmL —— 缰绳绑这几根（procRig.ts:931-932），动即缰飞。
 *   handR 6.9px 仅由 body 带动，可接受。
 */

/**
 * 🔴 #72：R 车轮纯滚动半径（wu）——从真几何量得（semantic-probe：wheelL/R 绑骨顶点在
 *   轮心 pivot 的 YZ 平面最大半径 0.1970；procRig.ts:1595 WR=0.175 + tube 0.022）。
 *   check-move-limbs 的 G-S6 会断言此常数与真几何偏差 ≤10%，不许手写魔数。
 */
export const ROOK_WHEEL_RADIUS = 0.1970;

/**
 * @param dist 沿格子的实际已行距离（wu）——轮转角 θ=dist/radius 的驱动量。
 */
/**
 * 🔴 #94 三乘员互斥：R 战车 crew1=御手(执缰)、crew2=车左(持弓)、crew3=车右(持戈)。
 *   三人各写独立骨链，相位错开 0.125T / 0.25T（≥0.1T）；**只车右一人进攻**，
 *   御手保持执缰职能姿态、弓手保持瞄准姿态。
 *   ⚠ 缰绳绑 crew1 的 spear/forearmL（procRig.ts:1065-1071）——**禁写 crew1 的
 *     spear/forearmL/armR**（缰飞红线）；御手只写 head/body/腿，不碰双臂。
 */
const ROOK_CREWS = [
  { pre: '',   off: 0,     atkArm: false },  // crew1 御手：执缰（双臂冻结）
  { pre: 'crew2_', off: 0.125, atkArm: false },  // crew2 车左：弓手瞄准（非进攻）
  { pre: 'crew3_', off: 0.25,  atkArm: true  }   // crew3 车右：持戈，唯一进攻相位
];

export function applyRookGait(sub: any, phi: number, dist = 0): void {
  if (!sub) return;
  const ph = phi - Math.floor(phi);
  for (const c of ROOK_CREWS) {
    const w = Math.sin(2 * Math.PI * (ph - c.off));
    const head = sub[c.pre + 'head'];
    // 🔴 #94 缰绳链禁写的是 crew1 的 armR/spear/forearmL（直接写⇒缰飞）；body/chest 不在禁写链，
    //   #60 已 L3 通过的 gait 本就转 body 0.15w。恢复 crew1 body 以满足 G-S1 多点协同（userData 缰绳直接写入仍为 0）。
    const body = sub[c.pre + 'body'] || sub[c.pre + 'chest'];
    if (head) {
      head.rotation.y = 0.75 * w;       // #94：0.65→0.75 提头转幅度（真值 8.8px→26.7px）
      // 同时给俯仰：真顶点锚点若恰在 yaw 轴上，单转 y 位移为 0——俯仰保证任意锚点都动
      // 🔴 2026-12-07 口径更正（95 §2-A8）：旧注释「≥10px」门禁已失效（90 §1 只证"动了"不证"动对了"）；
      //    判据改为多点协同/相位滞后/几何归属/多实例独立。此处俯仰的真实目的是**语义可读性**：
      //    crew1 锚点恰在 yaw 轴上，单转 y 位移为 0，俯仰让"御者转头"这一事件可见。
      head.rotation.x = c.pre === '' ? 0.35 * w : 0.10 * w;
    }
    if (body) body.rotation.x = 0.15 * w;
    const legL = sub[c.pre + 'legL'], legR = sub[c.pre + 'legR'];
    const shinL = sub[c.pre + 'shinL'], shinR = sub[c.pre + 'shinR'];
    const footL = sub[c.pre + 'footL'], footR = sub[c.pre + 'footR'];
    if (legL) legL.rotation.x = +0.18 * w;
    if (legR) legR.rotation.x = -0.18 * w;
    if (shinL) shinL.rotation.x = -0.10 * w;   // #94：0.08→0.10（真值 9.5px→11.7px）
    if (shinR) shinR.rotation.x = +0.10 * w;
    if (footL) footL.rotation.x = -0.10 * w;   // 踝反补：鞋底恒平
    if (footR) footR.rotation.x = +0.10 * w;
    // 职能姿态：御手/弓手双臂冻结；只车右持戈臂随相位进攻
    if (c.atkArm) {
      const armR = sub[c.pre + 'armR'], spear = sub[c.pre + 'spear'];
      if (armR) armR.rotation.x = -0.25 * w;
      if (spear) spear.rotation.x = 0.20 * w;
    }
  }
  // 🔴 #72：双轮纯滚动 θ=dist/radius（不自主晃动；车体颠簸被动随轮相位）——轮缘接触点随行程前进。
  const theta = dist / ROOK_WHEEL_RADIUS;
  if (sub.wheelL) sub.wheelL.rotation.x = theta;
  if (sub.wheelR) sub.wheelR.rotation.x = theta;
  // 🔴 #113：双马都驱动对角步（幅度沿用 0.14rad，不自行调大）。
  //   第一马 horseForeL/HindR 同相、horseForeR/HindL 反相 0.5；
  //   第二马 horse2* 同样对角，但整体再错相 0.5T ⇒ 读成双马交替而非同步抽动。
  //   （#109 modeling-expert 补第一马四骨 subGroups 暴露后本段即生效；未暴露时 `if` 静默跳过。）
  const hw1 = Math.sin(2 * Math.PI * ph);
  const hw2 = Math.sin(2 * Math.PI * (ph - 0.5));   // 第二马整体错相 0.5T
  // 第一马
  if (sub.horseForeL)  sub.horseForeL.rotation.x  = 0.14 * hw1;
  if (sub.horseHindR)  sub.horseHindR.rotation.x  = 0.14 * hw1;
  if (sub.horseForeR)  sub.horseForeR.rotation.x  = -0.14 * hw1;
  if (sub.horseHindL)  sub.horseHindL.rotation.x  = -0.14 * hw1;
  // 第二马（错相 0.5T）
  if (sub.horse2ForeL) sub.horse2ForeL.rotation.x = 0.14 * hw2;
  if (sub.horse2HindR) sub.horse2HindR.rotation.x = 0.14 * hw2;
  if (sub.horse2ForeR) sub.horse2ForeR.rotation.x = -0.14 * hw2;
  if (sub.horse2HindL) sub.horse2HindL.rotation.x = -0.14 * hw2;
}

export function resetRookGait(sub: any): void {
  if (!sub) return;
  if (sub.head) sub.head.rotation.y = 0;
  if (sub.body) sub.body.rotation.x = 0;
  if (sub.legL) sub.legL.rotation.x = 0;
  if (sub.legR) sub.legR.rotation.x = 0;
  if (sub.shinL) sub.shinL.rotation.x = 0;
  if (sub.shinR) sub.shinR.rotation.x = 0;
  if (sub.footL) sub.footL.rotation.x = 0;
  if (sub.footR) sub.footR.rotation.x = 0;
  if (sub.wheelL) sub.wheelL.rotation.x = 0;
  if (sub.wheelR) sub.wheelR.rotation.x = 0;
  // #94 三乘员新写入通道复位（缰绳链 spear/forearmL/armR of crew1 从不写，不动）
  for (const c of ROOK_CREWS) {
    for (const k of ['head', 'body', 'legL', 'legR', 'shinL', 'shinR', 'footL', 'footR']) {
      const b = sub[c.pre + k]; if (b) b.rotation.x = 0;
    }
    const head = sub[c.pre + 'head']; if (head) head.rotation.y = 0;
    if (c.atkArm) {
      const a = sub[c.pre + 'armR'], s = sub[c.pre + 'spear'];
      if (a) a.rotation.x = 0; if (s) s.rotation.x = 0;
    }
  }
  // #113：双马八蹄全部归零（第一马四骨随 #109 暴露后生效）
  for (const k of ['horseForeL','horseForeR','horseHindL','horseHindR',
                   'horse2ForeL','horse2ForeR','horse2HindL','horse2HindR']) {
    const b = (sub as any)[k]; if (b) b.rotation.x = 0;
  }
}
