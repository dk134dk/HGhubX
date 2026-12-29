/**
 * WebDAV backup sync engine (fork feature).
 *
 * Config + sync state live in localStorage under hghubx_webdav_v1
 * (password included, same protection level as other local app data;
 * the settings UI says so). Auto sync: pull+merge once after startup,
 * then watch the synced localStorage keys (poll + hash, since same-tab
 * writes don't fire storage events) and upload debounced 30s after a
 * change. Manual sync runs the same pull-merge-push immediately.
 *
 * Applying remote data writes localStorage directly. Sources are
 * imported through the existing source pipeline and announced via
 * notifySourceChanged. History/favorites additionally hot-merge into
 * the in-memory account store via a handler the app layer registers
 * (registerWebDavHotMerge), so they show immediately; without a
 * handler they take effect on next app start or source switch.
 * Settings always take effect on next app start.
 */

import { api, isMobile } from "../../shared/api/api";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { buildSourceBackupMeta, mergeSourceBackupOrganization, parseSourceBackup } from "../../shared/model/sourceBackup";
import { readSourceOrganization, updateSourceOrganization } from "../../shared/model/sourceOrganization";
import {
  backupDirUrl,
  backupFileUrl,
  mergeBuckets,
  mergeSettingsSection,
  parseBundle,
  peerBucketsFromBundle,
  settingsProfileFor,
  shouldApplySettings,
  SYNCED_SETTING_KEYS,
  type LibraryBucket,
  type PeerLibraryBucket,
  type SettingsPlatform,
  type SettingsProfile,
  type SettingsSection,
  type WebDavBundle,
  type WebDavSectionKey,
} from "./webdavCore";

/** Platform class for the settings profile: by OS, never window width
 *  (isMobile is UA-based; HarmonyOS PC counts as desktop). */
const SETTINGS_PLATFORM: SettingsPlatform = isMobile ? "mobile" : "desktop";

export type WebDavConfig = {
  url: string;
  username: string;
  password: string;
  remotePath: string;
  autoSync: boolean;
  sections: Record<WebDavSectionKey, boolean>;
};

export type WebDavState = {
  lastSyncAt: number;
  lastError: string;
  syncing: boolean;
};

const CONFIG_KEY = "hghubx_webdav_v1";
const META_KEY = "hghubx_webdav_meta_v1";
const SOURCE_LIBRARY_KEY = "hghubx_source_library_v1";
const FAVORITE_DETAILS_KEY = "hghubx_favorite_details_v1";
const FAVORITE_ORDER_KEY = "hghubx_favorite_order_v1";
const CHANGE_DEBOUNCE_MS = 30_000;
const POLL_MS = 5_000;

type Meta = { deviceId: string; settingsUpdatedAt: number; lastSyncAt: number; lastError: string };

const defaultConfig = (): WebDavConfig => ({
  url: "",
  username: "",
  password: "",
  remotePath: "hghubx-backup.json.gz",
  autoSync: true,
  sections: { sources: true, history: true, favorites: true, settings: true },
});

export function readWebDavConfig(): WebDavConfig {
  try {
    const raw = JSON.parse(localStorage.getItem(CONFIG_KEY) || "null") as Partial<WebDavConfig> | null;
    if (!raw || typeof raw !== "object") return defaultConfig();
    const base = defaultConfig();
    return {
      url: typeof raw.url === "string" ? raw.url : "",
      username: typeof raw.username === "string" ? raw.username : "",
      password: typeof raw.password === "string" ? raw.password : "",
      remotePath: typeof raw.remotePath === "string" && raw.remotePath ? raw.remotePath : base.remotePath,
      autoSync: raw.autoSync !== false,
      sections: { ...base.sections, ...(raw.sections ?? {}) },
    };
  } catch {
    return defaultConfig();
  }
}

export function saveWebDavConfig(config: WebDavConfig): void {
  const wasEnabled = isAutoSyncEnabled(readWebDavConfig());
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  // Enabling auto sync after startup (first configure / toggle on) must take
  // effect immediately, not only after an app restart.
  if (!wasEnabled && isAutoSyncEnabled(config)) scheduleAutoSyncStart();
}

const isAutoSyncEnabled = (config: WebDavConfig): boolean =>
  config.url.trim().length > 0 && config.autoSync;

function readMeta(): Meta {
  try {
    const raw = JSON.parse(localStorage.getItem(META_KEY) || "null") as Partial<Meta> | null;
    if (raw && typeof raw.deviceId === "string" && raw.deviceId) {
      return {
        deviceId: raw.deviceId,
        settingsUpdatedAt: typeof raw.settingsUpdatedAt === "number" ? raw.settingsUpdatedAt : 0,
        lastSyncAt: typeof raw.lastSyncAt === "number" ? raw.lastSyncAt : 0,
        lastError: typeof raw.lastError === "string" ? raw.lastError : "",
      };
    }
  } catch { /* fall through */ }
  const meta: Meta = {
    deviceId: `dev-${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16)}`,
    settingsUpdatedAt: 0,
    lastSyncAt: 0,
    lastError: "",
  };
  localStorage.setItem(META_KEY, JSON.stringify(meta));
  return meta;
}

