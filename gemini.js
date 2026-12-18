/**
 * dictation — Gemini API クライアント
 * v0.1 話し言葉チャンクを読みやすい文章に整形
 */

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const SYSTEM_PROMPT = `あなたは講義・会議の音声認識結果を読みやすい文章に整える編集者です。

ルール：
- 「えーと」「あのー」「まぁ」などのフィラー・言い直しを削除
- 句読点「、。」と改行を適切に補完
- 意味を変えず、推測で内容を足さない
- 話題が変わった場合、その段落の冒頭に「## 見出し」形式で簡潔な見出しを付ける
- 文末は直前の文脈に合わせて敬体/常体を統一
- 明らかな誤認識は文脈から自然に補正してよい（人名・専門用語など）
- 誰が話したかは書かない。行の頭に名前や「話者A」などのラベルを付けない
- 出力は整形後のテキストのみ。前置きや説明は絶対に付けない`;

/* ───────── 録音の文脈（語彙ヒント） v0.16.0 ─────────
 *
 * 講義や会議は分野の語彙がほぼ決まっている。日本語の音声認識でいちばん誤るのは
 * 同音異義語（家庭/課程/過程、期間/機関/器官）と固有名詞で、これは音だけでは
 * 原理的に決められない。「いま何の話をしているか」を先に渡せば正しく選べる。
 * 実例: Web Speech は「Gemini」を「ジムニー」と書いた。語彙を渡せば防げる類の誤り。
 *
 * ただし渡しすぎると、モデルは「聞こえた内容」ではなく「文脈から予想される内容」を
 * 書き始める。音声が不明瞭なときに、言っていないことを自然な文で埋めてしまうのが
 * いちばん危ない壊れ方なので、
 *   - 文脈は「語彙」として渡し、「筋書き」としては渡さない
 *   - 補完禁止をプロンプト側で必ず明示する（buildNoInventionRule）
 * の2点をセットで守る。
 */

/**
 * セッションの文脈を、プロンプトに載せるブロックにする。
 * 中身が何も無ければ空文字列を返す（不要な前置きを増やさない）。
 * @param {object} [ctx] - { field, speakers, terms, topicPath, flow }
 */
/**
 * 直前の文脈を、末尾から max 字に縮める (v0.24.55・Gemini のトークン節約)
 *
 * 文字起こしの「直前の文脈」は表記の参考にしか使わない（続きを書かせない）のに、
 * 直近3段落をそのまま送っていた。v0.24.51 で見出し追加が5分ぶんをまとめるようになり、
 * そのうち1段落が数千字になる。**それを音声のかたまりごと（12〜20秒ごと）に毎回送っていた。**
 * 文の途中から始まらないよう、前半に句点があればそこから。
 */
function tailForContextHint(text, max) {
  const t = String(text || '').trim();
  if (!max || t.length <= max) return t;
  let s = t.slice(-max);
  const cut = s.search(/[。！？!?\n]/);
  if (cut >= 0 && cut < max * 0.5) s = s.slice(cut + 1);
  return s.trim();
}

/**
 * Gemini の使用量を、処理ごとに数える (v0.24.55)
 *
 * やっさん「Geminiのトークン節約を工夫してほしい」。何にどれだけ使っているかが分からないと
 * 工夫の当たり外れも分からない。返事の usageMetadata（Gemini が数えた実数）を足していき、
 * 録音を止めたときに診断ログへ1行で出す。料金には換算しない（単価は変わるので、言い切れない）。
 */
const _geminiUsage = {};
function geminiUsageAdd(feature, meta) {
  if (!meta) return;
  const k = feature || 'other';
  const u = _geminiUsage[k] || (_geminiUsage[k] = { calls: 0, input: 0, audio: 0, output: 0 });
  u.calls++;
  u.input += Number(meta.promptTokenCount) || 0;
  u.output += (Number(meta.candidatesTokenCount) || 0) + (Number(meta.thoughtsTokenCount) || 0);
  for (const d of meta.promptTokensDetails || []) {
    if (d && d.modality === 'AUDIO') u.audio += Number(d.tokenCount) || 0;
  }
  // v0.24.104: 月ごとにも覚えておく（設定のいちばん下の「使用量」のカード。usage.js）
  if (typeof usageRecordGemini === 'function') usageRecordGemini(k, meta);
}
function geminiUsageReset() { for (const k of Object.keys(_geminiUsage)) delete _geminiUsage[k]; }
function geminiUsageSnapshot() { return JSON.parse(JSON.stringify(_geminiUsage)); }

const GEMINI_USAGE_LABELS = {
  transcribe: '文字起こし', diarize: '話者判別', 'context-extract': '文脈', 'live-refine': 'ライブ整形',
  'live-heading': '見出し追加', 'live-summary': 'ライブ要約', 'whole-refine': '全体整形', summary: '要約', title: 'タイトル', chat: '質問',
  osd: '字幕', 'memo-refine': 'メモ整形', other: 'その他',
  // v0.24.173: 資料（ソース）の 2 つは名前を付け忘れていて、使用量のカードに「source-pdf」と出ていた（やっさん「source-pdfっていう表現がよくわからない」）。
  // PDF を字にするのも、語と要点を取り出すのも、利用者から見れば「資料の読み込み」なので同じ名前にし、カードでは 1 行にまとめる
  'source-read': '資料の読み込み', 'source-pdf': '資料の読み込み',
};
/** 診断ログに出す1行。使っていなければ空 */
function formatGeminiUsage(snap) {
  const keys = Object.keys(snap || {}).filter((k) => snap[k] && snap[k].calls);
  if (!keys.length) return '';
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  let ti = 0, to = 0;
  const parts = keys.map((k) => {
    const u = snap[k];
    ti += u.input; to += u.output;
    const audio = u.audio ? `（うち音声 ${n(u.audio)}）` : '';
    return `${GEMINI_USAGE_LABELS[k] || k} ${u.calls}回 入力 ${n(u.input)}${audio} / 出力 ${n(u.output)}`;
  });
  return `Gemini の使用量（トークン）: 合計 入力 ${n(ti)} / 出力 ${n(to)} ― ${parts.join('、')}`;
}

function buildContextBlock(ctx) {
  if (!ctx) return '';
  const lines = [];
  const push = (label, v) => {
    const t = (v || '').toString().trim();
    if (t) lines.push(`${label}: ${t.replace(/\s*\n\s*/g, ' / ')}`);
  };
  push('分野・場面', ctx.field);
  push('話者', ctx.speakers);
  push('この場でよく出る語', ctx.terms);
  push('いまの議題', Array.isArray(ctx.topicPath) ? ctx.topicPath.filter(Boolean).join(' > ') : ctx.topicPath);
  push('直前の流れ', ctx.flow);
  if (!lines.length) return '';
  return [
    '【この録音について（表記や語の判断に使う参考情報）】',
    ...lines,
    '※ これは語彙のヒントであって台本ではない。ここに書かれていることを',
    '　 音声より優先したり、書かれている内容を補ったりしないこと。',
  ].join('\n');
}

/**
 * v0.24.118: 録音中の文字起こしと整形で、行の頭に名前を付けさせない
 * 模擬授業で、名前を決めていないのに「中野　…」「吉澤　…」と行ごとに名前が付いた（実機 2026-11-10）。
 * 文脈の「話者」は空だった。録音中の道は声を聞き分けていない（話者判別は別の機能）ので、
 * 名前を付けるのは当てずっぽう。前は SYSTEM_PROMPT に「話者名は文脈から補正してよい」とあり、
 * 一度付くと「直前の文脈」に入って次の区間にも続いていた。
 * 音声の中で呼ばれた名前（「中野さん、どう？」）は本文にそのまま残す。消すのはラベルだけ。
 */
const NO_SPEAKER_LABEL_RULE = '- 誰が話したかは書かない。行や段落の頭に名前・「話者A」・「先生」「生徒」などのラベルを付けない（直前の文脈に付いていても、まねしない）。音声の中で呼ばれた名前は本文にそのまま書く';

/**
 * 同じ部分の別の聞き取り（Web Speech）を渡すブロック (v0.24.144)
 * 中身が無い・整形の元と全く同じなら、何も足さない（同じものを 2 回読ませても意味がない）
 */
function buildAltHearingBlock(altText, mainText) {
  const alt = String(altText || '').trim();
  if (!alt || alt.replace(/\s+/g, '') === String(mainText || '').replace(/\s+/g, '')) return [];
  return [
    '【同じ部分の別の聞き取り（Web Speech・精度は低め）】',
    alt,
    '- 整形の元は【新しい生チャンク】。別の聞き取りは、聞き違いを確かめるためだけに使う',
    '- 2 つで語が違い、別の聞き取りのほうが文脈に合うときだけ、その語に置き換えてよい',
    '- 別の聞き取りにしか無い文・語句は足さない（区切りの位置がずれているため）',
    '',
  ];
}

/** 「聞こえていないことを書かない」を毎回はっきり伝える */
function buildNoInventionRule({ source = '音声' } = {}) {
  // source: 「何に無い内容を足すな」の「何」。文字起こしの経路は音声そのもの。
  // 要約は v0.24.3 でメモも素材になったので、そこだけ「資料」になる。
  // ここで「音声」と言い続けると「メモにしか無いことは落とせ」と読めてしまう。
  return [
    `- ${source}に無い内容は絶対に足さない。文脈や参考情報から推測して補完しない`,
    '- 聞き取れない箇所は [不明瞭] と書く。それらしい言葉で埋めない',
  ].join('\n');
}

/**
 * チャンクの「切り口」をモデルに正直に伝えるブロックを作る (v0.18.0)
 *
 * v0.17.1 で「この音声は断片です」と教えたら捏造は止まったが、あれは全チャンクに
 * 無条件で言っていた。v0.18.0 で無音位置を狙って切るようになった結果、
 * 大半のチャンクは**文の切れ目で始まり、文の切れ目で終わる**ようになる。
 * それを「断片だ」と言い続けるのは今度はこちらが嘘をついていることになり、
 * 実際には最後まで聞こえている文まで途中で止めさせかねない。
 *
 * なので切り口の実態に合わせて言うことを変える。片側だけ強制的に切れた場合は
 * その側だけ警告する。
 *
 * @param {{startsAtSilence?: boolean, endsAtSilence?: boolean}} [edges]
 *   省略時は「両側とも不明」＝ v0.17.1 と同じ最大限の警告（後方互換）
 */
