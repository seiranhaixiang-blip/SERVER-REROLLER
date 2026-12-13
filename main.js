'use strict';

const { app, BrowserWindow, ipcMain, shell, session, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

const { SettingsManager } = require('./src/scripts/settings-manager');
const { ServerApi } = require('./src/scripts/server-api');
const { RiskAnalyzer } = require('./src/scripts/risk-analyzer');
const { HistoryManager } = require('./src/scripts/history-manager');
const { ExclusionManager } = require('./src/scripts/exclusion-manager');
const { ConnectionManager } = require('./src/scripts/connection-manager');
const { RerollController } = require('./src/scripts/server-manager');
const { isUuid } = require('./src/scripts/utils');
const i18n = require('./src/scripts/i18n');
const { setupAutoUpdate } = require('./src/scripts/updater');

const { L } = i18n;

const SMOKE = process.argv.includes('--smoke-test');
// 開発時はプロジェクトの data/、EXE 実行時はユーザーデータ領域に保存
const DATA_DIR = SMOKE
  ? path.join(__dirname, 'data', 'smoke')
  : app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(__dirname, 'data');

let win = null;
let services = null;
const pendingWarnings = [];

// ---------- 多重起動防止 ----------
if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

function send(type, payload) {
  if (win && !win.isDestroyed()) win.webContents.send('reroller:event', { type, payload });
}

function warn(message) {
  console.warn('[warn]', message);
  if (services) services.controller.log('システム', message, 'warn');
  else pendingWarnings.push(message);
}

/** 外部リンクは許可したものだけ開く */
function openExternalSafe(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return Promise.reject(new Error(L('URLが不正です', 'Invalid URL')));
  }
  const isRobloxDeepLink = u.protocol === 'roblox:' && /^roblox:\/\/experiences\/start\?placeId=\d+&gameInstanceId=[0-9a-f-]{36}$/i.test(url);
  const isRobloxWeb = u.protocol === 'https:' && /^(www\.)?roblox\.com$/i.test(u.hostname);
  if (!isRobloxDeepLink && !isRobloxWeb) return Promise.reject(new Error(L(`許可されていないリンクです: ${u.protocol}//${u.hostname}`, `Link not allowed: ${u.protocol}//${u.hostname}`)));
  return shell.openExternal(url);
}

/** 設定（auto / ja / en）と OS の言語から表示言語を決める */
function applyLang(settings) {
  i18n.setLang(i18n.resolveLang(settings.get().language, app.getLocale()));
}

/** 画面へ渡す設定（実際の表示言語 lang を含む） */
function settingsPayload() {
  return { ...services.settings.get(), lang: i18n.getLang() };
}

function createServices() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const settings = new SettingsManager(DATA_DIR, { onWarn: warn });
  applyLang(settings);
  const history = new HistoryManager(DATA_DIR, { onWarn: warn, getSaveLogs: () => settings.get().saveLogs });
  const risk = new RiskAnalyzer(DATA_DIR, { onWarn: warn });
  const exclusions = new ExclusionManager(DATA_DIR, { onWarn: warn, getBaseMinutes: () => settings.get().exclusionMinutes });
  let controller = null;
  const api = new ServerApi({
    timeoutMs: 10000,
    maxRetries: 3,
    onEvent: (kind, info) => {
      if (kind === 'rate-limited') history.recordRateLimit();
      if (controller) controller.log('サーバー取得', info.message, 'warn');
    },
  });
  const connection = new ConnectionManager({ openExternal: openExternalSafe });
  controller = new RerollController({ settings, api, risk, history, exclusions, connection, emit: send });
  return { settings, history, risk, exclusions, api, connection, controller, game: { iconUrl: null } };
}

async function refreshGameInfo() {
  const { settings, api, controller } = services;
  const s = settings.get();
  try {
    let universeId = s.universeId;
    if (!universeId) {
      universeId = await api.getUniverseId(s.placeId);
      if (!universeId) throw new Error(L('Universe ID を取得できませんでした', 'Could not get the Universe ID'));
    }
    const info = await api.getGameInfo(universeId).catch(() => null);
    settings.setGameMeta({ universeId, gameName: info && info.name });
    services.game.iconUrl = await api.getGameIcon(universeId).catch(() => null);
    services.game.playing = info ? info.playing : null;
  } catch (err) {
    controller.log('システム', L(`ゲーム情報の取得に失敗しました: ${err.message}`, `Failed to get game info: ${err.message}`), 'warn');
  }
  send('game', getGamePayload());
  send('settings', settingsPayload());
}

function getGamePayload() {
  const s = services.settings.get();
  return { name: s.gameName, placeId: s.placeId, universeId: s.universeId, url: s.gameUrl, iconUrl: services.game.iconUrl, playing: services.game.playing ?? null };
}

