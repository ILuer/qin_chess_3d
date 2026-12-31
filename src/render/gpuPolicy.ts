/**
 * gpuPolicy.ts - first-screen GPU policy (G-01 migration, 2026-12-27).
 * Pure logic; scene.ts and gate check-firstload share these functions.
 * Mobile / save-data / coarse pointer default to WebGL (avoid 667KB webgpu chunk).
 * ?webgpu=1 / ?webgpu=0 force override. Devices with no WebGL may still use WebGPU.
 */
export interface GpuDeviceEnv {
  /** location.search, e.g. "?webgpu=1" */
  search?: string | null;
  saveData?: boolean;
  coarsePointer?: boolean;
  /** 0 or undefined = unknown viewport (do not block) */
  viewportWidth?: number;
}

export function webgpuQueryOverride(search: string | null | undefined): boolean | null {
  const q = new URLSearchParams(String(search ?? '')).get('webgpu');
  if (q === '1') return true;
  if (q === '0') return false;
  return null;
}

export function allowWebgpuByDevice(env: GpuDeviceEnv = {}): boolean {
  const forced = webgpuQueryOverride(env.search);
  if (forced !== null) return forced;
  // GPU 优先死线（2026-12-31 用户裁定）：只要浏览器能拿到 WebGPU adapter 就优先用 GPU，
  // 不再按移动端/触屏/省流/窄屏把设备拦回 WebGL（那会让高性能机白白跑软件路径）；
  // 真无 adapter 时由 scene.webgpuAvailable() 自动回退 WebGL；?webgpu=0 仍可强制降级。
  return true;
}

/** Renderer gate: device allows WebGPU, or device has no WebGL at all (fallback keep WebGPU) */
export function allowWebgpuForRenderer(deviceAllowed: boolean, webglAvailable: boolean): boolean {
  return !!deviceAllowed || !webglAvailable;
}