function buildChunkEdgeRule(edges) {
  const head = edges && edges.startsAtSilence === true;
  const tail = edges && edges.endsAtSilence === true;

  if (head && tail) {
    return [
      '■ この音声の切り出しについて',
      'これは長い録音の一部ですが、**前後とも無音の切れ目で区切られています。**',
      '聞こえた範囲はそれ自体でひとまとまりになっているはずです。',
      '- 聞こえたとおりに書く。前後を推測して足さない',
    ].join('\n');
  }

  const lines = ['■ 最重要：この音声は「断片」です'];
  if (!head && !tail) {
    lines.push(
      'これは長い録音を機械的に切り出したものです。',
      '**文の途中から始まり、文の途中で終わることがあります。それが正常な入力です。**',
    );
  } else if (!head) {
    lines.push(
      'これは長い録音を機械的に切り出したもので、**文の途中から始まっている可能性があります。**',
      '（終わりのほうは無音の切れ目なので、最後まで聞こえているはずです）',
    );
  } else {
    lines.push(
      'これは長い録音を機械的に切り出したもので、**文の途中で終わっている可能性があります。**',
      '（始まりは無音の切れ目なので、頭から聞こえているはずです）',
    );
  }
  if (!head) {
    lines.push(
      '- 途中から始まっていても、聞こえたとおりに書く。前を推測して補わない',
      '  （例: 音声が「はないので大丈夫ですが」で始まるなら、そのまま書く。',
      '   「実害」などの頭を勝手に足さない）',
    );
  }
  if (!tail) {
    lines.push(
      '- 途中で終わっていても、**続きを作らない**。聞こえたところで止める',
      '  （文として不完全なまま終わってよい。整った文にするために言葉を足さない）',
    );
  }
  return lines.join('\n');
}

/**
 * 生チャンクを Gemini で整形する
 * @param {object} args
 * @param {string} args.apiKey - Gemini API キー
 * @param {string} args.context - 直前の整形済み文脈（2-3段落）
 * @param {string} args.newChunk - 整形したい生の音声認識テキスト
 * @returns {Promise<string>} 整形後テキスト
 */
/**
 * 非同期スリープ（リトライ間隔用）
 */
function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * Gemini generateContent の薄い呼び出し。
 * - 429(レート制限) / 5xx / Failed to fetch は指数バックオフでリトライ
 * - 4xx系（401, 400など）は即時throw
 * - 応答が空（finishReason付き）も throw（呼び出し側でneeds-retry化）
 */
/**
 * モデル由来の汚染（思考モード漏れ・繰り返しハルシネーション・メタテキスト）を
 * 出力テキストから剥がすサニタイザ。
 *
 * 対処する既知パターン:
 *  - 【思考開始】...【思考終了】 ブロック
 *  - 【思考開始】のみで終了マーカーなし（ハルシネーションで壊れた応答）
 *  - 「音声内容の確認:」「詳細な確認と整形:」等のメタ見出し
 *  - 「- 「xxx」 -> 「yyy」」形式の思考的箇条書き
 *  - 「最終的な整形案:」マーカー（以降を採用）
 *  - 「のののの…」「を、からしに、を、からしに…」等の繰り返しループ
 */
function _stripThinkingArtifacts(text) {
  if (!text) return text;
  let t = text;
  const originalLen = t.length;
  const events = [];

  // 1. 【思考開始】〜【思考終了】 ブロック削除
  const thinkBlockRe = /【思考[^】]*】[\s\S]*?【思考[^】]*(?:終了|終わり|ここまで|end)[^】]*】\s*:?／?/g;
  if (thinkBlockRe.test(t)) {
    t = t.replace(thinkBlockRe, '');
    events.push('思考ブロック除去');
  }

  // 2. 「最終的な整形案」マーカーがあればそれ以降を本文採用、手前は原則破棄
  const finalRe = /(?:最終(?:的な?)?(?:整形案|出力|回答|結果|テキスト)|【出力】|【回答】|【整形結果】)\s*[:：]?\s*\n?/;
  const fm = t.match(finalRe);
  if (fm) {
    const idx = t.indexOf(fm[0]);
    const before = t.slice(0, idx).trim();
    const after  = t.slice(idx + fm[0].length).trim();
    // 手前が思考メタのみなら捨てる、そうでなければ連結
    if (/音声内容の確認|詳細な確認|これで.*(?:ルール|問題)|問題なさそう/.test(before) || before.length < 40) {
      t = after;
    } else {
      t = before + '\n' + after;
    }
    events.push('最終マーカー採用');
  }

  // 3. 【思考開始】だけあって終了マーカーがない場合 → 開始以降を切り捨て
  if (/【思考/.test(t)) {
    t = t.replace(/【思考[^】]*】[\s\S]*$/, '').trim();
    events.push('思考開始以降を切り捨て');
  }

  // 4. メタ見出し行（「音声内容の確認:」等）を削除
  const metaHeadRe = /^\s*(?:音声内容の確認|詳細な確認と整形|これで(?:ルール|問題)[^\n]*(?:確認|問題)|問題なさそう。?|ルールを適用して整形する。?|最終的な整形案)\s*[:：]?\s*$/gm;
  if (metaHeadRe.test(t)) {
    t = t.replace(metaHeadRe, '');
    events.push('メタ見出し除去');
  }

  // 5. 思考の箇条書き "- 「xxx」 -> 「yyy」" を削除
  const bulletRe = /^\s*-\s*「[^」]*」\s*(?:->|→)\s*「[^」]*」\s*$/gm;
  if (bulletRe.test(t)) {
    t = t.replace(bulletRe, '');
    events.push('思考箇条書き除去');
  }

  // 6. 繰り返しハルシネーション検出: 1〜20文字の短句が15回以上連続
  //    「のののの...」「を、からしに、を、からしに...」「ああああ...」等
  const repeatRe = /(.{1,20}?)\1{14,}/g;
  const repeatMatches = t.match(repeatRe);
  if (repeatMatches) {
    t = t.replace(repeatRe, (m, p1) => {
      const sample = p1.replace(/\s+/g, '').slice(0, 12);
      return `\n…[モデルが「${sample}」を繰り返して出力破綻。区間省略]…\n`;
    });
    events.push(`繰り返し検出×${repeatMatches.length}`);
  }

  // 7. 連続改行の圧縮
  t = t.replace(/\n{3,}/g, '\n\n');
  t = t.trim();

  // 8. 健全性: サニタイズで大きく削られた/ほぼ空になった場合は診断ログで通知
  if (window.diagLog && (events.length > 0 || Math.abs(t.length - originalLen) > 100)) {
    window.diagLog.info(`Gemini出力クリーニング: ${events.join(', ')} (${originalLen}→${t.length}字)`);
  }

  // 空になったら空文字を返す → 呼び出し側でneeds-retry扱い
  if (t.length < 3) return '';
  // 繰り返し検出「省略」マーカーしか残らなかった場合も空扱い
  if (/^(?:…\[[^\]]*\]…\s*)+$/.test(t)) return '';
  return t;
}

/**
 * Claude Code ブリッジに回せるなら回す (v0.24.0)
 *
 * **ここ1か所**で分岐する。各プロンプトには一切触らない。
 * Gemini 向けに積み上げた書き方（捏造を止める／「分かりません」を出しすぎない）を
 * そのまま使いたいので、body を畳んで送るだけにしてある。
 *
 * 繋がらなければ null を返し、呼び出し側は今までどおり Gemini に行く。
 * ただし**戻したことは画面に出す**（黙って戻すと、サブスクで済ませたいのに
 * 気づかないまま Gemini のトークンを使い続けることになる）。
 *
 * @returns {Promise<string|null>} 文字列なら Claude の結果。null なら Gemini へ
 */
/**
 * その処理がいまどちらに回るか (v0.24.12)
 *
 * やっさんの要望:
 * > 右上に出るやつを、要約生成中（Claude）とか要約生成中（Gemini）とか
 * > 出るとさらにいいね
 *
 * **分からないときは Gemini と言う。** 外して「Claude」と出すより、
 * 外して「Gemini」と出すほうが安全側（実際には落ち先が Gemini なので）。
 */
function aiEngineForFeature(feature) {
  if (typeof claudeBridgeIsEnabled !== 'function' || !claudeBridgeIsEnabled()) return 'gemini';
  if (typeof claudeBridgeFeatureAllowed !== 'function' || !claudeBridgeFeatureAllowed(feature)) return 'gemini';
  // もう駄目だと分かっているときは呼びに行かないので Gemini
  if (typeof claudeBridgeBrokenReason === 'function' && claudeBridgeBrokenReason()) return 'gemini';
  return 'claude';
}

/** 画面に出す名前。Claude / Gemini */
function aiEngineName(feature) {
  return aiEngineForFeature(feature) === 'claude' ? 'Claude' : 'Gemini';
}

/**
 * サインインのしかた (v0.24.21)
 * インストール式ならインストーラーがサインインまで進める。ブラウザ版は login.bat
 */
function claudeLoginHowTo() {
  const native = typeof claudeNativeAvailable === 'function' && claudeNativeAvailable();
  return native
    ? '連携アプリ（dictation-claude-setup.bat）をもう一度ダブルクリックしてサインインし、'
    : 'dictation フォルダの login.bat をダブルクリックしてサインインし、';
}

/**
 * その働きを Claude に回せるか（body を作る前の見込み）(v0.24.156)
 * 前は要約・タイトル・質問・メモの整形が、入口で「Gemini のキーが無い」と止めていた。
 * Claude Code だけの人は、表では Claude なのに「Gemini API キーが設定されていません」になった（refineWithGemini と extractContext は前から見ていた）。
 * 実際に回すかは _tryClaudeBridge が body まで見て決める（画像つきの質問などは Gemini に戻り、キーが無ければそこで失敗する）
 */
function _claudeCanTake(feature) {
  return typeof claudeBridgeIsEnabled === 'function' && claudeBridgeIsEnabled()
    && typeof claudeBridgeFeatureAllowed === 'function' && claudeBridgeFeatureAllowed(feature);
}

