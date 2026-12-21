/**
 * Android 窗口亮度覆盖桥：通过 MainActivity 的 AppBridge 设置当前窗口的
 * `screenBrightness`（0..1），只影响本 app 窗口，可以比系统亮度更亮；
 * 传负数恢复跟随系统。非 Android / 旧 APK 无此方法时能力检测为 false，
 * 调用方回退到黑色遮罩。用桥存在性检测而非 UA，避免 HarmonyOS 误判。
 */
type AndroidBrightnessBridge = {
  setScreenBrightness?: (value: number) => void;
  getScreenBrightness?: () => number;
};

function androidBridge(): AndroidBrightnessBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HG_ANDROID__?: AndroidBrightnessBridge }).__HG_ANDROID__;
}

export function hasNativeScreenBrightness(): boolean {
  return typeof androidBridge()?.setScreenBrightness === "function";
}

let pendingFrame = 0;
let pendingValue: number | null = null;

/**
 * 应用窗口亮度覆盖；负数立即恢复跟随系统并取消未落地的拖动值。
 * 正值按动画帧合并，避免拖动中每秒上百次跨桥调用。
 */
export function setNativeScreenBrightness(value: number): boolean {
  const bridge = androidBridge();
  if (typeof bridge?.setScreenBrightness !== "function") return false;
  if (value < 0) {
    if (pendingFrame) cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
    pendingValue = null;
    try {
      bridge.setScreenBrightness(-1);
    } catch {
      /* ignore */
    }
    return true;
  }
  pendingValue = Math.max(0, Math.min(1, value));
  if (!pendingFrame) {
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = 0;
      const next = pendingValue;
      pendingValue = null;
      if (next != null) {
        try {
          bridge.setScreenBrightness?.(next);
        } catch {
          /* ignore */
        }
      }
    });
  }
  return true;
}

/** 当前系统手动亮度（自动亮度时为近似值），用于首次手势播种；不可用返回 null。 */
export function getNativeScreenBrightness(): number | null {
  const bridge = androidBridge();
  if (typeof bridge?.getScreenBrightness !== "function") return null;
  try {
    const value = bridge.getScreenBrightness();
    return Number.isFinite(value) && value >= 0 ? Math.min(1, value) : null;
  } catch {
    return null;
  }
}
