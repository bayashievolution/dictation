/**
 * groq.js — Groq の Whisper で音声を文字にする (v0.24.83 予定・2026-11-09)
 *
 * ■ なぜ足したか
 *   講義の Gemini 代の大半は音声の文字起こし（TODO「トークン削減」）。Groq の Whisper は無料枠
 *   （1 分 20 回・1 時間 7,200 秒・1 日 28,800 秒）で講義 1 コマが収まる。
 *   比較ページ（stt-compare.html）の実機 1 回目で、3m 離れた普通の声を Gemini と同じくらい聞き取り、
 *   倍以上速かった（Groq 0.9 秒 / Gemini 2.1 秒）。
 *
 * ■ Gemini と違うところ
 *   - **整形をしない**（句読点・改行・フィラー削除なし）。呼び出し側がライブ整形に回す
 *   - 雑音だけの区間で「ご視聴ありがとうございました」のような文を作ることがある。
 *     Whisper 本家が「文字にしない」判断に使う目安（話していない確率 0.6 超・自信 -1 未満）に当たる
 *     部分は落として、診断ログに残す。本家の文字起こしはこれを自分で落とすが、API の返事には残っているため
 *
 * Gemini は消さない（足し算）。Groq で失敗したときに Gemini に回すかは呼び出し側（app.js）が決める。
 */

const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_DEFAULT_MODEL = 'whisper-large-v3';   // 比較ページの実機 1 回目はこれ。turbo は日本語を未比較（v0.24.177 から、large-v3 の枠を使い切ったときだけ使う）

/**
 * Whisper の prompt を作る
 * prompt は「この音声の直前に書かれていた文」として扱われ、表記や語の選び方が寄る（固有名詞に効く）。
 * 上限 224 トークン。日本語は 1 字 1 トークン前後なので字数で抑える。語を先に、残りを直前の文の末尾に。
 */
function groqWhisperPrompt(terms, prevText, maxChars = 150) {
  const t = String(terms || '').replace(/\s+/g, ' ').trim();
  const head = t ? ('語: ' + t).slice(0, Math.floor(maxChars * 0.6)) : '';
  const room = maxChars - head.length - (head ? 1 : 0);
  const prev = String(prevText || '').replace(/\s+/g, ' ').trim();
  const tail = room > 0 ? prev.slice(-room) : '';
  return [head, tail].filter(Boolean).join('\n');
}

/**
 * 無音のときに Whisper が作りがちな決まり文句 (v0.24.127)
 * 実機 2026-11-11: 何もしゃべっていないかたまりで「ご視聴ありがとうございました」が出た（やっさん）。
 * 話していない確率（no_speech_prob）は低めに付くことがあり、v0.24.83 の目安（0.6 超かつ自信 -1 未満）では落ちなかった。
 * Whisper が動画の字幕を学習していて、無音の終わりに字幕の締めの文を書く、というよく知られた癖。
 * 入れるのは講義・会議でまず言わないものだけ。「ご清聴ありがとうございました」は発表の締めで本当に言うので入れない。
 */
const GROQ_SILENCE_PHRASES = [
  /^(最後まで)?ご視聴(いただき|頂き)?(まことに|誠に|本当に)?ありがとうございま(した|す)$/,
  /^チャンネル登録(と高評価)?(を|も)?(よろしく)?お願いします$/,
  /^チャンネル登録よろしくお願いします$/,
  /^(次回|次の動画)もお楽しみに$/,
  /^(では|それでは)?また(次回|次の動画)(で|でお会いしましょう)?$/,
  /^字幕(作成|制作|提供)(者)?.*$/,
];

/**
 * 無音のときに出る、相づちだけの短い返事 (v0.24.130)
 * 実機 2026-11-11: 無音のあいだに「はい、どうぞ。」「はい。」「はい。」「はい。」と出た（やっさん）。
 * 前の版で再現すると、**1 つのかたまりの中で** Whisper が相づちを繰り返していた（segments が 4 つ）。全体では「どうぞ」が入るので、
 * app.js の isFillerOnly（相づちだけのかたまりが続いたら 2 つ目から出さない）にも当たらず、整形で行が分かれて 4 行になった。
 *   - 無音だったらしい（quiet）ときは、相づちだけの部分を落とす
 *   - 声があるときも、同じ相づちが続けて繰り返された分は 1 つにする（Whisper の繰り返しの癖。本当の返事は 1 回残る）
 */