async function _tryClaudeBridge(body, feature) {
  if (typeof claudeBridgeShouldUse !== 'function') return null;   // 読み込まれていない
  if (!claudeBridgeShouldUse({ enabled: claudeBridgeIsEnabled(), feature, body })) return null;

  const prompt = claudeBridgePromptFromBody(body);
  if (!prompt) return null;

  // v0.24.9: もう駄目だと分かっているときは呼びに行かない。
  // 録音を止めると要約とタイトルを続けて回すので、ログイン切れだと
  // **確実に失敗する呼び出しをもう一度**やっていた。ただし**黙っては戻さない**。
  // v0.24.58: 失敗したら Gemini に回すかは設定で決める（claudeBridgeNoFallback）。オフなら回さず、3回試し直す
  const strict = typeof claudeBridgeNoFallback === 'function' && claudeBridgeNoFallback(feature);
  const sayFail = (error) => strict ? claudeBridgeNoFallbackMessage(error, feature) : claudeBridgeFallbackMessage(error);
  const giveUp = (error) => {
    if (!strict) return null;
    const e = new Error(`Claude で処理できませんでした（${feature}・Gemini には回していません）: ${error}`);
    e.claudeNoFallback = true;
    throw e;
  };

  const broken = typeof claudeBridgeBrokenReason === 'function' ? claudeBridgeBrokenReason() : '';
  if (broken) {
    if (window.statusNotice) {
      window.statusNotice('error', sayFail(broken), {
        detail: `Claude Code を使えない状態が続いています\n\n${broken}\n\n`
          + '── 直し方 ──\n'
          + claudeLoginHowTo() + '\n'
          + '設定の「接続を確認」を押してください。',
      });
    }
    return giveUp(broken);
  }

  // v0.24.52: 録音中に数十秒ごとに呼ぶものは考え込ませない（effort low）。
  // 待ち時間の上限も短くし、詰まったら次の回に譲る（溜まって何本も並ばないように）
  // v0.24.53: 会話を切らずに呼ぶ（session）。毎回 claude を起動し直すより 2 秒ほど速い（claude-runner.js に実測）
  const live = typeof claudeBridgeIsLive === 'function' && claudeBridgeIsLive(feature);
  // v0.24.58: 待つ時間は送る量で決める（以前は 120秒 / 180秒の決め打ちで、長い講義の要約が時間切れになっていた）
  const baseMs = typeof claudeBridgeTimeoutFor === 'function' ? claudeBridgeTimeoutFor(prompt.length, live) : (live ? 120000 : 180000);
  const tries = strict ? 1 + (typeof CLAUDE_BRIDGE_RETRIES === 'number' ? CLAUDE_BRIDGE_RETRIES : 3) : 1;
  let r;
  // v0.24.145: 見張りつきで呼ぶ（claude-watch.js）。右上に「返事を待っています」「試し直しています」「スタンバイ後、やり直しています」を出すため。
  // スタンバイから戻ったら返事をあきらめ、すぐやり直す（試し直しの回数には数えない。何度もスタンバイしても 2 回まで）
  let attempt = 0, wakes = 0, mode = 'run', prevWaitMs = 0;
  for (;;) {
    // v0.24.58: 試し直すたびに少し長く待つ（時間切れで落ちたなら、同じ長さで待っても同じ結果になりやすい）
    const timeoutMs = typeof claudeBridgeRetryTimeout === 'function' ? claudeBridgeRetryTimeout(baseMs, attempt) : baseMs;
    const opts = live ? { effort: 'low', timeoutMs, session: true } : { timeoutMs };
    r = typeof claudeWatchRun === 'function'
      ? await claudeWatchRun(prompt, opts, { feature, attempt, retries: tries - 1, mode, prevWaitMs })
      : await claudeBridgeRun(prompt, opts);
    if (r.wake && wakes < 2) {
      wakes++;
      mode = 'wake';
      if (window.diagLog) window.diagLog.info(`スタンバイから戻ったので、Claude Code の返事を待たずにやり直します（${feature}）`);
      continue;
    }
    if (r.ok && r.text) break;
    const more = attempt + 1 < tries && typeof claudeBridgeShouldRetry === 'function' && claudeBridgeShouldRetry(r.error);
    if (!more) break;
    if (window.diagLog) window.diagLog.info(`Claude Code で失敗したので試し直します（${feature} / ${attempt + 1}回目の試し直し・待つのは${Math.round(claudeBridgeRetryTimeout(baseMs, attempt + 1) / 1000)}秒）: ${r.error}`);
    prevWaitMs = timeoutMs;
    attempt++;
    mode = 'retry';
    await _sleep(2000);
  }
  if (r.ok && r.text) {
    if (window.diagLog) window.diagLog.info(`Claude Code で処理しました（${feature} / ${r.seconds}秒）`);
    return r.text;
  }
  if (window.diagLog) {
    window.diagLog.info(strict
      ? `Claude Code で処理できませんでした。Gemini には回しません（${feature}）: ${r.error}`
      : `Claude Code に回せなかったので Gemini で処理します（${feature}）: ${r.error}`);
  }
  // 待っても直らない種類（ログイン切れ等）は覚えて、次から呼ばない (v0.24.9)
  if (typeof claudeBridgeIsFatal === 'function' && claudeBridgeIsFatal(r.error)
      && typeof claudeBridgeMarkBroken === 'function') {
    claudeBridgeMarkBroken(r.error);
  }
  // v0.24.6: 理由によって言い分ける。中継が動いていて claude 側で失敗したときまで
  // 「繋がらない」と言うのは嘘で、start.bat を見に行っても直らない
  // v0.24.7: 出しっぱなしにしない。しばらくしたら消え、詳細は押したときだけ出す
  let msg = typeof claudeBridgeFallbackMessage === 'function'
    ? sayFail(r.error)
    : 'Claude で処理できなかったので Gemini で処理しました';
  // v0.24.149: 試し直してもだめだったとき（Gemini に回さない設定）は、右上の文言を「Claude 要約に失敗（3 回再試行）」の形に
  // （見本 https://claude.ai/artifact/WiLp7kmj4F1n8V942Ss73a でやっさんが案を採用）。理由は押したときのくわしくに残す
  if (strict && attempt > 0) {
    const name = (typeof CLAUDE_FEATURE_NAME === 'object' && CLAUDE_FEATURE_NAME[feature]) || '処理';
    msg = `Claude ${name}に失敗（${attempt} 回再試行）`;
  }
  // ログイン切れは放っておいて治らないので、詳細に直し方を添える (v0.24.8)
  const fix = /authenticat|OAuth|session expired|unauthorized|401/i.test(String(r.error || ''))
    ? '\n\n── 直し方 ──\n'
      + claudeLoginHowTo() + '\n'
      + '（ターミナルなら claude auth login）\n'
      + 'そのあと「接続を確認」を押すと直っているか分かります。'
    : '';
  const detail = `Claude Code に回せませんでした（${feature}）\n\n${r.error}${fix}`;
  if (window.statusNotice) window.statusNotice('error', msg, { detail });
  else if (window.setStatus) window.setStatus('error', msg, detail);
  return giveUp(r.error);
}

