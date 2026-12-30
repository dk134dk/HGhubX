// Pure subtitle logic: 番号 detection, SRT/VTT/ASS parsing, SubtitleCat HTML
// parsing, Simplified-first/Traditional-fallback filtering and ranking.
// No DOM, storage or network access here so it stays unit-testable.

export type SubtitleCue = { start: number; end: number; text: string };

export type SubtitleCandidate = {
  /** Stable id: the .srt path on subtitlecat.com. */
  id: string;
  /** Entry (upload) title from the search page. */
  title: string;
  /** Entry page path, e.g. /subs/123/name.html */
  entryPath: string;
  /** Direct .srt path, e.g. /subs/124/name-zh-CN.srt */
  srtPath: string;
  /** True when the file name shows a translation chain (e.g. -ja-zh-CN). */
  machineTranslated: boolean;
  /** zh-CN preferred; zh-TW only used when no Simplified candidate exists. */
  language: "zh-CN" | "zh-TW";
  /** True when this is the entry's original upload inferred as Simplified. */
  original: boolean;
  downloads: number;
  thumbsUp: number;
  thumbsDown: number;
  score: number;
};

/** Normalize a 番号 to PREFIX-123 form. Returns null when it does not look like one. */
export function normalizeCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[\s_]+/g, "-");
  const m = cleaned.match(/^([A-Z]{2,10})-?(\d{2,6})$/);
  if (!m) return null;
  return `${m[1]}-${m[2]}`;
}

/**
 * Detect a 番号 (e.g. XXX-001) inside a title or filename.
 * Handles XXX-001 / XXX_001 / XXX 001 / XXX001 and leading-digit studio
 * prefixes like 300MAAN-001. Resolution tokens (1080P, 4K, H264...) and
 * dates are rejected.
 */
export function detectCode(text: string): string | null {
  if (!text) return null;
  const upper = text.toUpperCase();
  const rejectPrefix = new Set(["H", "X", "HD", "FHD", "UHD", "MP", "WEB", "DL", "AAC", "HEVC", "AVC"]);
  // Separated form first: PREFIX-123 / PREFIX_123 / PREFIX 123
  const sep = upper.matchAll(/(?<![A-Z0-9])([0-9]{0,4}[A-Z]{2,10})[-_ ](\d{2,6})(?![0-9])/g);
  for (const m of sep) {
    const prefix = m[1];
    if (rejectPrefix.has(prefix.replace(/^\d+/, ""))) continue;
    if (/^(360|480|540|720|1080|1440|2160|4320)$/.test(m[2])) continue;
    if (/^(19|20)\d{2}$/.test(m[2]) && prefix.length <= 2) continue;
    return `${prefix}-${m[2]}`;
  }
  // Glued form: PREFIX123 (letters then 3-5 digits, word boundary after)
  const glued = upper.matchAll(/(?<![A-Z0-9])([A-Z]{3,10})(\d{3,5})(?![0-9A-Z])/g);
  for (const m of glued) {
    if (rejectPrefix.has(m[1])) continue;
    if (m[1].endsWith("P") && /^(720|1080|2160)$/.test(m[2])) continue;
    return `${m[1]}-${m[2]}`;
  }
  return null;
}

function parseTimestamp(raw: string): number | null {
  const m = raw.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const ms = Number(m[4].padEnd(3, "0"));
  return h * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000;
}

function cleanCueText(raw: string): string {
  return raw
    .replace(/\{[^}]*\}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\\N/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\h/g, " ")
    .replace(/[ \t]+/g, " ")
    .split("\n").map((l) => l.trim()).filter(Boolean).join("\n")
    .trim();
}

function sortCues(cues: SubtitleCue[]): SubtitleCue[] {
  return cues
    .filter((c) => c.text && c.end > c.start)
    .sort((a, b) => a.start - b.start);
}

/** Parse SRT or WebVTT content. */
export function parseSrtVtt(content: string): SubtitleCue[] {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues: SubtitleCue[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;
    const [startRaw, rest] = lines[timingIdx].split("-->");
    const start = parseTimestamp(startRaw);
    const end = parseTimestamp((rest ?? "").trim().split(/\s+/)[0] ?? "");
    if (start === null || end === null) continue;
    const body = cleanCueText(lines.slice(timingIdx + 1).join("\n"));
    if (body) cues.push({ start, end, text: body });
  }
  return sortCues(cues);
}

