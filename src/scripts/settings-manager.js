'use strict';

const path = require('path');
const { JsonStore } = require('./json-store');
const { L } = require('./i18n');

const DEFAULT_GAME_URL = 'https://www.roblox.com/games/107778070777162/Steal-An-Egg';

const DEFAULTS = Object.freeze({
  schema: 3,
  gameUrl: DEFAULT_GAME_URL,
  placeId: '107778070777162',
  universeId: '10563114921',
  gameName: 'Steal An Egg',
  minPlayers: 1,
  maxPlayers: 3,
  pageIntervalMs: 5000, // ページ取得の最小間隔。さらに Roblox の x-ratelimit ヘッダー（現在 60秒あたり3回）に従って自動待機する
  maxPages: 3, // 1回の検索で取得する最大ページ数（1ページ=最大100サーバー）
  autoJoin: true,
  riskPreference: 'balanced', // players | balanced | risk
  excludeHighRisk: true,
  saveLogs: true,
  startupAction: 'none', // none | scan | reroll
  joinTimeoutSec: 60,
  maxJoinAttempts: 15,
  retryWaitSec: 20,
  maxScanRounds: 5,
  exclusionMinutes: 30, // 接続不能サーバーの基本除外時間（失敗が続くと倍増）
  language: 'auto', // auto | ja | en
  rerollIfCrowded: true, // 入室後に人数を確認し、多ければ自動でもう一度リセマラする
  crowdedThreshold: 3, // 入室後のプレイヤー数（自分を含む）がこの人数以上なら再リセマラ
  afterJoinCheckSec: 5, // 入室してから何秒間に見えたプレイヤーを数えるか
  queueDetectSec: 5, // 読み込み画面（あなたの順番 / Unknown Status / サーバー利用不可）で止まったと判定するまでの秒数
});

const INT_LIMITS = Object.freeze({
  minPlayers: [1, 100, ['最小人数', 'Min players']],
  maxPlayers: [1, 100, ['最大人数', 'Max players']],
  pageIntervalMs: [1500, 60000, ['API検索間隔(ms)', 'API request interval (ms)']],
  maxPages: [1, 20, ['検索ページ数の上限', 'Max pages per search']],
  joinTimeoutSec: [15, 300, ['接続確認のタイムアウト(秒)', 'Join timeout (sec)']],
  maxJoinAttempts: [1, 50, ['最大接続試行回数', 'Max join attempts']],
  retryWaitSec: [10, 600, ['候補なし時の再検索待機(秒)', 'Wait before re-search (sec)']],
  maxScanRounds: [1, 20, ['候補なし時の最大再検索回数', 'Max re-searches with no candidates']],
  exclusionMinutes: [5, 1440, ['除外リストの基本除外時間(分)', 'Base exclusion time (min)']],
  crowdedThreshold: [2, 100, ['再リセマラする人数', 'Re-roll if players at least']],
  afterJoinCheckSec: [3, 60, ['入室後に人数を数える秒数', 'Seconds to count players after joining']],
  queueDetectSec: [3, 60, ['読み込み画面の停止判定(秒)', 'Loading-screen stall detection (sec)']],
});

const ENUMS = Object.freeze({
  riskPreference: ['players', 'balanced', 'risk'],
  startupAction: ['none', 'scan', 'reroll'],
  language: ['auto', 'ja', 'en'],
});

const BOOLS = ['autoJoin', 'excludeHighRisk', 'saveLogs', 'rerollIfCrowded'];

/** Roblox のゲームURL（または数字のみ）から Place ID を取り出す */
function parsePlaceId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (/^\d{1,20}$/.test(s)) return s;
  let url;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!/^(www\.|web\.)?roblox\.com$/i.test(url.hostname)) return null;
  const m = url.pathname.match(/\/games\/(\d{1,20})(?:\/|$)/);
  return m ? m[1] : null;
}

/**
 * 入力を検証して正規化する。strict=true のときはエラーを返し、false のときは範囲内へ丸める。
 */
