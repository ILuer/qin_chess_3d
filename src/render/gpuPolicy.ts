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
  if (env.saveData) return false;
  if (env.coarsePointer) return false;
  const w = Number(env.viewportWidth || 0);
  if (w > 0 && w < 768) return false;
  return true;
}

/** Renderer gate: device allows WebGPU, or device has no WebGL at all (fallback keep WebGPU) */
export function allowWebgpuForRenderer(deviceAllowed: boolean, webglAvailable: boolean): boolean {
  return !!deviceAllowed || !webglAvailable;
}
