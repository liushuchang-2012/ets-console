"use strict";
/* ETS 桥：找到本机 ETS 客户端（CEF），连它的 DevTools，在页面里跑 JS。
   签名、登录态、请求都靠页面里的原生插件，所以本程序不需要任何密钥。 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const { execFile } = require("child_process");

const CANDIDATE_DIRS = [
  process.env.ETS_DIR,
  "D:\\AppGallery\\ETS",
  "C:\\Program Files\\ETS",
  "C:\\Program Files (x86)\\ETS",
  path.join(process.env.LOCALAPPDATA || "", "Programs", "ETS"),
].filter(Boolean);

function lookEtsDir() {
  for (const d of CANDIDATE_DIRS) {
    try {
      if (fs.existsSync(path.join(d, "ETSShell.exe")) || fs.existsSync(path.join(d, "Ets.exe"))) return d;
    } catch (e) {}
  }
  return null;
}

let ETS_DIR = lookEtsDir();

function portFile() {
  if (!ETS_DIR) return null;
  return path.join(ETS_DIR, "temp", "Cache_ETSShell", "DevToolsActivePort");
}

function readPort() {
  const f = portFile();
  if (!f) return null;
  try {
    const first = fs.readFileSync(f, "utf8").split(/\r?\n/)[0].trim();
    const p = Number(first);
    return p > 0 ? p : null;
  } catch (e) {
    return null;
  }
}

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs || 2500 }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => {
        try { resolve(JSON.parse(b)); } catch (e) { reject(new Error("bad json")); }
      });
    });
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
    req.on("error", reject);
  });
}

async function listTargets(port) {
  const arr = await httpGetJson("http://127.0.0.1:" + port + "/json/list").catch(async () => {
    return httpGetJson("http://127.0.0.1:" + port + "/json");
  });
  return Array.isArray(arr) ? arr : [];
}

function pickTarget(list) {
  const pages = list.filter((t) => t && t.webSocketDebuggerUrl && t.type === "page");
  return (
    pages.find((t) => /ets100\.com/.test(t.url || "")) ||
    pages.find((t) => /ets-student/i.test(t.url || "")) ||
    pages[0] ||
    null
  );
}

class Session {
  constructor(ws, url) {
    this.ws = ws;
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString()); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "cdp error"));
        else resolve(msg.result);
      }
    });
    ws.addEventListener("close", () => {
      for (const [, p] of this.pending) p.reject(new Error("cdp closed"));
      this.pending.clear();
    });
  }

  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("cdp timeout: " + method));
          // 会话已经不响应了（ETS 重启过），主动断开，让上层重连
          try { this.ws.close(); } catch (e) {}
        }
      }, 30000);
      const done = (fn) => (v) => { clearTimeout(t); fn(v); };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      try { this.ws.send(JSON.stringify({ id, method, params: params || {} })); }
      catch (e) { clearTimeout(t); reject(e); }
    });
  }

  async evaluate(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: true,
    });
    return r;
  }

  /* 在页面里跑一个 async 函数体，参数按名传入 */
  async run(fnBody, args) {
    const names = args ? Object.keys(args) : [];
    const expr =
      "(async function(" + names.join(",") + "){" + fnBody + "})(" +
      names.map((n) => JSON.stringify(args[n])).join(",") + ")";
    const r = await this.evaluate(expr);
    if (r && r.exceptionDetails) throw new Error("页面异常：" + JSON.stringify(r.exceptionDetails).slice(0, 300));
    const v = r && r.result;
    if (v && v.subtype === "error") throw new Error(v.description || "page error");
    return v ? v.value : undefined;
  }

  close() { try { this.ws.close(); } catch (e) {} }
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error("ws 连接超时")); }, 8000);
    ws.addEventListener("open", () => { clearTimeout(t); resolve(ws); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("ws 连接失败")); }, { once: true });
  });
}

/* 连上当前 ETS 页面；连不上就返回 null（由上层决定是否启动客户端） */
async function attach() {
  ETS_DIR = ETS_DIR || lookEtsDir();
  const port = readPort();
  if (!port) return null;
  let targets;
  try { targets = await listTargets(port); } catch (e) { return null; }
  const t = pickTarget(targets);
  if (!t) return null;
  const ws = await openWs(t.webSocketDebuggerUrl);
  const s = new Session(ws, t.url);
  s.port = port;
  await s.send("Runtime.enable", {});
  return s;
}

function launchEts() {
  if (!ETS_DIR) throw new Error("没找到 ETS 安装目录，请把本工具放到 ETS 旁边或用环境变量 ETS_DIR 指定");
  const exe = path.join(ETS_DIR, "Ets.exe");
  const file = fs.existsSync(exe) ? exe : path.join(ETS_DIR, "ETSShell.exe");
  execFile(file, { detached: true, windowsHide: false }, () => {});
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* 确保能连上；必要时启动客户端并等它起来 */
async function ensure(timeoutMs) {
  let s = await attach();
  if (s) return s;
  launchEts();
  const deadline = Date.now() + (timeoutMs || 45000);
  while (Date.now() < deadline) {
    await sleep(1500);
    s = await attach();
    if (s) return s;
  }
  throw new Error("ETS 客户端没起来（等不到调试端口）。请手动打开 ETS 再看一次。");
}

module.exports = { attach, ensure, launchEts, lookEtsDir, readPort, sleep, get dir() { return ETS_DIR; } };
