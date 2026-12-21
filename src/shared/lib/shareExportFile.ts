/**
 * 把已落盘的导出文件交给系统分享/保存。Android 走 MainActivity 的
 * shareFile 桥（FileProvider + ACTION_SEND）；其余平台尝试 Web Share
 * 文件分享，最后回退为 Blob 下载。注意绝不做纯文本分享回退：
 * 备份类文件被截断后将无法恢复。
 */
export type ShareExportResult = "shared" | "cancelled" | "download" | "unsupported";

export async function shareExportFile(options: {
  filename: string;
  path?: string | null;
  content: string;
  title: string;
  platform: string;
}): Promise<ShareExportResult> {
  const { filename, path, content, title, platform } = options;

  if (platform === "android" && path) {
    // 必须以 bridge 对象为 receiver 调用，拆引用会抛 Illegal invocation。
    const bridge = (window as Window & {
      __HG_ANDROID__?: { shareFile?: (path: string, title: string) => boolean | string };
    }).__HG_ANDROID__;
    if (bridge && typeof bridge.shareFile === "function") {
      try {
        const ret = bridge.shareFile(path, title);
        if (ret === true || ret === "ok") return "shared";
      } catch {
        /* fall through to Web Share / download */
      }
    }
  }

  if (content && typeof navigator !== "undefined" && typeof navigator.share === "function"
    && typeof File === "function") {
    const file = new File([content], filename, { type: "application/json" });
    const shareData: ShareData = { files: [file], title };
    let canShareFile = true;
    if (typeof navigator.canShare === "function") {
      try {
        canShareFile = navigator.canShare(shareData);
      } catch {
        canShareFile = false;
      }
    }
    if (canShareFile) {
      try {
        await navigator.share(shareData);
        return "shared";
      } catch (err) {
        if ((err as DOMException)?.name === "AbortError") return "cancelled";
      }
    }
  }

  if (content && typeof document !== "undefined" && typeof Blob !== "undefined"
    && typeof URL !== "undefined") {
    try {
      const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      return "download";
    } catch {
      return "unsupported";
    }
  }

  return "unsupported";
}
