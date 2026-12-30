// Subtitle text overlay synced to the playback clock.

import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { PlaybackClock } from "../playback/playbackClock";
import { cueAt } from "./subtitleCore";
import { resolveFontFamily, useSubtitleStyle } from "./subtitleStore";
import type { SubtitleSession } from "./useSubtitleSession";
import "./subtitle.css";

export function subtitleTextStyle(style: ReturnType<typeof useSubtitleStyle>, fontFamily: string): CSSProperties {
  const outline = style.outlineWidth;
  const shadow = outline > 0
    ? [
        `${outline}px 0 0 #000`, `-${outline}px 0 0 #000`,
        `0 ${outline}px 0 #000`, `0 -${outline}px 0 #000`,
        `${outline}px ${outline}px 0 #000`, `-${outline}px ${outline}px 0 #000`,
        `${outline}px -${outline}px 0 #000`, `-${outline}px -${outline}px 0 #000`,
      ].join(", ")
    : undefined;
  return {
    fontFamily: fontFamily ? `"${fontFamily}", sans-serif` : undefined,
    fontSize: style.fontSize,
    fontWeight: style.bold ? 700 : 400,
    color: style.color,
    textShadow: shadow,
    backgroundColor: style.background ? `rgba(0,0,0,${style.backgroundOpacity})` : undefined,
    opacity: style.opacity,
  };
}

export function SubtitleOverlay({ clock, session }: { clock: PlaybackClock; session: SubtitleSession }) {
  const style = useSubtitleStyle();
  const [fontFamily, setFontFamily] = useState("");
  const time = useSyncExternalStore(clock.subscribe, clock.getSnapshot);

  useEffect(() => {
    let alive = true;
    void resolveFontFamily(style.fontId).then((f) => { if (alive) setFontFamily(f); });
    return () => { alive = false; };
  }, [style.fontId]);

  if (!session.enabled || !session.cues.length) return null;
  const cue = cueAt(session.cues, time + session.delay);
  if (!cue) return null;
  return (
    <div className="subtitle-overlay" style={{ bottom: style.bottomOffset }} aria-hidden="true">
      <span className="subtitle-overlay-text" style={subtitleTextStyle(style, fontFamily)}>
        {cue.text}
      </span>
    </div>
  );
}
