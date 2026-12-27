// Per-video subtitle session: online search (SubtitleCat, on demand only),
// local file import, candidate switching, delay. Resets when the video
// (scopeKey) changes; nothing is fetched until the user asks.

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/api";
import {
  decodeSubtitleBytes,
  detectCode,
  normalizeCode,
  parseEntryVariants,
  parseSearchEntries,
  parseSubtitle,
  rankCandidates,
  validateCues,
  type SubtitleCandidate,
  type SubtitleCue,
} from "./subtitleCore";
import { getSubtitleMemory, setSubtitleMemory } from "./subtitleStore";

export type SubtitleSource =
  | { kind: "online"; candidate: SubtitleCandidate }
  | { kind: "local"; fileName: string };

export type SubtitleSession = {
  code: string | null;
  cues: SubtitleCue[];
  enabled: boolean;
  setEnabled: (on: boolean) => void;
  source: SubtitleSource | null;
  candidates: SubtitleCandidate[];
  searching: boolean;
  loadingId: string | null;
  error: string;
  delay: number;
  setDelay: (d: number) => void;
  searchOnline: (manualCode?: string) => Promise<void>;
  selectCandidate: (c: SubtitleCandidate, manual?: boolean) => Promise<void>;
  loadLocalFile: (file: File) => Promise<void>;
  clear: () => void;
  rememberedLocalFile: string | null;
};

const BASE = "https://subtitlecat.com";
const MAX_ENTRIES = 8;

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function fetchText(url: string): Promise<string> {
  const b64 = await api.subtitleFetch(url);
  return decodeSubtitleBytes(base64ToBytes(b64));
}

