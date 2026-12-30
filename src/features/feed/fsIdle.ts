import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DOMAttributes, type RefObject } from "react";

type IdlePhase = "visible" | "faded" | "hidden";
const FADE_HOLD_MS = 3000;

export type HomeNavIdle = { phase: IdlePhase; fadeOpacity: number; onActivity: () => void };
export const HomeNavIdleContext = createContext<((value: HomeNavIdle | null) => void) | null>(null);
export const DuoSeatedDeckContext = createContext<((mounted: boolean) => void) | null>(null);

export function useHomeNavIdle(active: boolean, phase: IdlePhase, fadeOpacity: number, onActivity: () => void) {
  const publish = useContext(HomeNavIdleContext);
  useLayoutEffect(() => {
    if (active) publish?.({ phase, fadeOpacity, onActivity });
  }, [active, phase, fadeOpacity, onActivity, publish]);
  useLayoutEffect(() => {
    if (active && publish) return () => publish(null);
  }, [active, publish]);
}

/** One two-stage timer for ordinary and fullscreen Feed playback. */
export function useFsIdle(
  isDesktop: boolean,
  fs: boolean,
  delaySecs: number,
  transparency: number,
  rootRef: RefObject<HTMLDivElement | null>,
  suspended: boolean,
) {
  const [idle, setIdle] = useState(false); // User-requested clean screen, independent of automatic idle.
  const [timedPhase, setTimedPhase] = useState<IdlePhase>("visible");
  const enabled = delaySecs > 0 && !suspended;
  const phase = enabled ? timedPhase : "visible";
  const options = useRef({ enabled, delaySecs });
  options.current = { enabled, delaySecs };
  const phaseRef = useRef<IdlePhase>(phase);
  phaseRef.current = phase;
  const lastPointerArmRef = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const consumeSurfaceClick = useRef(false);

  const stop = useCallback(() => window.clearTimeout(timer.current), []);
  const arm = useCallback(() => {
    lastPointerArmRef.current = performance.now();
    stop();
    setTimedPhase("visible");
    const canFade = () => {
      if (!options.current.enabled || document.hidden) return false;
      const focus = document.activeElement;
      if (!isDesktop || !focus || !rootRef.current?.contains(focus)) return true;
      try { return !focus.matches(":focus-visible"); }
      catch { return !focus.closest(".desktop-controls"); }
    };
    if (!canFade()) return;
    timer.current = window.setTimeout(() => {
      if (!canFade()) return;
      setTimedPhase("faded");
      timer.current = window.setTimeout(() => setTimedPhase(canFade() ? "hidden" : "visible"), FADE_HOLD_MS);
    }, options.current.delaySecs * 1000);
  }, [isDesktop, rootRef, stop]);
  const wake = useCallback(() => { setIdle(false); arm(); }, [arm]);
  // Gesture activity (double-tap seek, scrub, brightness/volume) must not
  // reveal hidden controls: only restart the hide timer while visible.
  const poke = useCallback(() => {
    if (phaseRef.current === "visible") arm();
  }, [arm]);
  const onPointerMove = useCallback(() => {
    if (!isDesktop) return;
    const now = performance.now();
    if (phaseRef.current === "visible" && now - lastPointerArmRef.current < 200) return;
    arm();
  }, [isDesktop, arm]);

  useEffect(() => {
    arm();
    document.addEventListener("visibilitychange", arm);
    return () => { stop(); document.removeEventListener("visibilitychange", arm); };
  }, [arm, stop, delaySecs, enabled, fs]);

  const activity: DOMAttributes<HTMLDivElement> = {
    onFocusCapture: () => { if (isDesktop || phaseRef.current === "visible") arm(); },
    onBlurCapture: arm,
    onPointerMove: isDesktop ? onPointerMove : undefined,
    onWheelCapture: arm,
    onPointerDownCapture(event) {
      const surface = event.target instanceof Element && !!event.target.closest("[data-playback-surface]");
      if (!isDesktop) {
        // Mobile: pointerdown must never reveal hidden controls (brightness/
        // volume/seek gestures start with pointerdown on any layer, not just
        // the playback surface). Only restart the hide timer while visible;
        // single-tap reveal is handled by the gesture handler.
        if (phaseRef.current === "visible") arm();
        return;
      }
      consumeSurfaceClick.current = isDesktop && phase === "hidden" && surface;
      arm();
    },
    onClickCapture(event) {
      if (!consumeSurfaceClick.current) return;
      consumeSurfaceClick.current = false;
      if (event.detail === 0) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
  const fadeOpacity = (100 - transparency) / 100;
  const stageProps = {
    ...activity,
    "data-idle-controls": phase,
    style: { "--idle-controls-opacity": fadeOpacity } as CSSProperties,
  };
  return { idle, setIdle, wake, arm, poke, phase, fadeOpacity, stageProps };
}
