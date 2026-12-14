// ソースのタブ（v0.24.164）を、本物の Chromium で本体を読み込んで通す。
//
// ■ これは `sh tests/run.sh` では走らない（tests/t-*.js の形にしていない）
//
//   node serve.js &
//   NODE_PATH=/opt/node22/lib/node_modules node tests/browser/t-sources-browser.js
//
// やっさんの指定（2026-12-14・見本 https://claude.ai/artifact/Ao1T4AFaqYECAN6YEVPayh ）:
//   文字起こしの左に「ソース」。中は「ソース」と「この録音の文脈」（上のボタンの小窓から移した。「この録音について」は消す）。
//   資料を入れると後ろで読み込み、拾った語と要点を文字起こし・整形・要約・質問に使う。読み込みは Gemini か Claude Code。ファイルは残さない
// 前の版（v0.24.163）に当てると落ちる
const { chromium } = require('playwright');
const zlib = require('zlib');
const PAGE = process.env.URL || 'http://127.0.0.1:8765/';
let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};
function makeZip(files) {
  const locals = [], centrals = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const nb = Buffer.from(name), raw = Buffer.from(text), data = zlib.deflateRawSync(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); centrals.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 440, height: 900 } });
  page.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
  const seen = { read: [], pdf: 0, chat: [] };
  await page.route('**/generativelanguage.googleapis.com/**', (r) => {
    const req = r.request();
    if (req.method() === 'GET' && /\/models(\?|$)/.test(req.url())) return r.fulfill({ contentType: 'application/json', body: '{"models":[]}' });
    const b = JSON.parse(req.postData() || '{}');
    const sys = JSON.stringify(b.system_instruction || '');
    const parts = (b.contents && b.contents[0] && b.contents[0].parts) || [];
    let text = '';
    if (parts.some((p) => p.inline_data && p.inline_data.mime_type === 'application/pdf')) { seen.pdf++; text = '玄海高等学校 授業参観の案内。'; }
    else if (/JSON だけで返して/.test(sys)) {
      const body = parts.map((p) => p.text || '').join('');
      seen.read.push(body);
      const terms = /玄海/.test(body) ? ['玄海高等学校', '授業参観'] : /自立活動/.test(body) ? ['自立活動', '個別の指導計画'] : ['ルーブリック'];
      text = JSON.stringify({ terms, gist: '資料の要点です。' });
    } else { seen.chat.push(JSON.parse(JSON.stringify(b)) && (sys + parts.map((p) => p.text || '').join(''))); text = '答えです。'; }
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }) });
  });
  await page.goto(PAGE);
  await page.evaluate(() => { localStorage.clear(); localStorage.setItem('dictation:settings', JSON.stringify({ inputMode: 'web-speech', geminiEnabled: true, apiKey: 'A', claudeCode: false })); indexedDB.deleteDatabase('dictation-sources'); });
  await page.reload();
  await page.waitForTimeout(1000);

  console.log('■ タブと並び');
  eq('文字起こしの左に「ソース」', await page.$$eval('.inner-tab', (ns) => ns.slice(0, 2).map((n) => n.textContent.trim())), ['ソース', '文字起こし']);
  eq('上の「この録音の文脈」のボタンと小窓は無い', await page.evaluate(() => [!!document.getElementById('btn-context'), !!document.getElementById('context-modal')]), [false, false]);
  await page.click('.inner-tab[data-pane="pane-sources"]');
  await page.waitForTimeout(600);
  eq('見出しは ソース → この録音の文脈（「この録音について」は無い）', await page.$$eval('#pane-sources .field-group-title', (ns) => ns.map((n) => n.textContent.trim()).slice(0, 2).concat([document.getElementById('pane-sources').textContent.includes('この録音について')])), ['ソース', 'この録音の文脈', false]);
  eq('空のときの案内', await page.evaluate(() => !document.getElementById('src-empty').hidden), true);

  console.log('\n■ 資料を入れる（テキスト・Word・PDF）');
  await page.setInputFiles('#src-file', [
    { name: '授業研究会メモ.txt', mimeType: 'text/plain', buffer: Buffer.from('評価はルーブリックで行う。') },
    { name: '指導案.docx', mimeType: 'application/octet-stream', buffer: makeZip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>自立活動の指導案</w:t></w:r></w:p></w:body></w:document>' }) },
    { name: '案内.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') },
  ]);
  await page.waitForFunction(() => getActiveSession().sources.every((x) => x.status === 'ok' || x.status === 'error'), null, { timeout: 15000 });
  const st = await page.evaluate(() => getActiveSession().sources.map((x) => [x.name, x.status, x.terms]));
  eq('3 つとも読み込めた（語を拾った）', st, [['授業研究会メモ.txt', 'ok', ['ルーブリック']], ['指導案.docx', 'ok', ['自立活動', '個別の指導計画']], ['案内.pdf', 'ok', ['玄海高等学校', '授業参観']]]);
  eq('Word は Chrome の中で字を取り出して送る・PDF は Gemini がそのまま読む', [seen.read.some((b) => b.includes('自立活動の指導案')), seen.pdf], [true, 1]);
  eq('一覧に出る（種類・語の数）', await page.$$eval('#src-list .src-row', (ns) => ns.map((n) => [n.querySelector('.src-type').textContent, n.querySelector('.src-sub').textContent])), [['TXT', '13字・語を 1 個'], ['Word', '8字・語を 2 個'], ['PDF', '15字・語を 2 個']]);
  eq('拾った語が文字起こしの手がかりに入る', await page.evaluate(() => getSessionContextForAi().terms), 'ルーブリック、自立活動、個別の指導計画、玄海高等学校、授業参観');
  eq('ファイルそのものは残さない（タブには名前・語・要点だけ）', await page.evaluate(() => Object.keys(getActiveSession().sources[0]).sort()), ['addedAt', 'engine', 'gist', 'id', 'kind', 'name', 'on', 'size', 'status', 'terms']);

  console.log('\n■ 開く・使わない・質問・消す');
  await page.click('#src-list .src-row:nth-child(2) .src-text');
  await page.waitForTimeout(600);
  eq('押すと要点と語が開く', await page.evaluate(() => { const d = document.querySelector('#src-list .src-row:nth-child(2) .src-detail'); return [!d.hidden, d.textContent.includes('自立活動')]; }), [true, true]);
  await page.click('#src-list .src-row:nth-child(1) .src-toggle');
  await page.waitForTimeout(200);
  eq('使わないにすると、その語は外れる', await page.evaluate(() => getSessionContextForAi().terms.includes('ルーブリック')), false);
  await page.evaluate(async () => { switchInnerPane('pane-chat'); els.chatInput.value = '指導案には何が書いてある？'; await sendChatMessageFrom(els.chatInput, null); });
  await page.waitForTimeout(500);
  const chat = seen.chat[seen.chat.length - 1] || '';
  eq('質問に資料が入る（使うものだけ）', [chat.includes('【資料（ソース）】'), chat.includes('自立活動の指導案'), chat.includes('ルーブリックで行う')], [true, true, false]);
  /* v0.24.165: 「資料」＝入れた資料（ソース）、「記録」＝文字起こし・メモ・要約 と AI に伝わる */
  eq('資料と記録を呼び分けて伝える', [chat.includes('利用者が「資料」と言ったら、入れた資料（ソース）のことです'), chat.includes('**記録**: その会議・講義の文字起こし・メモ・要約')], [true, true]);
  await page.click('.inner-tab[data-pane="pane-sources"]');
  await page.waitForTimeout(500);
  await page.click('#src-list .src-row:nth-child(3) [data-src-del]');
  await page.waitForTimeout(300);
  eq('消す前に確かめる', await page.textContent('#confirm-title'), '「案内.pdf」を消しますか？');
  await page.click('#confirm-ok');
  await page.waitForTimeout(700);
  eq('消すと一覧と語から外れ、字も消える', await page.evaluate(async () => [getActiveSession().sources.length, getSessionContextForAi().terms.includes('玄海高等学校'), await sourceTextGet(state.activeId, 'nothing')]), [2, false, '']);

  console.log('\n■ この録音の文脈（書いたらその場で保存）');
  await page.fill('#input-context-field', '特別支援教育の授業研究会');
  await page.waitForTimeout(600);
  const sid1 = await page.evaluate(() => state.activeId);
  eq('保存ボタンなしで残る', await page.evaluate(() => getActiveSession().context.field), '特別支援教育の授業研究会');
  // 打っている途中で別のタブに移っても、前のタブに保存される
  await page.fill('#input-context-speakers', '林さん');
  await page.evaluate(() => createSession({ activate: true }));
  await page.waitForTimeout(300);
  eq('途中で移っても、打っていたタブに入る（新しいタブには入らない）', await page.evaluate((id) => [state.sessions.find((s) => s.id === id).context.speakers, (getActiveSession().context || {}).speakers || ''], sid1), ['林さん', '']);
  eq('新しいタブのソースは空', await page.evaluate(() => [(getActiveSession().sources || []).length, !document.getElementById('src-empty').hidden]), [0, true]);

  console.log('\n■ 読み込みの途中で閉じた');
  await page.evaluate((id) => { const s = state.sessions.find((x) => x.id === id); s.sources.push({ id: 'src_x', name: '途中.docx', kind: 'docx', status: 'reading', on: true, terms: [] }); persistSessions(); }, sid1);
  await page.reload();
  await page.waitForTimeout(1200);
  eq('次に開いたとき、正直に知らせる', await page.evaluate((id) => state.sessions.find((x) => x.id === id).sources.find((y) => y.id === 'src_x').error, sid1), '読み込みが途中で止まりました。もう一度入れてください');

  console.log('\n■ Claude Code で読み込む・連携アプリが古いとき（字の資料は Claude、PDF は Gemini）');
  {
    const p2 = await browser.newPage({ viewport: { width: 440, height: 900 } });
    p2.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
    let gemRead = 0, gemPdf = 0;
    const claude = [];
    await p2.route('**/generativelanguage.googleapis.com/**', (r) => {
      const req = r.request();
      if (req.method() === 'GET') return r.fulfill({ contentType: 'application/json', body: '{"models":[]}' });
      const b = JSON.parse(req.postData() || '{}');
      const isPdf = JSON.stringify(b).includes('application/pdf');
      if (isPdf) gemPdf++; else gemRead++;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ text: isPdf ? 'PDFの本文。' : '{"terms":["ジェミニ"],"gist":""}' }] }, finishReason: 'STOP' }] }) });
    });
    await p2.route('**/api/claude/health', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, invocation: 'claude', features: ['effort', 'timeout', 'session'], auth: { ok: true, loggedIn: true } }) }));
    await p2.route('**/api/claude', (r) => { claude.push(JSON.parse(r.request().postData() || '{}').prompt || ''); r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, text: '{"terms":["クロード"],"gist":"Claude が読んだ要点。"}', seconds: 1 }) }); });
    await p2.goto(PAGE);
    await p2.evaluate(() => { localStorage.clear(); localStorage.setItem('dictation:settings', JSON.stringify({ inputMode: 'web-speech', geminiEnabled: true, apiKey: 'A', claudeCode: true, postEngine: 'claude' })); });
    await p2.reload();
    await p2.waitForTimeout(1200);
    await p2.click('.inner-tab[data-pane="pane-sources"]');
    eq('案内の札は Claude Code', await p2.textContent('#src-chip'), '読み込み・Claude Code');
    await p2.setInputFiles('#src-file', [
      { name: 'メモ.txt', mimeType: 'text/plain', buffer: Buffer.from('クロードに読ませる資料') },
      { name: '案内.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake') },
    ]);
    await p2.waitForFunction(() => getActiveSession().sources.every((x) => x.status === 'ok' || x.status === 'error'), null, { timeout: 15000 });
    eq('語と要点は Claude が拾う（Gemini には頼まない）', [await p2.evaluate(() => getActiveSession().sources.map((x) => x.terms)), claude.length, gemRead], [[['クロード'], ['クロード']], 2, 0]);
    eq('PDF の本文だけは Gemini が読む', gemPdf, 1);
    await p2.close();
  }

  console.log('\n■ 貼り付けたテキストを資料にする（v0.24.168）');
  {
    const c4 = await browser.newContext({ viewport: { width: 440, height: 900 } });
    await c4.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(PAGE).origin });
    const p4 = await c4.newPage();
    p4.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
    const asked = [];
    await p4.route('**/generativelanguage.googleapis.com/**', (r) => {
      if (r.request().method() === 'GET') return r.fulfill({ contentType: 'application/json', body: '{"models":[]}' });
      asked.push(JSON.stringify(JSON.parse(r.request().postData() || '{}').contents || ''));
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"terms":["向本班","特一"],"gist":"打ち合わせのメモ。"}' }] }, finishReason: 'STOP' }] }) });
    });
    await p4.goto(PAGE);
    await p4.evaluate(() => { localStorage.clear(); localStorage.setItem('dictation:settings', JSON.stringify({ inputMode: 'web-speech', geminiEnabled: true, apiKey: 'A', claudeCode: false })); indexedDB.deleteDatabase('dictation-sources'); });
    await p4.reload();
    await p4.waitForTimeout(1200);
    await p4.click('.inner-tab[data-pane="pane-sources"]');
    await p4.waitForTimeout(500);
    eq('「テキストを貼り付ける」は URL の欄の下・欄はたたんである', await p4.evaluate(() => [document.getElementById('src-url').nextElementSibling.id, document.getElementById('src-paste-box').hidden]), ['src-paste', true]);
    await p4.click('#src-paste');
    await p4.waitForTimeout(600);
    eq('押すと欄が開き、空なら「追加」は押せない', await p4.evaluate(() => [!document.getElementById('src-paste-box').hidden, document.getElementById('src-paste-add').disabled, document.activeElement.id]), [true, true, 'src-paste-text']);
    await p4.fill('#src-paste-text', '\n  第3回 校内研修会 打ち合わせメモ\n・機材係: 向本班 4 名\n・会場: 特一');
    await p4.click('#src-paste-add');
    await p4.waitForFunction(() => getActiveSession().sources.length === 1 && getActiveSession().sources[0].status === 'ok', null, { timeout: 10000 });
    await p4.waitForTimeout(1200);
    eq('名前は最初の行・TXT の行になり、欄はたたまれて空になる', await p4.evaluate(() => [getActiveSession().sources[0].name, document.querySelector('#src-list .src-type').textContent, document.getElementById('src-paste-box').hidden, document.getElementById('src-paste-text').value]),
       ['第3回 校内研修会 打ち合わせメモ', 'TXT', true, '']);
    eq('中身を残し、語と要点を拾う（AI に中身が渡る）', [await p4.evaluate(async () => sourceTextGet(getActiveSession().id, getActiveSession().sources[0].id)), asked.some((x) => x.includes('向本班 4 名')), await p4.evaluate(() => getActiveSession().sources[0].terms)],
       ['第3回 校内研修会 打ち合わせメモ\n・機材係: 向本班 4 名\n・会場: 特一', true, ['向本班', '特一']]);
    /* 欄の外で本物の Ctrl+V */
    await p4.evaluate(() => navigator.clipboard.writeText('長い名前のテキストです。最初の行が二十四字をこえるときは切ります\n二行目'));
    await p4.click('#pane-sources .field-group-title');
    await p4.keyboard.press('Control+V');
    await p4.waitForTimeout(700);
    eq('ソースのタブで欄の外に Ctrl+V すると、欄が開いて中身が入る', await p4.evaluate(() => [!document.getElementById('src-paste-box').hidden, document.getElementById('src-paste-text').value.startsWith('長い名前')]), [true, true]);
    await p4.click('#src-paste-cancel');
    await p4.waitForTimeout(700);
    eq('キャンセルで閉じて、何も増えない', await p4.evaluate(() => [document.getElementById('src-paste-box').hidden, getActiveSession().sources.length]), [true, 1]);
    await p4.click('.inner-tab[data-pane="pane-memo"]');
    await p4.waitForTimeout(500);
    await p4.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
    await p4.keyboard.press('Control+V');
    await p4.waitForTimeout(300);
    await p4.click('.inner-tab[data-pane="pane-sources"]');
    await p4.waitForTimeout(500);
    eq('ほかのタブでの Ctrl+V は、ソースに入れない', await p4.evaluate(() => document.getElementById('src-paste-box').hidden), true);
    eq('名前は 24 字で切る', await p4.evaluate(() => { addSourceText('長い名前のテキストです。最初の行が二十四字をこえるときは切ります\n二行目'); return getActiveSession().sources[1].name; }), '長い名前のテキストです。最初の行が二十四字をこえ…');
    await c4.close();
  }

  console.log('\n■ URL の資料・PDF を Claude Code で読む（v0.24.167・新しい連携アプリ）');
  {
    const p3 = await browser.newPage({ viewport: { width: 440, height: 900 } });
    p3.on('pageerror', e => { console.log('✕ ページで例外: ' + e.message); fail++; });
    let gem = 0;
    const claude = [];
    await p3.route('**/generativelanguage.googleapis.com/**', (r) => {
      if (r.request().method() === 'GET') return r.fulfill({ contentType: 'application/json', body: '{"models":[]}' });
      gem++;
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"terms":[],"gist":""}' }] }, finishReason: 'STOP' }] }) });
    });
    await p3.route('**/api/claude/health', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, invocation: 'claude', features: ['effort', 'timeout', 'session', 'file'], auth: { ok: true, loggedIn: true } }) }));
    await p3.route('**/api/claude', (r) => {
      const b = JSON.parse(r.request().postData() || '{}');
      claude.push(b);
      const text = b.file ? 'Claude が PDF から読んだ本文。学習指導案。' : '{"terms":["特別支援"],"gist":"Claude が読んだ要点。"}';
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, text, seconds: 1 }) });
    });
    /* サイトの代わり。ブラウザ版はページを serve.js に取ってきてもらう（拡張はサイトの許可で直接読む） */
    const sj = Buffer.from([0x93, 0xC1, 0x95, 0xCA, 0x8E, 0x78, 0x89, 0x87]);   /* 「特別支援」の Shift_JIS */
    const page1 = Buffer.concat([Buffer.from('<html><head><title>School Guide</title></head><body><nav>MENU-ITEM</nav><main><h1>'), sj, Buffer.from('</h1><p>'),
      Buffer.concat(Array(30).fill(sj)), Buffer.from('</p></main><footer>COPYRIGHT-LINE</footer><script>bad()</script></body></html>')]);
    const fetched = [];
    await p3.route('**/api/source-url?**', (r) => {
      const u = new URL(r.request().url()).searchParams.get('u');
      fetched.push(u);
      if (/page$/.test(u)) return r.fulfill({ headers: { 'content-type': 'text/html; charset=Shift_JIS', 'x-final-url': u }, body: page1 });
      if (/\.pdf$/.test(u)) return r.fulfill({ headers: { 'content-type': 'application/pdf', 'x-final-url': u }, body: Buffer.from('%PDF-1.4 fake') });
      return r.fulfill({ headers: { 'content-type': 'text/html', 'x-final-url': u }, body: '<html><body><div id="app"></div><script>start()</script></body></html>' });
    });
    await p3.goto(PAGE);
    await p3.evaluate(() => { localStorage.clear(); localStorage.setItem('dictation:settings', JSON.stringify({ inputMode: 'web-speech', geminiEnabled: true, apiKey: 'A', claudeCode: true, postEngine: 'claude' })); indexedDB.deleteDatabase('dictation-sources'); });
    await p3.reload();
    await p3.waitForTimeout(1200);
    await p3.click('.inner-tab[data-pane="pane-sources"]');
    await p3.waitForTimeout(500);
    eq('URL の欄が「ファイルを追加」の下にある・空なら「追加」は押せない', await p3.evaluate(() => [document.getElementById('src-add').nextElementSibling.nextElementSibling.id, document.getElementById('src-url-add').disabled]), ['src-url', true]);
    await p3.fill('#src-url-input', 'こんにちは');
    eq('URL の形でなければ押せない', await p3.evaluate(() => document.getElementById('src-url-add').disabled), true);
    await p3.fill('#src-url-input', 'school.example.jp/page');
    eq('URL の形になったら押せる', await p3.evaluate(() => document.getElementById('src-url-add').disabled), false);
    await p3.click('#src-url-add');
    eq('押したら欄は空になる', await p3.inputValue('#src-url-input'), '');
    await p3.fill('#src-url-input', 'https://school.example.jp/docs/plan.pdf');
    await p3.press('#src-url-input', 'Enter');
    await p3.fill('#src-url-input', 'https://app.example.jp/');
    await p3.click('#src-url-add');
    await p3.waitForFunction(() => getActiveSession().sources.length === 3 && getActiveSession().sources.every((x) => x.status === 'ok' || x.status === 'error'), null, { timeout: 15000 });
    eq('3 つとも取りに行った（https を補った）', fetched, ['https://school.example.jp/page', 'https://school.example.jp/docs/plan.pdf', 'https://app.example.jp/']);
    const st3 = await p3.evaluate(() => getActiveSession().sources.map((x) => [x.kind, x.name, x.status, x.host]));
    eq('ページは題・PDF はファイル名で並ぶ。字の取れないページは読めないと言う', st3, [['web', 'School Guide', 'ok', 'school.example.jp'], ['pdf', 'plan.pdf', 'ok', 'school.example.jp'], ['web', 'app.example.jp/', 'error', 'app.example.jp']]);
    const text1 = await p3.evaluate(async () => sourceTextGet(getActiveSession().id, getActiveSession().sources[0].id));
    eq('Shift_JIS のページも字化けせず、本文だけ（メニュー・フッター・スクリプトは入れない）', [text1.startsWith('特別支援\n特別支援特別支援'), /MENU-ITEM|COPYRIGHT|bad\(\)/.test(text1)], [true, false]);
    eq('PDF は Claude Code に渡して読む（Gemini には送らない）', [claude.filter((b) => b.file).map((b) => [b.file.ext, b.file.base64 === Buffer.from('%PDF-1.4 fake').toString('base64'), !!b.session]), gem], [[['pdf', true, false]], 0]);
    eq('読めないページは理由を出し、使わない', await p3.evaluate(() => { const x = getActiveSession().sources[2]; return [x.error, x.on]; }), ['このページは字を読み取れませんでした（ログインが要るか、開いてから中身が出るページです）', false]);
    eq('一覧の行: WEB の札・サイトの名前', await p3.$$eval('#src-list .src-row', (ns) => ns.slice(0, 2).map((n) => [n.querySelector('.src-type').textContent, n.querySelector('.src-sub').textContent])),
       [['WEB', 'school.example.jp・' + await p3.evaluate(() => getActiveSession().sources[0].size) + '・語を 1 個'], ['PDF', 'school.example.jp・27字・語を 1 個']]);
    eq('読めなかった行のトグルは切れて押せない', await p3.evaluate(() => { const i = document.querySelector('#src-list .src-row:nth-child(3) [data-src-on]'); return [i.checked, i.disabled]; }), [false, true]);
    await p3.close();
  }

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