export function useSubtitleSession(opts: {
  scopeKey: string;
  title: string;
  duration: number;
  /** Auto-search and load subtitles as soon as a code is detected. */
  autoSearch?: boolean;
}): SubtitleSession {
  const { scopeKey, title, duration, autoSearch = false } = opts;
  const [code, setCode] = useState<string | null>(() => detectCode(title));
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [source, setSource] = useState<SubtitleSource | null>(null);
  const [candidates, setCandidates] = useState<SubtitleCandidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [delay, setDelayState] = useState(0);
  const genRef = useRef(0);
  const durationRef = useRef(duration);
  durationRef.current = duration;

  // Reset on video change; restore remembered delay for the detected code.
  useEffect(() => {
    genRef.current += 1;
    const detected = detectCode(title);
    setCode(detected);
    setCues([]);
    setSource(null);
    setCandidates([]);
    setError("");
    setSearching(false);
    setLoadingId(null);
    setEnabled(true);
    setDelayState(detected ? getSubtitleMemory(detected)?.delay ?? 0 : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  // Title/metadata may arrive after playback starts; keep trying to detect
  // the code until one is found (manual entry still wins once set).
  useEffect(() => {
    if (code) return;
    const detected = detectCode(title);
    if (detected) {
      setCode(detected);
      setDelayState(getSubtitleMemory(detected)?.delay ?? 0);
    }
  }, [title, code]);

  const setDelay = useCallback((d: number) => {
    const next = Math.round(Math.min(30, Math.max(-30, d)) * 2) / 2;
    setDelayState(next);
    if (code) setSubtitleMemory(code, { delay: next });
  }, [code]);

  const loadCandidate = useCallback(async (
    candidate: SubtitleCandidate,
    gen: number,
  ): Promise<{ cues: SubtitleCue[]; scoreDelta: number; ok: boolean } | null> => {
    const text = await fetchText(`${BASE}${candidate.srtPath}`);
    if (gen !== genRef.current) return null;
    const parsed = parseSubtitle(text, candidate.srtPath);
    const validation = validateCues(parsed, durationRef.current, candidate.language);
    return { cues: parsed, scoreDelta: validation.scoreDelta, ok: validation.ok };
  }, []);

  const selectCandidate = useCallback(async (candidate: SubtitleCandidate, manual = true) => {
    const gen = genRef.current;
    setLoadingId(candidate.id);
    setError("");
    try {
      const loaded = await loadCandidate(candidate, gen);
      if (!loaded || gen !== genRef.current) return;
      setCues(loaded.cues);
      setSource({ kind: "online", candidate });
      setEnabled(true);
      if (manual && code) setSubtitleMemory(code, { candidateId: candidate.id });
    } catch (e) {
      if (gen === genRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (gen === genRef.current) setLoadingId(null);
    }
  }, [code, loadCandidate]);

  const searchOnline = useCallback(async (manualCode?: string) => {
    const target = manualCode ? normalizeCode(manualCode) ?? manualCode.trim().toUpperCase() : code;
    if (!target) {
      setError("NO_CODE");
      return;
    }
    if (target !== code) {
      setCode(target);
      setDelayState(getSubtitleMemory(target)?.delay ?? 0);
    }
    const gen = genRef.current;
    setSearching(true);
    setError("");
    setCandidates([]);
    try {
      const searchHtml = await fetchText(`${BASE}/index.php?search=${encodeURIComponent(target)}`);
      if (gen !== genRef.current) return;
      const entries = parseSearchEntries(searchHtml)
        .filter((e) => detectCode(e.title) === target || detectCode(e.stem) === target || e.stem.toUpperCase().includes(target))
        .slice(0, MAX_ENTRIES);
      const variantLists = await Promise.all(entries.map(async (entry) => {
        try {
          const html = await fetchText(`${BASE}${entry.entryPath}`);
          return parseEntryVariants(html, entry);
        } catch {
          return [];
        }
      }));
      if (gen !== genRef.current) return;
      const ranked = rankCandidates(variantLists.flat());
      setCandidates(ranked);
      if (!ranked.length) {
        setError("NO_CHINESE");
        return;
      }
      // Remembered manual choice wins; otherwise validate top candidates
      // in order and load the first that passes content validation.
      const rememberedId = getSubtitleMemory(target)?.candidateId;
      const remembered = ranked.find((c) => c.id === rememberedId);
      if (remembered) {
        await selectCandidate(remembered, false);
        return;
      }
      let best: { candidate: SubtitleCandidate; cues: SubtitleCue[]; total: number } | null = null;
      for (const candidate of ranked.slice(0, 4)) {
        try {
          const loaded = await loadCandidate(candidate, gen);
          if (!loaded || gen !== genRef.current) return;
          const total = candidate.score + loaded.scoreDelta;
          if (!best || total > best.total) best = { candidate, cues: loaded.cues, total };
          if (loaded.ok && candidate === ranked[0]) break;
        } catch { /* try next candidate */ }
      }
      if (best && gen === genRef.current) {
        setCues(best.cues);
        setSource({ kind: "online", candidate: best.candidate });
        setEnabled(true);
      } else if (gen === genRef.current) {
        setError("LOAD_FAILED");
      }
    } catch (e) {
      if (gen === genRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (gen === genRef.current) setSearching(false);
    }
  }, [code, loadCandidate, selectCandidate]);

  // Default-on: once a code is detected for the active video, search and
  // load the best subtitle without waiting for the subtitle button.
  const autoSearchedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoSearch || !code) return;
    const key = `${scopeKey}:${code}`;
    if (autoSearchedForRef.current === key) return;
    autoSearchedForRef.current = key;
    void searchOnline();
  }, [autoSearch, code, scopeKey, searchOnline]);

  const loadLocalFile = useCallback(async (file: File) => {
    const gen = genRef.current;
    setLoadingId("local");
    setError("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (gen !== genRef.current) return;
      const parsed = parseSubtitle(decodeSubtitleBytes(bytes), file.name);
      if (!parsed.length) {
        setError("LOCAL_PARSE_FAILED");
        return;
      }
      setCues(parsed);
      setSource({ kind: "local", fileName: file.name });
      setEnabled(true);
      if (code) setSubtitleMemory(code, { localFileName: file.name });
    } catch (e) {
      if (gen === genRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (gen === genRef.current) setLoadingId(null);
    }
  }, [code]);

  const clear = useCallback(() => {
    setCues([]);
    setSource(null);
    setEnabled(false);
  }, []);

  return {
    code,
    cues,
    enabled,
    setEnabled,
    source,
    candidates,
    searching,
    loadingId,
    error,
    delay,
    setDelay,
    searchOnline,
    selectCandidate,
    loadLocalFile,
    clear,
    rememberedLocalFile: code ? getSubtitleMemory(code)?.localFileName ?? null : null,
  };
}
