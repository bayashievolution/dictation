// 設定画面の見た目が見本（docs/設定の見本.html）どおりかを、本物の Chromium で測る（v0.24.99〜101）。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-settings-look-browser.js
//
// やっさん「トグルが左のままの項目がある。見本のとおりに」。見ること: 設定と文脈の小窓のトグルは全部右端／
// 数字・選ぶ欄は名前の右／見出しに線の絵／中身は角の丸い箱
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
  const page = await browser.newPage({ viewport: { width: 460, height: 900 } });
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  await page.route(/generativelanguage\.googleapis\.com|api\.groq\.com/, r => r.fulfill({ contentType: 'application/json', body: '{"models":[],"data":[]}' }));   // v0.24.157: キーの確かめを外に出さない
  await page.goto(URL);
  await page.evaluate(() => localStorage.setItem('dictation:settings', JSON.stringify({ inputMode: 'gemini-audio', apiKey: 'A', groqApiKey: 'g', claudeCode: true, audioKeepRecording: true })));
  await page.reload();
  await page.waitForTimeout(600);
  await page.evaluate(() => { openSettings(); expandAllSettingsSections(); });
  await page.waitForTimeout(800);

  // 見えているトグルが、行の右端にあるか（行の右端から 4px 以内）
  const leftToggles = await page.evaluate(() => [...document.querySelectorAll('#settings-modal .field-row > input[type="checkbox"]')]
    .filter(cb => cb.offsetParent !== null)
    .filter(cb => { const row = cb.parentElement.getBoundingClientRect(), r = cb.getBoundingClientRect(); return row.right - r.right > 4; })
    .map(cb => cb.id || cb.parentElement.textContent.trim().slice(0, 20)));
  eq('設定のトグルは全部右端', leftToggles, []);
  const n = await page.evaluate(() => [...document.querySelectorAll('#settings-modal .field-row > input[type="checkbox"]')].filter(cb => cb.offsetParent !== null).length);
  eq('見えているトグルを数えた（0 個で通っていない）', n >= 10, true);
  // v0.24.101: トグルは、名前と説明をあわせたまとまりの上下まんなか（やっさんの指定）
  const offCenter = await page.evaluate(() => [...document.querySelectorAll('#settings-modal .field-row > input[type="checkbox"]')]
    .filter(cb => cb.offsetParent !== null)
    .filter(cb => { const row = cb.parentElement.getBoundingClientRect(), r = cb.getBoundingClientRect(); return Math.abs((row.top + row.bottom) / 2 - (r.top + r.bottom) / 2) > 2; })
    .map(cb => cb.id));
  eq('トグルは行の上下まんなか', offCenter, []);
  eq('説明のあるトグルは、説明も同じ行の中（話者判別・ライブ要約など）', await page.evaluate(() => ['input-keep-recording', 'input-live-summary', 'input-ai-enabled', 'input-silence-cut']
    .map(id => !!document.getElementById(id).parentElement.querySelector('span > .field-hint'))), [true, true, true, true]);

  const numLeft = await page.evaluate(() => [...document.querySelectorAll('#settings-modal .settings-acc-body label.field > .number-stepper')]
    .filter(x => x.offsetParent !== null && !x.parentElement.classList.contains('field-block'))
    .filter(x => { const lab = x.parentElement.querySelector('.field-label').getBoundingClientRect(), r = x.getBoundingClientRect(); return !(r.left >= lab.right - 1); })   // 上下の位置は下の「上下まんなか」で見る（v0.24.108）
    .map(x => x.parentElement.querySelector('.field-label').textContent));
  eq('数字の欄は名前の右', numLeft, []);
  // v0.24.108: 数字・選ぶ欄は右の列で、名前と説明をあわせたまとまりの上下まんなか。説明は欄の下にはみ出さない
  const offCtl = await page.evaluate(() => [...document.querySelectorAll('#settings-modal .settings-acc-body label.field > .number-stepper, #settings-modal .settings-acc-body label.field > select')]
    .filter(x => x.offsetParent !== null && !x.parentElement.classList.contains('field-block'))   // 例外（音声ファイルの取り扱い）は除く
    .filter(x => {
      const row = x.parentElement.getBoundingClientRect(), r = x.getBoundingClientRect(), hint = x.parentElement.querySelector('.field-hint');
      const centered = Math.abs((row.top + row.bottom) / 2 - (r.top + r.bottom) / 2) <= 3;
      const hintLeft = !hint || hint.offsetParent === null || hint.getBoundingClientRect().right <= r.left + 1;
      return !(centered && hintLeft);
    }).map(x => x.parentElement.querySelector('.field-label').textContent));
  eq('数字・選ぶ欄は右の列で上下まんなか（説明は左の列）', offCtl, []);
  eq('例外: 音声ファイルの取り扱いは、欄が名前の下で行いっぱい', await page.evaluate(() => {
    const sel = document.getElementById('input-audio-retention'), lab = sel.parentElement.querySelector('.field-label').getBoundingClientRect(), r = sel.getBoundingClientRect(), row = sel.parentElement.getBoundingClientRect();
    return [r.top >= lab.bottom - 1, Math.abs(r.width - row.width) <= 2];
  }), [true, true]);
  eq('音声入力デバイスの説明', await page.evaluate(() => document.getElementById('input-audio-device').parentElement.querySelector('.field-hint').textContent), 'AIでの聞き取りに使用する音声入力デバイスを指定します。');
  eq('見出しに線の絵', await page.$$eval('#settings-modal .settings-section > .field-group-title .section-icon', ns => ns.map(n => n.dataset.icon)), ['sm-mic', 'sm-sparkle', 'sm-tick', 'sm-gear', 'sm-battery']);   // v0.24.104: いちばん下に使用量
  eq('中身は角の丸い箱', await page.$$eval('#settings-modal .settings-box', ns => ns.length >= 4 && ns.every(n => getComputedStyle(n).borderRadius === '12px')), true);

  // v0.24.102: 要約の詳しさは「白い太字の名前＋その下の小さい字」、ラジオは上下まんなか
  eq('要約の詳しさの名前と説明', await page.$$eval('input[name="summary-detail"]', rs => rs.map(r => {
    const sp = r.parentElement.querySelector('span');
    return [sp.querySelector('strong').textContent, !!sp.querySelector('.field-hint'), !sp.textContent.includes(' — ')];
  })), [['詳細', true, true], ['バランス', true, true], ['概要', true, true]]);
  eq('ラジオは名前と説明のまとまりの上下まんなか', await page.$$eval('input[name="summary-detail"]', rs => rs.every(r => {
    const row = r.parentElement.getBoundingClientRect(), b = r.getBoundingClientRect();
    return Math.abs((row.top + row.bottom) / 2 - (b.top + b.bottom) / 2) <= 2;
  })), true);
  await page.evaluate(() => { closeSettings(); openContextModal(); });
  await page.waitForTimeout(600);
  // v0.24.164: 文脈はソースのタブへ移した（先頭に「ソース」のまとまり・一覧の箱が 1 つ増える）
  eq('文脈（ソースのタブ）も見出しに線の絵・角の丸い箱（v0.24.102）', await page.evaluate(() => [
    [...document.querySelectorAll('#pane-sources .settings-section > .field-group-title .section-icon')].map(n => n.dataset.icon),
    document.querySelectorAll('#pane-sources .settings-box').length]), [['sm-book', 'sm-note', 'sm-book', 'sm-sparkle'], 5]);
  eq('辞書の一覧のトグルも右', await page.evaluate(() => [...document.querySelectorAll('#context-dict-list input[type="checkbox"]')].every(cb => {
    const row = cb.closest('.context-dict-row').getBoundingClientRect(), r = cb.getBoundingClientRect(); return row.right - r.right < 14;
  })), true);
  eq('文脈（ソースのタブ）のトグルも右端', await page.evaluate(() => {
    const cb = document.getElementById('input-context-default'); const row = cb.parentElement.getBoundingClientRect(), r = cb.getBoundingClientRect();
    return row.right - r.right <= 4;
  }), true);

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
