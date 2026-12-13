'use strict';

/**
 * 自動更新（GitHub Releases）。
 * - インストール版: 新しいバージョンを自動でダウンロードし、再起動の確認後に更新する
 *   （「あとで」を選んだ場合はアプリ終了時に更新される）
 * - ポータブル版: 自動で置き換えられないため、新しいバージョンがあることを通知してダウンロードページを開く
 */
const { app, dialog, shell } = require('electron');
const { L } = require('./i18n');

const RELEASES_URL = 'https://github.com/seiranhaixiang-blip/SERVER-REROLLER/releases/latest';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function setupAutoUpdate({ getWindow, log }) {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    log(L(`自動更新を初期化できませんでした: ${err.message}`, `Could not initialize auto-update: ${err.message}`), 'warn');
    return;
  }
  const portable = !!process.env.PORTABLE_EXECUTABLE_DIR;
  autoUpdater.autoDownload = !portable;
  autoUpdater.autoInstallOnAppQuit = !portable;
  autoUpdater.logger = null;

  let notified = false;
  autoUpdater.on('update-available', async (info) => {
    log(L(`新しいバージョン v${info.version} があります${portable ? '' : '。ダウンロード中…'}`, `New version v${info.version} available${portable ? '' : '. Downloading…'}`));
    if (!portable || notified) return;
    notified = true;
    const win = getWindow();
    const { response } = await dialog.showMessageBox(win || undefined, {
      type: 'info',
      buttons: [L('ダウンロードページを開く', 'Open download page'), L('あとで', 'Later')],
      defaultId: 0,
      cancelId: 1,
      title: 'SERVER REROLLER',
      message: L(`新しいバージョン v${info.version} があります`, `Version v${info.version} is available`),
      detail: L('ポータブル版は自動で置き換えできません。新しいEXEをダウンロードしてください（インストール版なら次回から自動で更新されます）。', 'The portable version cannot update itself. Please download the new EXE (the installer version updates automatically).'),
    });
    if (response === 0) shell.openExternal(RELEASES_URL).catch(() => {});
  });
  autoUpdater.on('update-downloaded', async (info) => {
    if (notified) return;
    notified = true;
    log(L(`v${info.version} のダウンロードが完了しました`, `v${info.version} downloaded`));
    const win = getWindow();
    const { response } = await dialog.showMessageBox(win || undefined, {
      type: 'info',
      buttons: [L('今すぐ再起動して更新', 'Restart and update now'), L('あとで（終了時に更新）', 'Later (update on exit)')],
      defaultId: 0,
      cancelId: 1,
      title: 'SERVER REROLLER',
      message: L(`新しいバージョン v${info.version} の準備ができました`, `Version v${info.version} is ready to install`),
      detail: L('再起動するとすぐに更新されます。「あとで」を選ぶとアプリを閉じたときに更新されます。', 'Restart now to update, or it will be installed when you close the app.'),
    });
    if (response === 0) setImmediate(() => autoUpdater.quitAndInstall(true, true));
  });
  autoUpdater.on('error', (err) => {
    log(L(`更新の確認に失敗しました: ${err && err.message ? err.message.split('\n')[0] : err}`, `Update check failed: ${err && err.message ? err.message.split('\n')[0] : err}`), 'warn');
  });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, CHECK_INTERVAL_MS).unref();
}

module.exports = { setupAutoUpdate };