async function _callGemini(body, apiKey, { maxRetries = 2, retryBaseMs = 800, skipSanitize = false, feature = '', onEngine = null } = {}) {
  // v0.24.0: 後処理だけ、利用者自身の Claude Code に回せる
  const viaClaude = await _tryClaudeBridge(body, feature);
  // v0.24.17: **実際に答えたほう**を呼び出し側に知らせる。質問の吹き出しは
  // これを記録して名前を出す（「いま Claude に回る設定か」で出すと、
  // 失敗して Gemini に戻ったときに嘘になる）
  if (viaClaude !== null) { if (onEngine) onEngine('claude'); return viaClaude; }
  if (onEngine) onEngine('gemini');

  // 思考モードの出力混入を防ぐため、明示的に無効化。
  // thinkingBudget:0 だけだとまれに漏れるので includeThoughts:false も併用。
  if (!body.generationConfig) body.generationConfig = {};
  if (body.generationConfig.thinkingConfig === undefined) {
    body.generationConfig.thinkingConfig = {
      thinkingBudget: 0,
      includeThoughts: false,
    };
  }
  const url = `${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`;
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(`Gemini API エラー (${res.status}): ${errText.slice(0, 300)}`);
        err.status = res.status;
        // 429 / 500 / 502 / 503 / 504 はリトライ候補
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
          lastErr = err;
          if (window.diagLog) window.diagLog.info(`Gemini リトライ ${attempt+1}/${maxRetries} (status=${res.status})`);
          await _sleep(retryBaseMs * Math.pow(2, attempt) + Math.random() * 200);
          continue;
        }
        throw err;
      }
      const data = await res.json();
      if (typeof geminiUsageAdd === 'function') geminiUsageAdd(feature, data && data.usageMetadata);   // v0.24.55
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      const reason = data?.candidates?.[0]?.finishReason || '';
      if (!text) {
        // SAFETY / RECITATION は即 throw（再試行しても同じ結果）
        // それ以外（STOP 空・OTHER 等）はリトライしてみる
        const err = new Error(`Gemini 応答が空です（finishReason: ${reason || 'unknown'}）`);
        err.finishReason = reason;
        if (reason !== 'SAFETY' && reason !== 'RECITATION' && attempt < maxRetries) {
          lastErr = err;
          if (window.diagLog) window.diagLog.info(`Gemini リトライ ${attempt+1}/${maxRetries} (empty, reason=${reason || 'none'})`);
          await _sleep(retryBaseMs * Math.pow(2, attempt) + Math.random() * 200);
          continue;
        }
        throw err;
      }
      // 思考モードの漏れを保険サニタイズ。
      // v0.16.1: JSON を期待する呼び出しでは通さない。このサニタイザは散文向けで、
      // 「同じ短句が15回以上続いたら省略マーカーに置換」する処理を含むため、
      // 構造が決まっている JSON に当てると壊れて parse できなくなる。
      if (skipSanitize) return text;
      const cleaned = _stripThinkingArtifacts(text);
      if (cleaned !== text && window.diagLog) {
        window.diagLog.info(`Gemini 思考トークンを後処理で除去 (${text.length}→${cleaned.length}字)`);
      }
      return cleaned;
    } catch (e) {
      // ネットワーク層のエラー（TypeError: Failed to fetch 等）もリトライ候補
      if ((e.name === 'TypeError' || /Failed to fetch|NetworkError/i.test(e.message || '')) && attempt < maxRetries) {
        lastErr = e;
        if (window.diagLog) window.diagLog.info(`Gemini リトライ ${attempt+1}/${maxRetries} (network)`);
        await _sleep(retryBaseMs * Math.pow(2, attempt) + Math.random() * 200);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('Gemini 呼び出し失敗（リトライ上限）');
}

async function refineWithGemini({
  apiKey, context, newChunk, sessionContext, joinFragments = false, maxOutputTokens = 2048,
  // v0.24.54 ①: ライブ要約の目次の見出し。見出し追加のときに言葉をそろえる（やっさん採用の案①）
  headingHints = [],
  // v0.24.144: 同じ部分を Web Speech が聞き取った字（やっさんの案「Web Speech のものも一緒に送ると精度が高まるかな」）。
  // 聞き取りの方式が違うと間違え方も違うので、聞き違いの確かめに使う。ただし Web Speech は遠い声に弱く、区切りの位置もずれるので、
  // 整形の元はあくまで Groq の字。片方にしか無い文を足させない（buildAltHearingBlock）
  altText = '',
  // v0.24.52: 録音中の整形も、連携がオンなら Claude に回す（'live-refine'）。
  // 以前は 8〜10 秒かかるので回していなかったが、effort low とセッションの使い回しで縮めた。
  // 見出し追加は 'live-heading'、全体整形は 'whole-refine' を渡してくる
  feature = 'live-refine',
}) {
  // Claude に回るなら Gemini のキーは要らない（Web Speech モードは Gemini を一度も使わずに済む）
  const viaClaude = typeof claudeBridgeIsEnabled === 'function' && claudeBridgeIsEnabled()
    && typeof claudeBridgeFeatureAllowed === 'function' && claudeBridgeFeatureAllowed(feature);
  if (!apiKey && !viaClaude) throw new Error('Gemini API キーが設定されていません');
  if (!newChunk || !newChunk.trim()) return '';

  // 極端に短いチャンク（15文字未満）はそのまま生テキストを返す。
  // Gemini が空レスを返しやすく、整形しても情報が増えない。
  if (newChunk.trim().length < 15) {
    return newChunk.trim();
  }

  // v0.16.0: 文脈（語彙）を渡す。Web Speech の誤認識（例「Gemini」→「ジムニー」）は
  // ここで直せることがあるので、音声モードだけでなく整形にも効かせる。
  const ctxBlock = buildContextBlock(sessionContext);

  // v0.17.2: 短チャンクの統合で使う。入力が「同じ連続発話を機械的に切った断片の並び」
  // であることを教え、文の途中で切れた断片どうしを繋ぎ直させる。
  //
  // v0.17.1 で音声側に「断片を完成させるな」と入れた結果、捏造は止まった代わりに
  // 「になっていましたが、今回は…」のような頭の欠けた段落がそのまま残るようになった。
  // ここで繋ぐのは、**両方の断片が実際に手元にある**再構成であって創作ではない。
  // その区別をプロンプトで明示しないと、片側しか無いものまで補われてしまう。
  const fragmentBlock = joinFragments ? [
    '【入力の性質】',
    '以下は、同じ連続した発話を一定時間で機械的に区切った断片の並びです。',
    '空行で区切られた各断片は、文の途中で切れていることがあります。',
    '- 文の途中で切れている断片どうしは、**つないで元の1文に戻す**こと',
    '  （例:「…前回はカタカナ」＋「になっていましたが、今回は…」',
    '   →「…前回はカタカナになっていましたが、今回は…」）',
    '- つないでよいのは、**両方の断片が実際にここにある場合だけ**。',
    '  片方しか無いものに言葉を足して文を完成させてはいけない',
    '  （先頭が「になっていましたが」で始まり、その前の断片が無いなら、そのまま残す）',
    '',
  ] : [];

  // v0.24.54 ①: 目次と文字起こしの見出しが別々の言葉だと、目次から文字起こしの場所を探しにくい
  // （ライブ要約の側にも「文字起こしの見出しに合わせる」と頼んでいる）
  const hints = (headingHints || []).map((h) => String(h || '').trim()).filter(Boolean).slice(0, 30);
  const hintBlock = hints.length ? [
    '【見出しの候補（ライブ要約の目次）】',
    ...hints.map((h) => `- ${h}`),
    '見出しを付けるとき、内容がこの中のどれかに当たるなら、その言葉をそのまま使うこと。当てはまらなければ新しく付けてよい。',
    '',
  ] : [];

  const altBlock = buildAltHearingBlock(altText, newChunk);
  const userPrompt = [
    ...(ctxBlock ? [ctxBlock, ''] : []),
    ...altBlock,
    '【守ること】',
    NO_SPEAKER_LABEL_RULE,
    '',
    ...fragmentBlock,
    ...hintBlock,
    '【直前の整形済み文脈】',
    context || '（なし：これが最初のチャンクです）',
    '',
    '【新しい生チャンク（整形対象）】',
    newChunk,
  ].join('\n');

  const body = {
    system_instruction: {
      parts: [{ text: SYSTEM_PROMPT }],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: {
      temperature: 0.3,
      topP: 0.9,
      maxOutputTokens,
      responseMimeType: 'text/plain',
    },
  };

  const text = await _callGemini(body, apiKey, { feature: feature });
  return text.trim();
}

// キーは「シンプルさ」の意味:
//   low  = シンプルさ低 → 詳細（議事録風）
//   medium = 中間（バランス）
//   high = シンプルさ高 → 最もシンプル（キーワードのみ）
const SUMMARY_PROMPTS = {
  low: `あなたは講義・会議の文字起こしから詳細な議事録を作成する編集者です。

以下のルールで網羅的な要約を作ってください（詳細な議事録・復習用途）：
- 冒頭に「# 概要」として全体像と背景（内容がある分だけ。長さは内容次第）
- 「## 主要ポイント」として論点を箇条書き（**話された分だけ。数の目標は無い**）
- 「## 議論の流れ」として発言や議論の推移を段落で順に記述
- 「## 決定事項」「## 次のアクション」「## 検討課題」「## 背景・経緯」は、
  **そこに書ける内容が実際に話されているときだけ**追加する
- 重要な発言は「〜」で引用してよい
- 話題や話者が変わったら段落を分ける
- 「えーと」等のフィラーは無視
- 出力は Markdown 形式。前置きや説明は付けない`,

  medium: `あなたは講義・会議の文字起こしをバランスよく要約する編集者です。

以下のルールで要約してください：
- 冒頭に「# 概要」セクション（内容がある分だけ。1行で足りるならそれでよい）
- 次に「## 主要ポイント」として箇条書き（**話された分だけ。多くても8個**）
- 「## 決定事項」「## 次のアクション」「## 論点」は、**そこに書ける内容が
  実際に話されているときだけ**追加する
- 「えーと」等のフィラーは無視
- 出力は Markdown 形式。前置きや説明は付けない`,

  high: `あなたは講義・会議の文字起こしから最小限の要点だけを抽出する編集者です。

以下のルールで極めてシンプルな要約を作ってください：
- 冒頭に「# 概要」として全体像（2〜3行。短ければ1行でよい）
- 「## キーワード」として重要語句・固有名詞・数値を箇条書き
  （**実際に出てきた語だけ。数の目標は無い**）
- 「## 決定事項」は、実際に決まったことが話されているときだけ
- 接続詞・装飾は極力省く、体言止めと短文を多用
- 「えーと」等のフィラーは無視
- 出力は Markdown 形式。前置きや説明は付けない`,
};

/**
 * 要約が内容を作り出すのを防ぐブロック (v0.18.7)
 *
 * 実機で、123字の「文字起こしのテストをしている」だけの録音から、
 * 「新規プロジェクトの立ち上げ」「リソース管理」「会議室予約」「週次定例会議」
 * という**まったく話されていない議事録**が出た。
 *
 * プロンプトには「推測や創作はしない」と書いてあったのに効かなかった。
 * 原因は v0.17.1 とまったく同じ構造:
 *
 *   「主要ポイントを 5〜8 個」という**具体的な数の指示**が、
 *   「創作するな」という一般則より強く働く。
 *   123字から 5〜8 個の論点は取り出せないので、作るしかなくなる。
 *
 * なので禁止を足すのではなく、**数の要求を外した上で、入力が短いことは
 * 異常ではないと教える**（v0.17.1 で「この音声は断片です」と教えたのと同じ手）。
 */
function buildNoPaddingRule({ hasMemo = false } = {}) {
  return [
    '',
    hasMemo ? '■ 最重要：文字起こしとメモにある内容だけを書く'
            : '■ 最重要：文字起こしにある内容だけを書く',
    '- 文字起こしは短いことも、内容が乏しいこともある。**それが正常な入力です。**',
    '  （テストの録音、数十秒のメモ、雑談だけ、ということも普通にある）',
    '- **項目数や行数を満たすために、話されていないことを書かない。**',
    '  用意した見出しに書ける内容が無いなら、その見出しごと省く',
    '- 短い録音なら、短い要約で終えてよい。1〜2行の要約でも正しい出力です',
    '- 話されていないのに「会議で決まった」「今後の予定」などを補わない',
    buildNoInventionRule({ source: hasMemo ? '資料' : '音声' }),
  ].join('\n');
}

/**
 * メモを要約の素材に加えるときの扱い方 (v0.24.3)
 *
 * やっさんの確認「要約の中にノートの内容は反映されるんだっけ」→
 * されていなかったので入れた。講義中のメモには
 * 「あとで調べる」「ここが試験に出る」のような
 * **音声に出ていない情報**が入るから。
 *
 * 気をつけることが2つある。
 *
 * 1. **短いほうに引っ張られる。** メモは箇条書きの断片で、
 *    文字起こし全文に比べて圧倒的に短い。そのまま並べると
 *    目立つほうが骨格になる恐れがあるので、役割を明記する。
 * 2. **断片を埋めたくなる。** v0.18.7 で踏んだ穴と同じ構造で、
 *    「・ルーブリック要確認」の4文字から文節を作られては困る。
 *    書かれていない部分を想像で埋めないと明示する。
 *
 * 引用も止める。メモは発言ではないので、「〜」でくくると
 * 言っていないことを言ったことにしてしまう。
 */
function buildMemoRule() {
  return [
    '',
    '■ メモの扱い',
    '- 【文字起こし】が本体、【メモ】は書き手が録音中に手で書いた補足です',
    '- メモには音声に出ていないことが入る（あとで調べる、ここが重要、',
    '  固有名詞の正しい表記など）。**音声に無いからといって捨てない**',
    '- ただしメモは文字起こしより**ずっと短い**。短いほうに全体を引っ張られないこと。',
    '  要約の骨格は文字起こしで作り、メモはそこに足りない点を補う形で混せる',
    '- メモは文になっていない断片が多い。**書かれていない部分を想像で埋めない**。',
    '  断片のまま書くか、文字起こしの裏付けがあるときだけ文にする',
    '- メモは発言ではないので、「〜」で引用しない（引用は実際に話された言葉だけ）',
  ].join('\n');
}

/**
 * 文字起こしテキストから要約を生成
 * @param {object} args
 * @param {string} args.apiKey
 * @param {string} args.transcript - 要約対象の全文
 * @param {string} [args.memo] - メモ（v0.24.3。空なら以前と全く同じプロンプトになる）
 * @param {string} [args.title] - セッションタイトル（文脈補助）
 * @returns {Promise<string>} Markdown形式の要約
 */
// onEngine: 実際に答えるほう（'claude' / 'gemini'）が決まったら呼ぶ (v0.24.57)。
// Claude が失敗して Gemini に戻ったとき、右上の「要約生成中（Claude）」を直すため
async function summarizeWithGemini({ apiKey, transcript, memo, title, detail, sources = '', onEngine = null }) {
  if (!apiKey && !_claudeCanTake('summary')) throw new Error('Gemini API キーが設定されていません');   // v0.24.156: Claude に回るならキーは要らない
  if (!transcript || !transcript.trim()) throw new Error('要約対象のテキストがありません');

  // メモが空のときは何も添えない。v0.24.2 までと完全に同じプロンプトにして、
  // 「メモを入れたせいで要約が変わった」がメモを書いたときだけに限られるようにする
  const level = SUMMARY_PROMPTS[detail] ? detail : 'medium';
  const memoText = (memo || '').trim();
  const hasMemo = !!memoText;
  const instruction = SUMMARY_PROMPTS[level] + buildNoPaddingRule({ hasMemo })
                    + (hasMemo ? buildMemoRule() : '');

  // 実際の長さを添える。「短い」と言葉で言うより、数字のほうが効く
  const len = transcript.trim().length;
  const userPrompt = [
    title ? `【セッションタイトル】${title}` : '',
    `【文字起こし全文】（${len}字。短ければ短いなりの要約にすること）`,
    transcript,
    // 文字起こしの**あと**に置く。先に短いメモを読ませるとそれが骨格になりやすい
    hasMemo ? `【メモ】（${memoText.length}字。書き手の補足。本体は上の文字起こし）` : '',
    hasMemo ? memoText : '',
    // v0.24.164: ソースのタブで入れた資料の要点と語。表記をそろえ、話の背景をつかむため。要約するのは文字起こしで、資料にしか無いことは足さない
    String(sources || '').trim() ? `【参考: 入れた資料（ソース）の要点と語】（表記をそろえ、背景をつかむためのもの。要約するのは上の文字起こし。資料にしか無いことを要約に足さない）\n${String(sources).trim()}` : '',
  ].filter(Boolean).join('\n\n');

  // シンプルさに応じて温度と最大トークンを調整
  //   low(詳細) = 多く、 high(シンプル) = 少なく
  const cfg = {
    low:    { temperature: 0.4, maxOutputTokens: 8192 },  // 詳細
    medium: { temperature: 0.4, maxOutputTokens: 4096 },
    high:   { temperature: 0.3, maxOutputTokens: 1024 },  // シンプル
  }[level];

  const body = {
    system_instruction: {
      parts: [{ text: instruction }],
    },
    contents: [
      { role: 'user', parts: [{ text: userPrompt }] },
    ],
    generationConfig: {
      temperature: cfg.temperature,
      topP: 0.9,
      maxOutputTokens: cfg.maxOutputTokens,
      responseMimeType: 'text/plain',
    },
  };

  const text = await _callGemini(body, apiKey, { feature: 'summary', onEngine });
  return text.trim();
}

/**
 * 文字起こし・要約から短いタイトルを生成
 * @param {object} args
 * @param {string} args.apiKey
 * @param {string} [args.summary] - 要約（あれば優先参照）
 * @param {string} [args.transcript] - 文字起こし
 * @returns {Promise<string>} 5〜20文字程度のタイトル
 */
async function generateTitleWithGemini({ apiKey, summary, transcript }) {
  if (!apiKey && !_claudeCanTake('title')) throw new Error('Gemini API キーが設定されていません');   // v0.24.156: Claude に回るならキーは要らない
  const source = (summary && summary.trim()) || (transcript && transcript.trim()) || '';
  if (!source) throw new Error('タイトル生成の素材がありません');

  const instruction = [
    'あなたは会議・講義の記録に短いタイトルを付ける編集者です。',
    '以下のルールを絶対に守り、タイトルを1つだけ、1行で返します。',
    '- **1行**で書く（改行を絶対に入れない）',
    '- 10〜20文字の体言止めで、内容を端的に表す',
    '- 20文字を超えないように要点を絞る',
    '- 候補を複数書かない（1つだけ）',
    '- 装飾（「」・##・**・` など）や説明・前置きを一切付けない',
    '- 日付・時刻を含めない',
    '- 出力はタイトル文字列そのもののみ',
  ].join('\n');

  const userPrompt = [
    summary ? '【要約】\n' + summary.slice(0, 2000) : '',
    transcript ? '【文字起こし（冒頭）】\n' + transcript.slice(0, 1200) : '',
  ].filter(Boolean).join('\n\n');

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.3,
      topP: 0.9,
      maxOutputTokens: 256,
      responseMimeType: 'text/plain',
    },
  };

  const raw = await _callGemini(body, apiKey, { feature: 'title' });

  // AI が誤って改行や装飾を含めても安全に1行のタイトル文字列に整形する
  let cleaned = raw.trim()
    .replace(/^```[\w]*\n?|\n?```$/g, '')   // コードフェンス
    .replace(/^\*\*|\*\*$/g, '')             // 太字マーカー
    .replace(/^#+\s*/, '')                   // 見出し記号
    .replace(/^[「『"']+|["'」』]+$/g, '')    // 囲み
    .replace(/\r/g, '')
    .trim();

  // 改行が混ざったら最長行を採用。候補列挙防止。
  const lines = cleaned.split('\n').map(s => s.trim()).filter(Boolean);
  if (lines.length > 1) {
    // 最長の行をタイトルとして採用（短すぎる行の混入を防ぐ）
    cleaned = lines.sort((a, b) => b.length - a.length)[0];
  } else if (lines.length === 1) {
    cleaned = lines[0];
  }

  return cleaned
    .replace(/^[「『"']+|["'」』]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 40)
    .trim();
}

/**
 * 資料（文字起こし・メモ・要約）に基づいて質問に答えるチャット
 * @param {object} args
 * @param {string} args.apiKey
 * @param {object} args.contextSources - { transcript, memo, summary }
 * @param {Array} args.history - これまでの会話 [{role: 'user'|'assistant', content}]
 * @param {string} args.question - 新しい質問
 * @returns {Promise<string>} 回答（Markdown）
 */
/**
 * 記録について質問に答える
 *
 * ■ v0.22.2: 「資料からは分かりません」を出しすぎていた
 *
 * 実際の講義で、こうなった:
 *
 *   Q「ルーブリックの説明をまとめて」 → A「資料からはルーブリックの説明は分かりません」
 *   Q「現場に戻った際、どのような風に役に立つ？」 → A「資料からは分かりません」
 *
 * 評価の観点の話は実際にされていたので、**拾えたはず**だった。
 *
 * 原因はプロンプトの2行（v0.9.6 から変わっていない。私が壊したのではなく、
 * 短いテスト録音では答えが明らかだったので目立たなかっただけ）:
 *
 *   - 資料に書かれていることだけに基づいて答える（推測や外部知識は使わない）
 *   - 資料から答えが導けない場合は「資料からは分かりません」と正直に答える
 *
 * **逃げ道に名前が付いているのが致命的。** 「資料からは分かりません」という
 * 承認済みの決まり文句がある以上、資料を読み込んで繋ぎ合わせるより
 * そちらを出すほうが安い。さらに「推測は使わない」が、
 * **資料の中の発言どうしを結びつけること**まで禁止だと読まれていた。
 * それは推測ではなく読み取りなのに。
 *
 * v0.17.1 / v0.18.7 と同じ構造（具体的な指示が一般則に勝つ）の裏返し。
 * 禁止を緩めるのではなく、**やってほしいことを具体的に書く**方向で直した:
 * 別の言い方を探す／複数箇所をつなげる／直接述べられていないならそう断る。
 * 捏造の歯止め（資料に無い事実を足さない・引用は実際の言葉だけ）は残し、
 * 「分からない」の条件を**関連する発言が1つも無いとき**まで引き上げた。
 */
async function chatWithGemini({ apiKey, contextSources, history, question, onEngine = null }) {
  if (!apiKey && !_claudeCanTake('chat')) throw new Error('Gemini API キーが設定されていません');   // v0.24.156: Claude に回るならキーは要らない
  if (!question || !question.trim()) throw new Error('質問が空です');

  const ctx = contextSources || {};
  // v0.24.165: 言葉の決まり（やっさんの指定）: 「資料」＝入れた資料（ソース）、「記録」＝文字起こし・メモ・要約。
  // 前はどちらも「資料」と呼んでいて、「資料にはどう書いてある？」と聞くと、入れた資料ではなく文字起こしから答えることがありえた
  const records = [
    ctx.summary    ? '【記録: 要約】\n' + ctx.summary         : '',
    ctx.memo       ? '【記録: メモ】\n' + ctx.memo            : '',
    ctx.transcript ? '【記録: 文字起こし】\n' + ctx.transcript : '',
  ].filter(Boolean).join('\n\n');
  // v0.24.164: ソースのタブで入れた資料（質問に近いところ）。話されたことと区別できるように、別の見出しで最後に
  const sources = ctx.sources ? '【資料（ソース）】\n' + ctx.sources : '';

  const instruction = [
    'あなたは、会議・講義の内容について質問に答えるアシスタントです。手元には次の 2 種類があります。',
    '- **記録**: その会議・講義の文字起こし・メモ・要約（実際に話されたこと）',
    '- **資料**: 利用者が入れた資料（ソース。指導案・スライドなど、書かれたもの）',
    '利用者が「資料」と言ったら、入れた資料（ソース）のことです。文字起こし・メモ・要約は「記録」と呼び、資料とは呼びません。',
    '',
    '■ 答え方',
    '- 質問に関係するところを、記録と資料の中から**探して拾い上げて**答える',
    '- 「資料には」「資料では」と聞かれたら、資料（ソース）から答える。資料に無ければ、そう言ったうえで、記録で話されていることを添える',
    '- 質問の言葉がそのまま出てこなくても、**同じことを別の言い方で話している箇所**があれば、',
    '  それを根拠に答える（例: 「ルーブリック」と言っていなくても、評価の観点や段階の話を',
    '  していればそれは関係する）',
    '- 話が複数の箇所にまたがるときは、**つなげて1つの答えにする**。',
    '  **記録にある発言どうしを結びつけるのは推測ではなく読み取り**です',
    '- 直接そう述べられていないときは、**そう断ったうえで**関連する発言を示す',
    '  （例: 「『現場での活用』という言い方はされていませんが、次のことが話されています」）',
    '- 日本語で、Markdownで簡潔に。長い文より要点を箇条書きで',
    '',
    '■ してはいけないこと',
    '- 記録にも資料にも無い事実を足さない。外部知識で補わない',
    '- 引用は実際に話された言葉、または資料に書かれた言葉だけ。要約や言い換えを引用の形にしない',
    '- 資料から答えるときは「資料には」と断る。資料に書いてあることを、話されたことのように書かない（逆も同じ）',
    '',
    '■ 「分からない」と答えてよい場合',
    '- **関連するところが記録にも資料にも本当に1つも見つからないときだけ**です。',
    '  少しでも関係しそうな話があるなら、それを挙げるほうが役に立ちます',
    '- その場合も「分かりません」で終えず、記録では何が話されているのかを一言添える',
    '',
    '【記録】',
    records || '（記録なし）',
    '',
    '【資料】',
    sources || '（資料なし。入れた資料について聞かれたら、資料が入っていないと答える）',
  ].join('\n');

  const contents = [];
  for (const msg of (history || [])) {
    if (msg.thinking) continue;
    const role = msg.role === 'assistant' ? 'model' : 'user';
    contents.push({ role, parts: [{ text: msg.content }] });
  }
  contents.push({ role: 'user', parts: [{ text: question }] });

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents,
    generationConfig: {
      temperature: 0.5,
      topP: 0.9,
      maxOutputTokens: 2048,
      responseMimeType: 'text/plain',
    },
  };

  const text = await _callGemini(body, apiKey, { feature: 'chat', onEngine });
  return text.trim();
}

/**
 * 音声 Blob（webm）を Gemini で文字起こし＋軽く整形
 * @param {object} args
 * @param {string} args.apiKey
 * @param {Blob} args.audioBlob
 * @param {string} [args.contextHint]
 * @returns {Promise<string>}
 */
async function transcribeAudioWithGemini({ apiKey, audioBlob, contextHint, sessionContext, edges }) {
  if (!apiKey) throw new Error('Gemini API キーが設定されていません');
  if (!audioBlob || audioBlob.size === 0) return '';

  const base64 = await blobToBase64(audioBlob);

  const instruction = [
    'あなたは日本語音声認識と整形を同時に行う編集者です。',
    '以下のルールに従って、入力音声を文字起こしし、読みやすく整形してください。',
    '',
    buildChunkEdgeRule(edges),
    '',
    '■ 整形のルール',
    '- 句読点と改行を適切に補完',
    '- フィラー（えー、あー、まぁ、んー）を削除',
    '- 言い直しは自然な文に整える（ただし言っていない言葉を足さないこと）',
    '- 話題の切れ目では段落を分ける',
    '- 出力は整形済みテキストのみ、前置き・説明は不要',
    NO_SPEAKER_LABEL_RULE,
    '- 音声が無音・ノイズのみ・意味ある発話ゼロなら、空文字列のみ返す',
    // v0.24.34: 無言でキーボードを打っている間に「はい。」が17行並んだ（実機 2026-11-02）
    '- キーボードを打つ音・紙の音・物音は発話ではない。相づちしか聞き取れないのに「はい」「うん」と書かない',
    buildNoInventionRule(),
  ].join('\n');

  const userParts = [];
  const ctxBlock = buildContextBlock(sessionContext);
  const head = [];
  if (ctxBlock) head.push(ctxBlock, '');
  if (contextHint) {
    head.push(
      '【直前の文脈（表記の参考のみ。ここから話を続けて書かないこと）】',
      contextHint,
      '',
      '【次の音声を文字起こしして】',
    );
  } else {
    head.push('以下の音声を日本語で文字起こしし、整形してください。');
  }
  userParts.push({ text: head.join('\n') });
  userParts.push({ inline_data: { mime_type: audioBlob.type || 'audio/webm', data: base64 } });

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: userParts }],
    generationConfig: {
      temperature: 0.3,
      topP: 0.9,
      maxOutputTokens: 2048,
      responseMimeType: 'text/plain',
    },
  };

  // 音声文字起こしは finishReason 空＝本当に無音の場合があるので、
  // _callGemini の「空レスでリトライ」を無効化して即空文字列を返す
  try {
    const text = await _callGemini(body, apiKey, { maxRetries: 1, feature: 'transcribe' });
    return (text || '').trim();
  } catch (e) {
    // finishReason 空のとき（純粋な無音）は空文字列扱い
    if (e.message && /応答が空/.test(e.message) && !e.finishReason) return '';
    if (e.finishReason === 'STOP' || e.finishReason === 'OTHER') return '';
    throw e;
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * OSD（テレビ字幕風）向けに字幕バッファのテキストを整形する。
 * v0.13.31 改：字幕バッファ（dictation:liveCaption）から最新 N 行を読み込んで整形する形に変更。
 * 文字数はほぼ変えず、文節の途中改行であれば → を付ける。
 * 文脈から話題を推測して整形に生かすが、飛躍した推測は禁止。
 */
async function formatForOSDWithGemini({ apiKey, text, lineLength = 30, continuationMark = true }) {
  if (!apiKey) throw new Error('Gemini API キーが設定されていません');
  if (!text || !text.trim()) return '';

  // v0.13.31: やっさん指示で大幅にシンプル化。
  // - 文節・句読点ベースの改行ロジックは廃止
  // - 改行は **指定文字数（lineLength）で固定**
  // - 文節中の改行を検知した場合のみ、オプションで「→」を付加
  const N = Math.max(10, Math.min(100, Number(lineLength) || 30));
  // v0.13.31: 「→」の判定をシンプル化。
  // 句読点（、。！？）で終わる行 = 自然な区切り → 「→」不要
  // それ以外で改行された行 = 単語/文節の途中 → 「→」を付加
  // やっさん指摘：「なるほ\nど」「ホワイトベー\nス」のように単語途中で切れた時に
  // 「→」が付いていないケースがあった。判定ロジックを明確化することで安定化。
  const continuationLines = continuationMark
    ? [
        '- **行末が句読点（、。！？）でない場合は、その行末に必ず「→」を付ける**（単語・文節の途中で改行されている合図）。',
        '- 行末が句読点（、。！？）で終わっている場合は「→」を付けない（自然な区切り）。',
      ]
    : ['- 「→」継続マークは付けない（OFF 設定）'];

  const instruction = [
    'あなたは聴覚障害のある方向けのTV字幕編集者です。',
    '以下の文字起こしテキストを、TV字幕用にシンプルに整形してください。',
    '',
    '【最重要ルール】',
    `- 各行を **${N} 字で固定改行**してください（${N} 字に達したら必ず改行、文節や単語の境界は気にしない）。`,
    '- **文字を増減させない**：要約・短縮・補足・フィラー削除・誤字訂正は一切禁止。発話内容をそのまま保持。',
    '- 句読点も入力のまま維持。新たに追加・削除しない。',
    '',
    '【継続マーク（→）】',
    ...continuationLines,
    '',
    '【メタ表記の扱い】',
    '- 「## 見出し」等の Markdown 見出し記号は削除（本文だけ残す）。',
    '- 「（文字起こし中…）」「（音声不明瞭）」等のメタ表記は削除。',
    '',
    '【出力】',
    '- 整形後の字幕テキストのみ。前置き・説明・コードブロックは一切付けない。',
  ].join('\n');

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: [{ text: text.slice(0, 2400) }] }],
    generationConfig: {
      temperature: 0.2,
      topP: 0.9,
      maxOutputTokens: 1024,
      responseMimeType: 'text/plain',
    },
  };

  const out = await _callGemini(body, apiKey, { feature: 'osd', maxRetries: 1 });
  return (out || '').trim();
}

