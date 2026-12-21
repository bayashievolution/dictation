// 入力の確認（スペクトラムアナライザ・v0.24.181）を、本物の Chromium と偽のマイクで検査する。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-input-meter-browser.js
//
// やっさん（2026-12-21）「音が本当に入っているか　Line入力などをチェックするときにも　アナライザがあると便利」。
// 見本 https://claude.ai/artifact/HNhbT12oQx6UfwFHFXkfZg の「札の中」。
//   - 設定の欄が見えているあいだだけマイクを開き、閉じたらマイクも閉じる（Chrome の録音の印を残さない）
//   - 録音中は、右上の札の左に小さな棒。止めたら消える。録音中はマイクを 2 つ開かない（検出器の音を借りる）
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
  // 開いたマイクを数える
  await page.evaluate(() => {
    window.__streams = [];
    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await orig(c); window.__streams.push(s); return s; };
  });
  const live = () => page.evaluate(() => __streams.filter(s => s.getAudioTracks().some(t => t.readyState === 'live')).length);
  const drawn = (sel) => page.evaluate((sel) => {
    const c = document.querySelector(sel); if (!c || !c.width) return 0;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n;
  }, sel);

  console.log('■ 設定の欄が見えているあいだだけ動く');
  await page.evaluate(() => { openSettings(); openSettingsSection('voice-input-group', false); });
  await page.evaluate(() => document.getElementById('input-meter-canvas').scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(2500);
  eq('マイクを開いている（1 つ）', await live(), 1);
  eq('棒が描かれている', (await drawn('#input-meter-canvas')) > 200, true);
  eq('いちばん大きい音の dB が出る', /^-?\d+$/.test(await page.textContent('#input-meter-db')), true);
  if (SHOT) await (await page.$('.input-meter-field')).screenshot({ path: SHOT + '-settings.png' });
  await page.evaluate(() => closeSettings());
  await page.waitForTimeout(1500);
  eq('設定を閉じたらマイクも閉じる', await live(), 0);

  console.log('■ 録音中は札の中に小さな棒');
  await page.click('#btn-toggle');
  await page.waitForTimeout(2500);
  eq('札の中に棒が出る', await page.evaluate(() => { const c = document.querySelector('#status-indicator .status-meter'); return !!c && !c.hidden && c.getBoundingClientRect().width > 20; }), true);
  let most = 0;
  for (let i = 0; i < 20; i++) { most = Math.max(most, await drawn('#status-indicator .status-meter')); await page.waitForTimeout(100); }
  eq('棒が描かれている（音に合わせて伸びる）', most > 40, true);
  eq('棒と字が札の中に収まる', await page.evaluate(() => {
    const b = document.getElementById('status-indicator').getBoundingClientRect(), t = document.querySelector('#status-indicator .status-text').getBoundingClientRect();
    return t.right <= b.right + 1 && document.querySelector('#status-indicator .status-meter').getBoundingClientRect().left >= b.left;
  }), true);
  if (SHOT) await (await page.$('#titlebar')).screenshot({ path: SHOT + '-pill.png' });
  console.log('■ 録音中に設定を開いても、マイクを 2 つ開かない');
  await page.evaluate(() => { openSettings(); openSettingsSection('voice-input-group', false); document.getElementById('input-meter-canvas').scrollIntoView({ block: 'center' }); });
  await page.waitForTimeout(1500);
  /* 設定を開くとマイクの名前を読むために一度開いてすぐ閉じる（前から）。開いたままなのは録音の 1 つだけ */
  eq('開いたままのマイクは録音の 1 つだけ', await live(), 1);
  eq('設定の欄も描かれている（検出器の音を借りる）', (await drawn('#input-meter-canvas')) > 200, true);
  await page.evaluate(() => closeSettings());
  await page.click('#btn-toggle');
  await page.waitForTimeout(1500);
  eq('止めたら札の中の棒は消える', await page.evaluate(() => { const c = document.querySelector('#status-indicator .status-meter'); return !c || c.hidden; }), true);
  eq('止めたらマイクは全部閉じている', await live(), 0);

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
