// 本物の Chromium にこのフォルダを**拡張として**読み込み、本物のネイティブメッセージングの
// ホスト（claude-host.js）を登録して、拡張 → ホスト → claude を端から端まで通す (v0.24.21)。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   npm i -D playwright && npx playwright install chromium
//   node tests/browser/t-claude-native-e2e-browser.js
//   （serve.js は要らない。動いていても構わない）
//
// claude は偽物（PATH の先頭のシェルスクリプト）。登録は **Linux の**ユーザー単位の場所
// （<user-data-dir>/NativeMessagingHosts/）に置く。**Windows のレジストリ登録や、
// インストーラー（.bat）そのものはここでは確かめていない。** 見ているのは
//   - Chromium が実際にホストを起動し、通信の形（4バイト＋JSON）が噛み合うか
//   - 登録名 com.dictation.helper と allowed_origins の書き方で通るか
//   - Chromium が返す本物のエラー文言を、claude-bridge.js が正しく見分けるか
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), os = require('os');
const REPO = path.resolve(__dirname, '../..');

let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};

(async () => {
  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-udd-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-bin-'));
  // v0.24.53: stream-json（会話を切らずに使う）で呼ばれたら、1行ごとに「何回目@pid:中身」を返す
  fs.writeFileSync(path.join(bin, 'session.js'), `
let n = 0, buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) { const c = JSON.parse(buf.slice(0, i)).message.content; buf = buf.slice(i + 1); n++;
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'S' + n + '@' + process.pid + ':' + c }) + '\\n'); } });
process.stdin.on('end', () => process.exit(0));
`);
  fs.writeFileSync(path.join(bin, 'claude'),
    "#!/bin/sh\nif [ \"$1\" = auth ]; then echo '{\"loggedIn\": true}'; exit 0; fi\n"
    + `case "$*" in *stream-json*) exec "${process.execPath}" "${bin}/session.js";; esac\n`
    + "printf 'E2E:'; cat\n", { mode: 0o755 });

  // 拡張はヘッドレスの新しい形でないと読み込まれない
  const ctx = await chromium.launchPersistentContext(udd, {
    headless: false,
    args: ['--headless=new', `--disable-extensions-except=${REPO}`, `--load-extension=${REPO}`],
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const id = new URL(sw.url()).host;

  const hostSh = path.join(bin, 'dictation-helper.sh');
  fs.writeFileSync(hostSh, `#!/bin/sh\nexec "${process.execPath}" "${REPO}/claude-host.js" "$@"\n`, { mode: 0o755 });
  const regDir = path.join(udd, 'NativeMessagingHosts');
  fs.mkdirSync(regDir, { recursive: true });
  const regFile = path.join(regDir, 'com.dictation.helper.json');
  const manifest = { name: 'com.dictation.helper', description: 'dictation helper (Claude Code bridge)',
                     path: hostSh, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] };
  fs.writeFileSync(regFile, JSON.stringify(manifest));

  const page = await ctx.newPage();
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  await page.goto(`chrome-extension://${id}/index.html`);
  await page.waitForTimeout(1000);

  console.log('■ 登録済み');
  const r = await page.evaluate(async () => ({
    native: claudeNativeAvailable(),
    h: await claudeBridgeHealth(),
    run: await claudeBridgeRun('こんにちは「テスト」\n2行目 \\ "引用"'),
  }));
  eq('拡張として開いている', r.native, true);
  eq('「接続を確認」がホストまで届く', [r.h.ok, r.h.via, r.h.auth && r.h.auth.loggedIn], [true, 'native', true]);
  eq('ホストの版は manifest.json と同じ', r.h.version,
     JSON.parse(fs.readFileSync(path.join(REPO, 'manifest.json'), 'utf8')).version);
  eq('要約などの依頼が claude まで届いて返る（日本語・改行・記号そのまま）',
     [r.run.ok, r.run.via, r.run.text], [true, 'native', 'E2E:こんにちは「テスト」\n2行目 \\ "引用"']);

  console.log('■ 会話を切らずに使う（connectNative・v0.24.53）');
  const rs = await page.evaluate(async () => {
    const out = [];
    for (const t of ['一', '二', '三']) out.push(await claudeBridgeRun(t, { session: true, effort: 'low' }));
    return out.map((x) => [x.ok, x.text]);
  });
  const m2 = /^S1@(\d+):二$/.exec(rs[1][1] || ''), m3 = /^S2@(\d+):三$/.exec(rs[2][1] || '');
  eq('本物の Chromium のつなぎっぱなしの口で、ホストの中の同じ claude に続けて届く',
     [rs[0][1], !!m2, !!m3, m2 && m3 && m2[1] === m3[1]], ['E2E:一', true, true, true]);
  const rl = await page.evaluate(async () => {
    localStorage.setItem('dictation:settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('dictation:settings') || '{}'), aiEnabled: true, claudeCode: true, inputMode: 'web-speech' }));
    loadSettings(); applyClaudeBridgeSetting();
    appendRawChunk('今日は評価論の話をします。評価の観点は三つあります。');
    await flushPendingToGemini();
    /* v0.24.128 から、整形した字は 1 字ずつ浮かび上がる（confirmSwap）。入れ替わるまで待つ（すぐ読むと空だった） */
    for (let i = 0; i < 50 && !document.querySelector('#confirmed .paragraph.refined'); i++) await new Promise((r) => setTimeout(r, 100));
    return document.querySelector('#confirmed .paragraph.refined')?.textContent || '';
  });
  eq('アプリのライブ整形も同じ claude に届く（Gemini のキーなし）', /^S3@/.test(rl.trim()), true);
  await page.evaluate(() => { localStorage.removeItem('dictation:settings'); });

  console.log('■ 登録が無い');
  fs.unlinkSync(regFile);
  const r2 = await page.evaluate(async () => claudeBridgeRun('x'));
  // serve.js が動いていれば中継に回る。動いていなければ「インストールされていません」
  eq('「未インストール」と見分けている（中継に回るか、インストールを案内する）',
     r2.via === 'http' || /インストールされていません/.test(r2.error || ''), true);

  console.log('■ 別の拡張用の登録');
  fs.writeFileSync(regFile, JSON.stringify({ ...manifest, allowed_origins: ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'] }));
  const r3 = await page.evaluate(async () => claudeBridgeRun('x'));
  eq('入れ直してと言う（Chromium の本物の文言を見分けている）', [r3.ok, /入れ直して/.test(r3.error || '')], [false, true]);

  await ctx.close();
  fs.rmSync(udd, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\n✓ すべて通過');
  process.exit(fail ? 1 : 0);
})();
