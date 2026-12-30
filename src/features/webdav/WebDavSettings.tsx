import { useEffect, useState, useSyncExternalStore } from "react";
import { tr, N_, type MessageKey } from "../../shared/i18n";
import { useToast } from "../../shared/model/store";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import type { WebDavSectionKey } from "./webdavCore";
import {
  readWebDavConfig,
  saveWebDavConfig,
  subscribeWebDavState,
  syncWebDavNow,
  testWebDavConnection,
  webDavState,
  type WebDavConfig,
} from "./webdavSync";

const SECTION_LABELS: Record<WebDavSectionKey, MessageKey> = {
  sources: N_("webdav.sectionSources"),
  history: N_("webdav.sectionHistory"),
  favorites: N_("webdav.sectionFavorites"),
  settings: N_("webdav.sectionSettings"),
};

function errorText(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  if (code.includes("WEBDAV_INVALID_URL")) return tr("webdav.errorInvalidUrl");
  if (code.includes("WEBDAV_NOT_FOUND")) return tr("webdav.errorNotFound");
  if (code.includes("WEBDAV_CONFLICT")) return tr("webdav.errorConflict");
  if (code.includes("WEBDAV_TOO_LARGE")) return tr("webdav.errorTooLarge");
  if (code.includes("WEBDAV_WRITE_EMPTY")) return tr("webdav.errorWriteEmpty");
  if (code.includes("WEBDAV_HTTP_423")) return tr("webdav.errorLocked");
  if (code.includes("WEBDAV_HTTP_401") || code.includes("WEBDAV_HTTP_403")) return tr("webdav.errorAuth");
  if (code.includes("NET_TIMEOUT")) return tr("webdav.errorTimeout");
  return tr("webdav.errorFailed", code);
}

export default function WebDavSettings() {
  const toast = useToast();
  const [config, setConfig] = useState<WebDavConfig>(() => readWebDavConfig());
  const [busy, setBusy] = useState<"" | "test" | "sync">("");
  const state = useSyncExternalStore(subscribeWebDavState, webDavState, webDavState);

  useEffect(() => {
    saveWebDavConfig(config);
  }, [config]);

  const patch = (next: Partial<WebDavConfig>) => setConfig((prev) => ({ ...prev, ...next }));

  const runTest = async () => {
    setBusy("test");
    try {
      await testWebDavConnection(config);
      toast(tr("webdav.testOk"), "ok");
    } catch (error) {
      toast(errorText(error), "info");
    } finally {
      setBusy("");
    }
  };

  const runSync = async () => {
    setBusy("sync");
    try {
      await syncWebDavNow();
      toast(tr("webdav.syncOk"), "ok");
    } catch (error) {
      toast(errorText(error), "info");
    } finally {
      setBusy("");
    }
  };

  const lastSync = state.lastSyncAt
    ? new Date(state.lastSyncAt).toLocaleString()
    : tr("webdav.neverSynced");

  return (
    <div className="flex flex-col gap-1">
      <div className="ios-settings-row">
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.title")}</div>
          <div className="text-[12px] text-mut">{tr("webdav.description")}</div>
        </div>
      </div>
      <div className="ios-settings-row">
        <Input
          value={config.url}
          onChange={(e) => patch({ url: e.target.value })}
          placeholder={tr("webdav.urlPlaceholder")}
          aria-label={tr("webdav.url")}
          className="flex-1 min-w-0"
        />
      </div>
      <div className="ios-settings-row">
        <Input
          value={config.username}
          onChange={(e) => patch({ username: e.target.value })}
          placeholder={tr("webdav.username")}
          aria-label={tr("webdav.username")}
          className="flex-1 min-w-0"
        />
        <Input
          value={config.password}
          type="password"
          onChange={(e) => patch({ password: e.target.value })}
          placeholder={tr("webdav.password")}
          aria-label={tr("webdav.password")}
          className="flex-1 min-w-0"
        />
      </div>
      <div className="ios-settings-row">
        <Input
          value={config.remotePath}
          onChange={(e) => patch({ remotePath: e.target.value })}
          placeholder={tr("webdav.remotePath")}
          aria-label={tr("webdav.remotePath")}
          className="flex-1 min-w-0"
        />
      </div>
      <div className="ios-settings-row">
        <div className="flex-1 min-w-0">
          <div className="text-[14px] text-on">{tr("webdav.autoSync")}</div>
          <div className="text-[12px] text-mut">{tr("webdav.autoSyncDescription")}</div>
        </div>
        <Toggle
          desktop
          on={config.autoSync}
          onChange={(on) => patch({ autoSync: on })}
          label={tr("webdav.autoSync")}
        />
      </div>
      {(Object.keys(SECTION_LABELS) as WebDavSectionKey[]).map((key) => (
        <div className="ios-settings-row" key={key}>
          <div className="flex-1 min-w-0">
            <div className="text-[14px] text-on">{tr(SECTION_LABELS[key])}</div>
          </div>
          <Toggle
            desktop
            on={config.sections[key]}
            onChange={(on) => patch({ sections: { ...config.sections, [key]: on } })}
            label={tr(SECTION_LABELS[key])}
          />
        </div>
      ))}
      <div className="ios-settings-row">
        <div className="flex-1 min-w-0">
          <div className="text-[12px] text-mut">{tr("webdav.lastSync", lastSync)}</div>
          {state.lastError ? (
            <div className="text-[12px] text-mut">{errorText(new Error(state.lastError))}</div>
          ) : null}
          <div className="text-[12px] text-mut">{tr("webdav.passwordNote")}</div>
        </div>
      </div>
      {/* 与 About 页双按钮对齐：等宽、8px 间距；gap 用 inline 覆盖 ios-settings-row 的 12px。 */}
      <div className="ios-settings-row" style={{ gap: 8 }}>
        <Button
          variant="secondary"
          className="flex-1"
          onClick={() => void runTest()}
          disabled={busy !== "" || !config.url.trim()}
        >
          {busy === "test" ? tr("webdav.testing") : tr("webdav.testConnection")}
        </Button>
        <Button
          variant="primary"
          className="flex-1"
          onClick={() => void runSync()}
          disabled={busy !== "" || state.syncing || !config.url.trim()}
        >
          {busy === "sync" || state.syncing ? tr("webdav.syncing") : tr("webdav.syncNow")}
        </Button>
      </div>
    </div>
  );
}
