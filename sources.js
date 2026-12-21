/**
 * ソースの資料を読む・残す・選ぶ (v0.24.164)
 *
 * やっさんの指定（2026-12-14・見本 https://claude.ai/artifact/Ao1T4AFaqYECAN6YEVPayh ）:
 *   文字起こしの左に「ソース」のタブ。PDF・Word・Excel・PowerPoint・テキストを入れると、文字起こし・整形・要約・質問の精度を上げる。
 *   読み込みは Gemini か Claude Code 連携。ソースはタブごと（共通のソースはあとで考える）。ファイルそのものは残さない。
 *
 * ■ ここが受け持つこと（画面と AI への頼み方は app.js と gemini.js）
 *   - 資料の種類を見分ける（sourceKindOf）
 *   - Word・Excel・PowerPoint の字を、この PC の Chrome の中で取り出す。中身は zip に入った XML なので、
 *     zip を開いて（DecompressionStream）、決まったファイルの XML から字だけを拾う。外の部品（ライブラリ）は使わない
 *   - 取り出した字を IndexedDB に残す（タブの情報 = localStorage には、名前・拾った語・要点だけ。字は長いので分ける。
 *     localStorage は 5MB ほどで頭打ちになり、あふれると開いているタブの保存まで失敗する）
 *   - 質問のときに、資料の中から質問に近いところを選ぶ（selectSourceExcerpts。全部を毎回送ると Gemini の料金がかさむ）
 */
