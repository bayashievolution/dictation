// 文字起こしに失敗したところの送り直し（v0.24.170）を、本物の Chromium で本体を読み込んで検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-resend-failed-browser.js
//
// やっさん（2026-12-18）:「Groq失敗ときの処理中、例えばGeminiの入金をしたりネットが復旧して処理をもとに戻したいときがあるので
// 操作できるようにしてほしい」。見本 https://claude.ai/artifact/1G1DugE2Hek7vkuNR2sVDy
// Groq と Gemini は page.route で差し替え、sendAudioChunkToGemini を直接呼ぶ（録音そのものは始めない）。
// 見ること:
//   - 失敗したところは本文に生のエラーを書かず、Web Speech の字だけ。札（「もう一度」）は本文の字に混ざらない・保存されない
//   - 知らせに、どちらの AI が何で失敗したか（Groq は1時間の音声の上限・Gemini は残高切れ）
//   - 「もう一度」で 1 か所、「もう一度送る」で全部を送り直す（登録が関数の中に入っていないか ── CLAUDE.md「誰がいつ呼ぶか」）
//   - ネットが切れていただけのところは、つながり直したら自動で送り直す
//   - 「元に戻す」で、失敗の小窓で選んだ「この録音のあいだ」の切り替えをやめる
//   - 読み込み直したら（音声はメモリにしか無いので）押せる札も知らせも出さない
const { chromium } = require('playwright');
const URL = process.env.URL || 'http://127.0.0.1:8765/';

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

const ASPH = { error: { message: 'Rate limit reached for model `whisper-large-v3` in organization `org_x` service tier `on_demand` on seconds of audio per hour (ASPH): Limit 7200, Used 7190, Requested 15.', type: 'seconds', code: 'rate_limit_exceeded' } };

async function open(browser, settings) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  const mode = { groq: 'ok', gemini: 'ok' };
  const calls = { groq: 0, gemini: 0 };
  await page.route('**/generativelanguage.googleapis.com/**', async r => {
    if (r.request().method() === 'GET') return r.fulfill({ contentType: 'application/json', body: '{"models":[]}' });
    calls.gemini++;
    if (mode.gemini === '402') return r.fulfill({ status: 402, contentType: 'application/json', body: '{"error":{"code":402,"message":"Your prepayment credits are depleted."}}' });
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ジェミニが聞いた文。' }] }, finishReason: 'STOP' }] }) });
  });
  await page.route('**/api.groq.com/**', async r => {
    if (r.request().method() === 'GET') return r.fulfill({ contentType: 'application/json', body: '{"data":[]}' });
    calls.groq++;
    if (mode.groq === '429') return r.fulfill({ status: 429, headers: { 'retry-after': '1' }, contentType: 'application/json', body: JSON.stringify(ASPH) });
    if (mode.groq === 'net') return r.abort('internetdisconnected');
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ text: 'グロックが聞いた文', segments: [{ text: 'グロックが聞いた文', no_speech_prob: 0.01, avg_logprob: -0.2 }] }) });
  });
  await page.goto(URL);
  await page.evaluate((s) => localStorage.setItem('dictation:settings', JSON.stringify(s)), settings);
  await page.reload();
  await page.evaluate(() => state.sessions.forEach((x) => { delete x.opts; }));
  await page.waitForTimeout(600);
  return { ctx, page, mode, calls };
}
const send = (page, ws) => page.evaluate((ws) => sendAudioChunkToGemini(new Blob(['x'.repeat(2000)], { type: 'audio/webm' }), ws, { startsAtSilence: true, endsAtSilence: true, durationMs: 15000 }), ws);
const paras = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#confirmed .paragraph')).map(p => ({ cls: p.className.replace(/ ph-(?:draft|proc)/g, ''), text: p.textContent.trim(), tag: !!p.querySelector('.fail-tag') })));
const notice = (page) => page.evaluate(() => {
  const vis = (id) => { const el = document.getElementById(id); return !!el && !el.hidden && el.offsetHeight > 0; };
  return { shown: vis('fail-notice'), chunks: vis('fail-row-chunks'), override: vis('fail-row-override'),
    title: document.getElementById('fail-title').textContent, why: document.getElementById('fail-why').textContent,
    what: document.getElementById('fail-override-what').textContent };
});

