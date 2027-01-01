/**
 * src/types/globals.d.ts —— 浏览器全局扩展声明（最小面）
 *
 * Window.__game：main.ts 在 boot 完成时挂载的调试/可观测句柄（L2/L3 探针经
 * page.evaluate 读取；契约见 main.ts「调试句柄」注释）。TS 侧只需要「允许挂载」，
 * 不在这里复刻整棵调试对象类型（避免与实现漂移）。
 */
interface Window {
  __game?: unknown;
}
