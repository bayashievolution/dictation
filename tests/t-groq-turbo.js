// large-v3 の 1 日の枠を使い切ったら turbo で送る（v0.24.177）を、groq.js の実物のまま検査する。
//
// やっさん（2026-12-18）:「Groq は1日の回数の上限（上限 100回・使用 100回）」→「Turbo切り替えを入れる」。
// Groq の無料枠はモデルごと。使い切ったことを覚えておかないと、毎回 large-v3 に断られてから turbo に送ることになる。
const fs = require('fs'), path = require('path'), vm = require('vm');
const SRC = path.resolve(process.env.SRC || __dirname + '/../');
const file = path.join(SRC, 'groq.js');

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

const store = {};
const sent = [];
let answer = () => ({ status: 200, body: '{"text":"こんにちは","segments":[{"text":"こんにちは","no_speech_prob":0.01,"avg_logprob":-0.1}]}' });
class FormData { constructor() { this.f = {}; } append(k, v) { this.f[k] = v; } }
const ctx = {
  Math, String, Number, Array, JSON, Date, Promise, setTimeout, console,
  window: {},
  FormData,
  localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  fetch: async (url, opts) => {
    sent.push(opts.body.f.model);
    const a = answer(opts.body.f.model);
    return {
      ok: a.status === 200, status: a.status,
      headers: { get: () => null, forEach: () => {} },
      text: async () => a.body, json: async () => JSON.parse(a.body),
    };
  },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
const blob = { size: 1000, type: 'audio/webm' };
const send = () => ctx.transcribeAudioWithGroq({ apiKey: 'k', audioBlob: blob, durationSec: 180 });
const RPD = 'Rate limit reached for model `whisper-large-v3` on requests per day (RPD): Limit 100, Used 100, Requested 1. Please try again in 7m12.5s.';

(async () => {
  if (typeof ctx.groqModelsToTry !== 'function') { console.log('✕ groqModelsToTry が無い'); process.exit(1); }

  console.log('■ ふだんは large-v3');
  eq('large-v3 で送る', await send(), 'こんにちは');
  eq('送ったモデル', sent.splice(0), ['whisper-large-v3']);

  console.log('■ large-v3 の 1 日の枠を使い切ったら turbo');
  answer = m => m === 'whisper-large-v3' ? { status: 429, body: RPD } : { status: 200, body: '{"text":"ターボ","segments":[{"text":"ターボ","no_speech_prob":0.01,"avg_logprob":-0.1}]}' };
  eq('turbo の字が返る', await send(), 'ターボ');
  eq('large-v3 に断られて turbo へ', sent.splice(0), ['whisper-large-v3', 'whisper-large-v3-turbo']);
  const until = JSON.parse(store['dictation:groqExhausted'])['whisper-large-v3'] - Date.now();
  eq('「try again in 7m12.5s」まで使わない', until > 431000 && until <= 432500, true);
  eq('次からは large-v3 に送らない', (await send(), sent.splice(0)), ['whisper-large-v3-turbo']);

  console.log('■ 戻る時刻を過ぎたら large-v3 に戻る');
  store['dictation:groqExhausted'] = JSON.stringify({ 'whisper-large-v3': Date.now() - 1000 });
  answer = () => ({ status: 200, body: '{"text":"もどった","segments":[]}' });
  eq('large-v3 で送る', (await send(), sent.splice(0)), ['whisper-large-v3']);

  console.log('■ 両方使い切ったら、先に戻るほうから試して、だめなら断りを返す');
  store['dictation:groqExhausted'] = JSON.stringify({ 'whisper-large-v3': Date.now() + 9e6, 'whisper-large-v3-turbo': Date.now() + 1e6 });
  answer = () => ({ status: 429, body: RPD });
  let err = null;
  try { await send(); } catch (e) { err = e; }
  eq('断りの 429 を返す（知らせに上限と使用が出る）', err && err.status, 429);
  eq('turbo から試す', sent.splice(0), ['whisper-large-v3-turbo', 'whisper-large-v3']);

  console.log('■ 429 以外は turbo に回さない');
  store['dictation:groqExhausted'] = '{}';
  answer = () => ({ status: 401, body: 'invalid key' });
  err = null;
  try { await send(); } catch (e) { err = e; }
  eq('キーの誤りはそのまま返す', [err && err.status, sent.splice(0)], [401, ['whisper-large-v3']]);

  console.log('■ 戻る時刻の読み取り');
  const t0 = 1e12;
  eq('1h2m3s', ctx.groqExhaustedUntilFrom('Please try again in 1h2m3s.', t0) - t0, 3723000);
  eq('読めなければ 1 時間', ctx.groqExhaustedUntilFrom('???', t0) - t0, 3600000);

  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
