<p align="center">
  <img src="src/assets/icons/icon.png" width="128" height="128" alt="SERVER REROLLER icon" />
</p>

<h1 align="center">SERVER REROLLER</h1>

<p align="center"><b>English</b> | <a href="#日本語">日本語</a></p>

A Windows desktop app that finds **low-population public servers** of any Roblox game and joins them for you.
Press **START REROLL** and it searches, joins, and moves on to the next server automatically if the join fails.

> Unofficial tool. Not affiliated with or endorsed by Roblox Corporation.

## Download

Get the latest version from the [Releases](../../releases) page.

| File | Description |
|---|---|
| `SERVER-REROLLER-x.y.z-setup.exe` | Installer (recommended). Adds Start menu and desktop shortcuts |
| `SERVER-REROLLER-x.y.z-portable.exe` | No install needed. Just double-click |

If Windows shows **"Windows protected your PC"**, click **More info → Run anyway** (the app is not code-signed).

## Features

- Works with **any Roblox game**: paste the game page URL (or Place ID) in SETTINGS. Default: *Steal An Egg*
- Joins servers with the fewest players first (default 1–3 players, adjustable)
- Detects servers that get stuck on the loading screen ("queue position", "Unknown Status", "server unexpectedly unavailable") and **switches to the next server within seconds**
- Failed servers go on an exclusion list so the app never keeps moving to dead servers
- Closure-risk estimate for each server (shows "Not enough data" when it can't tell)
- STOP at any time, search/join history and statistics, Japanese / English UI

## How to use

1. Install Roblox Player and sign in to Roblox once in your browser
   (this app never asks for or stores your password or cookies)
2. Open SERVER REROLLER → **SETTINGS** → paste the game URL (skip this for Steal An Egg)
3. Press **START REROLL**
4. The app opens the server in the official Roblox client and checks that you actually got in.
   Launching Roblox alone is not counted as success.

## Notes and limitations

- Player counts come from Roblox's public API and can lag by tens of seconds.
- Closure risk is an estimate from what the app has observed, not a guarantee.
- Join detection reads the Roblox client's local log files. A Roblox update may change them; in that case the app asks you to confirm instead of guessing.
- Roblox limits the server-list API (about 3 requests per minute), so searches sometimes wait automatically.

---

## 日本語

[English](#readme) | **日本語**

Roblox のどのゲームでも、**人数の少ない公開サーバー** を自動で探して入室する Windows 用アプリです。
**START REROLL** を押すと、検索 → 入室 → 入れなかったら次のサーバー、を自動で繰り返します。

> 非公式ツールです。Roblox Corporation とは関係ありません。

### ダウンロード

[Releases](../../releases) ページから最新版をダウンロードしてください。

| ファイル | 説明 |
|---|---|
| `SERVER-REROLLER-x.y.z-setup.exe` | インストーラー（おすすめ）。スタートメニュー・デスクトップにショートカットを作成 |
| `SERVER-REROLLER-x.y.z-portable.exe` | インストール不要。ダブルクリックですぐ起動 |

「WindowsによってPCが保護されました」と出た場合は、**詳細情報 → 実行** で起動できます（コード署名をしていないためです）。

### 主な機能

- **どの Roblox ゲームでも使えます**：SETTINGS にゲームページのURL（または Place ID）を貼るだけ。初期設定は *Steal An Egg*
- 人数の少ないサーバーから優先して入室（初期値 1〜3人、変更可）
- 「あなたの順番」「Unknown Status」「サーバーが予期せず利用できなくなりました」の読み込み画面で止まったら、**数秒で見切って次のサーバーへ**
- 入れなかったサーバーは除外リストに入れ、同じサーバーへ何度も移動しない
- サーバーごとの閉鎖リスクを推定（判断材料が少ないときは「データ不足」と表示）
- STOP でいつでも停止、検索・接続の履歴と統計、日本語 / English 表示

### 使い方

1. Roblox Player をインストールし、ブラウザで一度 Roblox にログインしておく
   （このアプリはパスワードや Cookie を一切扱いません）
2. SERVER REROLLER を起動 → **SETTINGS** → ゲームのURLを貼り付けて保存（Steal An Egg なら不要）
3. **START REROLL** を押す
4. Roblox 公式クライアントでサーバーを開き、実際にゲームへ入れたかを確認します。
   Roblox が起動しただけでは成功と判断しません。

### 注意・制限

- サーバーの人数は Roblox の公開APIの値で、数十秒遅れることがあります。
- 閉鎖リスクはアプリが観測した履歴からの推定で、確実な予測ではありません。
- 入室の判定は Roblox クライアントのログファイルを読んで行います。Roblox の更新で形式が変わった場合は、推測で成功扱いにせず確認を求めます。
- Roblox のサーバー一覧APIには制限（約 1 分に 3 回）があるため、検索が自動で待つことがあります。

---

開発・ビルド方法 / Development: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
