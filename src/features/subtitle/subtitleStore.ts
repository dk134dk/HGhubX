// Subtitle style settings, per-code memory and imported-font storage.
// Settings/memory live in localStorage (hghubx_* keys); font files live in
// IndexedDB because they are binary and can be several MB.

import { useSyncExternalStore } from "react";
import { readStorage, STORAGE_KEYS } from "../../shared/storage/storage";

export type SubtitleStyle = {
  fontId: string; // "" = system font, otherwise imported font id
  fontSize: number; // px at reference width, scaled by overlay
  color: string;
  outlineWidth: number; // px
  background: boolean;
  backgroundOpacity: number; // 0..1
  bottomOffset: number; // px above player bottom
  bold: boolean;
  opacity: number; // 0.1..1, whole subtitle text incl. outline/background
};

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  fontId: "",
  fontSize: 20,
  color: "#ffffff",
  outlineWidth: 2,
  background: false,
  backgroundOpacity: 0.55,
  bottomOffset: 48,
  bold: true,
  opacity: 1,
};

export type SubtitleMemoryEntry = {
  /** Chosen online candidate id (srt path), when manually picked. */
  candidateId?: string;
  /** Last local subtitle file name used for this code. */
  localFileName?: string;
  delay: number;
  updatedAt: number;
};

type MemoryMap = Record<string, SubtitleMemoryEntry>;

const MAX_MEMORY = 300;

function loadStyle(): SubtitleStyle {
  try {
    const raw = readStorage(STORAGE_KEYS.subtitleStyle);
    if (!raw) return { ...DEFAULT_SUBTITLE_STYLE };
    const parsed = JSON.parse(raw) as Partial<SubtitleStyle>;
    return {
      ...DEFAULT_SUBTITLE_STYLE,
      ...parsed,
      fontSize: clampNum(parsed.fontSize, 10, 60, DEFAULT_SUBTITLE_STYLE.fontSize),
      outlineWidth: clampNum(parsed.outlineWidth, 0, 6, DEFAULT_SUBTITLE_STYLE.outlineWidth),
      backgroundOpacity: clampNum(parsed.backgroundOpacity, 0, 1, DEFAULT_SUBTITLE_STYLE.backgroundOpacity),
      bottomOffset: clampNum(parsed.bottomOffset, 0, 240, DEFAULT_SUBTITLE_STYLE.bottomOffset),
      opacity: clampNum(parsed.opacity, 0.1, 1, DEFAULT_SUBTITLE_STYLE.opacity),
    };
  } catch {
    return { ...DEFAULT_SUBTITLE_STYLE };
  }
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

let style: SubtitleStyle = loadStyle();
const styleListeners = new Set<() => void>();

export function getSubtitleStyle(): SubtitleStyle {
  return style;
}

export function setSubtitleStyle(patch: Partial<SubtitleStyle>): void {
  style = { ...style, ...patch };
  try {
    localStorage.setItem(STORAGE_KEYS.subtitleStyle, JSON.stringify(style));
  } catch { /* storage full/unavailable: keep in-memory value */ }
  styleListeners.forEach((l) => l());
}

export function useSubtitleStyle(): SubtitleStyle {
  return useSyncExternalStore(
    (cb) => { styleListeners.add(cb); return () => { styleListeners.delete(cb); }; },
    () => style,
  );
}

function loadMemory(): MemoryMap {
  try {
    const raw = readStorage(STORAGE_KEYS.subtitleMemory);
    return raw ? (JSON.parse(raw) as MemoryMap) : {};
  } catch {
    return {};
  }
}

let memory: MemoryMap = loadMemory();

export function getSubtitleMemory(code: string): SubtitleMemoryEntry | null {
  return memory[code] ?? null;
}

export function setSubtitleMemory(code: string, patch: Partial<SubtitleMemoryEntry>): void {
  if (!code) return;
  const prev = memory[code] ?? { delay: 0, updatedAt: 0 };
  memory = { ...memory, [code]: { ...prev, ...patch, updatedAt: Date.now() } };
  const keys = Object.keys(memory);
  if (keys.length > MAX_MEMORY) {
    keys.sort((a, b) => memory[a].updatedAt - memory[b].updatedAt);
    for (const k of keys.slice(0, keys.length - MAX_MEMORY)) delete memory[k];
  }
  try {
    localStorage.setItem(STORAGE_KEYS.subtitleMemory, JSON.stringify(memory));
  } catch { /* keep in-memory */ }
}

// ── Imported fonts (IndexedDB + FontFace) ────────────────────────────────

export type ImportedFont = { id: string; name: string; family: string; size: number };

const DB_NAME = "hghubx-subtitle-fonts";
const STORE = "fonts";
export const MAX_FONT_BYTES = 32 * 1024 * 1024;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: "id" }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idb<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = run(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => db.close();
  }));
}

type FontRecord = ImportedFont & { blob: Blob };

const loadedFamilies = new Map<string, string>();

async function registerFont(record: FontRecord): Promise<string> {
  const existing = loadedFamilies.get(record.id);
  if (existing) return existing;
  const family = `hghubx-subtitle-${record.id}`;
  const buf = await record.blob.arrayBuffer();
  const face = new FontFace(family, buf);
  await face.load();
  document.fonts.add(face);
  loadedFamilies.set(record.id, family);
  return family;
}

export async function listImportedFonts(): Promise<ImportedFont[]> {
  try {
    const all = await idb<FontRecord[]>("readonly", (s) => s.getAll() as IDBRequest<FontRecord[]>);
    return all.map(({ id, name, size }) => ({ id, name, family: loadedFamilies.get(id) ?? "", size }));
  } catch {
    return [];
  }
}

export async function importFontFile(file: File): Promise<ImportedFont> {
  if (file.size > MAX_FONT_BYTES) throw new Error("FONT_TOO_LARGE");
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const record: FontRecord = { id, name: file.name, family: "", size: file.size, blob: file };
  const family = await registerFont(record); // validates the font parses
  await idb("readwrite", (s) => s.put(record));
  return { id, name: file.name, family, size: file.size };
}

export async function deleteImportedFont(id: string): Promise<void> {
  await idb("readwrite", (s) => s.delete(id));
  loadedFamilies.delete(id);
  if (style.fontId === id) setSubtitleStyle({ fontId: "" });
}

/** Resolve a font id to a CSS font-family, loading it from IndexedDB if needed. */
export async function resolveFontFamily(fontId: string): Promise<string> {
  if (!fontId) return "";
  const cached = loadedFamilies.get(fontId);
  if (cached) return cached;
  try {
    const record = await idb<FontRecord | undefined>("readonly", (s) => s.get(fontId) as IDBRequest<FontRecord | undefined>);
    if (!record) return "";
    return await registerFont(record);
  } catch {
    return "";
  }
}
