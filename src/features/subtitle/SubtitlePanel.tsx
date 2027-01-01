// Subtitle menu: online search (SubtitleCat), local file, style settings.

import { useEffect, useRef, useState } from "react";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { DialogHeader, Sheet, Toggle } from "../../shared/ui/ui";
import { subtitleTextStyle } from "./SubtitleOverlay";
import {
  deleteImportedFont,
  importFontFile,
  listImportedFonts,
  resolveFontFamily,
  setSubtitleStyle,
  useSubtitleStyle,
  type ImportedFont,
} from "./subtitleStore";
import type { SubtitleSession } from "./useSubtitleSession";
import "./subtitle.css";

const COLOR_PRESETS = ["#ffffff", "#ffe45e", "#7ee787", "#79c0ff", "#ffa8c5"];

function errorText(error: string): string {
  if (!error) return "";
  if (error === "NO_CODE") return tr("subtitle.noCode");
  if (error === "NO_CHINESE") return tr("subtitle.noChinese");
  if (error === "LOCAL_PARSE_FAILED") return tr("subtitle.localParseFailed");
  if (error === "LOAD_FAILED") return tr("subtitle.loadFailed");
  return error;
}

export function SubtitlePanel({
  open,
  onClose,
  session,
  useSideDrawer = false,
}: {
  open: boolean;
  onClose: () => void;
  session: SubtitleSession;
  useSideDrawer?: boolean;
}) {
  const style = useSubtitleStyle();
  const [codeDraft, setCodeDraft] = useState("");
  const [fonts, setFonts] = useState<ImportedFont[]>([]);
  const [fontFamily, setFontFamily] = useState("");
  const [fontError, setFontError] = useState("");
  const subtitleInputRef = useRef<HTMLInputElement>(null);
  const fontInputRef = useRef<HTMLInputElement>(null);

  const autoSearchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setCodeDraft(session.code ?? "");
    void listImportedFonts().then(setFonts);
    // Opening the panel with a detected code searches and loads the best
    // subtitle automatically; manual search remains for other codes.
    if (session.code && !session.cues.length && !session.candidates.length
      && !session.searching && autoSearchedRef.current !== session.code) {
      autoSearchedRef.current = session.code;
      void session.searchOnline();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, session.code]);

  useEffect(() => {
    let alive = true;
    void resolveFontFamily(style.fontId).then((f) => { if (alive) setFontFamily(f); });
    return () => { alive = false; };
  }, [style.fontId]);

  const onPickSubtitle = (file: File | undefined) => {
    if (file) void session.loadLocalFile(file);
  };

  const onPickFont = async (file: File | undefined) => {
    if (!file) return;
    setFontError("");
    try {
      const font = await importFontFile(file);
      setFonts(await listImportedFonts());
      setSubtitleStyle({ fontId: font.id });
    } catch (e) {
      setFontError(e instanceof Error && e.message === "FONT_TOO_LARGE"
        ? tr("subtitle.fontTooLarge")
        : tr("subtitle.fontImportFailed"));
    }
  };

  const activeId = session.source?.kind === "online" ? session.source.candidate.id : null;

  return (
    <Sheet open={open} onClose={onClose} variant="companion" z={`subtitle-overlay${useSideDrawer ? " is-landscape-drawer" : ""}`} label={tr("subtitle.title")}>
      <DialogHeader title={tr("subtitle.title")} onClose={onClose} />
      <div className="subtitle-panel">
        <div className="subtitle-panel-section subtitle-track-section">
          <div className="subtitle-panel-title">{tr("subtitle.title")}</div>
          <Button type="button" className={`subtitle-candidate subtitle-radio-row pressable${!session.enabled || !session.cues.length ? " is-active" : ""}`} aria-pressed={!session.enabled || !session.cues.length} onClick={() => session.setEnabled(false)}>
            <span className="subtitle-radio" aria-hidden="true" />
            <span className="flex-1 min-w-0">{tr("subtitle.clear")}</span>
          </Button>
        </div>
        {session.source && (
          <div className="subtitle-hint">
            {session.source.kind === "online"
              ? tr("subtitle.currentOnline", session.source.candidate.title)
              : tr("subtitle.currentLocal", session.source.fileName)}
          </div>
        )}

        <div className="subtitle-panel-section">
          <div className="subtitle-row subtitle-delay-row">
            <span className="subtitle-row-label subtitle-row-grow">{tr("subtitle.delay")}</span>
            <Button type="button" className="subtitle-step-btn pressable" onClick={() => session.setDelay(session.delay - 0.5)} aria-label={tr("subtitle.delayMinus")}>−</Button>
            <span className="subtitle-delay-value tabular-nums">{session.delay > 0 ? "+" : ""}{session.delay.toFixed(1)}s</span>
            <Button type="button" className="subtitle-step-btn pressable" onClick={() => session.setDelay(session.delay + 0.5)} aria-label={tr("subtitle.delayPlus")}>+</Button>
            <Button type="button" className="subtitle-small-btn pressable" onClick={() => session.setDelay(0)}>{tr("subtitle.delayReset")}</Button>
          </div>
        </div>

        <div className="subtitle-panel-section">
          <div className="subtitle-panel-title">{tr("subtitle.online")}</div>
          <div className="subtitle-code-row">
            <Input
              value={codeDraft}
              onChange={(e) => setCodeDraft(e.target.value)}
              placeholder={tr("subtitle.codePlaceholder")}
              aria-label={tr("subtitle.code")}
              className="subtitle-code-input flex-1 min-w-0"
            />
            <Button
              type="button"
              variant="primary"
              disabled={session.searching || !codeDraft.trim()}
              onClick={() => void session.searchOnline(codeDraft)}
              className="subtitle-small-btn shrink-0"
            >
              {session.searching ? tr("subtitle.searching") : tr("subtitle.search")}
            </Button>
          </div>
          {session.searching && <Loader />}
          {session.candidates.map((c) => (
            <Button
              key={c.id}
              type="button"
              className={`subtitle-candidate subtitle-radio-row pressable${c.id === activeId && session.enabled ? " is-active" : ""}`} aria-pressed={c.id === activeId && session.enabled}
              disabled={session.loadingId === c.id}
              onClick={() => { if (c.id === activeId) session.setEnabled(true); else void session.selectCandidate(c); }}
            >
              <span className="subtitle-radio" aria-hidden="true" />
              <span className="flex-1 min-w-0">
                <span className="block truncate text-[14px]">{c.title}</span>
                <span className="subtitle-candidate-meta">
                  {c.language === "zh-TW" ? tr("subtitle.traditional") : tr("subtitle.simplified")}{c.original ? ` · ${tr("subtitle.original")}` : c.machineTranslated ? ` · ${tr("subtitle.machineTranslated")}` : ""}
                  {c.downloads > 0 ? ` · ${tr("subtitle.downloads", c.downloads)}` : ""}
                  {c.thumbsUp > 0 ? ` · 👍 ${c.thumbsUp}` : ""}
                  {c.thumbsDown > 0 ? ` · 👎 ${c.thumbsDown}` : ""}
                </span>
              </span>
              {session.loadingId === c.id && <Loader />}
            </Button>
          ))}
          {session.error && <div className="subtitle-error" role="alert">{errorText(session.error)}</div>}
        </div>

        <div className="subtitle-panel-section">
          <div className="subtitle-panel-title">{tr("subtitle.local")}</div>
          <Button type="button" className={`subtitle-candidate subtitle-radio-row pressable${session.source?.kind === "local" && session.enabled ? " is-active" : ""}`} aria-pressed={session.source?.kind === "local" && session.enabled} onClick={() => subtitleInputRef.current?.click()}>
            <span className="subtitle-add-icon" aria-hidden="true">+</span>
            <span className="flex-1 min-w-0">{tr("subtitle.pickLocalFile")}</span>
          </Button>
          {session.rememberedLocalFile && session.source?.kind !== "local" && (
            <div className="subtitle-hint">{tr("subtitle.rememberedLocal", session.rememberedLocalFile)}</div>
          )}
          <input
            ref={subtitleInputRef}
            type="file"
            accept=".srt,.vtt,.ass,.ssa"
            className="hidden"
            aria-label={tr("subtitle.pickLocalFile")}
            onChange={(e) => { onPickSubtitle(e.target.files?.[0]); e.target.value = ""; }}
          />
        </div>

        <div className="subtitle-panel-section">
          <div className="subtitle-panel-title">{tr("subtitle.style")}</div>
          <div className="subtitle-preview">
            <span className="subtitle-overlay-text" style={{ ...subtitleTextStyle(style, fontFamily), fontSize: Math.min(style.fontSize, 20) }}>
              {tr("subtitle.previewText")}
            </span>
          </div>
          <div className="subtitle-row">
            <span className="subtitle-row-label">{tr("subtitle.font")}</span>
            <Button type="button" className="subtitle-small-btn pressable" onClick={() => fontInputRef.current?.click()}>
              {tr("subtitle.importFont")}
            </Button>
            <input
              ref={fontInputRef}
              type="file"
              accept=".ttf,.otf,.woff,.woff2"
              className="hidden"
              aria-label={tr("subtitle.importFont")}
              onChange={(e) => { void onPickFont(e.target.files?.[0]); e.target.value = ""; }}
            />
          </div>
          <div className="subtitle-row subtitle-font-row">
            <select
              className="subtitle-font-select"
              aria-label={tr("subtitle.font")}
              value={style.fontId}
              onChange={(e) => setSubtitleStyle({ fontId: e.target.value })}
            >
              <option value="">{tr("subtitle.systemFont")}</option>
              {fonts.map((font) => (
                <option key={font.id} value={font.id}>{font.name}</option>
              ))}
            </select>
            {style.fontId && (
              <Button
                type="button"
                className="subtitle-small-btn pressable"
                aria-label={tr("subtitle.deleteFont", fonts.find((f) => f.id === style.fontId)?.name ?? "")}
                onClick={() => { void deleteImportedFont(style.fontId).then(async () => setFonts(await listImportedFonts())); }}
              >
                {tr("common.delete")}
              </Button>
            )}
          </div>
          {fontError && <div className="subtitle-error" role="alert">{fontError}</div>}
          <label className="subtitle-row subtitle-slider-block">
            <span className="subtitle-row-label">{tr("subtitle.fontSize")}</span>
            <Input type="range" min={10} max={60} step={1} value={style.fontSize}
              aria-label={tr("subtitle.fontSize")}
              onChange={(e) => setSubtitleStyle({ fontSize: Number(e.target.value) })} />
            <span className="tabular-nums w-8 text-right">{style.fontSize}</span>
          </label>
          <label className="subtitle-row subtitle-slider-block">
            <span className="subtitle-row-label">{tr("subtitle.opacity")}</span>
            <Input type="range" min={0.1} max={1} step={0.05} value={style.opacity}
              aria-label={tr("subtitle.opacity")}
              onChange={(e) => setSubtitleStyle({ opacity: Number(e.target.value) })} />
            <span className="tabular-nums w-10 text-right">{Math.round(style.opacity * 100)}%</span>
          </label>
          <div className="subtitle-row">
            <span className="subtitle-row-label">{tr("subtitle.color")}</span>
            {COLOR_PRESETS.map((color) => (
              <Button
                key={color}
                type="button"
                className={`subtitle-color-swatch pressable${style.color === color ? " is-active" : ""}`}
                style={{ backgroundColor: color }}
                aria-label={color}
                aria-pressed={style.color === color}
                onClick={() => setSubtitleStyle({ color })}
              />
            ))}
          </div>
          <label className="subtitle-row subtitle-slider-block">
            <span className="subtitle-row-label">{tr("subtitle.outline")}</span>
            <Input type="range" min={0} max={6} step={0.5} value={style.outlineWidth}
              aria-label={tr("subtitle.outline")}
              onChange={(e) => setSubtitleStyle({ outlineWidth: Number(e.target.value) })} />
            <span className="tabular-nums w-8 text-right">{style.outlineWidth}</span>
          </label>
          <div className="subtitle-row">
            <span className="subtitle-row-label subtitle-row-grow">{tr("subtitle.background")}</span>
            <Toggle on={style.background} onChange={(on) => setSubtitleStyle({ background: on })} label={tr("subtitle.background")} />
          </div>
          {style.background && (
            <label className="subtitle-row subtitle-slider-block">
              <span className="subtitle-row-label">{tr("subtitle.backgroundOpacity")}</span>
              <Input type="range" min={0} max={1} step={0.05} value={style.backgroundOpacity}
                aria-label={tr("subtitle.backgroundOpacity")}
                onChange={(e) => setSubtitleStyle({ backgroundOpacity: Number(e.target.value) })} />
              <span className="tabular-nums w-10 text-right">{Math.round(style.backgroundOpacity * 100)}%</span>
            </label>
          )}
          <label className="subtitle-row subtitle-slider-block">
            <span className="subtitle-row-label">{tr("subtitle.bottomOffset")}</span>
            <Input type="range" min={0} max={240} step={4} value={style.bottomOffset}
              aria-label={tr("subtitle.bottomOffset")}
              onChange={(e) => setSubtitleStyle({ bottomOffset: Number(e.target.value) })} />
            <span className="tabular-nums w-8 text-right">{style.bottomOffset}</span>
          </label>
          <div className="subtitle-row">
            <span className="subtitle-row-label subtitle-row-grow">{tr("subtitle.bold")}</span>
            <Toggle on={style.bold} onChange={(on) => setSubtitleStyle({ bold: on })} label={tr("subtitle.bold")} />
          </div>
        </div>

        {session.cues.length > 0 && (
          <Button type="button" className="subtitle-candidate pressable" onClick={session.clear}>
            {tr("subtitle.clear")}
          </Button>
        )}
      </div>
    </Sheet>
  );
}
