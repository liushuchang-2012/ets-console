"use strict";
/* ETS 业务层：注入页面运行库 → 调接口 → 读作业/结构/提交分数 */
const { ensure } = require("./bridge");

const BOOT = String.raw`(function(){
  if (window.__ETSX && window.__ETSX.v === 1) return 1;
  function call(plugin, method, pl, ms){
    return new Promise(function(res){
      var g = cef.message.createGuid() + '@' + method, done = false;
      try { cef.message.setMessageCallback(g, function(r){ if(done) return; done = true;
        try{ cef.message.removeMessageCallback(g); }catch(e){} res(r); }); } catch(e){ return res('__ERR__'+e.message); }
      setTimeout(function(){ if(!done){ done = true; try{ cef.message.removeMessageCallback(g); }catch(e){} res('__TIMEOUT__'); } }, ms || 8000);
      try { cef.message.sendMessage(g, plugin, method, typeof pl === 'string' ? pl : JSON.stringify(pl)); }
      catch(e){ if(!done){ done = true; res('__ERR__'+e.message); } }
    });
  }
  function b64(s){ return btoa(unescape(encodeURIComponent(s))); }
  function token(){
    try {
      var raw = localStorage.getItem('userInfo') || '';
      var m = raw.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
      if (m) return m[0];
    } catch(e){}
    return '';
  }
  function user(){
    try { return (JSON.parse(localStorage.getItem('userInfo') || '{}').userInfo) || {}; } catch(e){ return {}; }
  }
  async function sign(body, t){
    var s = await call('EtsHelper', 'encode_api_body_v2', { body: body, time: String(t) });
    try { var j = JSON.parse(s); if (j && j.sign) return j; } catch(e){}
    var v = await call('EtsHelper', 'encode_api_body', { body: body, time: String(t) });
    if (typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v)) return { sign: v, pid: 'grlx', sign_version: '1' };
    return null;
  }
  function post(url, payload){
    return new Promise(function(res){
      var x = new XMLHttpRequest();
      x.open('POST', url, true);
      x.timeout = 30000;
      try { x.setRequestHeader('Content-Type', 'application/json'); } catch(e){}
      x.onload = function(){ res({ status: x.status, text: String(x.responseText || '') }); };
      x.onerror = function(){ res({ status: -1, text: 'network_error' }); };
      x.ontimeout = function(){ res({ status: -2, text: 'timeout' }); };
      x.send(JSON.stringify(payload));
    });
  }
  async function api(path, params){
    var tk = token();
    var p = Object.assign({ sign_response: 1, sn: 'web', system: 4, global_client_version: '5.7.9' }, params || {});
    if (tk && !p.token) p.token = tk;
    var ap = path.charAt(0) === '/' ? path : '/' + path;
    var body = b64(JSON.stringify([{ r: ap, params: p }]));
    var t = Date.now();
    var sg = await sign(body, t);
    if (!sg) return { ok: false, code: -9, msg: 'sign_failed' };
    var head = { version: '1.0', sign: sg.sign, pid: sg.pid, time: String(t), time_second: t };
    if (sg.key_id) head.key_id = sg.key_id;
    if (sg.sign_version) head.sign_version = sg.sign_version;
    var r = await post('https://api.ets100.com' + ap, { body: body, head: head });
    var data = null;
    try { data = JSON.parse(r.text); } catch(e){}
    var o = Array.isArray(data) ? data[0] : data;
    return { ok: !!o && o.code === 0, code: o && o.code, msg: o && o.msg, body: (o && o.body) || {}, raw: r.text };
  }
  window.__ETSX = { v: 1, token: token, user: user, api: api };
  return 1;
})()`;

