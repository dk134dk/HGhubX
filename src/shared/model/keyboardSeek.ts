/** 桌面端方向键快进/回退步长（秒）：默认 5 秒保持原手感，可自定义 1–120 秒。 */
export const DEFAULT_KEYBOARD_SEEK_SECS = 5;
export const KEYBOARD_SEEK_MIN_SECS = 1;
export const KEYBOARD_SEEK_MAX_SECS = 120;
export const KEYBOARD_SEEK_PRESETS = [5, 10, 15, 30, 60] as const;

export function normalizeKeyboardSeekSecs(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_KEYBOARD_SEEK_SECS;
  return Math.max(KEYBOARD_SEEK_MIN_SECS, Math.min(KEYBOARD_SEEK_MAX_SECS, Math.round(n)));
}