/** Parse ASS/SSA Dialogue lines (text + timing only, effects ignored). */
export function parseAss(content: string): SubtitleCue[] {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues: SubtitleCue[] = [];
  let format: string[] | null = null;
  let inEvents = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inEvents = /^\[events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) continue;
    if (/^format\s*:/i.test(trimmed)) {
      format = trimmed.slice(trimmed.indexOf(":") + 1).split(",").map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!/^dialogue\s*:/i.test(trimmed)) continue;
    const payload = trimmed.slice(trimmed.indexOf(":") + 1);
    const fields = format ?? ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
    const textIdx = fields.indexOf("text");
    const startIdx = fields.indexOf("start");
    const endIdx = fields.indexOf("end");
    if (textIdx < 0 || startIdx < 0 || endIdx < 0) continue;
    // Text is the last field and may contain commas.
    const parts = payload.split(",");
    if (parts.length <= textIdx) continue;
    const start = parseTimestamp(parts[startIdx] ?? "");
    const end = parseTimestamp(parts[endIdx] ?? "");
    if (start === null || end === null) continue;
    const body = cleanCueText(parts.slice(textIdx).join(","));
    if (body) cues.push({ start, end, text: body });
  }
  return sortCues(cues);
}

export function parseSubtitle(content: string, filename = ""): SubtitleCue[] {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".ass") || lower.endsWith(".ssa") || /\[events\]/i.test(content.slice(0, 8192))) {
    const cues = parseAss(content);
    if (cues.length) return cues;
  }
  return parseSrtVtt(content);
}

/** Decode subtitle bytes: UTF-8 (BOM aware) with GBK/Big5 fallback. */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // GBK and Big5 overlap; pick the decode with fewer replacement chars
    // and more CJK characters.
    const score = (s: string) => {
      let cjk = 0;
      let bad = 0;
      for (const ch of s) {
        if (ch === "\uFFFD") bad += 4;
        else if (/[\u4e00-\u9fff]/.test(ch)) cjk += 1;
      }
      return cjk - bad;
    };
    let best = "";
    let bestScore = -Infinity;
    for (const enc of ["gbk", "big5"]) {
      try {
        const s = new TextDecoder(enc).decode(bytes);
        const sc = score(s);
        if (sc > bestScore) { best = s; bestScore = sc; }
      } catch { /* encoding unsupported in this WebView */ }
    }
    return best || new TextDecoder("utf-8").decode(bytes);
  }
}

