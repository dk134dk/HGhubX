import { useEffect, useState } from "react";
import { IClock } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { usePreferences } from "../../shared/model/store";
import {
  KEYBOARD_SEEK_MAX_SECS,
  KEYBOARD_SEEK_MIN_SECS,
  KEYBOARD_SEEK_PRESETS,
  normalizeKeyboardSeekSecs,
} from "../../shared/model/keyboardSeek";
import { tr } from "../../shared/i18n";

/**
 * 桌面端方向键快进/回退步长。沿用跳过片头的步进器 + 预设形态：
 * 键盘步长要的是精确值，滑杆反而不方便；范围 1–120 秒，默认 5 秒。
 */
export default function KeyboardSeekSetting() {
  const { keyboardSeekSecs, setKeyboardSeekSecs } = usePreferences();
  const [draft, setDraft] = useState(String(keyboardSeekSecs));
  useEffect(() => { setDraft(String(keyboardSeekSecs)); }, [keyboardSeekSecs]);

  const commit = (raw: string) => {
    const parsed = normalizeKeyboardSeekSecs(Number(raw.trim()));
    setKeyboardSeekSecs(parsed);
    setDraft(String(parsed));
  };

  return (
    <div className="ios-settings-row ios-skip-seconds-row">
      <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
      <div className="min-w-0">
        <div className="text-[14px] text-on">{tr("settings.keyboardSeek")}</div>
        <div className="text-[12px] text-mut">{tr("settings.keyboardSeekDesc", keyboardSeekSecs)}</div>
      </div>
      <div className="ios-skip-seconds-editor">
        <Button
          variant="secondary"
          type="button"
          aria-label={tr("settings.decreaseKeyboardSeek")}
          disabled={keyboardSeekSecs <= KEYBOARD_SEEK_MIN_SECS}
          onClick={() => setKeyboardSeekSecs(keyboardSeekSecs - 5)}
          className="ios-skip-seconds-step"
        >
          -5
        </Button>
        <div className="ios-skip-seconds-entry">
          <Input
            type="text"
            inputMode="numeric"
            aria-label={tr("settings.keyboardSeek")}
            value={draft}
            onChange={(e) => {
              const digits = e.target.value.replace(/[^\d]/g, "").slice(0, 3);
              setDraft(digits);
              if (digits) setKeyboardSeekSecs(Number(digits));
            }}
            onBlur={() => commit(draft)}
            onKeyDown={(e) => { if (e.key === "Enter") commit(draft); }}
            className="skip-secs-input"
          />
          <span className="ios-skip-seconds-unit">{tr("settings.s2")}</span>
        </div>
        <Button
          variant="secondary"
          type="button"
          aria-label={tr("settings.increaseKeyboardSeek")}
          disabled={keyboardSeekSecs >= KEYBOARD_SEEK_MAX_SECS}
          onClick={() => setKeyboardSeekSecs(keyboardSeekSecs + 5)}
          className="ios-skip-seconds-step"
        >
          +5
        </Button>
      </div>
      <SegmentedControl
        className="ios-skip-seconds-presets is-compact"
        aria-label={tr("settings.presets", tr("settings.keyboardSeek"))}
        activeIndex={KEYBOARD_SEEK_PRESETS.indexOf(keyboardSeekSecs as typeof KEYBOARD_SEEK_PRESETS[number])}
      >
        {KEYBOARD_SEEK_PRESETS.map((secs) => (
          <Button
            key={secs}
            type="button"
            aria-pressed={keyboardSeekSecs === secs}
            onClick={() => setKeyboardSeekSecs(secs)}
          >
            {tr("settings.s", secs)}
          </Button>
        ))}
      </SegmentedControl>
    </div>
  );
}
