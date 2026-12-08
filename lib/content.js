"use strict";
/* 本地试卷内容：ETS 把每套资源解包在
   %APPDATA%\ETS\<resource_id>\content_<stid>\content2.json
   每个 content 就是一个"题块"（choice / role / picture / read / word），
   答案与原文都在里面 —— 这里是"边做边看答案"的数据源。 */

const fs = require("fs");
const path = require("path");

const APPDATA_ETS = path.join(process.env.APPDATA || "", "ETS");

function stripTags(s) {
  return String(s || "")
    .replace(/<\s*\/?\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitNum(s) {
  const t = stripTags(s).replace(/^\s*ets_th\d*\s*/i, "").trim();
  const m = t.match(/^\s*(\d{1,3})\s*[.、．)]\s*([\s\S]*)$/);
  if (m) return { n: Number(m[1]), text: m[2].trim() };
  return { n: null, text: t };
}

function uniq(arr) {
  const out = [];
  for (const v of arr) {
    const s = String(v || "").trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function toArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

/* 一个 content 块 → 统一结构 */
function parseBlock(raw) {
  const type = String(raw.structure_type || "");
  const info = raw.info || {};
  const out = {
    stid: String(info.stid || ""), type,
    audio: info.audio ? String(info.audio) : "",
    image: info.image || info.st_pic || "",
    topic: stripTags(info.topic || ""),
    script: stripTags(info.value || info.st_nr || ""),
    qa: [], points: [], translate: stripTags(info.translate || ""),
  };

  if (/choose/.test(type)) {
    // 题干+答案在 xtlist；选项文字有时在 xtlist[].xxlist，有时在 info.xxlist
    const xl = toArray(info.xtlist);
    for (const x of xl) {
      const q = splitNum(x.xt_nr);
      let opts = [];
      const src = toArray(x.xxlist).length ? x.xxlist : (info.xxlist || []);
      if (Array.isArray(src)) {
        opts = src.map((o, i) => ({
          k: String((o && (o.xx_mc || o.mc || o.key)) || String.fromCharCode(65 + i)),
          t: stripTags((o && (o.xx_nr || o.nr || o.text)) || o || ""),
        }));
      }
      out.qa.push({
        n: q.n || Number(x.xt_xh) || null, q: q.text,
        answer: String(x.answer || "").trim(), options: opts,
        analyze: stripTags(x.xt_analy),
      });
    }
  } else if (/role/.test(type)) {
    for (const q of toArray(info.question)) {
      const qq = splitNum(q.ask);
      // std 里每条都带 </br>，先洗掉标签再拆行，否则页面上直接露出 "</br>"
      const std = uniq(
        toArray(q.std)
          .map((s) => stripTags(typeof s === "string" ? s : (s && s.value) || ""))
          .join("\n").split("\n")
      );
      out.qa.push({
        n: qq.n || Number(q.xh) || null, q: qq.text,
        answer: std[0] || "", std, keywords: stripTags(q.keywords || ""),
      });
    }
  } else if (/picture/.test(type)) {
    out.points = stripTags(info.keypoint || "")
      .split("\n").map((l) => l.replace(/^\s*\d+\s*[.、．)]\s*/, "").trim()).filter(Boolean);
    out.qa.push({
      n: 1, q: out.topic || "看图转述",
      answer: out.script,
      std: uniq(
        toArray(info.std)
          .map((s) => stripTags(typeof s === "string" ? s : (s && s.value) || ""))
          .join("\n").split("\n")
      ),
    });
  } else if (/read|word/.test(type)) {
    out.qa.push({ n: 1, q: out.topic || "朗读短文", answer: out.script });
  }
  return out;
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return null; }
}

/* 扫描一个目录下的 content_*（content2.json 优先） */
function readContentDirs(root) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch (e) { return out; }
  for (const d of dirs) {
    if (!/^content_/i.test(d.name)) continue;
    const dir = path.join(root, d.name);
    const raw = readJson(path.join(dir, "content2.json")) || readJson(path.join(dir, "content.json"));
    if (!raw) continue;
    const b = parseBlock(raw);
    const cid = d.name.replace(/^content_/i, ""); // 内容目录后缀，同时也是 real_id
    if (!b.stid) b.stid = cid;
    b.cid = cid;
    out.push(b);
  }
  return out;
}

/* 某套资源的全部内容块（按 stid 数字排序，稳定） */
function loadResource(resourceId) {
  const root = path.join(APPDATA_ETS, String(resourceId));
  const blocks = readContentDirs(root);
  blocks.sort((a, b) => (Number(a.stid) || 0) - (Number(b.stid) || 0));
  return { root, blocks, found: blocks.length > 0 };
}

/* 按作业 set_id 载入：<APPDATA>\ETS\<set_id>\content_<real_id>
 * ETS 客户端就是按 set_id 归档的，real_id 只体现在 content_ 后缀上。 */
function loadSet(setKey) {
  const root = path.join(APPDATA_ETS, String(setKey));
  const blocks = readContentDirs(root);
  blocks.sort((a, b) => (Number(a.stid) || 0) - (Number(b.stid) || 0));
  const byCid = new Map();
  const byStid = new Map();
  for (const b of blocks) {
    if (b.cid && !byCid.has(b.cid)) byCid.set(b.cid, b);
    if (b.stid && !byStid.has(b.stid)) byStid.set(b.stid, b);
  }
  return { root, blocks, byCid, byStid, found: blocks.length > 0 };
}

/* 按 stid 建索引；同时按题型排队，供 real_id 对不上时按顺序兜底 */
function index(resourceId) {
  const { blocks, found, root } = loadResource(resourceId);
  const byStid = new Map();
  const byType = new Map();
  for (const b of blocks) {
    byStid.set(b.stid, b);
    const k = b.type.replace(/^collector\./, "");
    if (!byType.has(k)) byType.set(k, []);
    byType.get(k).push(b);
  }
  return { byStid, byType, blocks, found, root };
}

module.exports = { loadResource, loadSet, index, parseBlock, stripTags, splitNum, APPDATA_ETS };