(async () => {
  const browser = await chromium.launch();
  const base = { inputMode: 'gemini-audio', transcribeEngine: 'groq', groqEnabled: true, groqApiKey: 'gsk_test', apiKey: 'AIza-test', aiEnabled: false, groqFallbackGemini: true, groqFallbackV: 2 };

  console.log('■ Groq は上限・Gemini は残高切れ（実機 2026-12-18）');
  {
    const { ctx, page, mode, calls } = await open(browser, base);
    mode.groq = '429'; mode.gemini = '402';
    await send(page, '評価の観点については');
    await page.waitForTimeout(900);
    const ps = await paras(page);
    eq('本文は Web Speech の字だけ（生のエラーを書かない）', ps.map(p => [p.cls, p.text, p.tag]), [['paragraph audio-failed', '評価の観点については', true]]);
    eq('札は本文の字に入らない（コピー・要約・Notion）', await page.evaluate(() => getConfirmedText()), '評価の観点については');
    eq('札の字は CSS で出す', await page.evaluate(() => [getComputedStyle(document.querySelector('.fail-label'), '::before').content, getComputedStyle(document.querySelector('.mini-retry'), '::after').content]),
      ['"文字起こしに失敗・Web Speech の字です"', '"もう一度"']);
    eq('保存した字に札は入らない', await page.evaluate(() => { snapshotActiveToSession(); const t = getActiveSession().transcript; return [t.includes('fail-tag'), t.includes('audio-failed')]; }), [false, true]);
    const n = await notice(page);
    eq('知らせが出る', [n.shown, n.chunks, n.override], [true, true, false]);
    eq('何か所か', n.title, '文字起こしに失敗したところが 1 か所');
    eq('どちらが何で失敗したか', n.why, 'Groq は1時間の音声の上限（上限 2時間・使用 2時間）・Gemini は残高切れ'  /* v0.24.175: Groq の数字を添える */);
    eq('Groq は上限の返事のあと 1 回だけ試し直した・Gemini に回った', [calls.groq, calls.gemini], [2, 1]);

    // もう 1 か所失敗させて、まず「もう一度」で 1 か所だけ
    await send(page, 'こんな流れで行けば');
    await page.waitForTimeout(900);
    eq('2 か所', (await notice(page)).title, '文字起こしに失敗したところが 2 か所');
    mode.groq = 'ok'; mode.gemini = 'ok';
    await page.click('#confirmed .paragraph:first-child .mini-retry');
    await page.waitForTimeout(900);
    eq('「もう一度」で、そこだけ文字になる', (await paras(page)).map(p => [p.cls, p.text]),
      [['paragraph short-refined', 'グロックが聞いた文'], ['paragraph audio-failed', 'こんな流れで行けば']]);
    eq('知らせの数が減る', (await notice(page)).title, '文字起こしに失敗したところが 1 か所');
    eq('カーソルは本文に置かれない（押したのはボタン）', await page.evaluate(() => document.activeElement === document.getElementById('confirmed')), false);

    await page.click('#btn-fail-resend');
    await page.waitForTimeout(1200);
    eq('「もう一度送る」で残りも文字になる', (await paras(page)).map(p => p.cls), ['paragraph short-refined', 'paragraph short-refined']);
    eq('全部済んだら知らせはしまう', (await notice(page)).shown, false);
    await ctx.close();
  }

  console.log('\n■ ネットが切れていただけなら、つながり直したら自動で');
  {
    const { ctx, page, mode, calls } = await open(browser, { ...base, groqFallbackGemini: false });
    mode.groq = 'net';
    await page.evaluate(() => { state.groqFailAsked = true; });   // 失敗の小窓は t-groq-fail-dialog で見る。ここでは出さない
    await send(page, '');
    await page.waitForTimeout(500);
    eq('Web Speech の字が無ければ、何秒が文字にならなかったかを書く', (await paras(page)).map(p => [p.cls, p.text]), [['paragraph audio-failed', '（この15.0秒は文字にできませんでした）']]);
    eq('理由はネット', (await notice(page)).why, 'Groq はネットにつながりませんでした');
    mode.groq = 'ok';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(2600);
    eq('つながり直したら送り直して文字になる', (await paras(page)).map(p => [p.cls, p.text]), [['paragraph short-refined', 'グロックが聞いた文']]);
    eq('Gemini には回さない（設定どおり）', calls.gemini, 0);
    await ctx.close();
  }

  console.log('\n■ 上限のときは自動で送り直さない');
  {
    const { ctx, page, mode, calls } = await open(browser, { ...base, groqFallbackGemini: false });
    mode.groq = '429';
    await page.evaluate(() => { state.groqFailAsked = true; });
    await send(page, 'あいうえおかきくけこ');
    await page.waitForTimeout(1600);
    const before = calls.groq;
    mode.groq = 'ok';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(2200);
    eq('上限で失敗したところは、つながり直しても送らない', [calls.groq - before, (await paras(page)).map(p => p.cls)], [0, ['paragraph audio-failed']]);
    console.log('\n■ 読み込み直したら');
    await page.evaluate(() => { snapshotActiveToSession(); persistSessions(); });
    await page.reload();
    await page.waitForTimeout(800);
    eq('段落と字は残る・押せる札は出さない（音声はメモリにしか無い）', (await paras(page)).map(p => [p.cls, p.text, p.tag]), [['paragraph audio-failed', 'あいうえおかきくけこ', false]]);
    eq('知らせも出さない', (await notice(page)).shown, false);
    await ctx.close();
  }

  console.log('\n■ 送り直しは、Groq の1分の回数があくのを待つ（v0.24.174）');
  {
    const { ctx, page, mode, calls } = await open(browser, { ...base, groqFallbackGemini: false });
    mode.groq = 'net';
    await page.evaluate(() => { state.groqFailAsked = true; });
    await send(page, 'まってからおくる');
    await page.waitForTimeout(500);
    mode.groq = 'ok';
    await page.evaluate(() => { for (let i = 0; i < 15; i++) usageRecordGroqSend(); });   // 直近 1 分に 16 回（20 − 5 に届いている）
    const before = calls.groq;
    await page.click('#btn-fail-resend');
    await page.waitForTimeout(1500);
    eq('1分の回数が多いあいだは送らない', [calls.groq - before, (await paras(page)).map(p => p.cls)], [0, ['paragraph audio-failed']]);
    eq('待っていることを出す', (await notice(page)).why, 'Groq の1分の回数があくのを待っています');
    await page.evaluate(() => { const u = JSON.parse(localStorage.getItem('dictation:usage')); u.groq.sends = u.groq.sends.map(x => x - 61000); localStorage.setItem('dictation:usage', JSON.stringify(u)); });
    await page.waitForTimeout(1800);
    eq('あいたら送って文字になる', [calls.groq - before, (await paras(page)).map(p => p.cls)], [1, ['paragraph short-refined']]);
    await ctx.close();
  }

  console.log('\n■ 「元に戻す」（失敗の小窓で選んだ、この録音のあいだの切り替え）');
  {
    const { ctx, page } = await open(browser, { ...base, groqFallbackGemini: false });
    await page.evaluate(() => { state.groqOverride = { webSpeech: true, gemini: true }; state.groqFailAsked = true; updateFailNotice(); });
    await page.waitForTimeout(700);
    const n = await notice(page);
    eq('切り替えていることを出す（設定と違うものだけ）', [n.shown, n.chunks, n.override, n.what], [true, false, true, '失敗したら Gemini']);
    await page.click('#btn-fail-restore');
    await page.waitForTimeout(700);
    // v0.24.174: 戻したあとにまた失敗しても、この録音のあいだは小窓で聞き直さない（知らせで見られるので）
    eq('元に戻す: 設定どおり・小窓では聞き直さない', await page.evaluate(() => [state.groqOverride, state.groqFailAsked, groqMayFallBackToGemini()]), [null, true, false]);
    eq('知らせはしまう', (await notice(page)).shown, false);
    await ctx.close();
  }

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
