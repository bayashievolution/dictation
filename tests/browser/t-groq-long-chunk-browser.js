// Groq で聞き取るときは、かたまりを 2 分半〜3 分にする（v0.24.176）を、本物の Chromium で検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-groq-long-chunk-browser.js
//
// やっさん（2026-12-18）:「Groq は1日の回数の上限（上限 100回・使用 100回）」→「3分」。
// 20 秒ごとに送ると 100 回は録音およそ 25 分で尽きる。Chromium の偽のマイクで 25 秒録って、Groq にまだ 1 回も送っていないことを見る
// （前の版は設定の最長 20 秒で送っていた）。
const { chromium } = require('playwright');
const URL = process.env.URL || 'http://127.0.0.1:8765/';

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({ permissions: ['microphone'] });
  const page = await ctx.newPage();
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  let groqCalls = 0;
  await page.route('**/api.groq.com/**', r => { if (/audio\/transcriptions/.test(r.request().url())) groqCalls++; r.fulfill({ contentType: 'application/json', body: '{"text":"テスト","segments":[]}' }); });
  await page.goto(URL);
  await page.evaluate(() => localStorage.setItem('dictation:settings', JSON.stringify({
    inputMode: 'gemini-audio', transcribeEngine: 'groq', groqEnabled: true, groqApiKey: 'gsk_test', aiEnabled: false,
    geminiLiveDisplay: false, audioKeepRecording: false, audioChunkSec: 12, audioChunkMaxSec: 20 })));
  await page.reload();
  await page.waitForTimeout(800);

  console.log('■ Groq で 25 秒録る（設定の最長は 20 秒）');
  await page.click('#btn-toggle');
  await page.waitForTimeout(25000);
  eq('録音している', await page.evaluate(() => state.isRecording), true);
  eq('まだ Groq に送っていない（3 分ごとに送る）', groqCalls, 0);
  eq('診断ログに区切りの長さが残る', await page.evaluate(() => diagLog.entries.some(e => /Groq なので 150〜180 秒で区切る/.test(e.msg))), true);

  console.log('■ ライブ要約は、かたまりが字になった直後に走らせる（10 分ごとの設定）');
  const ls = await page.evaluate(() => {
    const runs = [];
    window.runLiveSummary = () => { runs.push(1); };
    window.liveSummaryActive = () => true;
    state.settings.liveSummaryMin = 10;
    const out = {};
    const min = 60 * 1000;
    state.liveSummaryLastAt = Date.now() - 11 * min; state.lastChunkConfirmedAt = Date.now() - 1 * min;
    liveSummaryTick(); out.timerWaits = runs.length;              /* 間隔は来たが、次のかたまりを待つ */
    liveSummaryAfterChunk(); out.chunkRuns = runs.length;         /* かたまりが字になったら走る */
    state.liveSummaryLastAt = Date.now() - 9.5 * min;
    liveSummaryAfterChunk(); out.earlyByLessThan1Min = runs.length;   /* 1 分以内に早いだけなら走る */
    state.liveSummaryLastAt = Date.now() - 8 * min;
    liveSummaryAfterChunk(); out.tooEarly = runs.length;          /* 2 分早いなら走らない */
    state.liveSummaryLastAt = Date.now() - 11 * min; state.lastChunkConfirmedAt = Date.now() - 5 * min;
    liveSummaryTick(); out.stuckFallback = runs.length;           /* かたまりが 4 分を超えて字にならないなら時計で走る */
    return out;
  });
  eq('ライブ要約の走るとき', ls, { timerWaits: 0, chunkRuns: 1, earlyByLessThan1Min: 2, tooEarly: 2, stuckFallback: 3 });

  console.log('■ 止めたら、それまでのぶんを送る');
  await page.click('#btn-toggle');
  await page.waitForTimeout(3000);
  eq('止めたときに 1 回だけ送る', groqCalls, 1);

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
