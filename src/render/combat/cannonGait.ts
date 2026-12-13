/**
 * cannonGait.ts — C 炮/砲 走子人形肢体可读化（#60，2026-12-03）
 *
 * 零 three 纯函数。C 器械件（抛臂/车架/轮）绑 root 无骨 ⇒ 不可独立机构动作（需新增骨，另案）；
 * 这里只写人形 17 骨真存在的通道。由 main.ts 在 tickIdle 之后调用（同 A/N 契约）。
 * 数值来自 motion-researcher 真 three 骨链实测：handR 25.1px、head 10.3px、脚底 y=0.0010 不穿。
 * ⚠ 不写 legL/R：实测 ±0.25 会让脚陷到 −0.0248（基准脚底 0.0010）。
 * 🔴 双卒共用一套人形骨（L2 未授权）⇒ 无法真错相；人形随动相位差为 0 的事实如实保留，G-S5 标欠账。
 */

/**
 * 🔴 #72：抛石车双轮半径（wu）——真几何量得（semantic-probe：cannonWheelL/R 绑骨顶点在
 *   轮心 pivot 的 YZ 平面最大半径 0.0780；procRig.ts:1535 cyl(0.078,0.078,...)）。
 *   G-S6 断言与真几何偏差 ≤10%。
 */
export const CANNON_WHEEL_RADIUS = 0.0780;

/**
 * 🔴 #94 双卒独立骨链（#86）：crew1=左卒、crew2=右卒，两员**错相 0.15T**（≥0.1T）。
 *   规范名 armL/armR/body/head 指向 crew1；crew2 用 crew2_ 前缀。
 *   两员写同样的推车/装填动作但相位错开，不再"照镜子同步抡臂"。
 *   ⚠ L2 未授权真错相骨架（#86 已给 crew2 独立骨，但 G-S5 的多实例语义仍按 L2 欠账登记）。
 */
const CANNON_CREWS = [
  { pre: '', off: 0 },
  { pre: 'crew2_', off: 0.15 }
];

/** φ = 已行距离 / 格距（位移驱动，1 周期首尾回同姿）。w=sin(2πφ)。 */
export function applyCannonGait(sub: any, phi: number, dist = 0): void {
  if (!sub) return;
  const ph = phi - Math.floor(phi);
  for (const c of CANNON_CREWS) {
    const w = Math.sin(2 * Math.PI * (ph - c.off));
    const armL = sub[c.pre + 'armL'], armR = sub[c.pre + 'armR'];
    const body = sub[c.pre + 'body'] || sub[c.pre + 'chest'];
    const head = sub[c.pre + 'head'];
    if (armL) armL.rotation.x = -0.45 * w;
    if (armR) armR.rotation.x = +0.30 * w;
    if (body) body.rotation.x = 0.18 * w;
    if (head) head.rotation.y = 0.50 * w;
  }
  // 🔴 #72：器械随动——抛臂蓄势→车架后坐→双轮滚。θ=dist/radius（纯滚动，非自主晃动）。
  const theta = dist / CANNON_WHEEL_RADIUS;
  if (sub.throwArm) sub.throwArm.rotation.x = -0.20 * Math.sin(2 * Math.PI * ph);
  if (sub.cart) sub.cart.rotation.x = 0.06 * Math.sin(2 * Math.PI * ph);
  if (sub.cannonWheelL) sub.cannonWheelL.rotation.x = theta;
  if (sub.cannonWheelR) sub.cannonWheelR.rotation.x = theta;
}

/** 退出走子：归零本模块写过的通道（不碰其它兵种/待机） */
export function resetCannonGait(sub: any): void {
  if (!sub) return;
  if (sub.armL) sub.armL.rotation.x = 0;
  if (sub.armR) sub.armR.rotation.x = 0;
  if (sub.body) sub.body.rotation.x = 0;
  if (sub.head) sub.head.rotation.y = 0;
  if (sub.throwArm) sub.throwArm.rotation.x = 0;
  if (sub.cart) sub.cart.rotation.x = 0;
  if (sub.cannonWheelL) sub.cannonWheelL.rotation.x = 0;
  if (sub.cannonWheelR) sub.cannonWheelR.rotation.x = 0;
  // #94 双卒错相新写入通道复位
  for (const c of CANNON_CREWS) {
    for (const k of ['armL', 'armR', 'body']) {
      const b = sub[c.pre + k] || (k === 'body' ? sub[c.pre + 'chest'] : null);
      if (b) b.rotation.x = 0;
    }
    const head = sub[c.pre + 'head']; if (head) head.rotation.y = 0;
  }
}
