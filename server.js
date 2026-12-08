"use strict";
/* ETS 作业台 - 本地服务
   职责：连 ETS（CEF 调试口）→ 拉作业/结构/答案 → 本机语音识别评分 → 分数回传 ETS 服务器 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const bridge = require("./lib/bridge");
const { connect, Ets } = require("./lib/ets");
const content = require("./lib/content");
const scoreLib = require("./lib/score");
const audioqc = require("./lib/audioqc");

const PORT = Number(process.env.PORT || 8901);
const PUBLIC = path.join(__dirname, "public");
const STARTED = Date.now();

let ETS = null;
let connecting = null;
const log = [];

function note(msg) {
  const line = "[" + new Date().toLocaleTimeString("zh-CN") + "] " + msg;
  log.push(line);
  if (log.length > 200) log.shift();
  process.stdout.write(line + "\n");
}

// ETS 重启后缓存的 CDP 会话会变死连接：复用一个已知的会话前先探活（3 秒内不回就当断开）
let aliveAt = 0;
async function stillAlive(ets, ms) {
  if (Date.now() - aliveAt < 5000) return true;
  let timer;
  try {
    const r = await Promise.race([
      ets.who(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("health timeout")), ms || 3000); }),
    ]);
    if (!r || !r.url) return false;
    aliveAt = Date.now();
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function getEts(force) {
  if (ETS && !force) {
    if (await stillAlive(ETS)) return ETS;
    note("ETS 会话已失效（客户端重启过），重新连接");
    ETS = null;
  }
  if (connecting) return connecting;
  connecting = (async () => {
    try {
      ETS = await connect();
      aliveAt = 0;
      const w = await ETS.who();
      aliveAt = Date.now();
      note("已连上 ETS：" + (w && w.url) + " 登录态：" + (w && w.hasToken ? "有" : "无"));
      return ETS;
    } catch (e) {
      ETS = null;
      throw e;
    } finally {
      connecting = null;
    }
  })();
  return connecting;
}

/* 行 → 可做作业：paper（试卷型，plat_data 空）或 item（跟读/朗读，plat_data 有 orders） */

const TYPE_CN = { choose: "听后选择", role: "听后回答", picture: "听后转述", read: "朗读短文", word: "词汇短文" };
function typeCn(block) {
  const k = String((block && block.type) || "").replace(/^collector\./, "");
  return TYPE_CN[k] || k || "附篇";
}

function contentFor(block) {  if (!block) return { questions: [], points: [], script: "", topic: "" };
  return {
    questions: (block.qa || []).map((q) => ({
      n: q.n, q: q.q, answer: q.answer || "", options: q.options || [],
      keywords: q.keywords || "", std: q.std || [],
    })),
    points: block.points || [], script: block.script || "",
    topic: block.topic || "", translate: block.translate || "",
    audio: block.audio || "", image: block.image || "",
  };
}
/* ETS 官方分值（取自客户端模板 info.json 里的题型说明）：
   听后选择 共9分/每小题1.5分、听后回答 共12分/每小题2分、听后转述 共10分、
   朗读短文 共9分、词汇短文 5分/节 */
function weightOf(it) {
  const q = Math.max(1, (it.questions || []).length);
  const t = String(it.type || "");
  if (/choose/.test(t)) return 1.5 * q;
  if (/role/.test(t)) return 2 * q;
  if (/picture/.test(t)) return 10;
  if (/read/.test(t)) return 9;
  if (/word/.test(t)) return 5;
  return 5;
}

/* 把整卷总分按题型权重摊到每个题块上；对不上就按比例缩放 */
function allocatePapers(items, rowTotal) {
  const subs = items.filter((x) => !x.displayOnly);
  if (!subs.length) return items;
  const weights = subs.map(weightOf);
  const sum = weights.reduce((a, b) => a + b, 0);
  const total = Number(rowTotal || 0);
  let out = weights.slice();
  if (total > 0 && Math.abs(sum - total) > Math.max(1, total * 0.05)) {
    const k = total / sum;
    out = weights.map((w) => Math.round(w * k * 100) / 100);
    const drift = Math.round((total - out.reduce((a, b) => a + b, 0)) * 100) / 100;
    out[out.length - 1] = Math.round((out[out.length - 1] + drift) * 100) / 100;
  }
  let n = 0;
  for (const it of items) {
    if (it.displayOnly) continue;
    it.total_point = out[n++];
  }
  return items;
}

