// AI で聞き取るときの「長い無音」の小窓は、マイクの音で判断する（v0.24.178）を、本物の Chromium で検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-long-silence-ai-browser.js
//
// やっさん（2026-12-21）:「小さい音声でWebSpeechで聞き取れない時間が続いた場合なのか、無音ですのモーダルが出てしまう
// AIでの聞き取りを選んでいる時は違う判断がいるのでは」。
// 前はかたまりを送るたびに小窓の時計を戻していた。Groq のかたまりが 3 分になり、小窓の秒数より長くなって出るようになった。
// Chromium の偽のマイク（ピッピッと鳴り続ける）なら出ない・音の無いマイクなら出る、を見る。秒数は 6 秒にして試す。
const { chromium } = require('playwright');
const URL = process.env.URL || 'http://127.0.0.1:8765/';

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

async function run(browser, silent) {
  const ctx = await browser.newContext({ permissions: ['microphone'] });
  const page = await ctx.newPage();
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  await page.route('**/api.groq.com/**', r => r.fulfill({ contentType: 'application/json', body: '{"text":"","segments":[]}' }));
  await page.goto(URL);
  await page.evaluate(() => localStorage.setItem('dictation:settings', JSON.stringify({
    inputMode: 'gemini-audio', transcribeEngine: 'groq', groqEnabled: true, groqApiKey: 'gsk_test', aiEnabled: false,
    geminiLiveDisplay: false, audioKeepRecording: false, autoStopEnabled: true, autoStopSec: 6 })));
  await page.reload();
  await page.waitForTimeout(800);
  if (silent) {
    // 音の無いマイク（何もつないでいない音の流れ）
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => { const ac = new AudioContext(); return ac.createMediaStreamDestination().stream; };
    });
  }
  await page.click('#btn-toggle');
  await page.waitForTimeout(9000);
  const shown = await page.evaluate(() => !els.silenceDialog.classList.contains('hidden'));
  await ctx.close();
  return shown;
}

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  console.log('■ 音が入っているあいだは出ない（Groq の 3 分のかたまりより、小窓の秒数が短くても）');
  eq('小窓は出ない', await run(browser, false), false);
  console.log('■ 音が入っていなければ出る');
  eq('小窓が出る', await run(browser, true), true);
  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
