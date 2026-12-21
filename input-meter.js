/**
 * input-meter.js — 入力の確認（スペクトラムアナライザ）を描く (v0.24.181)
 *
 * やっさん（2026-12-21）「音声入力のレベルを見る　これを見るとスペクトラムアナライザが出せるよね　音が本当に入っているか
 * Line入力などをチェックするときにも　アナライザがあると便利」。
 * 見本 https://claude.ai/artifact/HNhbT12oQx6UfwFHFXkfZg で「札の中」を選んでもらった形:
 *   - 設定 → 詳細設定 → 音声入力 の「音声入力デバイス」のすぐ下に、32 本の棒・音量の線・いちばん大きい音（dB）
 *   - 録音中は、右上の「聞き取り中」の札の左に 7 本の小さな棒
 *
 * ここには、音の数字から棒の高さを決めるところと、描くところだけを置く（node の vm でそのまま検査できるように）。
 * マイクをつなぐのは app.js（録音中は無音の検出器の AnalyserNode を借り、録音していないときだけ設定の欄のために開く）。
 *
 * ■ 色
 *   棒の色は、帯ごとの大きさではなく**全体のいちばん大きい音（dBFS）**で決める。赤は本当に割れそうなとき（-3 dBFS より上）、
 *   オレンジは大きめ（-9 dBFS より上）。帯ごとの値で赤くすると、割れていないのに割れているように見える
 *   （画面の言葉の決まり「できないことをできると言わない」）
 */

const METER_LOW_HZ = 60;
const METER_HIGH_HZ = 12000;
const METER_FALL_DB_PER_S = 60;     // 棒はすぐ上がり、1 秒に 60dB ずつ下がる（ちらつかせない）
const METER_PEAK_HOLD_MS = 700;     // 棒の上の小さな線は、少し止まってから下がる
const METER_PEAK_FALL_DB_PER_S = 30;
const METER_HOT_DB = -9;            // これより大きい音（dBFS）はオレンジ
const METER_CLIP_DB = -3;           // これより大きい音（dBFS）は赤

/**
 * 周波数の値（getFloatFrequencyData の dB）を、低い音から高い音まで対数で n 本に分ける。各本はその中のいちばん大きい値
 * @param {Float32Array|number[]} freqDb
 * @param {number} sampleRate
 * @param {number} n
 * @returns {Float32Array}
 */
function meterBands(freqDb, sampleRate, n) {
  const out = new Float32Array(n).fill(-Infinity);
  const bins = freqDb.length;
  const binHz = (sampleRate || 48000) / (bins * 2);
  for (let i = 0; i < n; i++) {
    const f0 = METER_LOW_HZ * Math.pow(METER_HIGH_HZ / METER_LOW_HZ, i / n);
    const f1 = METER_LOW_HZ * Math.pow(METER_HIGH_HZ / METER_LOW_HZ, (i + 1) / n);
    const b0 = Math.max(1, Math.floor(f0 / binHz));
    const b1 = Math.min(bins - 1, Math.max(b0, Math.ceil(f1 / binHz) - 1));
    let m = -Infinity;
    for (let b = b0; b <= b1; b++) { const v = freqDb[b]; if (Number.isFinite(v) && v > m) m = v; }
    out[i] = m;
  }
  return out;
}

/**
 * 棒の高さを動かす（すぐ上がり、ゆっくり下がる。上の小さな線は少し止まってから下がる）
 * @param {{lv: Float32Array, pk: Float32Array, pkAt: Float64Array, t: number}|null} st 前の状態（無ければ作る）
 * @param {Float32Array} bands meterBands の値
 * @param {number} now ミリ秒
 */
function meterStep(st, bands, now) {
  const n = bands.length;
  if (!st || st.lv.length !== n) st = { lv: new Float32Array(n).fill(-120), pk: new Float32Array(n).fill(-120), pkAt: new Float64Array(n), t: now };
  const dt = Math.max(0, Math.min(0.25, (now - st.t) / 1000));
  st.t = now;
  for (let i = 0; i < n; i++) {
    const v = Number.isFinite(bands[i]) ? bands[i] : -120;
    st.lv[i] = v >= st.lv[i] ? v : Math.max(v, st.lv[i] - METER_FALL_DB_PER_S * dt);
    if (st.lv[i] >= st.pk[i]) { st.pk[i] = st.lv[i]; st.pkAt[i] = now; }
    else if (now - st.pkAt[i] > METER_PEAK_HOLD_MS) st.pk[i] = Math.max(st.lv[i], st.pk[i] - METER_PEAK_FALL_DB_PER_S * dt);
  }
  return st;
}

/** 全体のいちばん大きい音（dBFS）から、色の名前（CSS の変数） */
function meterTone(peakDbfs) {
  if (peakDbfs > METER_CLIP_DB) return '--danger';
  if (peakDbfs > METER_HOT_DB) return '--caution';
  return '--accent';
}

/**
 * 右下の一言。音が来ていない・小さい・割れている、のときだけ（説明しすぎない）
 * @param {number} peakDbfs 少しのあいだ止めておいた、いちばん大きい音
 * @param {boolean} hasSignal 音の流れが来ているか（完全なゼロでないか）
 */
function meterWarning(peakDbfs, hasSignal) {
  if (!hasSignal || !(peakDbfs > -90)) return '音が来ていません';
  if (peakDbfs < -45) return '音が小さいです';
  if (peakDbfs > -1) return '大きすぎて割れています';
  return '';
}

/**
 * 棒を描く
 * @param {HTMLCanvasElement} canvas
 * @param {{lv: Float32Array, pk: Float32Array}} st meterStep の状態
 * @param {{floor: number, top: number, gap: number, peaks: boolean, color: string}} o 下の端と上の端の dB・棒のすき間（CSS px）
 */
function drawMeterBars(canvas, st, o) {
  if (!canvas || !st) return;
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const d = window.devicePixelRatio || 1;
  const w = Math.round(r.width * d), h = Math.round(r.height * d);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  const n = st.lv.length, gap = o.gap * d, bw = Math.max(1, (w - gap * (n - 1)) / n);
  const frac = (db) => Math.max(0, Math.min(1, (db - o.floor) / (o.top - o.floor)));
  g.fillStyle = o.color;
  for (let i = 0; i < n; i++) {
    const x = i * (bw + gap);
    const bh = Math.max(1.5 * d, frac(st.lv[i]) * h);
    g.globalAlpha = 0.9;
    g.beginPath();
    if (g.roundRect) g.roundRect(x, h - bh, bw, bh, Math.min(bw / 2, 2 * d)); else g.rect(x, h - bh, bw, bh);
    g.fill();
    if (o.peaks) {
      const ph = frac(st.pk[i]) * h;
      if (ph > bh + 2 * d) { g.globalAlpha = 0.55; g.fillRect(x, h - ph, bw, 1.5 * d); }
    }
  }
  g.globalAlpha = 1;
}

if (typeof window !== 'undefined') {
  window.meterBands = meterBands;
  window.meterStep = meterStep;
  window.meterTone = meterTone;
  window.meterWarning = meterWarning;
  window.drawMeterBars = drawMeterBars;
}