/* ETS 只在校验通过后才给每题的 real_score：info.score[] 里一条 = 一次小题提交，
   带 entity_id + order。这里把「题块 + 小题」的已得分汇总成一张表，供前端显示。 */
function scoreIndex(info) {
  const byKey = new Map();   // "entity_id:order" → 得分
  const byEntity = new Map(); // entity_id → 得分
  const byOrder = new Map();  // order → 得分（item 模式兜底，一个套只有一句）
  let any = 0;
  for (const r of (info && info.score) || []) {
    const v = Number(r.real_score || 0);
    const eid = String(r.entity_id || "");
    const ord = String(r.order || "");
    any += 1;
    const k = eid + ":" + ord;
    byKey.set(k, Math.round(((byKey.get(k) || 0) + v) * 100) / 100);
    if (eid) byEntity.set(eid, Math.round(((byEntity.get(eid) || 0) + v) * 100) / 100);
    if (ord) byOrder.set(ord, Math.round(((byOrder.get(ord) || 0) + v) * 100) / 100);
  }
  return { byKey, byEntity, byOrder, any };
}

function annotateScores(items, idx) {
  if (!idx || !idx.any) return items;
  for (const it of items) {
    if (it.displayOnly) continue;
    const eid = String(it.entity_id || "");
    const n = Math.max(1, Number(it.qCount) || 1);
    let got = 0, hits = 0;
    for (let i = 1; i <= n; i++) {
      const k = eid + ":" + i;
      if (idx.byKey.has(k)) { got += idx.byKey.get(k); hits += 1; }
      else if (eid && idx.byEntity.has(eid) && n === 1) { got += idx.byEntity.get(eid); hits += 1; }
      else if (!eid && n === 1 && idx.byOrder.has(String(i))) { got += idx.byOrder.get(String(i)); hits += 1; }
    }
    if (!hits && eid && idx.byEntity.has(eid)) { got = idx.byEntity.get(eid); hits = 1; }
    if (!hits && n === 1 && idx.byOrder.has(String(it.order))) { got = idx.byOrder.get(String(it.order)); hits = 1; }
    if (!hits) continue;
    it.got = Math.round(got * 100) / 100;
    it.gotPct = it.total_point > 0 ? Math.round((got / it.total_point) * 100) : null;
  }
  return items;
}

