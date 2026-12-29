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
 * - settings: two profiles (desktop / mobile); a device only uploads
 *   and applies its own platform's profile, the other profile is carried
 *   through untouched. Within a profile, last-write-wins by
 *   settingsUpdatedAt. Legacy single-profile bundles are read as the
 *   current platform's profile.
 */

export type WebDavSectionKey = "sources" | "history" | "favorites" | "settings";

/** Settings are kept per platform class so phone and PC never overwrite
 *  each other's preferences. */
export type SettingsPlatform = "desktop" | "mobile";

export type SettingsProfile = { values: Record<string, string>; settingsUpdatedAt: number };

export type SettingsSection = Partial<Record<SettingsPlatform, SettingsProfile>>;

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
    settings?: SettingsSection;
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

function parseSettingsProfile(value: unknown): SettingsProfile | undefined {
  if (!isRecord(value) || !isRecord(value.values)
    || typeof value.settingsUpdatedAt !== "number"
    || !Number.isFinite(value.settingsUpdatedAt)) return undefined;
  const values: Record<string, string> = {};
  for (const key of SYNCED_SETTING_KEYS) {
    const v = value.values[key];
    if (typeof v === "string") values[key] = v;
  }
  return { values, settingsUpdatedAt: value.settingsUpdatedAt };
}

export function parseBundle(raw: string, currentPlatform: SettingsPlatform): WebDavBundle | null {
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
  if (isRecord(s.settings)) {
    const settings: SettingsSection = {};
    const desktop = parseSettingsProfile(s.settings.desktop);
    const mobile = parseSettingsProfile(s.settings.mobile);
    if (desktop) settings.desktop = desktop;
    if (mobile) settings.mobile = mobile;
    if (!desktop && !mobile) {
      // Legacy single-profile bundle: it was written by a device of
      // (assumed) this platform class, so it lands in that profile.
      const legacy = parseSettingsProfile(s.settings);
      if (legacy) settings[currentPlatform] = legacy;
    }
    if (settings.desktop || settings.mobile) sections.settings = settings;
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

/**
 * Per-source bucket shape accepted by the in-memory peer merge
 * (accountData mergePeerLibraries, also used by LAN sync). Structural
 * type only, so this module stays free of React/store imports.
 */
export type PeerLibraryBucket = {
  favoritesKnown: boolean;
  favs?: number[];
  postFavs?: number[];
  history?: WatchProgressRow[];
};

/**
 * Build hot-merge buckets from a remote bundle, honoring section
 * switches. History-only buckets carry favoritesKnown=false so the
 * peer merge never touches favorites; buckets with nothing to merge
 * are dropped. Malformed remote buckets are skipped (the peer merge
 * validates rows/ids again on its side).
 */
export function peerBucketsFromBundle(
  bundle: WebDavBundle,
  sections: Pick<Record<WebDavSectionKey, boolean>, "history" | "favorites">,
): Record<string, PeerLibraryBucket> {
  const out: Record<string, PeerLibraryBucket> = {};
  const ensure = (id: string): PeerLibraryBucket => (out[id] ??= { favoritesKnown: false });
  if (sections.history && bundle.sections.history) {
    for (const [id, bucket] of Object.entries(bundle.sections.history)) {
      if (!id.trim() || !isRecord(bucket) || !Array.isArray(bucket.history)) continue;
      if (bucket.history.length) ensure(id).history = bucket.history;
    }
  }
  if (sections.favorites && bundle.sections.favorites) {
    for (const [id, bucket] of Object.entries(bundle.sections.favorites.buckets)) {
      if (!id.trim() || !isRecord(bucket)) continue;
      const favs = Array.isArray(bucket.favs) ? bucket.favs : [];
      const postFavs = Array.isArray(bucket.postFavs) ? bucket.postFavs : [];
      if (!favs.length && !postFavs.length) continue;
      const peer = ensure(id);
      peer.favoritesKnown = true;
      peer.favs = favs;
      peer.postFavs = postFavs;
    }
  }
  return out;
}

/** The profile this device reads/writes; the other is carried untouched. */
export function settingsProfileFor(
  section: SettingsSection | undefined,
  platform: SettingsPlatform,
): SettingsProfile | undefined {
  return section?.[platform];
}

/**
 * Build the settings section to upload: replace the current platform's
 * profile with the locally collected one and carry the other platform's
 * remote profile through verbatim. A null local profile (settings sync
 * disabled) leaves both remote profiles untouched.
 */
export function mergeSettingsSection(
  remote: SettingsSection | undefined,
  platform: SettingsPlatform,
  local: SettingsProfile | null,
): SettingsSection | undefined {
  if (!local) return remote;
  return { ...remote, [platform]: local };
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
  const path = remotePath.trim().replace(/^\/+/, "") || "hghubx-backup.json.gz";
  return `${backupDirUrl(baseUrl)}${path.split("/").map(encodeURIComponent).join("/")}`;
}
