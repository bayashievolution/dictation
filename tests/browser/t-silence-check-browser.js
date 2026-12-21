// 無音の小窓から「入力の確認」へ（v0.24.182）を、本物の Chromium と偽のマイクで検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-silence-check-browser.js
//
// やっさん（2026-12-21）「無音モーダルに　入力の確認に飛ぶリンクを付けてほしい」。見本 https://claude.ai/artifact/7wPpsGBuCYDrC1FyEenXPv の B。
//   - AI で聞き取る・検出器あり → 小窓の中に小さな棒と dB、右に「確かめる」
//   - 押すと小窓は閉じ、録音は続き、設定の「入力の確認」が開いて見えるところまで送られる
//   - Web Speech のときは出さない（設定に入力の確認が無い）
const { chromium } = require('playwright');
const URL = process.env.URL || 'http://127.0.0.1:8765/';
const SHOT = process.env.SHOT;

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ permissions: ['microphone'], viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  await page.route('**/api.groq.com/**', r => r.fulfill({ contentType: 'application/json', body: '{"text":"","segments":[],"data":[]}' }));
  await page.goto(URL);
  await page.evaluate(() => localStorage.setItem('dictation:settings', JSON.stringify({
    inputMode: 'gemini-audio', transcribeEngine: 'groq', groqEnabled: true, groqApiKey: 'gsk_test', aiEnabled: false, geminiLiveDisplay: false })));
  await page.reload();
  await page.waitForTimeout(800);

  console.log('■ AI で聞き取るとき');
  await page.click('#btn-toggle');
  await page.waitForTimeout(1500);
  await page.evaluate(() => showSilenceDialog());
  await page.waitForTimeout(800);
  eq('小窓の中に棒が出る', await page.evaluate(() => !document.getElementById('silence-meter').hidden), true);
  eq('リンクだけの行は出ない', await page.evaluate(() => document.getElementById('silence-check-plain').hidden), true);
  eq('棒が描かれている', await page.evaluate(() => {
    const c = document.getElementById('silence-meter-canvas'); if (!c.width) return false;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n > 20;
  }), true);
  eq('dB が出る', /^-?\d+ dB$/.test(await page.textContent('#silence-meter-lvl')), true);
  if (SHOT) await (await page.$('#silence-dialog .modal-card')).screenshot({ path: SHOT + '-silence.png' });
  await page.click('#silence-meter .silence-check');
  await page.waitForTimeout(1200);
  eq('小窓は閉じる', await page.evaluate(() => els.silenceDialog.classList.contains('hidden')), true);
  eq('録音は続いている', await page.evaluate(() => state.isRecording), true);
  eq('設定が開く', await page.evaluate(() => !els.settingsModal.classList.contains('hidden')), true);
  eq('入力の確認が見えるところにある', await page.evaluate(() => {
    const r = document.querySelector('.input-meter-field').getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight;
  }), true);
  await page.evaluate(() => closeSettings());
  await page.click('#btn-toggle');
  await page.waitForTimeout(800);

  console.log('■ Web Speech のときは出さない');
  await page.evaluate(() => { state.settings.inputMode = 'web-speech'; state.isRecording = true; showSilenceDialog(); });
  eq('棒もリンクも出ない', await page.evaluate(() => document.getElementById('silence-meter').hidden && document.getElementById('silence-check-plain').hidden), true);
  await page.evaluate(() => { hideSilenceDialog(); state.isRecording = false; });

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
