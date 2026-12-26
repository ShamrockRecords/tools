# UDトークのLINE Botとサイト内検索

アプリ版とPC版の各サイトが、自分のHTMLから作った `assets/search-index.js` を配信します。LINE Botも同じファイルを読みます。Bot用の別原稿、データベース、検索用APIは不要です。

| 版 | 公開先 | アップロードする内容 |
| --- | --- | --- |
| アプリ版 | https://service.udtalk.jp/apps/udtalk-app/ | RoomTalk_client の `html/` 内一式 |
| PC版 | https://service.udtalk.jp/apps/udtalk-pc/ | udtalk-pc の `web/` 内一式 |

## 更新と確認

1. 各リポジトリの `docs/manual-locales/README.md` に従って日本語の原稿と4言語の訳文を更新します。`python3 -B scripts/build-manual.py` と `python3 -B scripts/build-manual.py --check` を実行します。
2. toolsで `npm run test:line-manual` を実行します。両サイトが手元にある場合は次のコマンドで全項目のリンク・言語と代表的な質問を確認できます。外部通信は行いません。

   ```sh
   node tests/line_manual_sites.js /path/to/RoomTalk_client/html /path/to/udtalk-pc/web
   ```

3. 各サイトに全言語のHTMLと関連ファイルを公開します。個別に転送する場合はHTMLを先に、検索データを最後に更新します。CDNなどを使う場合は更新したファイルのキャッシュも確認します。
4. 初回は両サイトの公開後にtoolsを反映し、従来のLINE設定、OpenAIの設定で動かします。次回以降、項目の追加や本文の修正のみならマニュアルの再公開で更新できます。

## 形式と検索

- 日本語は公開先直下、他言語は `en/`、`zh-Hans/`、`zh-Hant/`、`ko/` の下に、それぞれ `assets/search-index.js` を置きます。1ファイルは2 MiBまでです。
- 形式は `window.manualTopics = [["ページ.html#見出しID","章","項目","説明","対象"]];` です。対象は共通なら空文字、OS固有なら iOS、Android、Mac、Windows、プラン限定なら翻訳済みのラベルです。Botは右辺のJSONだけを読みます。名前や構造を変える場合は両サイトとBotの読み込み処理も更新してください。
- 質問ごとに言語と版を推定し、版の指定がなければ両方を検索します。漢字のみの質問は表記から推定し、判別できなければ日本語、その他未対応の言語は英語を使います。短い質問ではOSと操作名を明記すると絞り込めます。利用者別の履歴や検索語はこの仕組みでは保存しません。
- 版と言語ごとに初回の質問で取得し、10分経過後の最初の質問で再取得します。失敗するとプロセス内の前回正常分を使い、1分後から再試行します。再起動するとキャッシュは空になります。
- `/line/webhook` と管理者用の `/line/debug` が同じ回答処理を使います。質問と候補を従来のOpenAI APIで要約し、参照番号に対応するリンクをBot側で付けます。日本語リンクは `?lang=ja` を見出しの前に入れます。AIが利用できない場合は該当箇所の原文を案内します。検索結果がない場合や初回取得に失敗した場合はその旨を案内します。
