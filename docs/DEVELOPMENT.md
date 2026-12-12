# 開発者向けドキュメント

## 起動方法（開発環境）

```powershell
npm install
npm start
```

> npm 11 は依存パッケージのインストールスクリプトを既定でブロックするため、`postinstall` で Electron 本体のダウンロード (`node node_modules/electron/install.js`) を実行しています。

## テスト

```powershell
npm test                 # コアロジック 25 項目（オフライン）
npm test -- --live       # + 実際の Roblox API への接続確認
npm run smoke            # Electron を起動し、実APIで検索・画面表示・STOP・保存・言語切替を確認（Robloxは起動しない）
```

スモークテストの結果とスクリーンショットは `data/smoke/` に保存されます。

## EXE 化

```powershell
npm run dist             # インストーラーとポータブル版の両方を release/ に出力
npm run dist:installer   # release/SERVER-REROLLER-1.0.0-setup.exe（インストーラー）のみ
npm run dist:portable    # release/SERVER-REROLLER-1.0.0-portable.exe（インストール不要の単体EXE）のみ
```

インストーラーでは、インストール先を選べます。インストール後はスタートメニューとデスクトップにショートカットが作られ、「アプリと機能」からアンインストールできます。

**注意:** ビルドしたEXEを起動したまま再ビルドすると、上書きできずにビルドが止まります。先にアプリを終了してください。

**注意:** プロジェクトのパスが長い（約 200 文字以上）と NSIS が `StdUtils.nsh を開けない` エラーで失敗します（Windows のパス長制限）。
その場合は短いパスへ移すか、一時的にドライブ文字を割り当ててビルドしてください:

```powershell
subst R: .
Push-Location R:\ ; npm run dist ; Pop-Location
subst R: /D
```

コード署名をしていないため、初回起動時に Windows SmartScreen の警告（「WindowsによってPCが保護されました」）が出ます。「詳細情報」→「実行」で起動できます。

## GitHub での配布

1. GitHub にリポジトリを作り、このフォルダを push する（`node_modules/`・`release/`・`dist/`・`data/` は `.gitignore` で除外済み）
2. `package.json` の `version` を上げ、同じ番号のタグを push する

   ```powershell
   git tag v1.0.0
   ```
   ```powershell
   git push origin v1.0.0
   ```
3. GitHub Actions（`.github/workflows/release.yml`）が Windows でテスト → ビルドを行い、
   `SERVER-REROLLER-<version>-setup.exe` と `SERVER-REROLLER-<version>-portable.exe` を添付した **下書きのリリース** を作る
4. GitHub の Releases 画面で内容を確認して「Publish release」を押すと公開される

配布ページには、SmartScreen 警告の回避方法と「Roblox 公式とは無関係の非公式ツール」である旨を書いておくことをおすすめします。

## 仕組み

| 機能 | 実装 |
|---|---|
| サーバー検索 | 公式 Games API `GET /v1/games/{placeId}/servers/Public?sortOrder=Asc&excludeFullGames=true&limit=100`。`nextPageCursor` でページング、人数昇順なので上限人数を超えたページで打ち切り |
| API 制限 | Roblox が返す `x-ratelimit-remaining` / `x-ratelimit-reset` を読み、残り 0 ならリセットまで自動待機（2026年12月時点で **60秒あたり3回**）。HTTP 429 は `Retry-After`/リセット時間に従って最大5回再試行。ページ間の最小間隔は設定値（初期 5 秒） |
| タイムアウト・障害 | 10 秒タイムアウト、5xx・ネットワーク障害は指数バックオフで再試行 |
| 入室 | 公式ディープリンク `roblox://experiences/start?placeId=…&gameInstanceId=…` を `shell.openExternal` で開く（許可リストで検証） |
| 入室確認 | Roblox クライアントのログ (`%LOCALAPPDATA%\Roblox\logs`) を読み、4 段階で確認: 起動 → 参加処理 (`! Joining game '<id>'`) → 通信確立 (`Connection accepted`) → ゲームデータ受信 (`Server Prefix:` 等) → 8 秒間切断なし で成功。**起動しただけでは成功にしない** |
| 順番待ち / Unknown Status / サーバー利用不可 | Robloxが読み込み画面（ゲームアイコン表示）に入った (`launchUGCGameInternal` / `join: initialized dm`) のに、設定秒数（初期 5 秒）以内に `! Joining game` へ進まない、または読み込み画面からホームに戻った (`returnToLuaApp`) 場合は、「あなたの順番」待ち・Unknown Status・「サーバーが予期せず利用できなくなりました」と判定（この3つはRobloxのログ上は同じ形で区別できない）。そのサーバーを除外し、**検索し直さずに直前の検索結果の次の候補へ即座に移動**（検索結果が 60 秒以内の場合） |
| 失敗検出 | 入室前の切断・接続エラー・別サーバーへの接続・タイムアウト内にゲームへ入れない（読み込み画面で停止 = Unknown Status 等）→ 接続失敗 |
| 除外リスト | 失敗したサーバーを `exclusions.json` に保存（ID・日時・理由・エラー・再試行回数・失敗回数）。基本 30 分、失敗ごとに倍、閉鎖系は最低 6 時間、最大 24 時間。期限後の検索で「一覧に残っていて高リスクでない」場合のみ候補へ戻す（再評価）。同じ START REROLL 中は一度試したサーバーへ再接続しない |
| 閉鎖リスク推定 | `servers.json` のサーバー別履歴（一覧からの消失・接続成功/失敗・人数推移・人数不一致・最終確認からの経過）でスコア化。観測が足りない場合は「データ不足」 |
| 履歴 | `history.json`（統計・接続履歴・エラー）、`logs/YYYY-MM-DD.log`（設定でON/OFF） |
| データ破損対策 | 一時ファイル→rename の原子的保存、`.bak` 自動バックアップ、破損時は `.corrupt-*` に退避してバックアップから復元 |
| 安全性 | `contextIsolation: true` / `nodeIntegration: false` / `sandbox: true`、preload で用途限定の API のみ公開、IPC 送信元と引数を検証、CSP、ページ遷移・新規ウィンドウ禁止、権限要求は全拒否、多重起動防止 |
| 無限ループ防止 | 最大接続試行回数・候補なし時の最大再検索回数・総ラウンド数の上限 |

