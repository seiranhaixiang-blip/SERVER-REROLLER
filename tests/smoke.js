'use strict';

/*
 * Electron 起動スモークテスト（npm run smoke）
 * 実際に Electron 画面を起動し、Roblox 公式 API で検索 → 画面表示 → STOP の即時反映を確認して
 * スクリーンショットと結果を data/smoke/ に保存する。Roblox クライアントは起動しない（自動移動を一時的にOFF）。
 */
const fs = require('fs');
const path = require('path');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ win, services, dataDir, app }) {
  const result = { startedAt: new Date().toISOString(), checks: [], consoleErrors: [] };
  const check = (name, ok, detail = '') => {
    result.checks.push({ name, ok: !!ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  };
  win.webContents.on('console-message', (e) => {
    const level = e.level ?? e.params?.level;
    const message = e.message ?? e.params?.message;
    if (level === 'error' || level === 3) result.consoleErrors.push(message);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  // スクリーンショットは参考用。ウィンドウが最小化・非表示だと撮影できないため、失敗してもテストは続ける
  const shot = async (name) => {
    try {
      // 他のウィンドウの裏にあると再描画されず古い画面が撮れるため、描画し直してから撮る
      win.webContents.setBackgroundThrottling(false);
      win.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 400));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(dataDir, name), img.toPNG());
    } catch (err) {
      console.log(`NOTE スクリーンショット ${name} を撮影できませんでした（${err.message}）`);
    }
  };
  const c = services.controller;
  services.settings.settings.autoJoin = false; // スモークテストでは Roblox を起動しない（保存はしない）

  await wait(1500);
  check('preload API が公開されている', await js('typeof window.reroller === "object" && typeof window.require === "undefined"'), 'nodeIntegration 無効');
  check('初期ゲーム表示', (await js('document.getElementById("game-place").textContent')) === '107778070777162');

  // 1) 実 API で検索
  c.rescan();
  await c.task;
  const servers = c.getServerList();
  check('公開サーバー一覧を取得', servers.length > 0, `${servers.length}件`);
  const sorted = servers.every((s, i, a) => i === 0 || a[i - 1].playing <= s.playing);
  check('人数の少ない順に並ぶ', sorted);
  const cands = c.getCandidates();
  check('1〜3人の候補を抽出', cands.length > 0 && cands.every((s) => s.playing >= 1 && s.playing <= 3), `${cands.length}件`);
  check('閉鎖リスクを判定（初回はデータ不足）', servers.every((s) => s.risk && s.risk.label), servers[0] && servers[0].risk.label);
  await wait(800);
  await shot('smoke-main.png');

  // 2) サーバー一覧画面
  await js('document.querySelector(\'[data-view="servers"]\').click()');
  await wait(600);
  const rows = await js('document.querySelectorAll("#server-tbody tr").length');
  check('サーバー一覧画面に表示', rows > 0, `${rows}行`);
  await js('document.getElementById("sort-select").value="risk-asc"; document.getElementById("sort-select").dispatchEvent(new Event("change"))');
  await wait(300);
  await shot('smoke-servers.png');

  // 3) REROLL（自動移動OFF）→ 候補提示
  await wait(3000);
  c.startReroll();
  await c.task;
  check('START REROLL で候補を選択', c.state.status === 'ready' && c.state.candidate, c.state.message);

  // 4) STOP の即時反映
  await wait(3000);
  c.startReroll();
  await wait(20); // API が速いと 200ms で検索が終わってしまうため、通信中に止める
  const t0 = Date.now();
  c.stop();
  await c.task;
  const stopMs = Date.now() - t0;
  check('STOP が即時反映', c.state.status === 'stopped' && !c.busy && stopMs < 1000, `${stopMs}ms`);

  // 5) 履歴・設定画面
  await js('document.querySelector(\'[data-view="history"]\').click()');
  await wait(600);
  const histStats = await js('document.querySelectorAll("#hist-stats .stat").length');
  check('履歴・統計画面', histStats > 5);
  await shot('smoke-history.png');
  await js('document.getElementById("btn-settings").click()');
  await wait(500);
  check('設定画面に初期値', (await js('document.querySelector("[name=maxPlayers]").value')) === '3' && (await js('document.querySelector("[name=minPlayers]").value')) === '1');
  await shot('smoke-settings.png');

  // 6) 設定の検証エラーが画面に表示される
  await js('document.querySelector("[name=minPlayers]").value = "9"; document.getElementById("settings-form").requestSubmit()');
  await wait(500);
  check('不正な設定でエラー表示', await js('!document.getElementById("form-errors").hidden'));

  // 7) 言語切替（English → 日本語に戻す）
  const hasJa = /[぀-ヿ一-鿿]/;
  await js('document.querySelector("[name=minPlayers]").value = "1"; document.querySelector("[name=language]").value = "en"; document.getElementById("settings-form").requestSubmit()');
  await wait(800);
  await js('document.querySelector(\'[data-view="main"]\').click()');
  await wait(300);
  const enTexts = await js('[document.getElementById("btn-rescan").textContent, document.getElementById("status-label").textContent, document.querySelector(".cond-list span").textContent, document.querySelector("#log-list li:last-child .log-cat").textContent].join(" | ")');
  check('英語表示に切り替わる', enTexts.startsWith('Search |') && !hasJa.test(enTexts), enTexts);
  await shot('smoke-english.png');
  await js('document.getElementById("btn-settings").click()');
  await wait(300);
  await js('document.querySelector("[name=language]").value = "ja"; document.getElementById("settings-form").requestSubmit()');
  await wait(800);
  check('日本語表示に戻る', (await js('document.getElementById("btn-rescan").textContent')) === '再検索');
  await js('document.querySelector(\'[data-view="main"]\').click()');
  await wait(300);
  await shot('smoke-main-after.png');

  // 7) 履歴ファイルの保存
  services.history.flush();
  services.risk.flush();
  services.exclusions.flush();
  check('履歴が保存される', fs.existsSync(path.join(dataDir, 'history.json')) && fs.existsSync(path.join(dataDir, 'servers.json')));
  check('設定が保存される', fs.existsSync(path.join(dataDir, 'settings.json')));

  check('レンダラーのコンソールエラーなし', result.consoleErrors.length === 0, result.consoleErrors.join(' | '));
  result.finishedAt = new Date().toISOString();
  result.passed = result.checks.every((x) => x.ok);
  fs.writeFileSync(path.join(dataDir, 'smoke-result.json'), JSON.stringify(result, null, 2));
  console.log(result.passed ? 'SMOKE PASSED' : 'SMOKE FAILED');
  app.exit(result.passed ? 0 : 1);
}

module.exports = { run };