function saveMeta(patch: Partial<Meta>): Meta {
  const next = { ...readMeta(), ...patch };
  localStorage.setItem(META_KEY, JSON.stringify(next));
  return next;
}

let syncing = false;
const listeners = new Set<() => void>();
export function subscribeWebDavState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
let cachedState: WebDavState | null = null;
function emitState(): void {
  cachedState = null;
  listeners.forEach((listener) => listener());
}
export function webDavState(): WebDavState {
  // useSyncExternalStore requires a referentially stable snapshot.
  if (!cachedState) {
    const meta = readMeta();
    cachedState = { lastSyncAt: meta.lastSyncAt, lastError: meta.lastError, syncing };
  }
  return cachedState;
}

const isConfigured = (config: WebDavConfig): boolean => config.url.trim().length > 0;

/**
 * In-memory history/favorites merge, registered by the app layer
 * (which owns the React account store). The sync engine itself has
 * no context access, so manual and auto sync both reach the store
 * through this callback. Returns an unregister function.
 */
export type WebDavHotMergeHandler = (buckets: Record<string, PeerLibraryBucket>) => void;
let hotMergeHandler: WebDavHotMergeHandler | null = null;
export function registerWebDavHotMerge(handler: WebDavHotMergeHandler): () => void {
  hotMergeHandler = handler;
  return () => {
    if (hotMergeHandler === handler) hotMergeHandler = null;
  };
}

function readBuckets(): Record<string, LibraryBucket> {
  try {
    const raw = JSON.parse(localStorage.getItem(SOURCE_LIBRARY_KEY) || "null") as
      { version?: unknown; buckets?: unknown } | null;
    if (raw?.version === 1 && raw.buckets && typeof raw.buckets === "object" && !Array.isArray(raw.buckets)) {
      return raw.buckets as Record<string, LibraryBucket>;
    }
  } catch { /* damaged cache treated as empty */ }
  return {};
}

function writeBuckets(buckets: Record<string, LibraryBucket>): void {
  let legacyClaimedBy: string | undefined;
  try {
    const raw = JSON.parse(localStorage.getItem(SOURCE_LIBRARY_KEY) || "null") as
      { legacyClaimedBy?: unknown } | null;
    if (typeof raw?.legacyClaimedBy === "string") legacyClaimedBy = raw.legacyClaimedBy;
  } catch { /* ignore */ }
  localStorage.setItem(SOURCE_LIBRARY_KEY, JSON.stringify({
    version: 1,
    ...(legacyClaimedBy ? { legacyClaimedBy } : {}),
    buckets,
  }));
}

async function collectSourcesSection(): Promise<string | undefined> {
  const state = await api.sourceState();
  const installedIds = state.sources.map((s) => s.id);
  if (!installedIds.length) return undefined;
  const meta = buildSourceBackupMeta(readSourceOrganization(), installedIds, state.activeSourceId ?? null);
  const res = await api.sourceExportBackup(meta, false, "HGhubX WebDAV", false);
  return res.content || undefined;
}

async function applySourcesSection(raw: string): Promise<void> {
  const parsed = parseSourceBackup(raw);
  if (!parsed) return;
  let importedIds: string[] = [];
  if (parsed.sourceIds.length > 0) {
    const res = await api.sourceResolveImport(raw, false);
    if (res.kind === "bundleImported") importedIds = res.imported.map((s) => s.id);
    else if (res.kind !== "subscription") importedIds = [res.summary.id];
  }
  const applicable = new Set([...importedIds, ...parsed.sourceIds]);
  updateSourceOrganization((state) => mergeSourceBackupOrganization(state, parsed.meta, applicable));
  notifySourceChanged(await api.sourceState().catch(() => null));
}

function collectSettingsProfile(): SettingsProfile {
  const values: Record<string, string> = {};
  for (const key of SYNCED_SETTING_KEYS) {
    const value = localStorage.getItem(key);
    if (value !== null) values[key] = value;
  }
  return { values, settingsUpdatedAt: readMeta().settingsUpdatedAt };
}

