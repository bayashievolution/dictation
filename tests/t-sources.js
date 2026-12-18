// ソースの資料を読む部分（sources.js・gemini.js の parseSourceReadJson・v0.24.164）を、実物の関数のまま検査する。
// Word・Excel・PowerPoint は zip に入った XML。テストの中で本物の zip を作って、取り出しまで通す
const fs = require('fs'), path = require('path'), vm = require('vm'), zlib = require('zlib');
const SRC = path.resolve(process.env.SRC || __dirname + '/../');
let fail = 0;
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '✓' : '✕'} ${label}` + (ok ? '' : `\n    得 ${JSON.stringify(got)}\n    期 ${JSON.stringify(want)}`));
  if (!ok) fail++;
};
const file = path.join(SRC, 'sources.js');
if (!fs.existsSync(file)) { console.log('✕ sources.js が無い'); process.exit(1); }
const ctx = { TextDecoder, URL, DataView, Uint8Array, Map, Set, Blob, Response, DecompressionStream, String, Number, Math, JSON, Array, Promise, console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
// gemini.js から返事を読む関数だけ取り出す
const g = fs.readFileSync(path.join(SRC, 'gemini.js'), 'utf8');
const i = g.indexOf('function parseSourceReadJson');
vm.runInContext(g.slice(i, g.indexOf('\n}\n', i) + 3), ctx);

/** 本物の zip を作る（deflate で縮める） */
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
const asFile = (buf, name) => { const b = new Blob([buf]); b.name = name; return b; };

(async () => {
  console.log('■ 種類を見分ける');
  eq('拡張子から', ['a.PDF', 'b.docx', 'c.xlsx', 'd.pptx', 'e.txt', 'f.md', 'g.doc', 'h.png'].map((n) => ctx.sourceKindOf(n, '')), ['pdf', 'docx', 'xlsx', 'pptx', 'text', 'text', null, null]);

  console.log('\n■ Word');
  const docXml = '<w:document><w:body><w:p><w:r><w:t>自立活動の</w:t></w:r><w:r><w:t xml:space="preserve">指導案</w:t></w:r></w:p><w:p><w:r><w:t>個別の指導計画 &amp; 評価</w:t></w:r></w:p><w:p></w:p></w:body></w:document>';
  eq('段落ごとに 1 行・記号を戻す', ctx.docxXmlToText(docXml), '自立活動の指導案\n個別の指導計画 & 評価');
  const docx = await ctx.extractSourceText(asFile(makeZip({ '[Content_Types].xml': '<x/>', 'word/document.xml': docXml }), 'a.docx'), 'docx');
  eq('本物の zip から取り出す', docx.text, '自立活動の指導案\n個別の指導計画 & 評価');

  console.log('\n■ PowerPoint');
  const s1 = '<p:sld><a:p><a:r><a:t>研究会の流れ</a:t></a:r></a:p><a:p><a:r><a:t>協議の柱</a:t></a:r></a:p></p:sld>';
  const s2 = '<p:sld><a:p><a:r><a:t>ICT </a:t></a:r><a:r><a:t>活用</a:t></a:r></a:p></p:sld>';
  const pptx = await ctx.extractSourceText(asFile(makeZip({ 'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>最後</a:t></a:r></a:p></p:sld>', 'ppt/slides/slide1.xml': s1, 'ppt/slides/slide2.xml': s2 }), 'b.pptx'), 'pptx');
  eq('スライドの番号順（10 枚目が 2 枚目の前に来ない）', pptx.text, '【スライド1】\n研究会の流れ\n協議の柱\n\n【スライド2】\nICT 活用\n\n【スライド3】\n最後');
  eq('枚数', pptx.size, '3枚');

  console.log('\n■ Excel');
  const shared = '<sst><si><t>観点</t></si><si><t>評価規準</t></si><si><r><t>知識・</t></r><r><t>技能</t></r></si></sst>';
  const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>3</v></c><c r="C2" t="inlineStr"><is><t>直接</t></is></c></row></sheetData></worksheet>';
  eq('共有の字・数・直接の字', ctx.xlsxToText(shared, [sheet]), '観点\t評価規準\n知識・技能\t3\t直接');
  const xlsx = await ctx.extractSourceText(asFile(makeZip({ 'xl/sharedStrings.xml': shared, 'xl/worksheets/sheet1.xml': sheet }), 'c.xlsx'), 'xlsx');
  eq('本物の zip から', [xlsx.text, xlsx.size], ['観点\t評価規準\n知識・技能\t3\t直接', '1シート']);

  console.log('\n■ 壊れたファイル');
  let err = '';
  try { await ctx.extractSourceText(asFile(Buffer.from('not a zip'), 'x.docx'), 'docx'); } catch (e) { err = e.message; }
  eq('zip でなければ分かる言葉で止める', /zip として読めませんでした/.test(err), true);

  console.log('\n■ 質問に近いところを選ぶ');
  eq('収まるなら全部', ctx.selectSourceExcerpts([{ name: 'A', text: '短い資料' }], '何', 100), '《A》\n短い資料');
  const long = Array.from({ length: 30 }, (_, k) => (k === 17 ? '合理的配慮の提供について、学校は本人と保護者と合意形成を図る。' : `段落${k}の関係ない話です。`.repeat(30))).join('\n');
  const ex = ctx.selectSourceExcerpts([{ name: '指導案', text: long }], '合理的配慮はどう決める？', 1500);
  eq('質問の語を含むところを選ぶ・上限を守る', [ex.includes('合理的配慮の提供'), ex.length <= 1500 + 10], [true, true]);
  /* v0.24.165: 言葉の少ない質問でも、直前のやりとりを手がかりに選ぶ */
  const vague = ctx.selectSourceExcerpts([{ name: '指導案', text: long }], 'それ、資料だと？', 1500);
  eq('直前のやりとりが無いと選べない（前提の確認）', vague.includes('合理的配慮の提供'), false);
  const hint = ctx.recentChatHint([{ role: 'user', content: '合理的配慮はだれと決める？' }, { role: 'assistant', content: '記録では、保護者と話し合うと話されていました。' }]);
  const withHint = ctx.selectSourceExcerpts([{ name: '指導案', text: long }], 'それ、資料だと？', 1500, hint);
  eq('直前のやりとりを手がかりに選ぶ', withHint.includes('合理的配慮の提供'), true);
  eq('やりとりは新しい 2 往復ぶん・1 つ 300 字まで・考え中は入れない', ctx.recentChatHint([
    { role: 'user', content: '古い' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'x'.repeat(500) },
    { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }, { role: 'assistant', content: '', thinking: true },
  ]), ['a', 'x'.repeat(300), 'b', 'c'].join('\n'));

  console.log('\n■ URL の資料（v0.24.167）');
  if (typeof ctx.normalizeSourceUrl !== 'function') { console.log('✕ URL の資料の関数が無い'); fail++; } else {
    eq('https から書いたものはそのまま（# は外す）', ctx.normalizeSourceUrl(' https://www.mext.go.jp/a/b.htm#top '), 'https://www.mext.go.jp/a/b.htm');
    eq('www. から書いたら https を補う', ctx.normalizeSourceUrl('www.mext.go.jp/a'), 'https://www.mext.go.jp/a');
    eq('URL でない字・ほかの種類は入れない', [ctx.normalizeSourceUrl('こんにちは'), ctx.normalizeSourceUrl('javascript:alert(1)'), ctx.normalizeSourceUrl('file:///C:/a.pdf'), ctx.normalizeSourceUrl('')], [null, null, null, null]);
    eq('種類: Content-Type で見る', [ctx.sourceUrlKind('application/pdf', 'x'), ctx.sourceUrlKind('text/html; charset=UTF-8', 'x.pdf'), ctx.sourceUrlKind('text/plain', 'x')], ['pdf', 'web', 'text']);
    eq('種類: 無ければ URL の終わりで見る・画像などは読まない', [ctx.sourceUrlKind('', 'https://a.jp/b.pdf?x=1'), ctx.sourceUrlKind('', 'https://a.jp/'), ctx.sourceUrlKind('image/png', 'https://a.jp/c.png')], ['pdf', 'web', null]);
    const sjis = Uint8Array.from([0x93, 0xC1, 0x95, 0xCA, 0x8E, 0x78, 0x89, 0x87]);
    eq('Shift_JIS のページ（Content-Type で）', ctx.decodeHtmlBytes(sjis, 'text/html; charset=Shift_JIS'), '特別支援');
    const meta = Buffer.concat([Buffer.from('<html><head><meta charset="shift_jis"></head><body>'), Buffer.from(sjis)]);
    eq('Shift_JIS のページ（ページの meta で）', ctx.decodeHtmlBytes(new Uint8Array(meta), 'text/html').endsWith('特別支援'), true);
    eq('書いていなければ UTF-8', ctx.decodeHtmlBytes(new Uint8Array(Buffer.from('特別支援')), 'text/html'), '特別支援');
  }

  console.log('\n■ AI の返事を読む');
  eq('前後に字が付いていても読む', JSON.stringify(ctx.parseSourceReadJson('はい。\n{"terms":["自立活動","自立活動"," 個別の指導計画 "],"gist":"指導案です。"}\nどうぞ')), JSON.stringify({ terms: ['自立活動', '個別の指導計画'], gist: '指導案です。' }));
  eq('読めなければ空', JSON.stringify(ctx.parseSourceReadJson('ごめんなさい')), JSON.stringify({ terms: [], gist: '' }));

  console.log(fail ? `\n✕ ${fail} 件失敗` : '\nすべて通過');
  process.exit(fail ? 1 : 0);
})();