/** Cue active at `time` (seconds), with delay applied by caller. */
export function cueAt(cues: SubtitleCue[], time: number): SubtitleCue | null {
  let lo = 0;
  let hi = cues.length - 1;
  let found: SubtitleCue | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= time) {
      found = cues[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found && time <= found.end ? found : null;
}

// ── SubtitleCat HTML parsing ─────────────────────────────────────────────

export type SearchEntry = {
  entryPath: string;
  stem: string;
  title: string;
  downloads: number;
  thumbsUp: number;
  thumbsDown: number;
};

function cleanHtml(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function parseCount(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw.replace(/[,_\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Parse a SubtitleCat search page. Rows carry download counts and
 * thumbs up/down; when the row structure is not recognised those stay 0
 * and ranking falls back to the other signals.
 */
export function parseSearchEntries(html: string): SearchEntry[] {
  const entries: SearchEntry[] = [];
  const seen = new Set<string>();
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const linkRe = /<a[^>]+href="(?:https?:\/\/[^"/]+)?\/?(subs\/(\d+)\/([^"]+)\.html)"[^>]*>([\s\S]*?)<\/a>/i;
  const consume = (chunk: string) => {
    const m = chunk.match(linkRe);
    if (!m) return;
    const entryPath = `/${m[1]}`;
    if (seen.has(entryPath)) return;
    seen.add(entryPath);
    let stem = m[3];
    try { stem = decodeURIComponent(stem); } catch { /* keep raw */ }
    const cells = [...chunk.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => cleanHtml(c[1]));
    // Download count is the largest bare number among the trailing cells.
    let downloads = 0;
    for (const cell of cells.slice(1)) {
      const num = cell.match(/^([\d,]+)$/);
      if (num) downloads = Math.max(downloads, parseCount(num[1]));
    }
    const up = chunk.match(/fa-thumbs-up[^<]*<\/i>\s*([\d,]+)/i) ?? chunk.match(/thumbs-up[\s\S]{0,80}?([\d,]+)/i);
    const down = chunk.match(/fa-thumbs-down[^<]*<\/i>\s*([\d,]+)/i) ?? chunk.match(/thumbs-down[\s\S]{0,80}?([\d,]+)/i);
    entries.push({
      entryPath,
      stem,
      title: cleanHtml(m[4]) || stem,
      downloads,
      thumbsUp: parseCount(up?.[1]),
      thumbsDown: parseCount(down?.[1]),
    });
  };
  let matchedRow = false;
  for (const row of html.matchAll(rowRe)) {
    if (linkRe.test(row[1])) { matchedRow = true; consume(row[1]); }
  }
  if (!matchedRow) {
    // Fallback: bare anchors anywhere on the page.
    for (const a of html.matchAll(/<a[^>]+href="(?:https?:\/\/[^"/]+)?\/?subs\/\d+\/[^"]+\.html"[^>]*>[\s\S]*?<\/a>/gi)) {
      consume(a[0]);
    }
  }
  return entries;
}

const SIMPLIFIED_HINT = /(chs|zh[-_. ]?hans|zh[-_. ]?cn|简体|簡體中文|简中)/i;
const TRADITIONAL_HINT = /(cht|zh[-_. ]?hant|zh[-_. ]?tw|zh[-_. ]?hk|繁体|繁體|繁中)/i;

/**
 * From an entry page, collect Chinese .srt variants: Simplified
 * (`-zh-CN`, or original upload named chs/zh-hans) and Traditional
 * (`-zh-TW`/`-zh-Hant`, or original named cht/zh-hant). Ranking drops
 * Traditional whenever any Simplified candidate exists.
 */
export function parseEntryVariants(html: string, entry: SearchEntry): SubtitleCandidate[] {
  const out: SubtitleCandidate[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/href="(\/subs\/\d+\/[^"]+\.srt)"/gi)) {
    const srtPath = m[1];
    if (seen.has(srtPath)) continue;
    seen.add(srtPath);
    let fileName = srtPath.split("/").pop() ?? "";
    try { fileName = decodeURIComponent(fileName); } catch { /* keep raw */ }
    const variantStem = fileName.replace(/\.srt$/i, "");
    if (!variantStem.startsWith(entry.stem)) continue;
    const suffix = variantStem.slice(entry.stem.length); // e.g. -zh-CN, -ja-zh-CN, -orig
    const lower = suffix.toLowerCase();
    let original = false;
    let machineTranslated = false;
    let language: "zh-CN" | "zh-TW";
    const langMatch = lower.match(/-zh-(cn|tw|hant|hans)$/);
    if (langMatch) {
      language = langMatch[1] === "cn" || langMatch[1] === "hans" ? "zh-CN" : "zh-TW";
      // -ja-zh-CN / -en-zh-TW etc. are machine translations from that language.
      const chain = lower.slice(0, langMatch.index);
      machineTranslated = /-[a-z]{2,3}(-[a-z]{2,4})?$/.test(chain) && !chain.endsWith("-orig");
      original = chain.endsWith("-orig") || chain === "";
    } else if (/-orig$/.test(lower) || lower === "") {
      if (SIMPLIFIED_HINT.test(entry.stem) && !TRADITIONAL_HINT.test(entry.stem)) language = "zh-CN";
      else if (TRADITIONAL_HINT.test(entry.stem) && !SIMPLIFIED_HINT.test(entry.stem)) language = "zh-TW";
      else continue;
      original = true;
    } else {
      continue;
    }
    out.push({
      id: srtPath,
      title: entry.title,
      entryPath: entry.entryPath,
      srtPath,
      machineTranslated,
      language,
      original,
      downloads: entry.downloads,
      thumbsUp: entry.thumbsUp,
      thumbsDown: entry.thumbsDown,
      score: 0,
    });
  }
  return out;
}

// Common Simplified-only vs Traditional-only characters for a rough ratio.
const SIMPLIFIED_ONLY = "这们个为来时过还进远运达选连边国现实现观规觉单产亲义乐书买乱争于亏云亚亩亿仅从仓仪价众优伙会伞伟传伤伦伪体余侠侣侦侧侨债倾偿储儿兑兰关兴养兽内冈册写军农冯冲决况冻净凉减凑几凤凭凯击划刘则刚创删别剂剑剥剧劝办务动励劲劳势勋华协卖卢卤卧卫却厂厅历厉压厌厕厢厦厨县参双发变叙叠号叹吓吕吗吨听启吴呕员呛呜咏咙哑唤啰喷喧嘱团园围图圆圣场坏块坚坛坝坟坠坡坤坦坞";
const TRADITIONAL_ONLY = "這們個為來時過還進遠運達選連邊國現實現觀規覺單產親義樂書買亂爭於虧雲亞畝億僅從倉儀價眾優夥會傘偉傳傷倫偽體餘俠侶偵側僑債傾償儲兒兌蘭關興養獸內岡冊寫軍農馮衝決況凍淨涼減湊幾鳳憑凱擊劃劉則剛創刪別劑劍剝劇勸辦務動勵勁勞勢勛華協賣盧鹵臥衛卻廠廳歷厲壓厭廁廂廈廚縣參雙發變敘疊號嘆嚇呂嗎噸聽啟吳嘔員嗆嗚詠嚨啞喚囉噴喧囑團園圍圖圓聖場壞塊堅壇壩墳墜坡坤坦塢";

export type CueValidation = {
  cueCount: number;
  coverageSecs: number;
  simplifiedRatio: number;
  garbledRatio: number;
  ok: boolean;
  scoreDelta: number;
};

/** Validate downloaded cues; returns a score adjustment for ranking. */
export function validateCues(cues: SubtitleCue[], durationSecs = 0, language: "zh-CN" | "zh-TW" = "zh-CN"): CueValidation {
  const cueCount = cues.length;
  const coverageSecs = cueCount ? cues[cueCount - 1].end : 0;
  let simp = 0;
  let trad = 0;
  let garbled = 0;
  let total = 0;
  const simpSet = new Set(SIMPLIFIED_ONLY);
  const tradSet = new Set(TRADITIONAL_ONLY);
  for (const cue of cues) {
    for (const ch of cue.text) {
      total += 1;
      if (ch === "\uFFFD") garbled += 1;
      else if (simpSet.has(ch)) simp += 1;
      else if (tradSet.has(ch)) trad += 1;
    }
  }
  const simplifiedRatio = simp + trad > 0 ? simp / (simp + trad) : 1;
  const garbledRatio = total > 0 ? garbled / total : 0;
  let scoreDelta = 0;
  if (cueCount < 20) scoreDelta -= 40;
  else if (cueCount >= 200) scoreDelta += 10;
  if (durationSecs > 60 && coverageSecs > 0) {
    const ratio = coverageSecs / durationSecs;
    if (ratio < 0.5 || ratio > 1.15) scoreDelta -= 30;
    else if (ratio >= 0.8) scoreDelta += 10;
  }
  // Script must match the candidate language: Simplified candidates are
  // penalized for Traditional text and vice versa.
  const scriptRatio = language === "zh-CN" ? simplifiedRatio : 1 - simplifiedRatio;
  if (scriptRatio < 0.5) scoreDelta -= 60;
  else if (scriptRatio >= 0.9) scoreDelta += 5;
  if (garbledRatio > 0.02) scoreDelta -= 50;
  const ok = cueCount >= 20 && scriptRatio >= 0.5 && garbledRatio <= 0.02;
  return { cueCount, coverageSecs, simplifiedRatio, garbledRatio, ok, scoreDelta };
}

/** Base ranking score before content validation. Higher is better. */
export function scoreCandidate(c: SubtitleCandidate): number {
  let score = 0;
  if (c.original) score += 50;
  if (c.machineTranslated) score -= 35;
  score += Math.log10(c.downloads + 1) * 12;
  score += Math.min(c.thumbsUp, 50) * 0.6;
  score -= Math.min(c.thumbsDown, 50) * 1.2;
  return score;
}

export function rankCandidates(candidates: SubtitleCandidate[]): SubtitleCandidate[] {
  // Simplified first: Traditional is a fallback only when no Simplified exists.
  const pool = candidates.some((c) => c.language === "zh-CN")
    ? candidates.filter((c) => c.language === "zh-CN")
    : candidates;
  return pool
    .map((c) => ({ ...c, score: scoreCandidate(c) }))
    .sort((a, b) => b.score - a.score);
}
