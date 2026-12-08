'use strict';
// 声学评分：MFCC + DTW，不依赖任何语音识别器
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const TMP = path.join(os.tmpdir(), 'etsx_ac');
function ensureTmp() { try { fs.mkdirSync(TMP, { recursive: true }); } catch (e) { } return TMP; }

/* ---------- WAV ---------- */
function readWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是 WAV');
  }
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        code: buf.readUInt16LE(body),
        ch: buf.readUInt16LE(body + 2),
        sr: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14)
      };
    } else if (id === 'data') {
      data = { start: body, len: Math.min(size, buf.length - body) };
    }
    off = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV 缺 fmt/data');
  const n = Math.floor(data.len / (fmt.bits / 8) / fmt.ch);
  const out = new Float32Array(n);
  const dv = buf;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < fmt.ch; c++) {
      const p = data.start + (i * fmt.ch + c) * (fmt.bits / 8);
      if (fmt.bits === 16) s += dv.readInt16LE(p) / 32768;
      else if (fmt.bits === 32 && fmt.code === 3) s += dv.readFloatLE(p);
      else if (fmt.bits === 32) s += dv.readInt32LE(p) / 2147483648;
      else if (fmt.bits === 8) s += (dv.readUInt8(p) - 128) / 128;
    }
    out[i] = s / fmt.ch;
  }
  return { sr: fmt.sr, samples: out };
}

/* ---------- FFT ---------- */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; const u = im[i]; im[i] = im[j]; im[j] = u; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

const hz2mel = f => 2595 * Math.log10(1 + f / 700);
const mel2hz = m => 700 * (Math.pow(10, m / 2595) - 1);
const NFFT = 512, NMEL = 26, NCEP = 13;

function melBank(sr) {
  const lo = hz2mel(60), hi = hz2mel(Math.min(7600, sr / 2));
  const pts = [];
  for (let i = 0; i < NMEL + 2; i++) pts.push(mel2hz(lo + (hi - lo) * i / (NMEL + 1)));
  const bins = pts.map(hz => Math.floor((NFFT + 1) * hz / sr));
  const fb = [];
  for (let m = 1; m <= NMEL; m++) {
    const row = new Float32Array(NFFT / 2 + 1);
    const l = bins[m - 1], c = bins[m], r = bins[m + 1];
    for (let k = l; k < c; k++) if (c > l) row[k] = (k - l) / (c - l);
    for (let k = c; k < r; k++) if (r > c) row[k] = (r - k) / (r - c);
    fb.push(row);
  }
  return fb;
}

const DCT = (() => {
  const m = [];
  for (let k = 0; k < NCEP; k++) {
    const row = new Float32Array(NMEL);
    for (let n = 0; n < NMEL; n++) row[n] = Math.cos(Math.PI * k * (n + 0.5) / NMEL);
    m.push(row);
  }
  return m;
})();

function resample(samples, sr, target) {
  if (sr === target) return samples;
  const ratio = sr / target;
  const n = Math.floor(samples.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio, i0 = Math.floor(pos), f = pos - i0;
    const a = samples[i0] || 0, b = samples[i0 + 1] || 0;
    out[i] = a + (b - a) * f;
  }
  return out;
}