function buildPlan(row) {
  const apiRid = String(row.resource_id || "");
  const struct = row.struct || {};
  const setKey = String(row.set_id || ("100" + row.id));
  const fc = String(row.first_column_id || "0");
  const plat = Ets.platItems(row);
  const mode = plat.length ? "item" : "paper";

  // struct.contents 有时在顶层，有时在 audio/dub/... 下面
  const contents = [];
  const pushContent = (c, s) => contents.push({
    real_id: String(c.real_id || ""),
    code_id: String(c.code_id || ""),
    name: String(c.first_type_name || c.group_name || (s && s.set_name) || "").trim(),
    set_id: String((s && s.set_id) || struct.set_id || ""),
  });
  // 一整套卷子的全部题块：row.structs 是完整列表（每项自带 contents）
  const groups = Array.isArray(row.structs) && row.structs.length ? row.structs : [struct];
  for (const g of groups) {
    for (const c of g.contents || []) pushContent(c, g);
  }
  for (const c of struct.contents || []) if (!contents.length) pushContent(c, struct);
  for (const k of ["audio", "dub", "composition", "combination"]) {
    for (const s of struct[k] || []) for (const c of s.contents || []) pushContent(c, s);
  }
  // 去重（同一 real_id 只留一次）
  {
    const seenCid = new Set();
    for (let i = contents.length - 1; i >= 0; i--) {
      const k = contents[i].real_id;
      if (!k || seenCid.has(k)) { if (k) contents.splice(i, 1); }
      else seenCid.add(k);
    }
  }

  // 本地内容：优先 <setKey>\content_<real_id>，再退回 <real_id>\content_*
  let store = null;
  try { store = content.loadSet(setKey); } catch (e) {}
  const legacy = new Map();
  function pickBlock(c, i) {
    if (store && store.found) {
      const hit = store.byCid.get(String((c && c.real_id) || ""));
      if (hit) return hit;
    }
    const rid = String((c && c.real_id) || "");
    if (rid) {
      if (!legacy.has(rid)) {
        let idx = null;
        try { idx = content.index(rid); } catch (e) {}
        legacy.set(rid, idx && idx.found ? idx.blocks[0] : null);
      }
      const bb = legacy.get(rid);
      if (bb) return bb;
    }
    if (store && store.found && store.blocks[i]) return store.blocks[i];
    return null;
  }

  const items = [];
  if (mode === "paper") {
    contents.forEach((c, i) => {
      const block = pickBlock(c, i);
      const cts = contentFor(block);
      const total = Math.round((Number(row.total_point || 0) / Math.max(1, contents.length)) * 100) / 100;
      const cid = (block && block.cid) || c.real_id;
      items.push({
        kind: "block", entity_id: c.real_id, order: String(i + 1),
        type: (block && block.type) || "",
        title: c.name || ("第 " + (i + 1) + " 题"), total_point: total,
        text: cts.script, points: cts.points, questions: cts.questions,
        audio: block && cts.audio ? mediaUrl(setKey, cid, "audio") : "",
        image: block && cts.image ? mediaUrl(setKey, cid, "image") : "",
        hasContent: !!block,
      });
    });
    // 整卷接口只给一个 content 时，本地其实存着整份卷子的所有题块：
    // 多出来的按“只展示”挂上，答案能看全，提交仍只走真正的那一个 content。
    if (store && store.found && contents.length) {
      const used = new Set(items.map((x) => String(x.entity_id)));
      store.blocks.forEach((b) => {
        if (!b.cid || used.has(String(b.cid))) return;
        const cts = contentFor(b);
        items.push({
          kind: "block", displayOnly: true, entity_id: "", order: String(items.length + 1),
          type: b.type || "",
          title: content.stripTags(b.topic || "") || typeCn(b), total_point: 0,
          text: cts.script, points: cts.points, questions: cts.questions,
          audio: b.audio ? mediaUrl(setKey, b.cid, "audio") : "",
          image: b.image ? mediaUrl(setKey, b.cid, "image") : "",
          hasContent: true,
        });
      });
    }
  } else {
    let idx = 0;
    for (const it of plat) {
      for (const o of it.orders) {
        const block = pickBlock(contents[idx] || {}, idx);
        const cts = contentFor(block);
        const cid = (block && block.cid) || (contents[idx] && contents[idx].real_id) || "";
        items.push({
          kind: "item", entity_id: String(cid || ""),
          meta: { item_id: it.item_id, item_code: it.item_code, item_type: it.item_type },
          order: String(o.order),
          type: (block && block.type) || "",
          title: (block && content.stripTags(block.topic || "")) || ("第 " + o.order + " 句"),
          text: content.stripTags(cts.script || ""),
          points: cts.points, questions: cts.questions,
          total_point: o.total_point, hasContent: !!block,
          audio: block && cts.audio ? mediaUrl(setKey, cid, "audio") : "",
          image: block && cts.image ? mediaUrl(setKey, cid, "image") : "",
        });
        idx++;
      }
    }
  }

  return {
    mode, apiResourceId: apiRid, setKey, first_column_id: fc,
    homework: {
      id: String(row.id), resource_id: apiRid, set_id: setKey,
      name: row.name || row.set_name || ("作业 " + row.id),
      status: row.status, deadline: row.end || row.end_time || "",
      point: row.point, complete: row.complete, total_point: row.total_point,
    },
    contents, items: mode === "paper" ? allocatePapers(items, row.total_point) : items,
  };
}