/**
 * メモ内の選択範囲を整形する。
 * 箇条書きなら文章化、誤字脱字誤用を訂正。
 * 元→整形後の差分が分かるよう、変更箇所を <mark class="mr-diff">...</mark> で
 * 包んだ HTML を返すよう Gemini に指示。
 */
async function refineMemoSelectionWithGemini({ apiKey, text }) {
  if (!apiKey && !_claudeCanTake('memo-refine')) throw new Error('Gemini API キーが設定されていません');   // v0.24.156: Claude に回るならキーは要らない
  if (!text || !text.trim()) return '';

  const instruction = [
    'あなたは日本語の文章編集者です。',
    '以下のメモテキストを次のルールで整形してください。',
    '',
    'ルール:',
    '- 箇条書きは文章にまとめ直す（冗長な繰り返しは削除、文脈で繋ぐ）',
    '- 誤字・脱字・変換ミス・誤用を訂正',
    '- 意味や事実は変えない、勝手に情報を足さない',
    '- 句読点「、。」と改行を自然な位置に',
    '- 固有名詞・専門用語・数字はそのまま維持',
    '- 丁寧体/常体は入力に合わせる',
    '',
    '【重要】訂正したり書き換えたりした部分は、必ず <mark> タグで囲むこと。',
    '例: もと「きょうはいい天気」→ 整形後「今日は<mark>いい</mark>天気です。」',
    '訂正していない部分は <mark> を付けないこと。',
    '',
    '出力は整形後テキストのみ。前置き・説明・コードブロック・```等は付けないこと。',
  ].join('\n');

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: [{ text: text }] }],
    generationConfig: {
      temperature: 0.2,
      topP: 0.9,
      maxOutputTokens: 4096,
      responseMimeType: 'text/plain',
    },
  };

  const out = await _callGemini(body, apiKey, { feature: 'memo-refine', maxRetries: 1 });
  return (out || '').trim();
}

