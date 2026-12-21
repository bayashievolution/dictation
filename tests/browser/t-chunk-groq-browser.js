// Groq で聞き取るときは「チャンク長」「最長待ち時間」を隠して一言出す（v0.24.180）を、本物の Chromium で検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-chunk-groq-browser.js
//
// やっさん（2026-12-21）: 見本 https://claude.ai/artifact/HNhbT12oQx6UfwFHFXkfZg のチャンク「隠して一言」。
// Groq は 2 分半〜3 分ごとに送る（v0.24.176）ので、この 2 つの欄は効かない。
const { chromium } = require('playwright');
const URL = process.env.URL || 'http://127.0.0.1:8765/';

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  await page.route('**/api.groq.com/**', r => r.fulfill({ contentType: 'application/json', body: '{"data":[]}' }));
  await page.route('**/generativelanguage.googleapis.com/**', r => r.fulfill({ contentType: 'application/json', body: '{"models":[]}' }));
  await page.goto(URL);
  await page.evaluate(() => localStorage.setItem('dictation:settings', JSON.stringify({
    inputMode: 'gemini-audio', transcribeEngine: 'groq', groqEnabled: true, groqApiKey: 'gsk_test', geminiEnabled: true, apiKey: 'AIza_test' })));
  await page.reload();
  await page.waitForTimeout(800);
  await page.evaluate(() => { document.getElementById('btn-settings').click(); expandAllSettingsSections(); });
  await page.waitForTimeout(600);
  const look = () => page.evaluate(() => ['chunk-sec-field', 'chunk-max-field', 'groq-chunk-note'].map(id => {
    const n = document.getElementById(id); return !n.hidden && n.getBoundingClientRect().height > 2;
  }));

  console.log('■ Groq で聞き取るとき');
  eq('チャンク長・最長待ち時間は隠れ、一言が出る', await look(), [false, false, true]);
  eq('一言の字', await page.textContent('#groq-chunk-note'), 'Groq で聞き取るときは、2分半〜3分ごとに送信します。');
  eq('「無音の切れ目で送信」は残る', await page.evaluate(() => document.getElementById('input-silence-cut').getBoundingClientRect().height > 0), true);

  console.log('■ Gemini で聞き取るように変えると、もとに戻る');
  await page.evaluate(() => { aiPickWorking.stt = 'gemini'; renderAiTable(); });
  await page.waitForTimeout(900);
  eq('チャンク長・最長待ち時間が出て、一言は消える', await look(), [true, true, false]);

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
