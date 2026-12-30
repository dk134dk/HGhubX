// Subtitle core unit tests (fork feature). Run: node tests/subtitle-core.test.mjs
import assert from "node:assert/strict";
import {
  cueAt,
  decodeSubtitleBytes,
  detectCode,
  normalizeCode,
  parseAss,
  parseEntryVariants,
  parseSearchEntries,
  parseSrtVtt,
  rankCandidates,
  validateCues,
} from "../src/features/subtitle/subtitleCore.ts";

let passed = 0;
const run = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

run("detectCode variants", () => {
  assert.equal(detectCode("XXX-001 标题"), "XXX-001");
  assert.equal(detectCode("xxx_001.mp4"), "XXX-001");
  assert.equal(detectCode("[XXX 001]"), "XXX-001");
  assert.equal(detectCode("XXX001"), "XXX-001");
  assert.equal(detectCode("300MAAN-001"), "300MAAN-001");
  assert.equal(detectCode("movie 1080p h264"), null);
  assert.equal(detectCode(""), null);
  assert.equal(normalizeCode("xxx 001"), "XXX-001");
  assert.equal(normalizeCode("hello"), null);
});

run("parseSrtVtt", () => {
  const cues = parseSrtVtt("1\n00:00:01,000 --> 00:00:03,500\n你好\n世界\n\n2\n00:00:04.000 --> 00:00:05.000\n<i>第二句</i>\n");
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1);
  assert.equal(cues[0].end, 3.5);
  assert.equal(cues[0].text, "你好\n世界");
  assert.equal(cues[1].text, "第二句");
  assert.equal(cueAt(cues, 2)?.text, "你好\n世界");
  assert.equal(cueAt(cues, 3.8), null);
});

run("parseAss", () => {
  const ass = "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    + "Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(10,10)}你好\\N世界,带逗号\n"
    + "Comment: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,忽略\n";
  const cues = parseAss(ass);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, "你好\n世界,带逗号");
});

run("decodeSubtitleBytes gbk fallback", () => {
  // 你好 in GBK
  const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]);
  assert.equal(decodeSubtitleBytes(gbk), "你好");
  assert.equal(decodeSubtitleBytes(new TextEncoder().encode("你好")), "你好");
});

const searchHtml = `<table class="sub-table"><tbody>
<tr><td><a href="subs/111/XXX-001.chs.html">XXX-001 中文字幕</a></td><td>Chinese</td><td>1,234</td><td><i class="fa fa-thumbs-up"></i> 20</td><td><i class="fa fa-thumbs-down"></i> 2</td></tr>
<tr><td><a href="subs/222/XXX-001.html">XXX-001</a></td><td>Japanese</td><td>50</td><td></td><td></td></tr>
</tbody></table>`;

run("parseSearchEntries", () => {
  const entries = parseSearchEntries(searchHtml);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].entryPath, "/subs/111/XXX-001.chs.html");
  assert.equal(entries[0].downloads, 1234);
  assert.equal(entries[0].thumbsUp, 20);
  assert.equal(entries[0].thumbsDown, 2);
});

run("parseEntryVariants chinese variants", () => {
  const entries = parseSearchEntries(searchHtml);
  const entryHtml = `
    <a id="download_zh-CN" href="/subs/112/XXX-001.chs-zh-CN.srt">dl</a>
    <a id="download_zh-TW" href="/subs/113/XXX-001.chs-zh-TW.srt">dl</a>
    <a id="download_en" href="/subs/114/XXX-001.chs-en.srt">dl</a>
    <a id="download_orig" href="/subs/115/XXX-001.chs-orig.srt">dl</a>`;
  const variants = parseEntryVariants(entryHtml, entries[0]);
  assert.equal(variants.length, 3);
  assert.equal(variants.filter((v) => v.language === "zh-CN").length, 2);
  assert.equal(variants.filter((v) => v.language === "zh-TW").length, 1);
  const orig = variants.find((v) => v.original);
  assert.ok(orig);

  const jaHtml = `
    <a href="/subs/223/XXX-001-ja-zh-CN.srt">dl</a>
    <a href="/subs/224/XXX-001-orig.srt">dl</a>
    <a href="/subs/225/XXX-001-zh-TW.srt">dl</a>`;
  const jaVariants = parseEntryVariants(jaHtml, entries[1]);
  assert.equal(jaVariants.length, 2);
  assert.equal(jaVariants.find((v) => v.language === "zh-CN").machineTranslated, true);
  // Simplified exists, so ranking drops the Traditional fallback.
  assert.ok(rankCandidates(jaVariants).every((v) => v.language === "zh-CN"));
  // Traditional-only pool is kept as fallback.
  const tradOnly = rankCandidates(jaVariants.filter((v) => v.language === "zh-TW"));
  assert.equal(tradOnly.length, 1);
});

run("ranking prefers original over machine translated", () => {
  const ranked = rankCandidates([
    { id: "a", title: "t", entryPath: "", srtPath: "a", machineTranslated: true, language: "zh-CN", original: false, downloads: 5000, thumbsUp: 0, thumbsDown: 0, score: 0 },
    { id: "b", title: "t", entryPath: "", srtPath: "b", machineTranslated: false, language: "zh-CN", original: true, downloads: 100, thumbsUp: 5, thumbsDown: 0, score: 0 },
  ]);
  assert.equal(ranked[0].id, "b");
});

run("validateCues", () => {
  const good = Array.from({ length: 300 }, (_, i) => ({ start: i * 10, end: i * 10 + 3, text: "这是简体中文字幕测试" }));
  const v = validateCues(good, 3600);
  assert.equal(v.ok, true);
  assert.ok(v.simplifiedRatio > 0.9);
  const trad = Array.from({ length: 300 }, (_, i) => ({ start: i * 10, end: i * 10 + 3, text: "這是繁體中文字幕測試" }));
  assert.equal(validateCues(trad, 3600).ok, false);
  assert.equal(validateCues(trad, 3600, "zh-TW").ok, true);
  assert.equal(validateCues(good.slice(0, 5), 3600).ok, false);
});

console.log(`\n${passed} subtitle core tests passed`);