const GROQ_QUIET_FILLER = /^(はい|はーい|ええ|うん|どうぞ)+$/;

/** 決まり文句だけでできているか（句読点・空白・「!」は見ない。いくつか続いていても同じ） */
function isGroqSilencePhrase(text) {
  const parts = String(text || '').split(/[。．.！!？?\n]+/).map((x) => x.replace(/[\s、,・「」『』"'“”]/g, '')).filter(Boolean);
  return parts.length > 0 && parts.every((p) => GROQ_SILENCE_PHRASES.some((re) => re.test(p)));
}

/** 相づちだけか（句読点・空白は見ない） */
function isGroqQuietFiller(text) {
  const t = String(text || '').replace(/[\s、。，．,.!！?？…・ー〜~「」]/g, '');
  return !!t && GROQ_QUIET_FILLER.test(t);
}

/**
 * verbose_json の返事から、残す文と落とす文を分ける
 * @param {object} data
 * @param {{quiet?: boolean}} [opts] quiet: このかたまりは無音だったらしい（音の大きさの検出・Web Speech が何も聞き取らなかった）。
 *   そのときは決まり文句だけの部分を、話していない確率に関係なく落とす。
 *   無音でないときも、話していない確率が 0.3 を超える決まり文句は落とす（本当に言ったなら、確率はほぼ 0 になる）
 * @returns {{text: string, dropped: string[]}}
 */
function groqPickText(data, opts = {}) {
  const quiet = !!(opts && opts.quiet);
  const segs = data && Array.isArray(data.segments) ? data.segments : null;
  if (!segs) {
    const t = String((data && data.text) || '').trim();
    if (quiet && (isGroqSilencePhrase(t) || isGroqQuietFiller(t))) return { text: '', dropped: [t] };
    return { text: t, dropped: [] };
  }
  const kept = [], dropped = [];
  for (const s of segs) {
    const t = String(s.text || '').trim();
    if (!t) continue;
    if (s.no_speech_prob > 0.6 && s.avg_logprob < -1) dropped.push(t);
    else if (isGroqSilencePhrase(t) && (quiet || s.no_speech_prob > 0.3)) dropped.push(t);
    else if (quiet && isGroqQuietFiller(t)) dropped.push(t);   // v0.24.130
    else if (isGroqQuietFiller(t) && kept.length && isGroqQuietFiller(kept[kept.length - 1])) dropped.push(t);   // v0.24.130: 相づちの繰り返し
    else kept.push(t);
  }
  return { text: kept.join(' ').trim(), dropped };
}

/**
 * 同じ文が 3 回以上つづけて出たら 1 つにする (v0.24.166)
 * 実機 2026-12-14（やっさん）:「次に、地域の環境整備を進めていくことです。」が 4 行つづいた。実際には 1 回しか言っていない。
 * Whisper（と、音声を聞く AI 全般）は、言葉がとぎれたところで直前の文を写しつづける癖がある。
 * 人が本当にくり返すこともあるので、見分けはこう決めた:
 *   - 15〜20 秒ほどのかたまりの中で、**まったく同じ文**を 3 回以上つづけて言うことは、講義・会議ではまず無い → 1 つにする
 *   - 2 回は残す（「大事なので 2 回言います」・言い直しは本当にある。落とすと言ったことが消える）
 *   - 短い文（句読点を除いて 6 字未満。「はい。」「そうですね。」）は見ない。相づちの扱いは groqPickText と isFillerOnly にまかせる
 *   - 句読点・空白の違いは同じとみる（AI が句読点だけ変えて写すことがある）
 * 1 字でも言葉が違う文（「3つ目は、〜」と「次に、〜」）は別の文として残す。言い直しかもしれないため
 * @returns {{text: string, removed: number}}
 */
function collapseRepeatedSentences(text, minRun = 3) {
  const src = String(text || '');
  const parts = src.match(/[^。！？!?\n]+[。！？!?]*\n?|\n/g);
  if (!parts) return { text: src, removed: 0 };
  const key = repeatKey, shape = repeatShape;
  const out = [];
  let removed = 0;
  for (let i = 0; i < parts.length;) {
    const k = key(parts[i]), sh = shape(parts[i]);
    let j = i + 1;
    if (k.length >= 6) while (j < parts.length && key(parts[j]) === k) j++;
    // v0.24.169: 数だけ違う文（「質問者18人」「質問者19人」「質問者19人」）。数が 1 ずつ増えていく並び（数を数えている）なら本物として残す
    if (j - i < minRun && sh.includes('#') && sh.length >= 4) {
      let jj = i + 1;
      while (jj < parts.length && shape(parts[jj]) === sh) jj++;
      if (jj - i >= minRun && !isCountingUp(parts.slice(i, jj))) j = jj;
    }
    if (j - i >= minRun) { out.push(collapseNumberList(parts[i]).text); removed += j - i - 1; }
    else for (let x = i; x < j; x++) { const c = collapseNumberList(parts[x]); out.push(c.text); removed += c.removed; }
    i = j;
  }
  return { text: removed ? out.join('').replace(/\n{3,}/g, '\n\n') : src, removed };
}

/** 句読点・空白を除いた字（同じ文かを見る） */
function repeatKey(x) { return String(x || '').replace(/[\s、。，．,.!！?？「」『』・…]/g, ''); }
/** さらに数を # にした形（数だけ違う文を同じとみる）。全角の数字も */
function repeatShape(x) { return repeatKey(x).replace(/[0-9０-９]+/g, '#'); }
/** 文の中の数が、1 ずつ増えていく並びか（「1組、2組、3組」は本当に数えている） */
function isCountingUp(items) {
  const nums = items.map((t) => { const m = /[0-9０-９]+/.exec(String(t).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))); return m ? Number(m[0]) : NaN; });
  return nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
}
/**
 * 1 つの文の中で、数だけ違う語が 5 つ以上「、」で並んだら、最初の 1 つにする (v0.24.169)
 * 実機 2026-12-14（やっさん）:「質問者1人、質問者9人、質問者10人、質問者16人、…」が 19 個。実際には言っていない。
 * 数が 1 ずつ増えていく並び（「1組、2組、3組、4組、5組」）は、本当に数えているので残す
 */
function collapseNumberList(part) {
  const m = /^(.*?)([。！？!?]*\n?)$/s.exec(String(part));
  const body = m[1], tail = m[2];
  const items = body.split(/[、,，]/);
  if (items.length < 5) return { text: part, removed: 0 };
  const sh = repeatShape(items[0]);
  if (!sh.includes('#') || sh.length < 3 || !items.every((t) => repeatShape(t) === sh) || isCountingUp(items)) return { text: part, removed: 0 };
  return { text: items[0].trim() + tail, removed: items.length - 1 };
}

/**
 * かたまりをまたいだくり返しか (v0.24.169)
 * 実機 2026-12-14: 「質問者18人」「質問者19人」「質問者19人」が、別々のかたまりとして 1 行ずつ出た。
 * AI には直前の字を手がかりに渡しているので、作り話が出ると次のかたまりもそれを写しやすい。
 * 新しいかたまりが 1 種類の文だけで、直前の記録の最後の 2 文も同じ形（数の違いは見ない）なら、3 回目として出さない。
 * 2 回目までは出す（本当に言い直すことがある）
 */
function isRepeatLoopChunk(text, prevTail) {
  const mine = (String(text || '').match(/[^。！？!?\n]+/g) || []).map(repeatShape).filter(Boolean);
  if (!mine.length || mine.some((x) => x !== mine[0]) || mine[0].length < 4) return false;
  if (!mine[0].includes('#') && mine[0].length < 6) return false;
  const prev = (String(prevTail || '').match(/[^。！？!?\n]+/g) || []).map(repeatShape).filter(Boolean);
  return prev.length >= 2 && prev[prev.length - 1] === mine[0] && prev[prev.length - 2] === mine[0];
}

/**
 * @param {object} args
 * @param {string} args.apiKey
 * @param {Blob}   args.audioBlob   本体の録音のかたまり（webm/opus のまま送れる）
 * @param {object} [args.sessionContext]  buildContextBlock と同じ形。terms だけ使う
 * @param {string} [args.contextHint]     直前の文字起こし
 * @param {boolean} [args.quiet]         無音だったらしい（決まり文句を落とす。groqPickText）
 * @returns {Promise<string>}
 */
async function transcribeAudioWithGroq({ apiKey, audioBlob, sessionContext, contextHint, model, durationSec, quiet = false }) {
  if (!apiKey) throw new Error('Groq の API キーが設定されていません');
  if (!audioBlob || audioBlob.size === 0) return '';
  const prompt = groqWhisperPrompt(sessionContext && sessionContext.terms, contextHint);
  const ext = /wav/.test(audioBlob.type) ? 'wav' : /ogg/.test(audioBlob.type) ? 'ogg' : 'webm';

  // v0.24.177: large-v3 の 1 日の枠を使い切ったら turbo で送る（Groq の無料枠はモデルごと。groqModelsToTry）
  let lastErr = null;
  for (const m of groqModelsToTry(model || GROQ_DEFAULT_MODEL)) {
    try {
      return await groqTranscribeOnce({ apiKey, audioBlob, ext, prompt, model: m, durationSec, quiet });
    } catch (e) {
      lastErr = e;
      if (e.status !== 429) throw e;
      const until = groqExhaustedUntilFrom(e.message);
      groqMarkExhausted(m, until);
      if (window.diagLog) window.diagLog.info(`Groq の ${m} の枠を使い切りました（${new Date(until).toLocaleTimeString()} まで使わない）`);
    }
  }
  throw lastErr || new Error('Groq の回数の上限に当たり続けました');
}

/** 1 つのモデルで送る。1 分の回数の上限（RPM）だけは 1 回待って試し直す（ほかの 429 は呼び出し側が別のモデルに回す） */
async function groqTranscribeOnce({ apiKey, audioBlob, ext, prompt, model, durationSec, quiet }) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const fd = new FormData();
    fd.append('file', audioBlob, 'chunk.' + ext);
    fd.append('model', model);
    fd.append('language', 'ja');
    fd.append('temperature', '0');
    fd.append('response_format', 'verbose_json');
    if (prompt) fd.append('prompt', prompt);
    if (typeof usageRecordGroqSend === 'function') usageRecordGroqSend();   // v0.24.172: 1 分の回数（断られた返事も数える）
    const res = await fetch(GROQ_TRANSCRIBE_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey },
      body: fd,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      // v0.24.175: 429 の本文の「Limit 7200, Used 7195」は 200 字より後ろにあることがあるので、長めに残す（describeAiFailure が上限と使った量を出す）
      const err = new Error(`Groq エラー (${res.status}): ${body.slice(0, res.status === 429 ? 500 : 200)}`);
      err.status = res.status;
      // 1 分の回数だけは待てば戻る。録音中なので長くは待たない（次のかたまりが来る）
      if (res.status === 429 && attempt === 0 && /requests per minute|\(RPM\)/i.test(body)) {
        const ra = Number(res.headers.get('retry-after')) || 5;
        if (window.diagLog) window.diagLog.info(`Groq の1分の回数の上限に当たったので ${Math.min(ra, 15)} 秒待って試し直します`);
        await new Promise(r => setTimeout(r, Math.min(ra, 15) * 1000));
        continue;
      }
      throw err;
    }
    // v0.24.104: 無料枠の残りを数える（usage.js）。長さが分からなければ大きさから見積もる（本体の録音は 64kbps）
    if (typeof usageRecordGroq === 'function') {
      const headers = {};
      res.headers.forEach((v, k) => { if (/^x-ratelimit-/i.test(k)) headers[k.toLowerCase()] = v; });
      usageRecordGroq(durationSec || (audioBlob.size * 8 / 64000), headers, model);   // v0.24.179: モデルごとにも数える
    }
    const picked = groqPickText(await res.json(), { quiet });
    if (picked.dropped.length && window.diagLog) {
      window.diagLog.info(`Groq: 話していない見込みの部分を落としました（${picked.dropped.join(' / ').slice(0, 80)}）`);
    }
    return picked.text;
  }
  throw new Error('Groq の回数の上限に当たり続けました');
}