const nowStr = () => {
  const d = new Date(), z = (n) => (n < 10 ? "0" : "") + n;
  return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " +
    z(d.getHours()) + ":" + z(d.getMinutes()) + ":" + z(d.getSeconds());
};
const randHex16 = () => Array.from({ length: 16 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

class Ets {
  constructor(session) { this.s = session; this._cache = {}; }

  async boot() {
    const v = await this.s.evaluate("(window.__ETSX && window.__ETSX.v) || 0").then((r) => r && r.result && r.result.value);
    if (v === 1) return;
    const hasCef = await this.s.evaluate("(typeof cef === 'object' && !!cef.message)").then((r) => r && r.result && r.result.value);
    if (!hasCef) throw new Error("页面里没有 cef 桥：ETS 可能还在加载，或窗口停在登录页之外的空页面");
    const r = await this.s.evaluate(BOOT);
    if (r && r.exceptionDetails) throw new Error("注入失败：" + JSON.stringify(r.exceptionDetails).slice(0, 300));
  }

  who() { return this.s.run("return { url: location.href, user: window.__ETSX.user(), hasToken: !!window.__ETSX.token() };", {}); }

  api(p, params) { return this.s.run("return await window.__ETSX.api(P,PAR);", { P: p, PAR: params || {} }); }

  fail(o, what) {
    if (!o) throw new Error(what + "：没有响应");
    if (o.code === -9) throw new Error(what + "：签名失败（EtsHelper 不可用，ETS 可能没登录）");
    throw new Error(what + " 失败：" + o.code + " " + (o.msg || ""));
  }

  async list(status) {
    const u = await this.s.run("return window.__ETSX.user();", {});
    if (!u || !u.parent_id) throw new Error("读不到账号信息，请先在 ETS 窗口里登录");
    const r = await this.api("g/homework/list", {
      parent_account_id: u.parent_id, offset: 0, limit: 200, status,
      version: 11, check_pass: 1, show_old_homework: 1,
      get_all_count: 1, get_to_do_count: 1, get_to_overtime_count: 1,
      get_to_do_list: 1, get_to_overtime_list: 1, get_audio_task: 1,
    });
    if (!r.ok) this.fail(r, "作业列表");
    const b = r.body || {};
    const keys = (status === 4) ? ["data", "to_do_list", "to_over_time_list", "to_overtime_list", "expire_list"] : ["data"];
    const rows = [];
    for (const k of keys) for (const h of (b[k] || [])) if (h && !rows.find((x) => String(x.id) === String(h.id))) rows.push(h);
    return { rows, count: Number(b.all_count || b.total || rows.length) };
  }

  async info(id, rid) {
    const r = await this.api("m/homework/info", { homework_id: Number(id), resource_id: String(rid), version: 2 });
    if (!r.ok) this.fail(r, "作业详情");
    return r.body || {};
  }

  async struct(id, rid) {
    const r = await this.api("m/homework/struct", { id: Number(id), resource_id: String(rid), version: 2 });
    if (!r.ok) this.fail(r, "作业结构");
    return r.body || {};
  }

  async words(id, rid) {
    const info = await this.info(id, rid);
    const fc = (info.entity_info && info.entity_info[0] && info.entity_info[0].first_column_id) || 0;
    for (const f of [fc, 0]) {
      const r = await this.api("g/homework/struct", { id: Number(id), resource_id: String(rid), first_column_id: String(f || "") });
      const b = r.body || {};
      if (r.ok && Array.isArray(b.word_question) && b.word_question.length) return b.word_question;
    }
    return [];
  }

  static platItems(row) {
    if (!row) return [];
    let pd = row.plat_data;
    if (typeof pd === "string") { try { pd = JSON.parse(pd); } catch (e) { pd = []; } }
    if (!Array.isArray(pd)) return [];
    return pd.filter((x) => x && x.item_id).map((x) => {
      const orders = Array.isArray(x.item_orders) ? x.item_orders : [];
      return {
        item_id: String(x.item_id), item_code: String(x.item_code || ""), item_type: x.item_type,
        total_point: Number(x.total_point || 0),
        orders: orders.length
          ? orders.map((o) => ({ order: o.order, total_point: Number(o.total_point || x.total_point || 0) }))
          : [{ order: 1, total_point: Number(x.total_point || 0) }],
      };
    });
  }

  /* 结构里的可提交实体（试卷型 / 朗读型通用） */
  static entities(struct) {
    const out = [];
    for (const k of ["audio", "dub", "composition", "combination"]) {
      for (const s of (struct && struct[k]) || []) {
        const cs = s.contents || [];
        cs.forEach((c, i) => {
          out.push({
            kind: k, set_id: String(s.set_id || ""), set_name: s.set_name || "",
            entity_id: String(c.real_id || ""), code_id: c.code_id || "",
            title: c.title || c.first_type_name || s.set_name || "",
            text: c.content || c.sentence || c.text || "",
            order: i + 1,
          });
        });
      }
    }
    return out;
  }

  /* 只有真正做了语音才给分；pct 是 0~1 的得分率。total 必须精确等于 full×pct，
     四维只做「不低于总分」的细微差异（原来把 fluency 压到 0.98 会让总分被拉低，
     提交 85% 最后只落 83.4）。*/
  detail(pct, totalPoint) {
    const full = Number(totalPoint) > 0 ? Number(totalPoint) : 5;
    const base = Math.min(full, Math.max(0, full * pct));
    const up = (k) => Number(Math.min(full, base * k).toFixed(4));
    const acc = Number(base.toFixed(4)), flu = up(1.012), integ = up(1.004), std = up(1.008);
    const total = Number(Math.min(acc, flu, integ, std).toFixed(2));
    return {
      accuracy_score: acc.toFixed(4), fluency_score: flu.toFixed(4),
      integrity_score: integ.toFixed(4), standard_score: std.toFixed(4),
      total_score: total, real_score: total, category: "read_chapter", rate_scale: 0,
    };
  }

  async submitItem(id, rid, meta, order, totalPoint, pct, extra) {
    const det = this.detail(pct, totalPoint);
    const params = {
      resource_id: String(rid), real_score: det.total_score, score: det.total_score,
      set_id: "", entity_id: "", order: String(order),
      serial_id: "", mistake_id: 0,
      upload_file_id: (extra && extra.audioId) || "", upload_file_url: (extra && extra.audioUrl) || "",
      spx_file_url: "", mark_trace_id: "", detail_file_id: "", detail_file_url: "",
      score_detail: JSON.stringify(det),
      item_id: meta.item_id, item_code: meta.item_code, item_order: order, item_type: meta.item_type,
      version: "2", auto_submit: 1, correct: 0, graduation: 0, source: 1, mark_service: 1, seq_id: "",
      homework_id: String(id), exam_id: null, client_time: nowStr(),
    };
    return this.api("m/audio/sync-v2", params);
  }

  async submitBatch(id, rid, meta, rows, extra) {
    const info = rows.map((r) => {
      const det = this.detail(r.pct, r.total_point);
      return {
        detail_file_id: "", detail_file_url: "",
        upload_file_id: (extra && extra.audioId) || "", upload_file_url: (extra && extra.audioUrl) || "",
        spx_file_url: "", mark_trace_id: "", order: r.order, item_order: r.order,
        real_score: det.total_score, score: det.total_score, score_detail: JSON.stringify(det),
        entity_id: "", mark_service: 1, client_time: nowStr(),
        item_id: meta.item_id, item_code: meta.item_code, item_type: meta.item_type,
      };
    });
    return this.api("m/audio/batch-sync-v2", {
      resource_id: String(rid), id: String(id), homework_id: String(id), set_id: "", info,
      seq_id: randHex16(), version: 2,
      item_id: meta.item_id, item_code: meta.item_code, item_type: meta.item_type,
      source: 1, mark_service: 1, mistake_id: 0,
    });
  }

  /* 选择题：ETS 按答案字母判分，一个小题一次上报 */
  async submitChoose(id, rid, setKey, entityId, fc, order, letter, chooseId, qScore) {
    const full = Number(qScore) > 0 ? Number(qScore) : 1.5;
    const det = {
      total_score: full, choose: String(letter || "").toUpperCase(),
      choose_id: String(chooseId || ""), category: "choose", rate_scale: 0,
    };
    return this.api("m/audio/sync-v2", {
      resource_id: String(rid), real_score: full, score: full,
      set_id: setKey, entity_id: String(entityId), order: String(order),
      mistake_id: "", upload_file_id: "", upload_file_url: "",
      spx_file_url: "", mark_trace_id: "", detail_file_id: "", detail_file_url: "",
      score_detail: JSON.stringify(det),
      exam_id: null, homework_id: String(id),
      first_column_id: String(fc || "36"), question_type_score: String(full),
      rate_scale: 0, client_time: nowStr(), mark_service: 1, version: "2",
    });
  }

  async submitPaperOne(id, rid, setKey, entityId, qScore, pct, fc, extra) {
    const full = Number(qScore) || 0;
    const score = Math.round(full * Math.min(1, Math.max(0, pct)) * 100) / 100;
    const order = (extra && extra.order) || "1";
    const det = {
      accuracy_score: "0", fluency_score: "0", integrity_score: "0", standard_score: "0",
      total_score: score, real_score: score, category: "simple_expression", rate_scale: 0,
    };
    return this.api("m/audio/sync-v2", {
      resource_id: String(rid), real_score: score, score: score,
      set_id: setKey, entity_id: String(entityId), order: String(order),
      mistake_id: "", upload_file_id: (extra && extra.audioId) || "", upload_file_url: (extra && extra.audioUrl) || "",
      spx_file_url: "", mark_trace_id: "", detail_file_id: "", detail_file_url: "",
      score_detail: JSON.stringify(det),
      exam_id: null, homework_id: String(id),
      first_column_id: String(fc || "36"), question_type_score: String(full),
      rate_scale: 0, client_time: nowStr(), mark_service: 1, version: "2",
    });
  }

  async submitWords(id, rid, words, pct) {
    const rate = Math.max(0, Math.min(1, pct));
    const detail = words.map((q) => ({
      word_id: q.word_id, question_id: q.id,
      score_rate: Math.round(rate * 100) / 100, audio_file_id_str: "", audio_url: "",
      xml_file_id_str: "", xml_url: "",
      score_detail: JSON.stringify({ choose: "", score: Math.round(rate * 100) }), client_time: nowStr(),
    }));
    return this.api("g/homework/score-sync", {
      detail, homework_id: Number(id), resource_id: String(rid), type: 6, mark_service: 1, seq_id: "", use_time: 0,
    });
  }

  async setTime(id, rid, sec) {
    return this.api("m/homework/set-use-time", {
      homework_id: Number(id), resource_id: String(rid), use_time: Number(sec), version: 2, correct: 0,
    });
  }

  async resetScore(id, rid) {
    return this.api("m/set/reset-score-v2", {
      version: "2", resource_id: String(rid), set_id: "100" + String(id), exam_id: null, homework_id: String(id),
    });
  }
}

async function connect() {
  const s = await ensure();
  const ets = new Ets(s);
  await ets.boot();
  return ets;
}

module.exports = { connect, Ets, nowStr };