async function buildBundle(
  config: WebDavConfig,
  remoteSettings: SettingsSection | undefined,
): Promise<WebDavBundle> {
  const sections: WebDavBundle["sections"] = {};
  if (config.sections.sources) sections.sources = await collectSourcesSection();
  const buckets = readBuckets();
  if (config.sections.history) {
    sections.history = Object.fromEntries(
      Object.entries(buckets).map(([id, bucket]) => [id, { history: bucket.history ?? [] }]),
    );
  }
  if (config.sections.favorites) {
    sections.favorites = {
      buckets: Object.fromEntries(
        Object.entries(buckets).map(([id, bucket]) => [id, {
          favs: bucket.favs ?? [],
          postFavs: bucket.postFavs ?? [],
        }]),
      ),
      favoriteDetails: localStorage.getItem(FAVORITE_DETAILS_KEY),
      favoriteOrder: localStorage.getItem(FAVORITE_ORDER_KEY),
    };
  }
  // Own platform profile from local; the other platform's remote profile
  // is carried through. Settings sync off: both remote profiles stay.
  sections.settings = mergeSettingsSection(
    remoteSettings,
    SETTINGS_PLATFORM,
    config.sections.settings ? collectSettingsProfile() : null,
  );
  return { version: 1, updatedAt: Date.now(), deviceId: readMeta().deviceId, sections };
}

/** Apply a remote bundle locally, honoring section switches. */
async function applyBundle(config: WebDavConfig, remote: WebDavBundle): Promise<void> {
  if (config.sections.sources && remote.sections.sources) {
    await applySourcesSection(remote.sections.sources);
  }
  let buckets = readBuckets();
  let bucketsChanged = false;
  if (config.sections.history && remote.sections.history) {
    buckets = mergeBuckets(buckets, remote.sections.history, "history");
    bucketsChanged = true;
  }
  if (config.sections.favorites && remote.sections.favorites) {
    buckets = mergeBuckets(buckets, remote.sections.favorites.buckets, "favorites");
    bucketsChanged = true;
    // Favorite detail/order caches: remote wins when present (they are
    // derived snapshots; union semantics live in the bucket id lists).
    if (remote.sections.favorites.favoriteDetails) {
      localStorage.setItem(FAVORITE_DETAILS_KEY, remote.sections.favorites.favoriteDetails);
    }
    if (remote.sections.favorites.favoriteOrder) {
      localStorage.setItem(FAVORITE_ORDER_KEY, remote.sections.favorites.favoriteOrder);
    }
  }
  if (bucketsChanged) writeBuckets(buckets);
  // Hot-merge the same remote history/favorites into the in-memory
  // account store so they show without a restart. The localStorage
  // merge above stays: it preserves remote entries in the upload
  // round-trip (buildBundle collects from localStorage) even for
  // buckets the memory store persists elsewhere (logged-in active
  // source). The memory merge persists its own view of the buckets,
  // which can drop localStorage-only entries, so afterwards re-union
  // the captured merged buckets back into localStorage. Both merges
  // are union / newer-at-wins, so running them in sequence is
  // idempotent and neither can remove the other's additions.
  const peerBuckets = peerBucketsFromBundle(remote, config.sections);
  if (hotMergeHandler && Object.keys(peerBuckets).length > 0) {
    try {
      hotMergeHandler(peerBuckets);
    } catch { /* best-effort: localStorage merge already applied */ }
    if (bucketsChanged) {
      let restored = readBuckets();
      if (config.sections.history && remote.sections.history) {
        restored = mergeBuckets(restored, buckets, "history");
      }
      if (config.sections.favorites && remote.sections.favorites) {
        restored = mergeBuckets(restored, buckets, "favorites");
      }
      writeBuckets(restored);
    }
  }
  const remoteProfile = settingsProfileFor(remote.sections.settings, SETTINGS_PLATFORM);
  if (config.sections.settings && remoteProfile
    && shouldApplySettings(readMeta().settingsUpdatedAt, remoteProfile.settingsUpdatedAt)) {
    for (const [key, value] of Object.entries(remoteProfile.values)) {
      localStorage.setItem(key, value);
    }
    saveMeta({ settingsUpdatedAt: remoteProfile.settingsUpdatedAt });
  }
}

/**
 * One pull-merge-push round. On WEBDAV_CONFLICT (someone else wrote
 * between our GET and PUT) re-pull, merge and retry exactly once.
 * Throws the backend error code string on failure.
 */
