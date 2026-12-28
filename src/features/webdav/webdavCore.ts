/**
 * WebDAV backup bundle format + merge logic (fork feature).
 * Pure functions only — no storage/network access — so node tests can
 * import this file directly.
 *
 * Bundle: one versioned JSON document with four optional sections.
 * A section absent from the bundle (or disabled in local config) is
 * neither uploaded nor applied on download.
 *
 * Merge semantics:
 * - sources: bundle raw string (source backup format); applying it is
 *   delegated to the existing source import + organization merge, which
 *   is union-based. This module only carries it.
 * - history: per source bucket, per item id, the row with the larger
 *   `at` wins.
 * - favorites: union per source bucket. Deletions do NOT propagate
 *   (no tombstones in the app data model).
 * - settings: whole-section last-write-wins by settingsUpdatedAt.
 */

export type WebDavSectionKey = "sources" | "history" | "favorites" | "settings";

export type WatchProgressRow = { id: number; ep: number; t: number; dur: number; at: number };

export type LibraryBucket = {
  favs?: number[];
  postFavs?: number[];
  history?: WatchProgressRow[];
  [key: string]: unknown;
};

export type WebDavBundle = {
  version: 1;
  updatedAt: number;
  deviceId: string;
  sections: {
    /** Raw source-backup JSON string (bundleVersion + hghubxBackup). */
    sources?: string;
    /** Per-source library buckets (sourceLibrary storage shape). */
    history?: Record<string, LibraryBucket>;
    favorites?: {
      buckets: Record<string, LibraryBucket>;
      favoriteDetails?: string | null;
      favoriteOrder?: string | null;
    };
    settings?: { values: Record<string, string>; settingsUpdatedAt: number };
  };
};

/**
 * Settings keys included in sync (values are raw localStorage strings).
 * Excluded on purpose: caches (tagsCache, sourceChecks,
 * dynamicColorCache), source library/organization (synced via the
 * sources/history/favorites sections), favorite details/order (favorites
 * section), update-dismissed and other device-local markers, and the
 * WebDAV config itself.
 */
export const SYNCED_SETTING_KEYS = [
  "hghubx_app_v1",
  "hghubx_season_links_v1",
  "hghubx_swipe_ep_v2",
  "hghubx_theme",
  "hghubx_bold_text_v1",
  "hghubx_auto_line",
  "hghubx_locale",
  "hghubx_haptic_v1",
  "hghubx_home_pages_v1",
  "hghubx_recent_sources_v1",
  "hghubx_lan_bg_sync_v1",
  "hghubx_android_ui_style_v1",
  "hghubx_dynamic_color_v1",
  "hghubx_dynamic_color_style_v1",
  "hghubx_dynamic_color_spec_v1",
  "hghubx_bg_play_v1",
  "hghubx_auto_pip_v1",
  "hghubx_mini_pip_v1",
  "hghubx_source_cover_aspect_v1",
  "hghubx_portrait_dock",
  "hghubx_danmaku_config_v1",
  "hghubx_danmaku_bindings_v1",
  "hghubx_subtitle_style_v1",
  "hghubx_subtitle_memory_v1",
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export function parseBundle(raw: string): WebDavBundle | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.sections)) return null;
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return null;
  const sections: WebDavBundle["sections"] = {};
  const s = value.sections;
  if (typeof s.sources === "string" && s.sources) sections.sources = s.sources;
  if (isRecord(s.history)) sections.history = s.history as Record<string, LibraryBucket>;
  if (isRecord(s.favorites) && isRecord(s.favorites.buckets)) {
    sections.favorites = {
      buckets: s.favorites.buckets as Record<string, LibraryBucket>,
      favoriteDetails: typeof s.favorites.favoriteDetails === "string" ? s.favorites.favoriteDetails : null,
      favoriteOrder: typeof s.favorites.favoriteOrder === "string" ? s.favorites.favoriteOrder : null,
    };
  }
  if (isRecord(s.settings) && isRecord(s.settings.values)
    && typeof s.settings.settingsUpdatedAt === "number") {
    const values: Record<string, string> = {};
    for (const key of SYNCED_SETTING_KEYS) {
      const v = s.settings.values[key];
      if (typeof v === "string") values[key] = v;
    }
    sections.settings = { values, settingsUpdatedAt: s.settings.settingsUpdatedAt };
  }
  return {
    version: 1,
    updatedAt: value.updatedAt,
    deviceId: typeof value.deviceId === "string" ? value.deviceId : "",
    sections,
  };
}

const validRow = (row: unknown): row is WatchProgressRow => {
  const r = row as WatchProgressRow | null;
  return !!r && Number.isSafeInteger(r.id) && r.id > 0
    && Number.isSafeInteger(r.ep) && r.ep > 0
    && Number.isFinite(r.t) && r.t >= 0
    && Number.isFinite(r.dur) && r.dur >= 0
    && Number.isFinite(r.at);
};

const idList = (value: unknown): number[] => Array.isArray(value)
  ? [...new Set(value.filter((id): id is number => Number.isSafeInteger(id) && id > 0))]
  : [];

/** Merge two history lists: per item id keep the row with larger `at`. */
export function mergeHistory(
  local: readonly WatchProgressRow[] | undefined,
  remote: readonly WatchProgressRow[] | undefined,
): WatchProgressRow[] {
  const byId = new Map<number, WatchProgressRow>();
  for (const row of [...(local ?? []), ...(remote ?? [])]) {
    if (!validRow(row)) continue;
    const prev = byId.get(row.id);
    if (!prev || row.at > prev.at) byId.set(row.id, row);
  }
  return [...byId.values()].sort((a, b) => b.at - a.at || a.id - b.id);
}

/** Union of favorite id lists, local order first. Deletions don't propagate. */
export function mergeFavoriteIds(
  local: readonly number[] | undefined,
  remote: readonly number[] | undefined,
): number[] {
  return [...new Set([...idList(local), ...idList(remote)])];
}

/**
 * Merge library buckets for one section kind. Only the fields belonging
 * to `kind` are merged; other bucket fields are preserved from local.
 */
export function mergeBuckets(
  local: Record<string, LibraryBucket>,
  remote: Record<string, LibraryBucket>,
  kind: "history" | "favorites",
): Record<string, LibraryBucket> {
  const out: Record<string, LibraryBucket> = {};
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    const l = isRecord(local[key]) ? local[key] : {};
    const r = isRecord(remote[key]) ? remote[key] : {};
    const merged: LibraryBucket = { ...l };
    if (kind === "history") {
      merged.history = mergeHistory(l.history, r.history);
    } else {
      merged.favs = mergeFavoriteIds(l.favs, r.favs);
      merged.postFavs = mergeFavoriteIds(l.postFavs, r.postFavs);
    }
    out[key] = merged;
  }
  return out;
}

/** Settings last-write-wins: apply remote only when strictly newer. */
export function shouldApplySettings(
  localSettingsUpdatedAt: number,
  remoteSettingsUpdatedAt: number,
): boolean {
  return remoteSettingsUpdatedAt > localSettingsUpdatedAt;
}

/** Backup collection under the user-configured WebDAV directory. */
export function backupDirUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return `${base}/HghubX/`;
}

/** Join WebDAV base URL + HghubX collection + remote path into the file URL. */
export function backupFileUrl(baseUrl: string, remotePath: string): string {
  const path = remotePath.trim().replace(/^\/+/, "") || "hghubx-backup.json";
  return `${backupDirUrl(baseUrl)}${path.split("/").map(encodeURIComponent).join("/")}`;
}