/**
 * 文字起こしの途中経過から「語彙」と「いまの議題」を拾う (v0.16.1)
 *
 * メモが空でも文脈を効かせるための自動抽出。ただし素朴にやると危ない。
 *
 * ■ 自己強化ループという罠
 * 文字起こし自体に誤変換が含まれる。頻度で語を拾うと、序盤の誤り（例「期間」→
 * 「機関」）をそのまま語彙として送り返し、**以降ずっとその誤りを書き続ける**。
 * 誤りが自分を強化する。
 * → 頻度カウントではなく、モデルに「この分野の用語として正しい表記」を
 *   判断させる。明らかな誤変換は直した形で返させる。
 *
 * ■ 出力は JSON
 * terms は語だけ（文を入れない）。topicPath は 親>子>孫 の最大3階層。
 *
 * @param {object} args
 * @param {string} args.apiKey
 * @param {string} args.transcript - これまでの文字起こし（末尾側を渡す想定）
 * @param {string} [args.memoOutline] - メモの見出し・箇条書き（あれば最優先の手がかり）
 * @param {string[]} [args.knownTerms] - すでに確定している語（やっさんが書いたもの）
 * @returns {Promise<{terms:string[], topicPath:string[], flow:string}>}
 */
/**
 * 文脈の自動抽出の返事を読む (v0.24.23)
 *
 * 実機ログ（2026-11-02）で4回「JSON として読めませんでした」になり、その回は語0件だった。
 * 返事を見ると (1) 指定と違って `[ {...} ]` と配列で包み (2) 改行とインデントで膨らませ
 * (3) 20字を超える長い句を入れて、出力の上限で**途中で切れていた**。
 * 切れていても、書き終わっている語は使えるので拾う。
 * @returns {{ok:boolean, out?:object, salvaged?:boolean}}
 */
