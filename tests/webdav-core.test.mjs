// WebDAV sync core unit tests (fork feature). Run: node tests/webdav-core.test.mjs
import assert from "node:assert/strict";
import {
  backupDirUrl,
  backupFileUrl,
  mergeBuckets,
  mergeFavoriteIds,
  mergeHistory,
  mergeSettingsSection,
  parseBundle,
  peerBucketsFromBundle,
  settingsProfileFor,
  shouldApplySettings,
  SYNCED_SETTING_KEYS,
} from "../src/features/webdav/webdavCore.ts";

let passed = 0;
const run = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

run("mergeHistory keeps newer row per id", () => {
  const local = [{ id: 1, ep: 2, t: 100, dur: 1000, at: 200 }, { id: 2, ep: 1, t: 5, dur: 900, at: 300 }];
  const remote = [{ id: 1, ep: 3, t: 10, dur: 1000, at: 150 }, { id: 3, ep: 1, t: 0, dur: 800, at: 400 }];
  const merged = mergeHistory(local, remote);
  assert.equal(merged.length, 3);
  assert.equal(merged.find((r) => r.id === 1).ep, 2);
  assert.equal(merged[0].id, 3);
});

run("mergeHistory drops invalid rows", () => {
  assert.deepEqual(mergeHistory([{ id: -1, ep: 1, t: 0, dur: 0, at: 1 }], [{ id: 5, ep: 0, t: 0, dur: 0, at: 1 }]), []);
});

run("mergeFavoriteIds unions without duplicates", () => {
  assert.deepEqual(mergeFavoriteIds([3, 1], [1, 2]), [3, 1, 2]);
  assert.deepEqual(mergeFavoriteIds(undefined, [7]), [7]);
});

run("mergeBuckets merges per source and kind", () => {
  const local = { a: { favs: [1], history: [{ id: 9, ep: 1, t: 1, dur: 10, at: 100 }] } };
  const remote = {
    a: { favs: [2], history: [{ id: 9, ep: 2, t: 2, dur: 10, at: 200 }] },
    b: { favs: [5], history: [] },
  };
  const fav = mergeBuckets(local, remote, "favorites");
  assert.deepEqual(fav.a.favs, [1, 2]);
  assert.deepEqual(fav.b.favs, [5]);
  assert.equal(fav.a.history[0].ep, 1); // history untouched by favorites merge
  const hist = mergeBuckets(local, remote, "history");
  assert.equal(hist.a.history[0].ep, 2);
});

run("settings last-write-wins", () => {
  assert.equal(shouldApplySettings(100, 200), true);
  assert.equal(shouldApplySettings(200, 200), false);
  assert.equal(shouldApplySettings(300, 200), false);
});

run("parseBundle validates and filters setting keys", () => {
  const raw = JSON.stringify({
    version: 1, updatedAt: 123, deviceId: "dev-x",
    sections: {
      sources: "{\"bundleVersion\":1}",
      settings: {
        desktop: { values: { hghubx_theme: "dark", hghubx_tags_cache_v1: "nope", evil: "x" }, settingsUpdatedAt: 99 },
        mobile: { values: { hghubx_theme: "light" }, settingsUpdatedAt: 88 },
      },
    },
  });
  const bundle = parseBundle(raw, "desktop");
  assert.equal(bundle.sections.sources, "{\"bundleVersion\":1}");
  assert.deepEqual(bundle.sections.settings.desktop.values, { hghubx_theme: "dark" });
  assert.equal(bundle.sections.settings.desktop.settingsUpdatedAt, 99);
  assert.deepEqual(bundle.sections.settings.mobile.values, { hghubx_theme: "light" });
  assert.equal(parseBundle("not json", "desktop"), null);
  assert.equal(parseBundle(JSON.stringify({ version: 2, updatedAt: 1, sections: {} }), "mobile"), null);
});

run("parseBundle legacy settings land in current platform profile", () => {
  const raw = JSON.stringify({
    version: 1, updatedAt: 123, deviceId: "dev-x",
    sections: {
      settings: { values: { hghubx_theme: "dark", evil: "x" }, settingsUpdatedAt: 99 },
    },
  });
  const onMobile = parseBundle(raw, "mobile");
  assert.deepEqual(onMobile.sections.settings.mobile.values, { hghubx_theme: "dark" });
  assert.equal(onMobile.sections.settings.desktop, undefined);
  const onDesktop = parseBundle(raw, "desktop");
  assert.deepEqual(onDesktop.sections.settings.desktop.values, { hghubx_theme: "dark" });
  assert.equal(onDesktop.sections.settings.mobile, undefined);
});

