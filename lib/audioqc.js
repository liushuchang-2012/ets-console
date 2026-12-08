// 录音体检：只描述"这条录音本身有没有毛病"，不参与打分
// 能用可靠方法测的才报：电平 / 削波 / 齿音带宽 / 语音占比。
// 不做"断音"判定——停顿与丢帧在波形上无法可靠区分，宁可不说也不误报。
const A = require('./acoustic.js');

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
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
        const nc = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nc;
      }
    }
  }
}

function qc(buf) {
  const w = A.readWav(buf);
  const x = w.samples, sr = w.sr, n = x.length;
  if (!n) return { ok: false, error: '空录音' };

  let peak = 0, sum = 0, dc = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.abs(x[i]);
    if (v > peak) peak = v;
    sum += x[i] * x[i];
    dc += x[i];
  }
  const peakDb = 20 * Math.log10(peak + 1e-9);
  const rmsDb = 10 * Math.log10(sum / n + 1e-12);

  // 削波：连续 >=3 个样本贴顶
  let clipRuns = 0, run = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(x[i]) >= 0.985) { run++; } else { if (run >= 3) clipRuns++; run = 0; }
  }
  if (run >= 3) clipRuns++;

  // 10ms 帧能量
  const hop = Math.round(sr * 0.01);
  const rms = [];
  for (let i = 0; i + hop <= n; i += hop) {
    let e = 0;
    for (let k = 0; k < hop; k++) e += x[i + k] * x[i + k];
    rms.push(Math.sqrt(e / hop));
  }
  const pk = Math.max.apply(null, rms) || 1;
  const thr = pk * 0.06;
  let voiced = 0, longest = 0, gapRun = 0;
  for (let i = 0; i < rms.length; i++) {
    if (rms[i] > thr) { voiced++; gapRun = 0; } else { gapRun++; if (gapRun * 10 > longest) longest = gapRun * 10; }
  }
  const voiceRatio = rms.length ? voiced / rms.length : 0;

  // 高频带宽：有声帧 3k 以上能量占比 + 85% 能量滚降点
  const N = 512;
  const hfArr = [], rollArr = [];
  const stride = Math.max(1, Math.floor(rms.length / 300));
  for (let f = 0; f < rms.length && rollArr.length < 300; f += stride) {
    if (rms[f] <= thr) continue;
    const off = f * hop;
    if (off + N > n) break;
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let k = 0; k < N; k++) re[k] = x[off + k] * (0.5 - 0.5 * Math.cos(2 * Math.PI * k / (N - 1)));
    fft(re, im);
    let tot = 0, hi = 0;
    const ps = [];
    for (let k = 1; k < N / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      ps.push(p); tot += p;
      if (k * sr / N >= 3000) hi += p;
    }
    if (tot <= 0) continue;
    let acc = 0, r = 0;
    for (let k = 0; k < ps.length; k++) { acc += ps[k]; if (acc >= tot * 0.85) { r = (k + 1) * sr / N; break; } }
    hfArr.push(hi / tot); rollArr.push(r);
  }
  const med = (a) => { if (!a.length) return 0; const s = a.slice().sort((p, q) => p - q); return s[s.length >> 1]; };
  const hf = med(hfArr), rolloff = Math.round(med(rollArr));
  const sec = n / sr;

  const flags = [];
  if (clipRuns > 0) flags.push({ lv: 'bad', text: '有 ' + clipRuns + ' 处削波（音量顶红）：离麦远一点，或把系统麦克风增益调低' });
  else if (peakDb > -1.5) flags.push({ lv: 'warn', text: '音量已经贴顶（' + peakDb.toFixed(1) + ' dB），再大就会失真' });
  if (rmsDb < -30) flags.push({ lv: 'warn', text: '整体偏小声（' + rmsDb.toFixed(1) + ' dB）：靠近到 10 cm 或提高输入音量' });
  if (hf > 0 && hf < 0.0005) flags.push({ lv: 'warn', text: '齿音很弱（/s/ /θ/ /ʃ/ 容易被判错）：改用有线耳麦，关掉系统「音频增强 / 降噪 / 自动增益」' });
  if (sec < 3) flags.push({ lv: 'warn', text: '只录了 ' + sec.toFixed(1) + ' 秒，太短' });
  else if (voiceRatio < 0.45) flags.push({ lv: 'warn', text: '有声部分只占 ' + Math.round(voiceRatio * 100) + '%，停顿偏多：读连贯一点，别一个字一个字蹦' });

  return {
    ok: true, sec: +sec.toFixed(1),
    peakDb: +peakDb.toFixed(1), rmsDb: +rmsDb.toFixed(1), dcOffset: +(dc / n).toFixed(5),
    clipRuns, voiceRatio: +voiceRatio.toFixed(2), longestPauseMs: longest,
    hf: +hf.toFixed(4), rolloff,
    flags,
  };
}

module.exports = { qc };
