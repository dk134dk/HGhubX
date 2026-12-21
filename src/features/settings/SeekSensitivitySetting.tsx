import { useId, type CSSProperties } from "react";
import { tr } from "../../shared/i18n";
import { usePreferences } from "../../shared/model/store";
import {
  SEEK_SENSITIVITY_STEPS,
  seekExpansionMultiplier,
} from "../../shared/model/seekSensitivity";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { IMinus, INext } from "../../shared/ui/icons";

const PRESETS = [10, 20, 30] as const;

/**
 * 「快进/回退灵敏度」：非线性刻度滑杆（5~60 秒）+ 预设档 + 两端微调。
 * 副标题实时显示三档后果：快速滑动、按住约滑 1/3 宽、展开上限。
 */
export default function SeekSensitivitySetting() {
  const id = useId();
  const { seekSensitivitySecs, setSeekSensitivitySecs } = usePreferences();
  const index = Math.max(0, SEEK_SENSITIVITY_STEPS.indexOf(
    seekSensitivitySecs as typeof SEEK_SENSITIVITY_STEPS[number],
  ));
  const holdApprox = Math.round(seekSensitivitySecs * seekExpansionMultiplier(1 / 3));
  const holdMax = seekSensitivitySecs * 10;
  const stepBy = (delta: number) => {
    const next = SEEK_SENSITIVITY_STEPS[Math.max(0, Math.min(SEEK_SENSITIVITY_STEPS.length - 1, index + delta))];
    setSeekSensitivitySecs(next);
  };
  return (
    <div className="ios-settings-row flex-wrap">
      <span className="ios-setting-icon" aria-hidden="true"><INext size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("settings.seekSensitivity")}</div>
        <div className="text-[12px] text-mut">
          {tr("settings.seekSensitivityDesc", seekSensitivitySecs, holdApprox, holdMax)}
        </div>
      </div>
      <div className="text-[13px] font-semibold text-mut" aria-hidden="true">
        {tr("settings.seekSensitivityValue", seekSensitivitySecs)}
      </div>
      <div className="ios-settings-slider">
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            type="button"
            aria-label={tr("settings.decreaseSeekSensitivity")}
            disabled={index <= 0}
            onClick={() => stepBy(-1)}
            className="ios-skip-seconds-step"
          >
            <IMinus size={16} />
          </Button>
          <Input
            id={id}
            type="range"
            min={0}
            max={SEEK_SENSITIVITY_STEPS.length - 1}
            step={1}
            value={index}
            aria-label={tr("settings.seekSensitivity")}
            aria-valuetext={tr("settings.seekSensitivityValue", seekSensitivitySecs)}
            onChange={(event) => {
              const next = SEEK_SENSITIVITY_STEPS[event.currentTarget.valueAsNumber];
              if (next) setSeekSensitivitySecs(next);
            }}
            className="ios-settings-range flex-1 min-w-0"
            style={{ "--settings-range-fill": `${index * 100 / (SEEK_SENSITIVITY_STEPS.length - 1)}%` } as CSSProperties}
          />
          <Button
            variant="secondary"
            type="button"
            aria-label={tr("settings.increaseSeekSensitivity")}
            disabled={index >= SEEK_SENSITIVITY_STEPS.length - 1}
            onClick={() => stepBy(1)}
            className="ios-skip-seconds-step"
          >
            +
          </Button>
        </div>
        <SegmentedControl
          className="w-full mt-2"
          aria-label={tr("settings.presets", tr("settings.seekSensitivity"))}
          activeIndex={PRESETS.indexOf(seekSensitivitySecs as typeof PRESETS[number])}
        >
          {PRESETS.map((secs) => (
            <Button
              key={secs}
              type="button"
              aria-pressed={seekSensitivitySecs === secs}
              onClick={() => setSeekSensitivitySecs(secs)}
            >
              {tr("settings.s", secs)}
            </Button>
          ))}
        </SegmentedControl>
      </div>
    </div>
  );
}