/* ---------- MFCC ---------- */
function mfcc(samples, sr, hopIn) {
  const x = resample(samples, sr, 16000);
  // pre-emphasis
  const y = new Float32Array(x.length);
  for (let i = 1; i < x.length; i++) y[i] = x[i] - 0.97 * x[i - 1];
  const win = 400, hop = hopIn || 480;   // 默认 30ms 步长（长音频 DTW 提速）
  const fb = melBank(16000);
  const frames = [], energy = [];
  const hamm = new Float32Array(win);
  for (let i = 0; i < win; i++) hamm[i] = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (win - 1));

  for (let start = 0; start + win <= y.length; start += hop) {
    const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
    let e = 0;
    for (let i = 0; i < win; i++) {
      const v = y[start + i] * hamm[i];
      re[i] = v; e += v * v;
    }
    fft(re, im);
    const pows = new Float64Array(NFFT / 2 + 1);
    for (let k = 0; k <= NFFT / 2; k++) pows[k] = re[k] * re[k] + im[k] * im[k];
    const logE = new Float32Array(NMEL);
    for (let m = 0; m < NMEL; m++) {
      let s = 0; const row = fb[m];
      for (let k = 0; k <= NFFT / 2; k++) s += row[k] * pows[k];
      logE[m] = Math.log(1e-8 + s);
    }
    const c = new Float32Array(NCEP);
    for (let k = 0; k < NCEP; k++) {
      let s = 0; const row = DCT[k];
      for (let m = 0; m < NMEL; m++) s += row[m] * logE[m];
      c[k] = s;
    }
    frames.push(c);
    energy.push(Math.sqrt(e / win));
  }
  // CMVN on c1..c12
  const n = frames.length;
  const mean = new Float32Array(NCEP), sd = new Float32Array(NCEP);
  for (let k = 1; k < NCEP; k++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += frames[i][k];
    mean[k] = s / n;
    let s2 = 0;
    for (let i = 0; i < n; i++) s2 += (frames[i][k] - mean[k]) ** 2;
    sd[k] = Math.sqrt(s2 / n) || 1;
  }
  const feats = [];
  for (let i = 0; i < n; i++) {
    const v = new Float32Array(NCEP);
    for (let k = 1; k < NCEP; k++) v[k - 1] = (frames[i][k] - mean[k]) / sd[k];
    v[NCEP - 1] = Math.log(1e-6 + energy[i]); // 能量通道（已 CMVN 不了，单独归一）
    feats.push(v);
  }
  // 能量通道标准化
  let em = 0; for (const f of feats) em += f[NCEP - 1];
  em /= feats.length;
  let es = 0; for (const f of feats) es += (f[NCEP - 1] - em) ** 2;
  es = Math.sqrt(es / feats.length) || 1;
  for (const f of feats) f[NCEP - 1] = (f[NCEP - 1] - em) / es;
  return { feats, energy, hopSec: hop / 16000, dim: NCEP, frames: n };
}

function dist(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; }
  return Math.sqrt(s);
}

/* ---------- DTW ---------- */
function dtw(A, B, bandRatio) {
  const n = A.length, m = B.length;
  const band = Math.max(Math.abs(n - m) + 1, Math.ceil(bandRatio * Math.max(n, m)));
  const INF = 1e9;
  let prev = new Float64Array(m + 1).fill(INF), cur = new Float64Array(m + 1).fill(INF);
  prev[0] = 0;
  const back = new Uint8Array((n + 1) * (m + 1)); // 1 diag 2 up 3 left
  for (let i = 1; i <= n; i++) {
    cur.fill(INF); cur[0] = INF;
    const j0 = Math.max(1, i - band), j1 = Math.min(m, i + band);
    for (let j = j0; j <= j1; j++) {
      const d = dist(A[i - 1], B[j - 1]);
      const a = prev[j - 1], b = prev[j], c = cur[j - 1];
      let best = a, dir = 1;
      if (b < best) { best = b; dir = 2; }
      if (c < best) { best = c; dir = 3; }
      cur[j] = d + best;
      back[i * (m + 1) + j] = dir;
    }
    const t = prev; prev = cur; cur = t;
  }
  let total = prev[m];
  // backtrack for path length + matched pairs
  let i = n, j = m, len = 0;
  const pairs = [];
  while (i > 0 && j > 0) {
    pairs.push([i - 1, j - 1]);
    const dir = back[i * (m + 1) + j];
    if (dir === 1) { i--; j--; } else if (dir === 2) { i--; } else { j--; }
    len++;
    if (len > (n + m) * 2) break;
  }
  const dAvg = total / Math.max(1, len);
  return { dAvg, pathLen: len, total, pairs };
}

/* ---------- 参考音（TTS） ---------- */
function refWav(text, voice) {
  ensureTmp();
  const key = crypto.createHash('md5').update(String(text) + '|' + (voice || '')).digest('hex').slice(0, 16);
  const out = path.join(TMP, 'ref_' + key + '.wav');
  if (fs.existsSync(out) && fs.statSync(out).size > 1000) return out;
  const ps = [
    'Add-Type -AssemblyName System.Speech;',
    '$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    voice ? `$s.SelectVoice('${voice}');` : '',
    '$f=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono);',
    `$s.SetOutputToWaveFile('${out.replace(/\\/g, '\\\\')}',$f);`,
    `$s.Speak([string]::Join(' ',(Get-Content -Raw -Encoding UTF8 '${(out + '.txt').replace(/\\/g, '\\\\')}')));`,
    '$s.Dispose()'
  ].join(' ');
  fs.writeFileSync(out + '.txt', String(text).slice(0, 4000), 'utf8');
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'pipe', timeout: 120000 });
  } catch (e) { throw new Error('TTS 失败: ' + String(e.message || e).slice(0, 120)); }
  return out;
}

