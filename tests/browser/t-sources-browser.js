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

  console.log('\n■ Claude Code で読み込む（字の資料は Claude、PDF は Gemini）');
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

  await browser.close();
  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
