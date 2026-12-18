// 録音を始めている途中にもう一度押しても、2 本目の録音を始めない（v0.24.171）を、本物の Chromium で検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-record-double-start-browser.js
//
// やっさん（2026-12-18）:「止めても録音されつづける？かもしれない」。
// マイクを待っているあいだ（state.isRecording はまだ false）にもう一度押すと startRecording が 2 本走り、
// 1 本目のマイク・録音機・話者判別用の録音機が state から外れて、停止で止まらずに残っていた。
// Chromium の偽のマイク（--use-fake-device-for-media-stream）を使い、getUserMedia を 0.7 秒遅らせて再現する。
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
  await page.route('**/api.groq.com/**', r => r.fulfill({ contentType: 'application/json', body: '{"text":"","segments":[],"data":[]}' }));
  await page.goto(URL);
  await page.evaluate(() => localStorage.setItem('dictation:settings', JSON.stringify({
    inputMode: 'gemini-audio', transcribeEngine: 'groq', groqEnabled: true, groqApiKey: 'gsk_test', aiEnabled: false,
    geminiLiveDisplay: false, audioKeepRecording: true, audioRetention: '7d' })));
  await page.reload();
  await page.waitForTimeout(800);
  // マイクが取れるまで 0.7 秒かかるようにする（Bluetooth のマイク・選んだマイクのとき）。取ったマイクは数えておく
  await page.evaluate(() => {
    window.__streams = [];
    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await orig(c); await new Promise(r => setTimeout(r, 700)); window.__streams.push(s); return s; };
  });

  console.log('■ 始めている途中にもう一度押す');
  await page.click('#btn-toggle');
  await page.waitForTimeout(200);
  await page.click('#btn-toggle');
  await page.waitForTimeout(2000);
  eq('録音している', await page.evaluate(() => state.isRecording), true);
  eq('マイクは 1 本だけ取る', await page.evaluate(() => __streams.length), 1);

  console.log('■ 止める');
  await page.click('#btn-toggle');
  await page.waitForTimeout(1500);
  eq('止まっている', await page.evaluate(() => state.isRecording), false);
  eq('取ったマイクは全部止まっている（Chrome の録音の印が消える）', await page.evaluate(() => __streams.map(s => s.getAudioTracks().every(t => t.readyState === 'ended'))), [true]);
  eq('話者判別用の録音機も止まっている', await page.evaluate(() => !state.archiveRecorder || state.archiveRecorder.state === 'inactive'), true);

  console.log('■ もう一度始めて止められる（前の録音の残りに邪魔されない）');
  await page.click('#btn-toggle');
  await page.waitForTimeout(1500);
  eq('録音している', await page.evaluate(() => state.isRecording), true);
  await page.click('#btn-toggle');
  await page.waitForTimeout(1200);
  eq('止めたら全部のマイクが止まる', await page.evaluate(() => __streams.map(s => s.getAudioTracks().every(t => t.readyState === 'ended'))), [true, true]);

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