run("mergeSettingsSection keeps other platform profile", () => {
  const remote = {
    desktop: { values: { hghubx_theme: "dark" }, settingsUpdatedAt: 100 },
    mobile: { values: { hghubx_theme: "light" }, settingsUpdatedAt: 90 },
  };
  const localMobile = { values: { hghubx_theme: "system" }, settingsUpdatedAt: 200 };
  const merged = mergeSettingsSection(remote, "mobile", localMobile);
  assert.deepEqual(merged.mobile, localMobile);
  assert.deepEqual(merged.desktop, remote.desktop); // carried through untouched
  assert.equal(settingsProfileFor(merged, "desktop").settingsUpdatedAt, 100);
  // No remote yet: only own profile is written.
  assert.deepEqual(mergeSettingsSection(undefined, "desktop", localMobile), { desktop: localMobile });
  // Settings sync disabled (null local): both remote profiles untouched.
  assert.deepEqual(mergeSettingsSection(remote, "mobile", null), remote);
  assert.equal(mergeSettingsSection(undefined, "mobile", null), undefined);
});

run("backupFileUrl joins under HghubX and encodes", () => {
  assert.equal(backupDirUrl("https://dav.example.com/dav/"),
    "https://dav.example.com/dav/HghubX/");
  assert.equal(backupFileUrl("https://dav.example.com/dav/", "/hghubx-backup.json.gz"),
    "https://dav.example.com/dav/HghubX/hghubx-backup.json.gz");
  assert.equal(backupFileUrl("https://dav.example.com/dav", "sub dir/b.json"),
    "https://dav.example.com/dav/HghubX/sub%20dir/b.json");
  assert.equal(backupFileUrl("https://dav.example.com/dav", ""),
    "https://dav.example.com/dav/HghubX/hghubx-backup.json.gz");
});

run("synced setting keys exclude caches and credentials", () => {
  for (const banned of ["hghubx_tags_cache_v1", "hghubx_source_checks_v1", "hghubx_dynamic_color_cache_v1", "hghubx_credential_v1",
    // Removed upstream (dynamic color / Android UI style): no longer synced.
    "hghubx_android_ui_style_v1", "hghubx_dynamic_color_v1",
    "hghubx_dynamic_color_style_v1", "hghubx_dynamic_color_spec_v1"]) {
    assert.equal(SYNCED_SETTING_KEYS.includes(banned), false, banned);
  }
  // Playback engine choice syncs with the rest of the settings profile.
  assert.equal(SYNCED_SETTING_KEYS.includes("hghubx_direct_player_v1"), true);
});

run("peerBucketsFromBundle combines history and favorites per source", () => {
  const bundle = { version: 1, updatedAt: 1, deviceId: "dev-x", sections: {
    history: { a: { history: [{ id: 1, ep: 2, t: 5, dur: 10, at: 100 }] }, b: { history: [] } },
    favorites: { buckets: { a: { favs: [3], postFavs: [] }, c: { favs: [], postFavs: [4] } } },
  } };
  const peer = peerBucketsFromBundle(bundle, { history: true, favorites: true });
  assert.deepEqual(Object.keys(peer).sort(), ["a", "c"]); // empty history bucket b dropped
  assert.equal(peer.a.favoritesKnown, true);
  assert.deepEqual(peer.a.favs, [3]);
  assert.equal(peer.a.history.length, 1);
  assert.deepEqual(peer.c.postFavs, [4]);
  assert.equal(peer.c.history, undefined);
});

run("peerBucketsFromBundle honors section switches", () => {
  const bundle = { version: 1, updatedAt: 1, deviceId: "dev-x", sections: {
    history: { a: { history: [{ id: 1, ep: 1, t: 0, dur: 10, at: 1 }] } },
    favorites: { buckets: { a: { favs: [3], postFavs: [] } } },
  } };
  const histOnly = peerBucketsFromBundle(bundle, { history: true, favorites: false });
  assert.equal(histOnly.a.favoritesKnown, false); // peer merge must not touch favorites
  assert.equal(histOnly.a.favs, undefined);
  const favOnly = peerBucketsFromBundle(bundle, { history: false, favorites: true });
  assert.equal(favOnly.a.history, undefined);
  assert.deepEqual(peerBucketsFromBundle(bundle, { history: false, favorites: false }), {});
  assert.deepEqual(peerBucketsFromBundle({ version: 1, updatedAt: 1, deviceId: "d", sections: {} },
    { history: true, favorites: true }), {});
});

console.log(`${passed} groups passed`);