function mediaUrl(setKey, cid, kind) {
  return "/api/" + kind + "?set=" + encodeURIComponent(setKey) + "&c=" + encodeURIComponent(cid || "");
}

/* ---------- HTTP ---------- */

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 80 * 1024 * 1024) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg", ".ico": "image/x-icon",
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(PUBLIC)) return json(res, 403, { error: "forbidden" });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { error: "not_found", path: rel });
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store",
      "Content-Length": buf.length,
    });
    res.end(buf);
  });
}

function mediaFile(setKey, cid, name) {
  const base = content.APPDATA_ETS;
  const tries = [];
  if (setKey && cid) tries.push(path.join(base, String(setKey), "content_" + String(cid), "material", name));
  if (cid) tries.push(path.join(base, String(cid), "content_" + String(cid), "material", name));
  if (setKey) tries.push(path.join(base, String(setKey), "material", name));
  if (setKey) tries.push(path.join(base, String(setKey), "content_" + String(cid), name));
  for (const f of tries) if (fs.existsSync(f)) return f;
  return null;
}

function serveMedia(req, res, setKey, cid, kind) {
  const name = kind === "image" ? ["content.jpg", "content.png"] : ["content.mp3", "content.m4a"];
  let file = null;
  for (const n of name) { file = mediaFile(setKey, cid, n); if (file) break; }
  if (!file) return json(res, 404, { error: "media_not_found" });
  const stat = fs.statSync(file);
  const range = req.headers.range;
  const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
    res.writeHead(206, {
      "Content-Type": type, "Accept-Ranges": "bytes",
      "Content-Range": "bytes " + start + "-" + end + "/" + stat.size,
      "Content-Length": end - start + 1, "Cache-Control": "no-store",
    });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
}

