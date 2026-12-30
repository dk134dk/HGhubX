/**
 * 「快进/回退灵敏度」基准秒数：快速横滑固定跳该秒数，按住横滑时以它为
 * 基准按滑动距离展开（最高 SEEK_EXPANSION_MAX_MULTIPLIER 倍）。
 * 刻度非线性（低端密、高端疏），与人的比例感知一致。
 */
export const SEEK_SENSITIVITY_STEPS = [5, 10, 15, 20, 25, 30, 40, 50, 60] as const;
export const DEFAULT_SEEK_SENSITIVITY_SECS = 20;
/** 按住横滑完全展开时的最高倍数（滑满容器宽度时达到）。 */
export const SEEK_EXPANSION_MAX_MULTIPLIER = 10;
/** 进入横滑后多久开始展开 / 多久完全展开。 */
export const SEEK_EXPANSION_START_MS = 600;
export const SEEK_EXPANSION_FULL_MS = 1800;

/** 把任意存量值吸附到最近的合法刻度；非法值回退默认值。 */
export function normalizeSeekSensitivitySecs(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SEEK_SENSITIVITY_SECS;
  let best: number = SEEK_SENSITIVITY_STEPS[0];
  for (const step of SEEK_SENSITIVITY_STEPS) {
    if (Math.abs(step - n) < Math.abs(best - n)) best = step;
  }
  return best;
}

/**
 * 完全展开时滑动距离占比（0~1）对应的倍数：近细远粗的曲线，
 * 滑 1/4 宽约 2 倍、1/3 宽约 2.6 倍、1/2 宽约 4 倍、滑满宽 10 倍。
 */
export function seekExpansionMultiplier(ratio: number): number {
  const r = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  return 1 + (SEEK_EXPANSION_MAX_MULTIPLIER - 1) * Math.pow(r, 1.6);
}