function validateSettings(input, base = DEFAULTS, strict = true) {
  const src = input && typeof input === 'object' ? input : {};
  const out = { ...DEFAULTS, ...base };
  const errors = [];

  for (const [key, [min, max, [labelJa, labelEn]]] of Object.entries(INT_LIMITS)) {
    if (src[key] === undefined) continue;
    const n = Number(src[key]);
    if (!Number.isInteger(n) || n < min || n > max) {
      if (strict) errors.push(L(`${labelJa} は ${min}〜${max} の整数で指定してください。`, `${labelEn} must be a whole number from ${min} to ${max}.`));
      else if (Number.isFinite(n)) out[key] = Math.min(max, Math.max(min, Math.round(n)));
    } else {
      out[key] = n;
    }
  }
  for (const key of BOOLS) {
    if (src[key] !== undefined) out[key] = src[key] === true || src[key] === 'true';
  }
  for (const [key, values] of Object.entries(ENUMS)) {
    if (src[key] === undefined) continue;
    if (values.includes(src[key])) out[key] = src[key];
    else if (strict) errors.push(L(`${key} の値が不正です。`, `Invalid value for ${key}.`));
  }
  if (src.gameUrl !== undefined) {
    const placeId = parsePlaceId(String(src.gameUrl));
    if (!placeId) {
      if (strict) errors.push(L('対象ゲームURLが不正です。Roblox のゲームページURL（例: https://www.roblox.com/games/107778070777162/Steal-An-Egg）か Place ID を入力してください。', 'Invalid game URL. Enter a Roblox game page URL (e.g. https://www.roblox.com/games/107778070777162/Steal-An-Egg) or a Place ID.'));
    } else {
      out.gameUrl = String(src.gameUrl).trim();
      out.placeId = placeId;
    }
  }
  if (out.minPlayers > out.maxPlayers) {
    if (strict) errors.push(L('最小人数は最大人数以下にしてください。', 'Min players must be less than or equal to max players.'));
    else out.minPlayers = out.maxPlayers;
  }
  return { settings: out, errors };
}

class SettingsManager {
  constructor(dataDir, { onWarn } = {}) {
    this.store = new JsonStore(path.join(dataDir, 'settings.json'), () => ({ ...DEFAULTS }), { onWarn });
    const loaded = this.store.load();
    const { settings } = validateSettings(loaded, DEFAULTS, false);
    // 表示用メタデータは保存値を引き継ぐ（同じ Place の場合のみ）
    if (loaded && loaded.placeId === settings.placeId) {
      if (typeof loaded.universeId === 'string' || loaded.universeId === null) settings.universeId = loaded.universeId;
      if (typeof loaded.gameName === 'string') settings.gameName = loaded.gameName;
    }
    // 旧バージョン（schema 1）の初期値のまま保存されていた項目は、新しい初期値へ移行する
    if (loaded && (loaded.schema || 1) < 2) {
      if (loaded.maxJoinAttempts === 5) settings.maxJoinAttempts = DEFAULTS.maxJoinAttempts;
      if (loaded.pageIntervalMs === 3000) settings.pageIntervalMs = DEFAULTS.pageIntervalMs;
      if (loaded.maxPages === 5) settings.maxPages = DEFAULTS.maxPages;
    }
    // v1.0.2（schema 2）の人数確認の初期値（15秒・自分以外で判定）を新しい初期値へ移行
    if (loaded && (loaded.schema || 1) < 3 && loaded.afterJoinCheckSec === 15) settings.afterJoinCheckSec = DEFAULTS.afterJoinCheckSec;
    settings.schema = DEFAULTS.schema;
    this.settings = settings;
    this._safeSave(onWarn);
  }

  _safeSave(onWarn) {
    try {
      this.store.save(this.settings);
    } catch (err) {
      if (onWarn) onWarn(L(`設定を保存できません: ${err.message}`, `Could not save settings: ${err.message}`));
    }
  }

  get() {
    return { ...this.settings };
  }

  update(partial) {
    const editable = { ...partial };
    delete editable.placeId;
    delete editable.universeId;
    delete editable.gameName;
    delete editable.schema;
    const { settings, errors } = validateSettings(editable, this.settings, true);
    if (errors.length) return { ok: false, errors };
    const placeChanged = settings.placeId !== this.settings.placeId;
    if (placeChanged) {
      settings.universeId = settings.placeId === DEFAULTS.placeId ? DEFAULTS.universeId : null;
      settings.gameName = settings.placeId === DEFAULTS.placeId ? DEFAULTS.gameName : L('(取得中)', '(loading)');
    }
    this.settings = settings;
    this.store.save(this.settings);
    return { ok: true, settings: this.get(), placeChanged };
  }

  /** ゲーム情報（API取得結果）を保存 */
  setGameMeta({ universeId, gameName }) {
    if (universeId) this.settings.universeId = String(universeId);
    if (gameName) this.settings.gameName = String(gameName).slice(0, 120);
    this.store.save(this.settings);
  }

  reset() {
    this.settings = { ...DEFAULTS };
    this.store.save(this.settings);
    return this.get();
  }
}

module.exports = { SettingsManager, DEFAULTS, DEFAULT_GAME_URL, parsePlaceId, validateSettings, INT_LIMITS };
