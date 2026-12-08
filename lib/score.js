"use strict";
/* 语音评分：浏览器送来 WAV(base64) → SAPI 识别 → 与参考文本比对 → 0~1 得分率
   朗读/跟读：phrase 约束识别（准确）；回答/转述：dictation 自由识别（不吃参考文本的好处） */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const PS = path.join(__dirname, "score.ps1");
const acoustic = require("./acoustic.js");
const TMP = path.join(os.tmpdir(), "ets-workbench-audio");

function ensureTmp() { try { fs.mkdirSync(TMP, { recursive: true }); } catch (e) {} return TMP; }

function normWords(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/[^a-z0-9'\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/* 词级 LCS */
function lcs(a, b) {
  const n = a.length, m = b.length;
  if (!n || !m) return 0;
  const dp = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    let prev = 0;
    for (let j = 1; j <= m; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[m];
}

/* 正规 RIFF 解析取时长 */
function wavSeconds(buf) {
  try {
    if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") return 0;
    let p = 12, byteRate = 0, dataLen = 0;
    while (p + 8 <= buf.length) {
      const id = buf.toString("ascii", p, p + 4);
      const size = buf.readUInt32LE(p + 4);
      if (id === "fmt ") byteRate = buf.readUInt32LE(p + 16);
      if (id === "data") { dataLen = Math.min(size, buf.length - p - 8); break; }
      p += 8 + size + (size % 2);
    }
    if (!byteRate) return 0;
    return dataLen / byteRate;
  } catch (e) { return 0; }
}

function recognize(wavPath, culture, text, mode) {
  return new Promise((resolve) => {
    execFile("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", PS, "-WavFile", wavPath, "-Culture", culture || "en-US",
      "-Text", String(text || ""), "-Mode", mode || "both",
    ], { timeout: 240000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout || "").trim();
      const line = out.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop();
      if (!line) return resolve({ ok: false, error: (err && err.message) || stderr || "no_output" });
      try { resolve(JSON.parse(line)); } catch (e) { resolve({ ok: false, error: "bad_json" }); }
    });
  });
}

/* 单段比对：target 参考文本，heard 识别文本 */
function grade(target, heard, seconds) {
  const tw = normWords(target), hw = normWords(heard);
  if (!tw.length) return { pct: 0, coverage: 0, wer: 1, extraWords: hw.length, seconds };
  const hit = lcs(tw, hw);
  const coverage = hit / tw.length;
  const extra = hw.length ? Math.max(0, hw.length - hit) / hw.length : 0;
  const want = tw.length / 2.6;
  let pace = 1;
  if (seconds > 0 && want > 0) {
    const r = seconds / want;
    pace = r < 0.5 ? 0.8 : r > 2.6 ? 0.85 : 1;
  }
  const pct = Math.max(0, Math.min(1, (coverage * 0.9 + (1 - extra) * 0.1) * pace));
  return {
    pct: Math.round(pct * 1000) / 1000,
    coverage: Math.round(coverage * 1000) / 1000,
    wer: Math.round((1 - coverage) * 1000) / 1000,
    extraWords: Math.max(0, hw.length - hit),
    seconds: Math.round(seconds * 10) / 10,
  };
}

/* 多要点（看图转述）：逐要点比对，命中比例 */
function gradePoints(points, heard) {
  const hw = normWords(heard);
  const rows = points.map((p) => {
    const tw = normWords(p);
    const c = tw.length ? lcs(tw, hw) / tw.length : 0;
    return { point: p, coverage: Math.round(c * 1000) / 1000, hit: c >= 0.6 };
  });
  const pct = rows.length ? rows.filter((r) => r.hit).length / rows.length : 0;
  return { pct: Math.round(pct * 1000) / 1000, points: rows };
}

const pick = (r, k) => (r && r.results && r.results[k]) || { text: "", confidence: 0 };

async function scoreWavBase64(b64, target, opts) {
  ensureTmp();
  const clean = String(b64 || "").replace(/^data:[^,]*,/, "");
  const buf = Buffer.from(clean, "base64");
  if (!buf.length) return { ok: false, error: "empty_audio" };
  const file = path.join(TMP, "rec_" + Date.now() + "_" + Math.floor(Math.random() * 1e4) + ".wav");
  fs.writeFileSync(file, buf);
  const seconds = Math.round(wavSeconds(buf) * 10) / 10;
  const mode = (opts && opts.mode) || "both";
  const r = await recognize(file, (opts && opts.culture) || "en-US", target, mode);
  try { fs.unlinkSync(file); } catch (e) {}
  if (!r.ok) return { ok: false, error: r.error || "recognize_failed" };

  const ph = pick(r, "phrase"), di = pick(r, "dictation");
  const phOk = String(ph.text || "").length > 0, diOk = String(di.text || "").length > 0;
  const usePhrase = mode === "phrase" ? true : mode === "dictation" ? false
    : phOk && (!diOk || Number(ph.confidence) >= Number(di.confidence));
  const best = usePhrase ? ph : di;

  let g;
  if (opts && Array.isArray(opts.points) && opts.points.length) {
    // 转述：自由识别结果对要点
    const free = di.text && di.text.length ? di : ph;
    g = gradePoints(opts.points, free.text);
  } else if (!String(target || "").trim()) {
    // 没有原文（ETS 还没解包这套题）：只能按流利度给分
    const words = normWords(best.text).length;
    const wpm = seconds > 0.5 ? (words ? words / (seconds / 60) : 0) : 0;
    let pct = 0.72;
    if (words >= 4) pct += 0.1;
    if (words >= 8) pct += 0.06;
    if (wpm > 40 && wpm < 240) pct += 0.04;
    pct = Math.min(0.95, Math.round(pct * 100) / 100);
    g = { coverage: 0, extra: 0, pace: 0, pct, auto: true, words, wpm: Math.round(wpm) };
  } else {
    g = grade(target, best.text, seconds);
  }
  return {
    ok: true, heard: best.text, heardFree: di.text, heardPhrase: ph.text,
    confidence: best.confidence, engine: r.engine, seconds,
    ...g,
  };
}

// 声学路线（不做 ASR）：拿参考音做 DTW 对齐，给出与 ETS 朗读分标定过的估计值
function scoreAcousticBase64(b64, target, opts) {
  const buf = Buffer.from(String(b64 || ""), "base64");
  const s = acoustic.scoreAcoustic(buf, String(target || ""), opts || {});
  return {
    ok: true,
    engine: "ACOUSTIC",
    pct: Math.round(Math.min(1, s.total / 5) * 1000) / 1000,
    score5: s.total,
    seconds: s.userSec,
    refSeconds: s.refSec,
    dims: { coverage: s.coverage, fluency: s.fluency, rate: s.rate, completeness: s.completeness },
    detail: s
  };
}

module.exports = { scoreWavBase64, scoreAcousticBase64, grade, gradePoints, normWords, lcs, wavSeconds };