データ保存先: 開発時は `data/`、EXE 実行時は `%APPDATA%\SERVER REROLLER\data\`（HISTORY 画面の「データフォルダを開く」）。

## ファイル構成

```
SERVER-REROLLER/
├── package.json            … 依存関係・スクリプト・electron-builder 設定
├── main.js                 … メインプロセス（ウィンドウ・IPC・安全な外部リンク）
├── preload.js              … contextBridge による限定 API
├── index.html              … 画面（MAIN / SERVERS / HISTORY / SETTINGS）
├── src/
│   ├── styles/style.css
│   ├── scripts/
│   │   ├── renderer.js           … 画面ロジック
│   │   ├── server-api.js         … Roblox API クライアント（制限・再試行）
│   │   ├── server-manager.js     … REROLL 制御（検索→選択→接続→確認→除外→再検索）
│   │   ├── connection-manager.js … ディープリンク起動・Roblox ログ監視
│   │   ├── risk-analyzer.js      … 閉鎖リスク推定
│   │   ├── exclusion-manager.js  … 除外リスト
│   │   ├── history-manager.js    … 履歴・統計・ログ保存
│   │   ├── settings-manager.js   … 設定の検証・保存
│   │   ├── json-store.js         … 破損対策付き JSON 保存
│   │   ├── i18n.js               … 日本語 / English の切替
│   │   └── utils.js
│   └── assets/icons/       … アプリアイコン・ゲームアイコンの代替画像
├── tests/
│   ├── core.test.js        … 自動テスト
│   └── smoke.js            … Electron 起動テスト
├── data/                   … 設定・履歴（開発時）
└── README.md
```

## 制限事項（実装できない／保証できないこと）

- **閉鎖の「予測」は推定です。** Roblox はサーバーの閉鎖予定を公開していません。表示されるリスクはこのアプリが観測した履歴からの推定で、将来の閉鎖を確実に予測するものではありません。
- **入室確認は Roblox クライアントのログに依存します。** ログ形式は非公開仕様のため、Roblox の更新で変わると判定できなくなる可能性があります。その場合は成功扱いにせず「接続確認中」としてユーザーに確認を求めます。
- **Roblox の画面（「Unknown Status」の表示そのもの）は読み取っていません。** 画面認識の代わりに「一定時間内にゲームデータ受信まで進まない」ことで判定します。ログ上は成功でも実際には入れていなかった場合は、成功パネルの「入れていない（失敗を報告して次へ）」で報告すると、除外して次の候補を探します。
- **API の人数は数十秒遅れることがあります。** 入室後の人数は参考値です。入室前の人数が 3 人なら入室後は自分を含めて 4 人になります（3 人サーバーは最後の候補）。
- **API 制限が厳しい（60秒あたり3回）ため、** 連続で失敗すると次の検索まで最大 1 分ほど待つことがあります。
- Roblox 側で別のサーバーへ振り分けられた場合は「別サーバーに接続」として失敗扱いにします（その時点で Roblox は別サーバーに入っています）。