async function handle(req, res, url) {
  const p = url.pathname;

  // 只证明「这个端口上是我」，不碰 ETS（ETS 没开时也能秒回）
  if (p === "/api/ping") {
    return json(res, 200, { ok: true, app: "ets-workbench", pid: process.pid, started: STARTED });
  }

  if (p === "/api/status") {
    try {
      const ets = await getEts();
      const w = await ets.who();
      return json(res, 200, { ok: true, ets: w, port: bridge.readPort(), log: log.slice(-12) });
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e.message || e), port: bridge.readPort(), log: log.slice(-12) });
    }
  }

  if (p === "/api/relaunch") {
    ETS = null;
    try {
      bridge.launchEts();
      const ets = await getEts(true);
      const w = await ets.who();
      return json(res, 200, { ok: true, ets: w });
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  if (p === "/api/homeworks") {
    try {
      const ets = await getEts();
      const status = Number(url.searchParams.get("status") || 1);
      const { rows, count } = await ets.list(status);
      return json(res, 200, { ok: true, count, rows });
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  if (p === "/api/homework") {
    try {
      const ets = await getEts();
      const id = url.searchParams.get("id");
      const all = [];
      for (const st of [1, 2, 3]) {
        try { const r = await ets.list(st); all.push(...r.rows); } catch (e) {}
      }
      const row = all.find((r) => String(r.id) === String(id));
      if (!row) return json(res, 200, { ok: false, error: "找不到这套作业（可能已过期删除）" });
      const plan = buildPlan(row);
      // 每题已得分数（ETS 的 info.score[]），取不到就留空，页面照常能用
      let sc = null;
      try {
        const info = await ets.info(id, plan.apiResourceId);
        sc = scoreIndex(info);
        plan.score = {
          point: Number(info.point || 0), total: Number(info.total_point || 0),
          complete: Number(info.complete || 0), pass: Number(info.pass || 0),
        };
      } catch (e) { note("读每题得分失败：" + String(e.message || e)); }
      annotateScores(plan.items, sc);
      return json(res, 200, { ok: true, plan });
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  if (p === "/api/score" && req.method === "POST") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const cat = String(body.category || "");
      const useAcoustic = !!body.target && /read_chapter|topic|read_word|read_sentence|word|picture/i.test(cat);
      const r = useAcoustic
        ? scoreLib.scoreAcousticBase64(body.wav, body.target, {})
        : await scoreLib.scoreWavBase64(body.wav, body.target || "", {
            mode: body.mode || "both", points: body.points || [], culture: body.culture || "en-US",
          });
      // 录音体检：和分数一起返回，只描述录音本身有没有毛病
      try {
        if (body.wav) r.qc = audioqc.qc(Buffer.from(String(body.wav).split(",").pop(), "base64"));
      } catch (e2) { r.qc = { ok: false, error: String((e2 && e2.message) || e2) }; }
      return json(res, 200, r);
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  if (p === "/api/submit" && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (body.dryRun) return json(res, 200, { ok: true, dryRun: true, count: (body.items || []).length });
      const ets = await getEts();
      const id = String(body.id), apiRid = String(body.apiRid || ""), fc = body.fc;
      const out = [];
      for (const it of body.items || []) {
        let r;
        if (it.displayOnly) continue;
        if (body.mode === "paper" && /choose/i.test(String(it.type || "")) && Array.isArray(it.letters) && it.letters.length) {
          // 选择题按小题逐个上报，小题满分 1.5
          const per = (Number(it.total_point) > 0 ? Number(it.total_point) : 1.5 * it.letters.length) / it.letters.length;
          const res2 = [];
          for (let i = 0; i < it.letters.length; i++) {
            const L = String(it.letters[i] || "").trim().slice(0, 1).toUpperCase();
            if (!L) continue;
            const rr = await ets.submitChoose(id, apiRid, String(body.setKey || ("100" + id)), it.entity_id, fc,
              i + 1, L, L.charCodeAt(0) - 64, per);
            res2.push(rr);
            if (!rr.ok) break;
          }
          r = { ok: res2.every((x) => x.ok), code: (res2.find((x) => !x.ok) || {}).code, msg: (res2.find((x) => !x.ok) || {}).msg };
        } else if (body.mode === "paper") {
          // 一个题块可能含多个小题：ETS 按 (entity_id, order) 记，"完成度"也是按小题算的，
          // 所以这里必须把 1..n 每一小题都写上，否则分数到了、完成度还是 93%。
          const n = Math.max(1, Number(it.qCount) || 1);
          const per = (Number(it.total_point) || 0) / n;
          const rs = [];
          for (let i = 0; i < n; i++) {
            const rr = await ets.submitPaperOne(id, apiRid, String(body.setKey || ("100" + id)), it.entity_id, per, it.pct, fc, { order: String(i + 1) });
            rs.push(rr);
            if (!rr.ok) break;
          }
          r = { ok: rs.every((x) => x.ok), code: (rs.find((x) => !x.ok) || {}).code, msg: (rs.find((x) => !x.ok) || {}).msg };
        } else if ((body.items || []).length > 1 && it.meta && String(it.meta.item_type) === "2") {
          r = await ets.submitBatch(id, apiRid, it.meta, [{ order: it.order, total_point: it.total_point, pct: it.pct }], {});
        } else if (it.meta) {
          r = await ets.submitItem(id, apiRid, it.meta, it.order, it.total_point, it.pct, {});
        } else {
          r = { ok: false, code: -1, msg: "没有提交元信息" };
        }
        out.push({ title: it.title, order: it.order, ok: !!r.ok, code: r.code, msg: r.msg });
        if (!r.ok) break;
      }
      try { await ets.setTime(id, apiRid, body.useTime || 180); } catch (e) {}
      const bad = out.filter((o) => !o.ok);
      return json(res, 200, { ok: bad.length === 0, results: out });
    } catch (e) { return json(res, 200, { ok: false, error: String(e.message || e) }); }
  }

  if (p === "/api/audio") return serveMedia(req, res, url.searchParams.get("set"), url.searchParams.get("c"), "audio");
  if (p === "/api/image") return serveMedia(req, res, url.searchParams.get("set"), url.searchParams.get("c"), "image");

  if (p.startsWith("/api/")) return json(res, 404, { error: "unknown_api" });
  return serveStatic(req, res, p);
}

// 断线判定：ETS 客户端被关掉/重启后，缓存的 CDP 会话会变成死连接
function isConnErr(e) {
  const m = String((e && e.message) || e || "");
  return /cdp timeout|WebSocket|ECONNREFUSED|ECONNRESET|socket hang up|not open|Target closed|navigation/i.test(m);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  handle(req, res, url).catch(async (e) => {
    // 只重试一次：重新连 ETS 再把同一个请求跑一遍（仅当还没回包头，避免写两次）
    if (isConnErr(e) && !res.headersSent) {
      try {
        await getEts(true);
        note("ETS 连接断了，已重连，正在重跑 " + url.pathname);
        await handle(req, res, url);
        return;
      } catch (e2) {
        e = e2;
      }
    }
    try { json(res, 500, { ok: false, error: String((e && e.message) || e) }); } catch (x) {}
  });
});

const { exec } = require("child_process");
const HOME = "http://127.0.0.1:" + PORT + "/";

function openBrowser(url) {
  try {
    exec('cmd /c start "" "' + url + '"', { windowsHide: true }, () => {});
  } catch (e) {}
}

// 端口被占时问一句「是谁」：mine=新版本自己 / old=旧版本自己 / other=别的程序
function probePort(pathname, cb, ms) {
  let done = false;
  const finish = (v) => { if (!done) { done = true; cb(v); } };
  const req = http.get({ host: "127.0.0.1", port: PORT, path: pathname, timeout: ms || 1500 }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c) => { body += c; });
    res.on("end", () => finish({ code: res.statusCode, body: body }));
  });
  req.on("timeout", () => { finish(null); req.destroy(); });
  req.on("error", () => finish(null));
}

