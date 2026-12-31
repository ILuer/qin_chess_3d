/**
 * qrScan.ts —— 扫码加入（摄像头 + 二维码识别）
 *
 * 设计纪律：
 *  - 🔴 本模块含 jsQR 解码器（≈50KB min），只在用户点「扫码」时被动态 import，
 *    绝不进入首屏 main.js；未扫码的单机/联机用户零下载（见 check-firstload 门禁）。
 *  - 只输出原始文本，不解析房间协议（解析在 roomLink.parseRoomQrText，纯逻辑可断言）。
 *  - 零后端、零付费：浏览器原生 getUserMedia + jsQR（Apache-2.0）本地解码，画面不出设备。
 *  - 兼容性：优先后置摄像头（environment）；失败按错误 name 给明确中文提示；
 *    非 HTTPS/localhost 无 mediaDevices → 明确引导改用手动加入。
 */

import jsQR from 'jsqr';

export interface QrScannerHandle {
  stop(): void;
  switchCamera(): void;
}

export interface QrScannerOpts {
  video: HTMLVideoElement;
  onDetect: (text: string) => void;
  onError: (msg: string) => void;
}

function cameraErrorMessage(name: string): string {
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '摄像头权限被拒绝：请在浏览器地址栏允许摄像头后重试，或改用手动加入';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return '未检测到可用的摄像头设备，请改用手动加入';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '摄像头被其它应用占用，请关闭后重试';
  }
  if (name === 'SecurityError') {
    return '当前页面环境不允许使用摄像头（需 HTTPS），请改用手动加入';
  }
  return '无法启动摄像头，请改用手动加入';
}

/**
 * 启动扫码：返回句柄（stop / switchCamera）。
 * 摄像头权限请求与首帧失败都通过 onError 异步回报；成功识别一帧即自动 stop 并 onDetect。
 */
export function startQrScanner(opts: QrScannerOpts): QrScannerHandle {
  const { video, onDetect, onError } = opts;
  let stopped = false;
  let stream: MediaStream | null = null;
  let timer: number | null = null;
  let facing: 'environment' | 'user' = 'environment';
  let restarting = false;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true } as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | null;

  const stopStream = (): void => {
    if (timer !== null) { clearInterval(timer); timer = null; }
    try { stream?.getTracks().forEach((t) => t.stop()); } catch (e) { /* 忽略 */ }
    stream = null;
    try { video.pause(); } catch (e) { /* 忽略 */ }
    try { (video as HTMLVideoElement & { srcObject: MediaProvider | null }).srcObject = null; } catch (e) { /* 忽略 */ }
  };

  const tick = (): void => {
    if (stopped || restarting || !ctx) return;
    if (video.readyState < 2) return;
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return;
    // 限制解码分辨率（≤480 宽）：720 宽整帧 jsQR（attemptBoth 双相尝试）在手机主线程开销过大（P10）
    const w = Math.min(480, vw);
    const h = Math.max(1, Math.round(vh * w / vw));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    try {
      ctx.drawImage(video, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      // 白底黑码为主，但部分场景（反光/深色主题截图）可能反相，交给 attemptBoth 兜底
      const hit = jsQR(img.data, w, h, { inversionAttempts: 'attemptBoth' });
      if (hit && hit.data) {
        const text = String(hit.data);
        stop();
        onDetect(text);
      }
    } catch (e) { /* 单帧失败忽略，下一帧再试 */ }
  };

  const startStream = async (): Promise<void> => {
    const md = (navigator as Navigator & { mediaDevices?: MediaDevices }).mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') {
      if (!stopped) onError('当前环境无法使用摄像头扫码（需 HTTPS 且浏览器支持），请改用手动加入');
      return;
    }
    try {
      const s = await md.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } }
      });
      if (stopped) { try { s.getTracks().forEach((t) => t.stop()); } catch (e) { /* 忽略 */ } return; }
      stream = s;
      try { video.setAttribute('playsinline', ''); video.muted = true; } catch (e) { /* 忽略 */ }
      (video as HTMLVideoElement & { srcObject: MediaProvider | null }).srcObject = s;
      try { await video.play(); } catch (e) { /* 个别浏览器需稍后自动播，tick 会继续等 readyState */ }
      if (timer === null && !stopped) timer = window.setInterval(tick, 250);   // P10：降频 180→250ms，降低扫码期间主线程占用
    } catch (e) {
      if (stopped) return;
      onError(cameraErrorMessage(String((e as { name?: string })?.name || '')));
    }
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopStream();
  };

  const switchCamera = (): void => {
    if (stopped || restarting) return;
    restarting = true;
    facing = facing === 'environment' ? 'user' : 'environment';
    stopStream();
    void startStream().finally(() => { restarting = false; });
  };

  void startStream();
  return { stop, switchCamera };
}