export async function syncWebDavNow(): Promise<void> {
  const config = readWebDavConfig();
  if (!isConfigured(config) || syncing) return;
  syncing = true;
  emitState();
  try {
    await api.webdavMkcol(backupDirUrl(config.url), config.username, config.password);
    const fileUrl = backupFileUrl(config.url, config.remotePath);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const got = await api.webdavGet(fileUrl, config.username, config.password);
      let remoteSettings: SettingsSection | undefined;
      if (got.found && got.body.trim()) {
        const remote = parseBundle(got.body, SETTINGS_PLATFORM);
        if (!remote) throw new Error("WEBDAV_INVALID_BODY");
        // Keep the remote settings profiles for upload even when the
        // bundle is our own: the other platform's profile must survive.
        remoteSettings = remote.sections.settings;
        // Never merge our own just-uploaded bundle back (harmless, but
        // skips a needless source re-import).
        if (remote.deviceId !== readMeta().deviceId) await applyBundle(config, remote);
      }
      const bundle = await buildBundle(config, remoteSettings);
      try {
        // 423 Locked: a previous interrupted upload can leave the file
        // locked briefly (Caddy v1 webdav); wait and retry the PUT once.
        // Retrying only the PUT avoids re-applying the remote merge.
        for (let putAttempt = 0; ; putAttempt += 1) {
          try {
            await api.webdavPut(fileUrl, config.username, config.password, JSON.stringify(bundle), got.etag);
            break;
          } catch (error) {
            const code = error instanceof Error ? error.message : String(error);
            if (!code.includes("WEBDAV_HTTP_423") || putAttempt > 0) throw error;
            await new Promise((resolve) => window.setTimeout(resolve, 5_000));
          }
        }
        // Some servers (Caddy v1 webdav) accept the PUT but store an
        // empty file; read back so that fails loudly instead of
        // silently losing the backup.
        const check = await api.webdavGet(fileUrl, config.username, config.password);
        if (!check.found || !check.body.trim() || !parseBundle(check.body, SETTINGS_PLATFORM)) {
          throw new Error("WEBDAV_WRITE_EMPTY");
        }
        break;
      } catch (error) {
        const code = error instanceof Error ? error.message : String(error);
        if (code.includes("WEBDAV_CONFLICT") && attempt === 0) continue;
        throw error;
      }
    }
    saveMeta({ lastSyncAt: Date.now(), lastError: "" });
    lastSeenHash = watchedHash();
  } catch (error) {
    saveMeta({ lastError: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    syncing = false;
    emitState();
  }
}

export async function testWebDavConnection(config: WebDavConfig): Promise<void> {
  await api.webdavTest(config.url.trim(), config.username, config.password);
}

/** Hash of watched local values; settings changes also bump settingsUpdatedAt. */
function watchedValues(): string {
  const parts: string[] = [];
  for (const key of SYNCED_SETTING_KEYS) parts.push(localStorage.getItem(key) ?? "");
  parts.push(localStorage.getItem(SOURCE_LIBRARY_KEY) ?? "");
  parts.push(localStorage.getItem(FAVORITE_DETAILS_KEY) ?? "");
  parts.push(localStorage.getItem(FAVORITE_ORDER_KEY) ?? "");
  return parts.join("\u0001");
}

let lastSeenHash = "";
let lastSettingsHash = "";
function watchedHash(): string {
  const value = watchedValues();
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) | 0;
  return `${value.length}:${hash}`;
}

let watcherStarted = false;
let autoStartTimer: number | undefined;

/** Debounced start so typing the URL in settings does not fire a sync per keystroke. */
function scheduleAutoSyncStart(): void {
  if (typeof window === "undefined") return;
  window.clearTimeout(autoStartTimer);
  autoStartTimer = window.setTimeout(() => {
    autoStartTimer = undefined;
    if (!isAutoSyncEnabled(readWebDavConfig())) return;
    startAutoSyncWatcher();
    void syncWebDavNow().catch(() => undefined);
  }, 1_500);
}

/** Startup pull + change watcher. Safe to call once from app assembly. */
export function initWebDavAutoSync(): void {
  if (typeof window === "undefined") return;
  const config = readWebDavConfig();
  if (!isConfigured(config) || !config.autoSync) return;
  startAutoSyncWatcher();
  // Pull+merge shortly after startup without blocking it; failures are
  // recorded in state, not surfaced as errors.
  window.setTimeout(() => {
    void syncWebDavNow().catch(() => undefined);
  }, 3_000);
}

function startAutoSyncWatcher(): void {
  if (watcherStarted) return;
  watcherStarted = true;
  lastSeenHash = watchedHash();
  lastSettingsHash = SYNCED_SETTING_KEYS.map((key) => localStorage.getItem(key) ?? "").join("\u0001");
  let debounce: number | undefined;
  window.setInterval(() => {
    const current = readWebDavConfig();
    if (!isConfigured(current) || !current.autoSync || syncing) return;
    const settingsHash = SYNCED_SETTING_KEYS.map((key) => localStorage.getItem(key) ?? "").join("\u0001");
    if (settingsHash !== lastSettingsHash) {
      lastSettingsHash = settingsHash;
      saveMeta({ settingsUpdatedAt: Date.now() });
    }
    const hash = watchedHash();
    if (hash === lastSeenHash) return;
    lastSeenHash = hash;
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      void syncWebDavNow().catch(() => undefined);
    }, CHANGE_DEBOUNCE_MS);
  }, POLL_MS);
}