function parseContextJson(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  const unwrap = (v) => (Array.isArray(v) ? v.find((x) => x && typeof x === 'object' && !Array.isArray(x)) : v);
  try {
    const v = unwrap(JSON.parse(text));
    if (v && typeof v === 'object') return { ok: true, out: v };
  } catch (e) { /* 下で拾う */ }

  // 途中で切れている。キーごとに、閉じている文字列だけを集める
  const strings = (key) => {
    const at = text.indexOf(`"${key}"`);
    if (at < 0) return null;
    const open = text.indexOf('[', at);
    if (open < 0) return null;
    const close = text.indexOf(']', open);
    const seg = text.slice(open + 1, close < 0 ? text.length : close);
    const out = [];
    const re = /"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(seg))) {
      try { out.push(JSON.parse(`"${m[1]}"`)); } catch (e) { /* 壊れた1語は捨てる */ }
    }
    return out;
  };
  const terms = strings('terms');
  const topicPath = strings('topicPath');
  if (!terms && !topicPath) return { ok: false };
  const fm = text.match(/"flow"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  let flow = '';
  if (fm) { try { flow = JSON.parse(`"${fm[1]}"`); } catch (e) { /* 空のまま */ } }
  return { ok: true, salvaged: true, out: { terms: terms || [], topicPath: topicPath || [], flow } };
}

async function extractContextWithGemini({ apiKey, transcript, memoOutline, knownTerms }) {
  // v0.24.55: 連携がオンなら Claude に頼むので、Gemini のキーは要らない
  const useClaude = typeof claudeBridgeIsEnabled === 'function' && claudeBridgeIsEnabled();
  if (!apiKey && !useClaude) throw new Error('Gemini API キーが設定されていません');
  const body_text = (transcript || '').trim();
  if (body_text.length < 200) return { terms: [], topicPath: [], flow: '' };

  const instruction = [
    'あなたは会議・講義の記録から「用語」と「議題の位置」を抜き出す担当です。',
    '出力は JSON のみ。前置き・説明・コードフェンスは付けない。',
    '**1行で書く（改行やインデントを入れない）。全体を [ ] で包まない。**',
    '',
    '形式:',
    '{"terms": ["語1","語2"], "topicPath": ["大項目","中項目","小項目"], "flow": "一文"}',
    '',
    'terms のルール:',
    '- この分野の専門用語・固有名詞・人名・製品名だけ。最大20語',
    '- 文や説明を入れない。語だけ（各20字以内。研究題目のような長い句は入れない）',
    '- **音声認識の誤変換と思われるものは、正しい表記に直して入れる**',
    '  （例「機関」と書かれていても、文脈から「期間」が正しいならそう直す）',
    '- 一般語（会議、今日、みなさん、それ等）は入れない',
    '',
    'topicPath のルール:',
    '- いま話している議題の位置を、大→中→小の最大3階層で。分かる範囲でよく、1〜2階層でもよい',
    '- 記録に無い議題を創作しない',
    '',
    'flow のルール:',
    '- 話がどう移ってきたかを一文で。例「制度の説明から具体的な事例の話に移った」',
    '',
    '判断材料が足りなければ、その項目は空配列・空文字列にする。憶測で埋めない。',
  ].join('\n');

  const parts = [];
  if (memoOutline && memoOutline.trim()) {
    parts.push('【事前に人が書いた見出し（最も信頼できる手がかり）】', memoOutline.trim(), '');
  }
  if (knownTerms && knownTerms.length) {
    parts.push('【すでに登録済みの語（重複して返さなくてよい）】', knownTerms.join('、'), '');
  }
  parts.push('【これまでの記録】', body_text);

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: [{ text: parts.join('\n') }] }],
    generationConfig: {
      temperature: 0.1,          // 抽出なので揺れは要らない
      // v0.24.23: 1024 では途中で切れていた（実機 2026-11-02 に4回）。2048 にしたうえで、
      // 切れても読めるところまで読む（parseContextJson）
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
    },
  };

  // v0.24.55: 連携がオンなら Claude に頼む（2分ごとに4000字を送るので、Gemini の文字の処理では一番多かった）。
  // _callGemini を通さないのは、JSON 指定の body は Claude に回さない決まり（claudeBridgeBodyIsTextOnly）を
  // 崩さずに済むから。文面は同じで、返事は parseContextJson がコードフェンスごと読める。
  // **失敗しても Gemini には回さない**（ライブ整形と同じ。文脈は無くても文字起こしは続けられる）。
  let raw;
  if (useClaude) {
    const broken = typeof claudeBridgeBrokenReason === 'function' ? claudeBridgeBrokenReason() : '';
    if (broken) return { terms: [], topicPath: [], flow: '' };
    const r = await claudeBridgeRun(claudeBridgePromptFromBody(body), { effort: 'low', timeoutMs: 120000, session: true });
    // v0.24.58: 「失敗したら Gemini で処理する」がオンなら Gemini に回す。オフなら今回は諦める
    // （2分後にまた拾い直すので、ここでは試し直さない）
    const fallback = typeof claudeBridgeFallbackEnabled === 'function' && claudeBridgeFallbackEnabled();
    if (!r.ok) {
      if (window.diagLog) window.diagLog.info(`文脈を Claude で拾えませんでした（${fallback && apiKey ? 'Gemini で拾います' : 'Gemini には回していません'}）: ${r.error}`);
      if (typeof claudeBridgeIsFatal === 'function' && claudeBridgeIsFatal(r.error)) claudeBridgeMarkBroken(r.error);
      if (!(fallback && apiKey)) return { terms: [], topicPath: [], flow: '' };
      raw = await _callGemini(body, apiKey, { maxRetries: 1, skipSanitize: true, feature: 'context-extract' });
    } else {
      raw = r.text;
    }
  } else {
    raw = await _callGemini(body, apiKey, { maxRetries: 1, skipSanitize: true, feature: 'context-extract' });
  }
  const parsed = parseContextJson(raw);
  if (!parsed.ok) {
    console.warn('[context] JSON として読めませんでした:', (raw || '').slice(0, 200));
    return { terms: [], topicPath: [], flow: '' };
  }
  if (parsed.salvaged && window.diagLog) {
    window.diagLog.info(`文脈: 途中で切れた返事から読めた分だけ使います（語${(parsed.out.terms || []).length}件）`);
  }
  const out = parsed.out;

  // モデルの出力はそのまま信じない。形と長さをこちらで詰める
  const terms = Array.isArray(out.terms) ? out.terms : [];
  const topicPath = Array.isArray(out.topicPath) ? out.topicPath : [];
  return {
    terms: terms.map(t => String(t || '').trim()).filter(t => t && t.length <= 20).slice(0, 20),
    topicPath: topicPath.map(t => String(t || '').trim()).filter(Boolean).slice(0, 3),
    flow: String(out.flow || '').trim().slice(0, 120),
  };
}

window.extractContextWithGemini = extractContextWithGemini;
window.geminiUsageReset = geminiUsageReset;
window.geminiUsageSnapshot = geminiUsageSnapshot;
window.formatGeminiUsage = formatGeminiUsage;
window.refineWithGemini = refineWithGemini;
window.summarizeWithGemini = summarizeWithGemini;
window.generateTitleWithGemini = generateTitleWithGemini;
window.chatWithGemini = chatWithGemini;
window.transcribeAudioWithGemini = transcribeAudioWithGemini;
window.formatForOSDWithGemini = formatForOSDWithGemini;
window.refineMemoSelectionWithGemini = refineMemoSelectionWithGemini;

/* ───────── 話者判別 (v0.21.0) ─────────
 *
 * live の文字起こしは12〜20秒のチャンクを1本ずつ投げるので、
 * **話者の区別ができない**。同じ声かどうかは、前後を並べて聞かないと分からない。
 *
 * 録音が終わったあとなら、保管しておいた音声をまとめて投げられる。
 * そこで初めて「誰が喋ったか」を付けられる。
 *
 * ■ 区間ごとに投げる
 *
 * 90分を1本で投げると出力が数万字になり、途中で崩れたときに全部やり直しになる。
 * 音声は保管の時点で約10分ごとの区間に分かれている（audio-store.js 参照）ので、
 * それを1本ずつ投げる。
 *
 * ■ 区間をまたいだ話者の対応づけは、原理的に保証できない
 *
 * 別々のリクエストなので、モデルは前の区間の**声**を覚えていない。
 * 渡せるのは前の区間で作った話者一覧（ラベルと声の特徴のメモ）だけで、
 * それを頼りに合わせてもらう。合っている保証は無い。
 *
 * だから**画面に正直に出す**。「区間の変わり目で話者の対応がずれることがある」と
 * 書いておかないと、ずれたときに文字起こし全体が信用できなくなる。
 * 話者名が分かっているなら文脈設定の「話者」に書いてもらうほうが確実で、
 * そのときはラベルではなく名前を使わせる。
 */

/** 応答の形を固定する。散文で返させると、話者の切れ目の解釈がぶれる */
const DIARIZE_SCHEMA = {
  type: 'object',
  properties: {
    speakers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['label'],
      },
    },
    turns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          speaker: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['speaker', 'text'],
      },
    },
  },
  required: ['speakers', 'turns'],
};

/**
 * 区間を1本、話者判別つきで文字起こしする (v0.21.0)
 *
 * @param {object} args
 * @param {string} args.apiKey
 * @param {string} args.fileUri       Files API に上げた音声の URI
 * @param {string} args.mimeType
 * @param {object} [args.sessionContext]  分野・話者・語彙
 * @param {Array<{label:string, note?:string}>} [args.knownSpeakers] 前の区間までの話者一覧
 * @param {string} [args.prevTail]    前の区間の末尾（繋がりの参考。ここから続きを作らせない）
 * @param {number} [args.index]       1 始まり
 * @param {number} [args.total]
 * @returns {Promise<{speakers: Array, turns: Array}>}
 */