function classifyPort(cb) {
  probePort("/api/ping", (r) => {
    let j = null;
    try { j = JSON.parse(r && r.body); } catch (e) {}
    if (j && j.ok && j.app === "ets-workbench") return cb("mine", j);
    // 旧版本没有 /api/ping：它对我们自己的未知路径固定回 {error:"unknown_api"}
    if (r && r.code === 404 && String(r.body || "").indexOf("unknown_api") >= 0) return cb("old", r);
    // /api/status 有时因 ETS 没开而挂住，能秒回也说明是自己
    probePort("/api/status", (r2) => {
      let k = null;
      try { k = JSON.parse(r2 && r2.body); } catch (e) {}
      if (k && Array.isArray(k.log) && k.port !== undefined) return cb("old", k);
      cb(r ? "other" : "other", null);
    }, 2500);
  }, 1500);
}

server.on("error", (e) => {
  if (e && e.code === "EADDRINUSE") {
    classifyPort((kind) => {
      process.stdout.write("\n");
      if (kind === "mine") {
        note("作业台已经开着了，直接给你打开浏览器。");
        note("地址：" + HOME);
        note("（这个黑窗口可以关掉，不影响已经开着的那个；真要停掉服务请用「停止.bat」）");
        openBrowser(HOME);
        setTimeout(() => process.exit(0), 400);
        return;
      }
      if (kind === "old") {
        note("检测到同一端口上跑着一个**旧版本**的作业台。");
        note("先双击「停止.bat」关掉它，再重新打开 ETS作业台，就能用上新版。");
        openBrowser(HOME);
        setTimeout(() => process.exit(0), 400);
        return;
      }
      note("端口 " + PORT + " 被别的程序占用了，作业台起不来。");
      note("两个办法：");
      note("  1) 换个端口启动：set PORT=8911 && node server.js");
      note("  2) 找出占用者：netstat -ano | findstr :" + PORT);
      setTimeout(() => process.exit(1), 300);
    });
    return;
  }
  note("启动失败：" + (e && e.message ? e.message : e));
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  note("ETS 作业台已启动：" + HOME);
  note("窗口别关，关掉就等于停掉作业台。");
  getEts().catch((e) => note("ETS 未连接：" + e.message));
});