(function (global) {
  const SOURCE_MAX_BYTES = 18 * 1024 * 1024;   // Gemini に PDF をそのまま渡せる大きさ（20MB）の手前

  /** 名前と種類から、資料の種類 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'text' | null */
  function sourceKindOf(name, type) {
    const n = String(name || '').toLowerCase();
    if (/\.pdf$/.test(n) || type === 'application/pdf') return 'pdf';
    if (/\.docx$/.test(n)) return 'docx';
    if (/\.xlsx$/.test(n)) return 'xlsx';
    if (/\.pptx$/.test(n)) return 'pptx';
    if (/\.(txt|md|csv|tsv|text)$/.test(n) || /^text\//.test(type || '')) return 'text';
    return null;
  }

  /* ───────── zip を開く（Office のファイル） ───────── */
  /** zip の中のファイルの一覧 { name → () => Promise<Uint8Array> }。中央ディレクトリを読む */
  function zipEntries(buf) {
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('zip として読めませんでした（ファイルが壊れているか、パスワード付きかもしれません）');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const out = new Map();
    const dec = new TextDecoder();
    for (let k = 0; k < count; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      out.set(name, async () => {
        const ln = dv.getUint16(local + 26, true), lx = dv.getUint16(local + 28, true);
        const start = local + 30 + ln + lx;
        const data = u8.subarray(start, start + csize);
        if (method === 0) return data;
        if (method !== 8) throw new Error('この zip の縮め方は読めません');
        const ds = new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
        return new Uint8Array(await ds.arrayBuffer());
      });
      p += 46 + nlen + xlen + clen;
    }
    return out;
  }
  async function zipText(entries, name) {
    const get = entries.get(name);
    return get ? new TextDecoder().decode(await get()) : '';
  }
  const unxml = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');

  /** Word（word/document.xml）: 段落ごとに 1 行。表のマスは区切りで */
  function docxXmlToText(xml) {
    const paras = String(xml).split(/<\/w:p>/);
    const lines = [];
    for (const para of paras) {
      const t = [];
      const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g;
      let m;
      while ((m = re.exec(para))) t.push(m[1] !== undefined ? unxml(m[1]) : (m[0] === '<w:tab/>' ? '\t' : '\n'));
      const line = t.join('').trim();
      if (line) lines.push(line);
    }
    return lines.join('\n');
  }
  /** PowerPoint（ppt/slides/slideN.xml）: 1 枚の中の段落ごとに 1 行 */
  function pptxSlideXmlToText(xml) {
    const lines = [];
    for (const para of String(xml).split(/<\/a:p>/)) {
      const t = [];
      const re = /<a:t>([^<]*)<\/a:t>/g;
      let m;
      while ((m = re.exec(para))) t.push(unxml(m[1]));
      const line = t.join('').trim();
      if (line) lines.push(line);
    }
    return lines.join('\n');
  }
  /** Excel: 共有の字（sharedStrings.xml）と、シートのマス（sheetN.xml）から、行ごとにタブ区切りで */
  function xlsxToText(sharedXml, sheetXmls) {
    const shared = [];
    for (const si of String(sharedXml || '').split(/<\/si>/)) {
      const t = [];
      const re = /<t(?:\s[^>]*)?>([^<]*)<\/t>/g;
      let m;
      while ((m = re.exec(si))) t.push(unxml(m[1]));
      if (/<si>/.test(si)) shared.push(t.join(''));
    }
    const out = [];
    (sheetXmls || []).forEach((xml, i) => {
      const rows = [];
      for (const row of String(xml).split(/<\/row>/)) {
        const cells = [];
        const re = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
        let m;
        while ((m = re.exec(row))) {
          const attrs = m[1] || '', inner = m[2] || '';
          const v = (inner.match(/<v>([^<]*)<\/v>/) || [])[1];
          const is = inner.match(/<is>[\s\S]*?<t(?:\s[^>]*)?>([^<]*)<\/t>/);
          let val = '';
          if (/t="s"/.test(attrs) && v !== undefined) val = shared[+v] || '';
          else if (is) val = unxml(is[1]);
          else if (v !== undefined) val = unxml(v);
          if (val !== '') cells.push(val);
        }
        if (cells.length) rows.push(cells.join('\t'));
      }
      if (rows.length) out.push((sheetXmls.length > 1 ? `【シート${i + 1}】\n` : '') + rows.join('\n'));
    });
    return out.join('\n\n');
  }

  /** ファイルから字を取り出す（PDF 以外）。{ text, size: '3ページ' など } */
  async function extractSourceText(file, kind) {
    if (kind === 'text') {
      const text = await file.text();
      return { text, size: `${text.length.toLocaleString()}字` };
    }
    const entries = zipEntries(await file.arrayBuffer());
    if (kind === 'docx') {
      const text = docxXmlToText(await zipText(entries, 'word/document.xml'));
      return { text, size: `${text.length.toLocaleString()}字` };
    }
    if (kind === 'pptx') {
      const names = [...entries.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]);
      const parts = [];
      for (const [i, n] of names.entries()) {
        const t = pptxSlideXmlToText(await zipText(entries, n));
        if (t) parts.push(`【スライド${i + 1}】\n${t}`);
      }
      return { text: parts.join('\n\n'), size: `${names.length}枚` };
    }
    if (kind === 'xlsx') {
      const names = [...entries.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
        .sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]);
      const sheets = [];
      for (const n of names) sheets.push(await zipText(entries, n));
      return { text: xlsxToText(await zipText(entries, 'xl/sharedStrings.xml'), sheets), size: `${names.length}シート` };
    }
    throw new Error('この種類のファイルは読めません');
  }

  /** ファイルを base64 に（PDF を Gemini に渡すため） */
  async function fileToBase64(file) {
    const u8 = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  /* ───────── 質問に近いところを選ぶ ───────── */
  /**
   * 資料の字を 600 字ほどのかたまりに分け、質問と同じ 2 文字の並び（bigram）が多いものから、budget 字まで選ぶ (v0.24.164)
   * 全部で budget に収まるなら全部。選んだかたまりは資料の中の順に戻して返す（話のつながりを崩さない）
   * v0.24.165: recent（直前のやりとり）も手がかりにする。「それは資料にはどう書いてある？」のように
   * 言葉の少ない質問だと、質問だけでは選べず資料の頭が渡っていた。いまの質問の語は 2 倍に数え、前の話題に引っぱられすぎないようにする
   * @param {Array<{name:string, text:string}>} docs
   * @returns {string}
   */
  function selectSourceExcerpts(docs, question, budget = 12000, recent = '') {
    const all = (docs || []).filter((d) => d && d.text && d.text.trim());
    const total = all.reduce((n, d) => n + d.text.length, 0);
    if (total <= budget) return all.map((d) => `《${d.name}》\n${d.text.trim()}`).join('\n\n');
    const grams = (s) => { const g = new Set(); const t = String(s).replace(/\s+/g, ''); for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2)); return g; };
    const q = grams(question || '');
    const r = grams(recent || '');
    const pieces = [];
    all.forEach((d, di) => {
      const paras = d.text.split(/\n+/);
      let cur = '', idx = 0;
      const push = () => { if (cur.trim()) pieces.push({ di, idx: idx++, name: d.name, text: cur.trim() }); cur = ''; };
      for (const p of paras) { if ((cur + p).length > 600 && cur) push(); cur += (cur ? '\n' : '') + p; }
      push();
    });
    for (const p of pieces) { let n = 0; for (const g of grams(p.text)) { if (q.has(g)) n += 2; else if (r.has(g)) n++; } p.score = n; }
    const chosen = [];
    let used = 0;
    for (const p of pieces.slice().sort((a, b) => b.score - a.score || a.di - b.di || a.idx - b.idx)) {
      if (used + p.text.length > budget) continue;
      chosen.push(p); used += p.text.length;
    }
    chosen.sort((a, b) => a.di - b.di || a.idx - b.idx);
    const out = [];
    let last = -1;
    for (const p of chosen) { if (p.di !== last) { out.push(`《${p.name}》`); last = p.di; } out.push(p.text); }
    return out.join('\n');
  }

  /**
   * 直前のやりとりを、資料を選ぶ手がかりの字にする (v0.24.165)。新しいものから 2 往復ぶん、1 つ 300 字まで
   * （答えは長いので、全部入れると前の答えの言葉ばかりで選んでしまう）
   * @param {Array<{role:string, content:string}>} history
   */
  function recentChatHint(history, turns = 4, each = 300) {
    return (history || []).filter((m) => m && !m.thinking && m.content && (m.role === 'user' || m.role === 'assistant'))
      .slice(-turns).map((m) => String(m.content).slice(0, each)).join('\n');
  }

  /* ───────── URL の資料（v0.24.167・やっさんの指定「URLを入れて、参照先のページやPDFをソースに」） ───────── */
  /** 入れられた字を URL に直す。http(s) 以外・形が違うものは null（「www.」から書いたものは https を補う） */
  function normalizeSourceUrl(raw) {
    let t = String(raw || '').trim();
    if (!t) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(t)) t = 'https://' + t;
    try {
      const u = new URL(t);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
      u.hash = '';
      return u.href;
    } catch (_) { return null; }
  }
  /** 返ってきた中身の種類（PDF・ページ・テキスト）。Content-Type が無いときは URL の終わりで見る */
  function sourceUrlKind(contentType, url) {
    const ct = String(contentType || '').toLowerCase();
    if (/application\/pdf/.test(ct)) return 'pdf';
    if (/text\/html|application\/xhtml/.test(ct)) return 'web';
    if (/^text\//.test(ct)) return 'text';
    if (/\.pdf($|[?#])/i.test(String(url || ''))) return 'pdf';
    return ct ? null : 'web';
  }
  /**
   * ページの字を、そのページの文字コードで読む。日本の役所・学校のページには Shift_JIS・EUC-JP がまだある
   * （UTF-8 として読むと文字化けして、語を拾えない）。決める順: Content-Type の charset → ページの meta → UTF-8
   */
  function decodeHtmlBytes(u8, contentType) {
    const pick = (cs) => { try { return cs ? new TextDecoder(cs.trim().toLowerCase()) : null; } catch (_) { return null; } };
    let dec = pick((/charset=([^;\s]+)/i.exec(String(contentType || '')) || [])[1]);
    if (!dec) {
      const head = new TextDecoder('latin1').decode(u8.subarray(0, 4096));
      dec = pick((/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1]);
    }
    return (dec || new TextDecoder('utf-8')).decode(u8);
  }
  /**
   * ページの HTML から、本文の字と題を取り出す（ブラウザの DOMParser を使う。スクリプトは動かない）
   * メニュー・ヘッダー・フッターなど本文でないところは外す。本文らしい場所（article・main）があればそこだけ
   * @returns {{title:string, text:string}}
   */
  function htmlToSourceText(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const title = ((doc.querySelector('meta[property="og:title"]') || {}).content || doc.title || '').trim();
    doc.querySelectorAll('script,style,noscript,template,svg,canvas,iframe,form,nav,header,footer,aside,[aria-hidden="true"],[hidden]').forEach((n) => n.remove());
    const root = doc.querySelector('article') || doc.querySelector('main') || doc.querySelector('[role="main"]') || doc.body;
    if (!root) return { title, text: '' };
    root.querySelectorAll('br').forEach((n) => n.replaceWith('\n'));
    root.querySelectorAll('p,div,li,dt,dd,h1,h2,h3,h4,h5,h6,tr,section,article,table,blockquote,pre,figcaption').forEach((n) => n.append('\n'));
    root.querySelectorAll('td,th').forEach((n) => n.append('\t'));
    const lines = root.textContent.split('\n').map((x) => x.replace(/[ \t\u00a0\u3000]+/g, ' ').trim()).filter(Boolean);
    return { title, text: lines.join('\n') };
  }

  /* ───────── 取り出した字を残す（IndexedDB） ───────── */
  const DB = 'dictation-sources', STORE = 'texts';
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'key' }); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB を開けません'));
    });
    dbp.catch(() => { dbp = null; });
    return dbp;
  }
  const wrap = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const keyOf = (sid, id) => `${sid}:${id}`;
  async function sourceTextPut(sid, id, text) { const db = await open(); await wrap(db.transaction(STORE, 'readwrite').objectStore(STORE).put({ key: keyOf(sid, id), sid, text })); }
  async function sourceTextGet(sid, id) { const db = await open(); const r = await wrap(db.transaction(STORE, 'readonly').objectStore(STORE).get(keyOf(sid, id))); return r ? r.text : ''; }
  async function sourceTextDelete(sid, id) { const db = await open(); await wrap(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(keyOf(sid, id))); }
  /** keepSids に入っていないタブの字を消す（閉じて期間を過ぎたタブなど）。消した数 */
  async function sourceTextSweep(keepSids) {
    const db = await open();
    const all = await wrap(db.transaction(STORE, 'readonly').objectStore(STORE).getAll());
    const gone = (all || []).filter((r) => !keepSids.has(r.sid));
    if (!gone.length) return 0;
    const os = db.transaction(STORE, 'readwrite').objectStore(STORE);
    await Promise.all(gone.map((r) => wrap(os.delete(r.key))));
    return gone.length;
  }

  Object.assign(global, {
    SOURCE_MAX_BYTES, sourceKindOf, zipEntries, docxXmlToText, pptxSlideXmlToText, xlsxToText, extractSourceText, fileToBase64,
    selectSourceExcerpts, recentChatHint, normalizeSourceUrl, sourceUrlKind, decodeHtmlBytes, htmlToSourceText, sourceTextPut, sourceTextGet, sourceTextDelete, sourceTextSweep,
  });
})(typeof window !== 'undefined' ? window : globalThis);