// ---------- IPC（preload 経由のみ。引数は必ず検証する） ----------
function registerIpc() {
  const c = () => services.controller;
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!win || event.sender !== win.webContents) return { ok: false, error: L('不正な送信元です', 'Invalid sender') };
      try {
        return await fn(...args);
      } catch (err) {
        return { ok: false, error: err.message || String(err) };
      }
    });
  };

  handle('app:get-initial', () => ({
    ok: true,
    version: app.getVersion(),
    settings: settingsPayload(),
    lang: i18n.getLang(),
    state: c().getState(),
    servers: c().getServerList(),
    history: c().getHistoryPayload(),
    game: getGamePayload(),
    dataDir: DATA_DIR,
  }));
  handle('reroll:start', () => c().startReroll());
  handle('reroll:stop', () => c().stop());
  handle('reroll:rescan', () => c().rescan());
  handle('reroll:join', (id) => (isUuid(id) ? c().joinServer(id) : { ok: false, error: L('サーバーIDが不正です', 'Invalid server ID') }));
  handle('reroll:confirm', (answer) => c().confirmJoin(answer === 'success' ? 'success' : answer === 'fail' ? 'fail' : null));
  handle('reroll:report-failure', (id) => (isUuid(id) ? c().reportFailure(id) : { ok: false, error: L('サーバーIDが不正です', 'Invalid server ID') }));
  handle('settings:get', () => ({ ok: true, settings: settingsPayload() }));
  handle('settings:save', (partial) => {
    if (c().busy) return { ok: false, errors: [L('検索・接続の実行中は設定を変更できません。STOP してから保存してください。', 'Settings cannot be changed while running. Press STOP first.')] };
    if (!partial || typeof partial !== 'object') return { ok: false, errors: [L('設定データが不正です', 'Invalid settings data')] };
    const result = services.settings.update(partial);
    if (result.ok) {
      applyLang(services.settings);
      result.settings = settingsPayload();
      c().log('システム', L('設定を保存しました', 'Settings saved'));
      if (result.placeChanged) {
        c().servers = new Map();
        c().emitServers();
        services.game.iconUrl = null;
        refreshGameInfo();
      }
      c().emit('state', c().getState());
      c().emitServers();
      c().emitHistory();
      send('game', getGamePayload());
    }
    return result;
  });
  handle('settings:reset', () => {
    if (c().busy) return { ok: false, errors: [L('実行中は初期化できません', 'Cannot reset while running')] };
    services.settings.reset();
    applyLang(services.settings);
    c().log('システム', L('設定を初期値に戻しました', 'Settings reset to defaults'));
    services.game.iconUrl = null;
    refreshGameInfo();
    c().emit('state', c().getState());
    return { ok: true, settings: settingsPayload() };
  });
  handle('history:get', () => ({ ok: true, history: c().getHistoryPayload() }));
  handle('history:clear', () => {
    if (c().busy) return { ok: false, error: L('実行中は履歴を削除できません', 'Cannot clear history while running') };
    services.history.clear();
    services.risk.clear();
    services.exclusions.clear();
    c().log('システム', L('履歴・サーバー別記録・除外リストを削除しました', 'Cleared history, per-server records and the exclusion list'), 'warn');
    c().emitHistory();
    c().emitServers();
    return { ok: true };
  });
  handle('exclusion:remove', (id) => {
    if (!isUuid(id)) return { ok: false, error: L('サーバーIDが不正です', 'Invalid server ID') };
    const removed = services.exclusions.remove(id);
    if (removed) c().log('システム', L(`除外を解除しました: ${id}`, `Removed from exclusion list: ${id}`));
    c().emitHistory();
    c().emitServers();
    return { ok: removed, error: removed ? undefined : L('除外リストにありません', 'Not in the exclusion list') };
  });
  handle('app:open-game-page', () => openExternalSafe(`https://www.roblox.com/games/${services.settings.get().placeId}`).then(() => ({ ok: true })));
  handle('app:open-data-folder', async () => {
    const err = await shell.openPath(DATA_DIR);
    return err ? { ok: false, error: err } : { ok: true };
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#04070d',
    title: 'SERVER REROLLER',
    icon: path.join(__dirname, 'src', 'assets', 'icons', 'icon.png'),
    show: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);

  // 新しいウィンドウ・ページ遷移を禁止し、外部リンクは許可リストで判定してブラウザで開く
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('renderer gone', details);
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('closed', () => {
    win = null;
  });
}

function flushAll() {
  if (!services) return;
  try {
    services.history.flush();
    services.risk.flush();
    services.exclusions.flush();
  } catch (err) {
    console.error('flush failed', err);
  }
}

process.on('uncaughtException', (err) => {
  console.error('uncaughtException', err);
  if (services) {
    services.controller.log('エラー', L(`予期しないエラー: ${err.message}`, `Unexpected error: ${err.message}`), 'error');
    services.history.recordError(L('システム', 'System'), err.stack || err.message);
  }
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection', reason);
  if (services) services.controller.log('エラー', L(`予期しないエラー: ${reason && reason.message ? reason.message : reason}`, `Unexpected error: ${reason && reason.message ? reason.message : reason}`), 'error');
});

app.whenReady().then(() => {
  // 権限要求（カメラ・通知等）はすべて拒否
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  services = createServices();
  for (const m of pendingWarnings.splice(0)) services.controller.log('システム', m, 'warn');
  registerIpc();
  createWindow();

  win.webContents.once('did-finish-load', () => {
    services.controller.log('システム', L(`SERVER REROLLER v${app.getVersion()} を起動しました（データ保存先: ${DATA_DIR}）`, `SERVER REROLLER v${app.getVersion()} started (data folder: ${DATA_DIR})`));
    refreshGameInfo();
    const startup = services.settings.get().startupAction;
    if (!SMOKE && startup === 'scan') services.controller.rescan();
    if (!SMOKE && startup === 'reroll') services.controller.startReroll();
    if (!SMOKE) setupAutoUpdate({ getWindow: () => win, log: (msg, level) => services.controller.log('システム', msg, level) });
    if (SMOKE) require('./tests/smoke').run({ win, services, dataDir: DATA_DIR, app }).catch((err) => {
      console.error('SMOKE FAILED', err);
      app.exit(1);
    });
  });
});

app.on('before-quit', () => {
  if (services && services.controller.busy) services.controller.stop();
  flushAll();
});

app.on('window-all-closed', () => {
  app.quit();
});