/* ---------- 评分 ---------- */
// 标定：用 31 条真实 ETS 朗读录音（同一学生、同一批卷子）回归出来的线性映射
//   ets5 ≈ c0 + c1*dAvg + c2*coverage + c3*fluency + c4*|rate-1|
//   样本内 r² = 0.716，最大误差 0.17/5（≈3.4%）
// 注意：这是「像不像这段参考音」的综合估计，它不判内容对错（换一段文本的 TTS 也能得高分），
// 只适合当你自己这一遍的参考值。
const CAL = {
  c0: 1.35, c1: -0.1191, c2: 0.1314, c3: -0.1512, c4: -0.1317,
  d0: 1.55, d1: 4.2
};

function fluencyOf(user, ref, userSec, refSec) {
  const rate = Math.min(userSec, refSec) / Math.max(0.3, Math.max(userSec, refSec));
  // 停顿比例：能量低于均值 20% 的帧占比
  const en = user.energy;
  const sorted = [...en].sort((x, y) => x - y);
  const thr = sorted[Math.floor(sorted.length * 0.6)] * 0.35;
  let pause = 0;
  for (const v of en) if (v < thr) pause++;
  const pauseRatio = pause / en.length;
  const pausePen = Math.min(1, Math.max(0, (pauseRatio - 0.12) / 0.45));
  return { rate, pauseRatio, fluency: 0.55 * rate + 0.45 * (1 - pausePen) };
}

function scoreAcoustic(wavBuf, targetText, opts) {
  const o = opts || {};
  const wav = readWav(wavBuf);
  const userSec = wav.samples.length / wav.sr;
  const U = mfcc(wav.samples, wav.sr);
  const refPath = o.refWav || refWav(targetText, o.voice);
  const refBuf = fs.readFileSync(refPath);
  const rw = readWav(refBuf);
  const refSec = rw.samples.length / rw.sr;
  const R = mfcc(rw.samples, rw.sr);

  const { dAvg, pathLen } = dtw(U.feats, R.feats, o.band || 0.18);
  // 帧级覆盖率：参考帧在用户帧里的最近距离
  let near = 0;
  const mins = [];
  for (let i = 0; i < R.feats.length; i++) {
    let best = 1e9;
    const lo = Math.max(0, Math.floor(i * U.feats.length / R.feats.length) - 200);
    const hi = Math.min(U.feats.length, lo + 400);
    for (let j = lo; j < hi; j++) { const d = dist(R.feats[i], U.feats[j]); if (d < best) best = d; }
    mins.push(best);
    if (best < CAL.d1 * 0.62) near++;
  }
  const coverage = near / Math.max(1, R.feats.length);
  const sim = Math.max(0, Math.min(1, 1 - (dAvg - CAL.d0) / (CAL.d1 - CAL.d0)));
  const fl = fluencyOf(U, R, userSec, refSec);
  const completeness = 0.72 * coverage + 0.28 * Math.min(1, userSec / Math.max(0.4, refSec));
  const rateDev = Math.abs(Math.min(1.6, Math.max(0.3, fl.rate)) - 1);
  const raw = CAL.c0 + CAL.c1 * dAvg + CAL.c2 * coverage + CAL.c3 * fl.fluency + CAL.c4 * rateDev;
  const total = Math.max(0, Math.min(5, raw * 5));   // raw 是 0–1 的拟合值，×5 回到 0–5 分制
  return {
    total: Math.round(total * 100) / 100,
    sim: Math.round(sim * 1000) / 1000,
    dAvg: Math.round(dAvg * 1000) / 1000,
    coverage: Math.round(coverage * 1000) / 1000,
    rate: Math.round(fl.rate * 1000) / 1000,
    rateDev: Math.round(rateDev * 1000) / 1000,
    pauseRatio: Math.round(fl.pauseRatio * 1000) / 1000,
    fluency: Math.round(fl.fluency * 1000) / 1000,
    completeness: Math.round(completeness * 1000) / 1000,
    userSec: Math.round(userSec * 10) / 10,
    refSec: Math.round(refSec * 10) / 10
  };
}

module.exports = { readWav, mfcc, dtw, dist, refWav, scoreAcoustic, CAL };