/*
 * v0.24.177: モデルの枠を使い切ったことを覚えておく（やっさん「Turbo切り替えを入れる」）。
 * 2026-12 に Groq の無料枠が 1日 100 回に減った。枠はモデルごとなので、large-v3 を使い切ったら turbo で送る。
 * 覚えておかないと、使い切ったあとも毎回 large-v3 に 1 回断られてから turbo に送ることになり、1 分の回数を倍使う。
 * 新しい保存キー（dictation:groqExhausted）。いつまで使わないかは Groq の「Please try again in 1h2m3s」から。読めなければ 1 時間
 */
const GROQ_TURBO_MODEL = 'whisper-large-v3-turbo';
const GROQ_EXHAUSTED_KEY = 'dictation:groqExhausted';

function groqExhaustedLoad() {
  try { return JSON.parse(localStorage.getItem(GROQ_EXHAUSTED_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function groqMarkExhausted(model, until) {
  try {
    const m = groqExhaustedLoad();
    m[model] = until;
    localStorage.setItem(GROQ_EXHAUSTED_KEY, JSON.stringify(m));
  } catch (_) {}
}
/** 試す順のモデル。使い切っていないものを先に。全部使い切っていたら、いちばん早く戻るものから試す（Groq が先に戻していることもある） */
function groqModelsToTry(primary, now = Date.now(), exhausted = groqExhaustedLoad()) {
  const all = [primary, ...(primary === GROQ_TURBO_MODEL ? [] : [GROQ_TURBO_MODEL])];
  const open = all.filter(m => !(exhausted[m] > now));
  if (open.length) return open;
  return all.slice().sort((a, b) => (exhausted[a] || 0) - (exhausted[b] || 0));
}
/** 429 の本文の「Please try again in 1h2m3.5s」から、使えるようになる時刻。読めなければ 1 時間後 */
function groqExhaustedUntilFrom(msg, now = Date.now()) {
  const m = String(msg || '').match(/try again in\s+((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i);
  if (m && m[1]) {
    const h = +(m[1].match(/(\d+)h/) || [0, 0])[1];
    const mi = +(m[1].match(/(\d+)m(?!s)/) || [0, 0])[1];
    const se = +(m[1].match(/([\d.]+)s/) || [0, 0])[1];
    const ms = ((h * 60 + mi) * 60 + se) * 1000;
    if (ms > 0) return now + ms;
  }
  return now + 60 * 60 * 1000;
}
window.groqModelsToTry = groqModelsToTry;

window.transcribeAudioWithGroq = transcribeAudioWithGroq;

/**
 * Groq の API キーを確かめる (v0.24.157)
 * 「使えるモデルの一覧」をもらうだけ。文字起こしはしないので、無料枠（音声の時間・回数）は減らない。
 * 前は確かめておらず、使ってみるまでキーが正しいか分からなかった
 * @returns {Promise<{kind: 'ok'|'badkey'|'net', detail?: string}>}
 */
async function groqCheckKey(apiKey) {
  if (!apiKey) return { kind: 'badkey', detail: 'キーが空です' };
  let res;
  try {
    res = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${apiKey}` } });
  } catch (e) {
    return { kind: 'net', detail: String(e && e.message || e) };
  }
  if (res.ok) return { kind: 'ok' };
  const body = await res.text().catch(() => '');
  if (res.status === 401 || res.status === 403) return { kind: 'badkey', detail: `${res.status} ${body.slice(0, 160)}` };
  return { kind: 'net', detail: `${res.status} ${body.slice(0, 160)}` };
}

/**
 * 文字起こしの失敗を、画面に出す短い言葉にする (v0.24.170)
 *
 * やっさん（2026-12-18）:「[Groq 失敗・Web Speech の結果です: Gemini API エラー (402): { "error": { ]」「Geminiも失敗してる？」。
 * 前は生のエラーの頭 40 字を本文に書いていたので、どちらの AI が何で失敗したか分からなかった（Gemini の失敗が Groq の失敗に見えた）。
 * 知らせ（失敗したところの送り直し）の 2 行目に「Groq は無料枠の上限・Gemini は残高切れ」のように出す。
 *
 * kind は送り直しの決め手: 'net' だけはネットがつながり直したら自動で送り直す。
 * 上限（429）・残高（402）・キー（401/403）は、待つ・入金する・キーを直すのがやっさんの側なので、ボタンで送り直す。
 *
 * 429 の中身は Groq の返事の字で見分ける（実物: "Rate limit reached for model `whisper-large-v3` ... on seconds of audio per hour (ASPH)"）。
 * 見分けられなければ「無料枠の上限」とだけ言う（どの上限か言い切らない）。
 * @returns {{ engine: string, kind: 'net'|'limit'|'credit'|'key'|'server'|'other', text: string }}
 */
function describeAiFailure(e, engineHint = '') {
  const msg = String((e && e.message) || e || '');
  const status = Number(e && e.status) || Number((msg.match(/\((\d{3})\)/) || [])[1]) || 0;
  const engine = /^Gemini/.test(msg) ? 'Gemini' : /^Groq/.test(msg) ? 'Groq' : (engineHint || 'AI');
  let kind = 'other', why = 'うまくいきませんでした';
  if (!status && /failed to fetch|networkerror|network error|load failed|err_internet|err_network/i.test(msg)) {
    kind = 'net'; why = 'ネットにつながりませんでした';
  } else if (status === 402) {
    kind = 'credit'; why = '残高切れ';
  } else if (status === 429 || /回数の上限に当たり続けました/.test(msg)) {
    kind = 'limit';
    if (engine === 'Groq') {
      why = /audio per hour|\(ASPH\)/i.test(msg) ? '1時間の音声の上限'
        : /audio per day|\(ASD\)/i.test(msg) ? '1日の音声の上限'
        : /requests per minute|\(RPM\)/i.test(msg) ? '1分の回数の上限'
        : /requests per day|\(RPD\)/i.test(msg) ? '1日の回数の上限'
        : '無料枠の上限';
      // v0.24.175: Groq が返した上限と使った量を添える（やっさん「これまで問題なくできてたのに、数日前からだよ？」）。
      // 上限の数字は Groq の返事そのもの。こちらで決めた 8 時間（GROQ_FREE）と食い違えば、Groq が無料枠を変えたと分かる
      const m = msg.match(/Limit\s+(\d+),\s*Used\s+(\d+)/i);
      if (m) {
        const audio = /audio per (hour|day)|\((ASPH|ASD)\)/i.test(msg);
        const fmt = (n) => {
          if (!audio) return `${n}回`;
          const min = Math.round(n / 60), h = Math.floor(min / 60), mm = min % 60;
          return h ? (mm ? `${h}時間${mm}分` : `${h}時間`) : `${mm}分`;
        };
        why += `（上限 ${fmt(+m[1])}・使用 ${fmt(+m[2])}）`;
      }
    } else {
      why = '回数の上限';
    }
  } else if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID/i.test(msg)) {
    kind = 'key'; why = 'キーが正しくありません';
  } else if (status >= 500) {
    kind = 'server'; why = '向こうの不具合';
  }
  return { engine, kind, text: `${engine} は${why}` };
}
window.describeAiFailure = describeAiFailure;