async function diarizeSegmentWithGemini({
  apiKey, fileUri, mimeType, sessionContext, knownSpeakers, prevTail, index, total,
}) {
  if (!apiKey) throw new Error('Gemini API キーが設定されていません');
  if (!fileUri) throw new Error('音声の URI がありません');

  const named = (sessionContext?.speakers || '').trim();

  const instruction = [
    'あなたは日本語音声の書き起こしを行う編集者です。',
    '入力音声を、**誰が話したか**を付けて文字起こししてください。',
    '',
    '■ 話者の付け方',
    named
      ? '- 参考情報に話者名が挙がっている。声と対応が付くものはその名前を label に使う。'
        + '対応が付かない声は 話者A、話者B … を使う'
      : '- label は 話者A、話者B … とする。名前が音声の中で名乗られた場合に限り、その名前を使ってよい',
    '- note には声の特徴と役割を短く書く（例: 低めの男性・司会）。次の区間で同じ人を',
    '  見分けるための手がかりとして使うので、聞いて分かることだけを書く',
    '- **声が1人しかいないなら話者は1人**。無理に分けない',
    '- 同じ人が続けて話している間は turns を分けない。話者が変わったところで分ける',
    '- 誰の声か決められないときは label を 話者不明 にする。当てずっぽうで割り振らない',
    '',
    '■ 文字起こしのルール',
    '- 句読点を適切に補う',
    '- フィラー（えー、あー、まぁ、んー）を削除',
    '- 言い直しは自然な文に整える（ただし言っていない言葉を足さないこと）',
    '- text に話者名やラベルを書かない（speaker と二重になる）',
    '- 音声が無音・ノイズのみ・意味ある発話ゼロなら turns を空の配列にする',
    buildNoInventionRule(),
  ].join('\n');

  const head = [];
  const ctxBlock = buildContextBlock(sessionContext);
  if (ctxBlock) head.push(ctxBlock, '');
  if (Number.isFinite(index) && Number.isFinite(total) && total > 1) {
    head.push(`【この音声は録音全体の ${index}/${total} 番目の区間です】`);
    // 区間の切れ目は無音を狙って切ってあるが、喋りっぱなしのときは強制で切れる。
    // どちらでも「続きを作る」のは禁止なので、そこだけは毎回言う
    head.push('区間の前後は途中で切れている可能性がある。'
      + '聞こえているところだけを書き、前後を想像で補わないこと。', '');
  }
  if (knownSpeakers && knownSpeakers.length) {
    head.push(
      '【前の区間までに出てきた話者】',
      ...knownSpeakers.map(s => `- ${s.label}${s.note ? `（${s.note}）` : ''}`),
      '同じ声だと判断できる場合は同じ label を使う。'
        + '判断が付かなければ新しい label を作ってよい。無理に当てはめないこと。',
      '',
    );
  }
  if (prevTail) {
    head.push(
      '【前の区間の末尾（表記を揃えるための参考。ここから話を続けて書かないこと）】',
      prevTail,
      '',
    );
  }
  head.push('この音声を、話者付きで文字起こししてください。');

  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{
      role: 'user',
      parts: [
        { text: head.join('\n') },
        { file_data: { mime_type: mimeType || 'audio/webm', file_uri: fileUri } },
      ],
    }],
    generationConfig: {
      temperature: 0.2,
      topP: 0.9,
      // 10分の区間は日本語で 3000〜4000 字程度。JSON の飾りぶんを見て広めに取る
      maxOutputTokens: 16384,
      responseMimeType: 'application/json',
      responseSchema: DIARIZE_SCHEMA,
    },
  };

  // JSON を期待するので、散文向けのサニタイザは通さない（v0.16.1 と同じ理由）
  const text = await _callGemini(body, apiKey, { maxRetries: 1, skipSanitize: true });
  return parseDiarizeResult(text);
}

/**
 * 応答を読む (v0.21.0)
 *
 * responseSchema を指定していても、**壊れた JSON が返らない保証は無い**
 * （出力上限で切れるとそうなる）。ここで落ちると区間1本ぶんの
 * アップロードが無駄になるので、読めなかったことを分かる形で返す。
 */
function parseDiarizeResult(text) {
  let data;
  try {
    data = JSON.parse(String(text || '').trim());
  } catch {
    throw new Error('話者付きの結果を読めませんでした（応答が途中で切れた可能性があります）');
  }
  const speakers = Array.isArray(data?.speakers) ? data.speakers : [];
  const turns = Array.isArray(data?.turns) ? data.turns : [];
  return {
    speakers: speakers
      .filter(s => s && typeof s.label === 'string' && s.label.trim())
      .map(s => ({ label: s.label.trim(), note: (s.note || '').toString().trim() })),
    turns: turns
      .filter(t => t && typeof t.text === 'string' && t.text.trim())
      .map(t => ({ speaker: (t.speaker || '').toString().trim() || '話者不明', text: t.text.trim() })),
  };
}

/**
 * 区間ごとの話者一覧を1本にまとめる (v0.21.0)
 *
 * 純関数。同じ label は先に出たほうの note を残す
 * （最初に出たときのメモのほうが、次の区間へ渡す手がかりとして素直）。
 */
function mergeSpeakerRosters(rosters) {
  const out = [];
  const seen = new Map();
  for (const roster of rosters || []) {
    for (const s of roster || []) {
      const label = (s?.label || '').trim();
      if (!label) continue;
      if (seen.has(label)) {
        // note が空だったところに、あとから中身が来たら埋める
        const cur = seen.get(label);
        if (!cur.note && s.note) cur.note = s.note;
        continue;
      }
      const rec = { label, note: (s.note || '').trim() };
      seen.set(label, rec);
      out.push(rec);
    }
  }
  return out;
}

/**
 * Gemini の API キーを確かめる (v0.24.157)
 *
 * 「使えるモデルの一覧」をもらうだけ（models.list）。文字起こしや整形はしないので、トークンを使わず料金もかからない。
 * そのため、保存したときだけでなく、立ち上げたとき・オンにしたとき・キーを入れ直したときにも確かめる（やっさんの指定
 * 「もしチェックにトークンを消費しないなら他のタイミングに合わせて使えるかチェックしてほしい」）。
 * 分かるのはキーが正しいかとつながるかまで。支払いの設定や使える量の上限に当たっているかは分からない（画面は「キーは有効です」と書く）
 * @returns {Promise<{kind: 'ok'|'badkey'|'net', detail?: string}>}
 */
async function geminiCheckKey(apiKey) {
  if (!apiKey) return { kind: 'badkey', detail: 'キーが空です' };
  let res;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key=${encodeURIComponent(apiKey)}`);
  } catch (e) {
    return { kind: 'net', detail: String(e && e.message || e) };
  }
  if (res.ok) return { kind: 'ok' };
  const body = await res.text().catch(() => '');
  // キーが違うと 400（API_KEY_INVALID）、止められたキー・使えない場所だと 403。ほか（429・5xx）は Google 側の都合とみる
  if (res.status === 400 || res.status === 401 || res.status === 403) return { kind: 'badkey', detail: `${res.status} ${body.slice(0, 160)}` };
  return { kind: 'net', detail: `${res.status} ${body.slice(0, 160)}` };
}

/* ───────── ソースの資料を読む (v0.24.164) ─────────
 * やっさんの指定（2026-12-14・見本 https://claude.ai/artifact/Ao1T4AFaqYECAN6YEVPayh ）: ソースのタブに資料を入れると、
 * 文字起こし・整形・要約・質問の精度を上げる。読み込みは Gemini か Claude Code 連携（使用するAI の表の 7 個セットで選んだほう）。
 *   - 語と要点を拾う（readSourceWithGemini）は字だけを送るので、連携がオンなら Claude に回る（feature: 'source-read'）
 *   - PDF の本文を字にする（pdfToTextWithGemini）は、ファイルそのものを読むので Gemini だけ（Claude Code の連携は字しか渡せない）
 */
const SOURCE_READ_MAX_CHARS = 60000;   // 語と要点を拾うときに渡す長さの上限（長い資料は頭から。料金と待ち時間のため）

/** 資料の字から、聞き間違えやすい語（最大 20）と要点（2 文）を拾う。返事の JSON を読んで { terms, gist } */
async function readSourceWithGemini({ apiKey, fileName, text }) {
  if (!apiKey && !_claudeCanTake('source-read')) throw new Error('使える AI がありません（Gemini API か Claude Code）');
  const body_text = String(text || '').trim();
  if (!body_text) return { terms: [], gist: '' };
  const instruction = [
    'あなたは、講義・会議の文字起こしを手伝う助手です。いまから渡すのは、その講義・会議で使われる資料です。',
    '次の 2 つを、JSON だけで返してください（前置き・説明・```は付けない）。',
    '{"terms": ["語", ...], "gist": "要点"}',
    '- terms: 音声だけでは書き取りを間違えやすい語を、資料に出てくる表記のまま、多くて 20 個。固有名詞（人名・学校名・団体名・地名・製品名）、専門用語、略語を優先する。ふつうの言葉は入れない',
    '- gist: この資料が何の資料か、要点を 2 文以内で',
    '資料に無いことを足さない。',
  ].join('\n');
  const clipped = body_text.length > SOURCE_READ_MAX_CHARS ? body_text.slice(0, SOURCE_READ_MAX_CHARS) : body_text;
  const body = {
    system_instruction: { parts: [{ text: instruction }] },
    contents: [{ role: 'user', parts: [{ text: `【資料の名前】${fileName || ''}\n【資料の中身】\n${clipped}` }] }],
    generationConfig: { temperature: 0.2, topP: 0.9, maxOutputTokens: 2048, responseMimeType: 'text/plain' },
  };
  const out = await _callGemini(body, apiKey, { feature: 'source-read', maxRetries: 1 });
  return parseSourceReadJson(out);
}

/** 返事から JSON を取り出す（前後に字が付いていても読む）。読めなければ空 */
function parseSourceReadJson(out) {
  const s = String(out || '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  let j = null;
  if (a >= 0 && b > a) { try { j = JSON.parse(s.slice(a, b + 1)); } catch (_) { j = null; } }
  const terms = Array.isArray(j && j.terms) ? j.terms.map((t) => String(t || '').trim()).filter((t) => t && t.length <= 40) : [];
  return { terms: Array.from(new Set(terms)).slice(0, 20), gist: j && typeof j.gist === 'string' ? j.gist.trim() : '' };
}

/** PDF の本文を字にする（Gemini だけ）。図や写真の中の字も読む */
async function pdfToTextWithGemini({ apiKey, base64, fileName }) {
  if (!apiKey) throw new Error('PDF を読むには、Gemini API か Claude Code（新しい連携アプリ）が必要です');
  const body = {
    system_instruction: { parts: [{ text: 'この PDF の本文を、そのまま字にして返してください。見出し・箇条書き・表の中の字も、読む順に。図や写真の中の字も読めれば入れる。要約しない。前置き・説明は付けない。' }] },
    contents: [{ role: 'user', parts: [
      { inline_data: { mime_type: 'application/pdf', data: base64 } },
      { text: `（資料の名前: ${fileName || ''}）` },
    ] }],
    generationConfig: { temperature: 0, maxOutputTokens: 32768, responseMimeType: 'text/plain' },
  };
  const out = await _callGemini(body, apiKey, { feature: 'source-pdf', maxRetries: 1 });
  return String(out || '').trim();
}
